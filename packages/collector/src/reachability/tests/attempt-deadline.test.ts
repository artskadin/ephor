import { once } from "node:events";
import { createServer } from "node:http";
import type { HttpRequester, ProbeContext } from "@ephorate/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ReachabilityProbe } from "../../probes/reachability/reachability-probe";
import { runWithRetry } from "../../probes/with-retry";
import { CheckHostProvider } from "../check-host-provider";
import { DirectHttpRequester } from "../direct-http-requester";
import { ProviderResponseError } from "../provider-response-error";

const regions = { targets: ["ru"], control: [] };
const context: ProbeContext = {
  nodeName: "gateway",
  host: "192.0.2.1",
  endpoints: { vpn: { tcp: 443 } },
  ports: [],
  startedAt: 0,
  timeoutMs: 1000,
  intervalSeconds: 300,
  settings: { regions },
};

const inventory = { nodes: { ru1: { location: ["ru", "Russia", "Fixture"] } } };

function probeWith(requester: HttpRequester, intervalMs = 100) {
  return new ReachabilityProbe({
    requesterFor: () => requester,
    createProvider: () =>
      new CheckHostProvider({
        regions,
        vantageTtlMs: 60_000,
        pollIntervalMs: intervalMs,
        sleep: (ms, signal) =>
          new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, ms);
            signal?.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                reject(signal.reason);
              },
              { once: true },
            );
          }),
      }),
  });
}

describe("reachability attempt deadline", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(["/nodes/hosts", "/check-tcp", "/check-result/job"])(
    "aborts a stalled %s and frees the attempt even if the requester ignores cancellation",
    async (stalled) => {
      vi.useFakeTimers();
      const calls: string[] = [];
      const signals = new Set<AbortSignal | undefined>();
      const probe = probeWith({
        async getJson<T>(url: string, signal?: AbortSignal): Promise<T> {
          const path = new URL(url).pathname;
          calls.push(path);
          signals.add(signal);
          if (path === stalled) return new Promise<never>(() => {});
          return (
            path === "/nodes/hosts" ? inventory : { request_id: "job" }
          ) as T;
        },
      });

      const run = probe.run(context);
      await vi.advanceTimersByTimeAsync(context.timeoutMs);
      expect(await run).toMatchObject({
        ok: false,
        error: { kind: "timeout" },
        durationMs: context.timeoutMs,
      });
      expect(calls.at(-1)).toBe(stalled);
      expect(signals.size).toBe(1);
      expect([...signals][0]?.aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each([1000, 3000])(
    "reads a ready result within a %i ms budget",
    async (timeoutMs) => {
      vi.useFakeTimers();
      const calls: string[] = [];
      const probe = probeWith(
        {
          async getJson<T>(url: string): Promise<T> {
            const path = new URL(url).pathname;
            calls.push(path);
            if (path === "/nodes/hosts") return inventory as T;
            if (path === "/check-tcp") return { request_id: "job" } as T;
            return { ru1: [{ time: 0.02 }] } as T;
          },
        },
        3000,
      );
      const run = probe.run({ ...context, timeoutMs });
      await vi.advanceTimersByTimeAsync(timeoutMs);
      const outcome = await run;
      expect(outcome).toMatchObject({
        ok: true,
        data: [{ result: { verdict: "ok" } }],
      });
      expect(outcome.durationMs).toBeLessThan(timeoutMs);
      expect(calls).toEqual([
        "/nodes/hosts",
        "/check-tcp",
        "/check-result/job",
      ]);
    },
  );

  it("reserves time to read the first result after slow discovery and start", async () => {
    vi.useFakeTimers();
    const calls: string[] = [];
    const probe = probeWith(
      {
        async getJson<T>(url: string): Promise<T> {
          const path = new URL(url).pathname;
          calls.push(path);
          if (path === "/check-result/job")
            return { ru1: [{ time: 0.02 }] } as T;
          await new Promise((resolve) => setTimeout(resolve, 450));
          return (
            path === "/nodes/hosts" ? inventory : { request_id: "job" }
          ) as T;
        },
      },
      3000,
    );
    const run = probe.run(context);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await run).toMatchObject({ ok: true, durationMs: 950 });
    expect(calls).toEqual(["/nodes/hosts", "/check-tcp", "/check-result/job"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps the normal first poll when a result needs time to arrive", async () => {
    vi.useFakeTimers();
    const probe = probeWith(
      {
        async getJson<T>(url: string): Promise<T> {
          if (url.endsWith("/nodes/hosts")) return inventory as T;
          if (url.includes("/check-result/"))
            return {
              ru1: performance.now() >= 2500 ? [{ time: 0.02 }] : null,
            } as T;
          return { request_id: "job" } as T;
        },
      },
      3000,
    );
    const run = probe.run({ ...context, timeoutMs: 4000 });
    await vi.advanceTimersByTimeAsync(4000);
    expect(await run).toMatchObject({
      ok: true,
      data: [{ result: { verdict: "ok" } }],
    });
  });

  it.each([4000, 7000])(
    "keeps the rejection count but times out waiting for the other point at %i ms",
    async (timeoutMs) => {
      vi.useFakeTimers();
      let polls = 0;
      const probe = probeWith(
        {
          async getJson<T>(url: string): Promise<T> {
            if (url.endsWith("/nodes/hosts"))
              return {
                nodes: { ...inventory.nodes, ru2: inventory.nodes.ru1 },
              } as T;
            if (url.includes("/check-result/")) {
              if (++polls === 1) return { ru1: [{}], ru2: null } as T;
              return new Promise<never>(() => {});
            }
            return { request_id: "job" } as T;
          },
        },
        3000,
      );
      const run = probe.run({ ...context, timeoutMs });
      await vi.advanceTimersByTimeAsync(timeoutMs);
      const outcome = await run;
      expect(outcome).toMatchObject({
        ok: false,
        error: { kind: "timeout" },
        durationMs: timeoutMs,
        failedData: [
          {
            error: { kind: "timeout" },
            coverage: [{ total: 2, reported: 0, invalid: 1 }],
          },
        ],
      });
      expect(polls).toBe(timeoutMs === 4000 ? 1 : 2);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("does not retry a completed check with only invalid results", async () => {
    vi.useFakeTimers();
    let jobs = 0;
    const probe = probeWith(
      {
        async getJson<T>(url: string): Promise<T> {
          if (url.endsWith("/nodes/hosts")) return inventory as T;
          if (url.includes("/check-result/")) return { ru1: [{}] } as T;
          return { request_id: String(++jobs) } as T;
        },
      },
      3000,
    );
    const run = runWithRetry(probe, { ...context, timeoutMs: 4000 }, 1);
    await vi.advanceTimersByTimeAsync(4000);
    expect(await run).toMatchObject({
      ok: false,
      error: { kind: "bad_response" },
    });
    expect(jobs).toBe(1);
  });

  it("retries after an invalid reply and a missing point exhaust the attempt", async () => {
    vi.useFakeTimers();
    let jobs = 0;
    const probe = probeWith(
      {
        async getJson<T>(url: string): Promise<T> {
          if (url.endsWith("/nodes/hosts"))
            return {
              nodes: { ...inventory.nodes, ru2: inventory.nodes.ru1 },
            } as T;
          if (url.includes("/check-result/"))
            return (
              jobs === 1
                ? { ru1: [{}], ru2: null }
                : { ru1: [{ time: 0.1 }], ru2: [{ time: 0.2 }] }
            ) as T;
          return { request_id: String(++jobs) } as T;
        },
      },
      3000,
    );
    const run = runWithRetry(probe, { ...context, timeoutMs: 4000 }, 1, 0);
    await vi.advanceTimersByTimeAsync(4000);
    await vi.waitFor(() => expect(jobs).toBe(2));
    await vi.advanceTimersByTimeAsync(4000);
    expect(await run).toMatchObject({
      ok: true,
      data: [{ result: { verdict: "ok" } }],
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps a successful endpoint, stops at the shared deadline and never starts the next job", async () => {
    vi.useFakeTimers();
    const calls: string[] = [];
    const probe = probeWith({
      async getJson<T>(url: string): Promise<T> {
        const path = new URL(url).pathname;
        calls.push(path);
        await new Promise((resolve) =>
          setTimeout(resolve, path === "/check-http" ? 300 : 200),
        );
        if (path === "/nodes/hosts") return inventory as T;
        if (path === "/check-result/tcp") return { ru1: [{ time: 0.1 }] } as T;
        return { request_id: path.slice("/check-".length) } as T;
      },
    });
    const run = runWithRetry(
      probe,
      {
        ...context,
        endpoints: {
          vpn: { tcp: 443 },
          site: { https: "https://example.com/" },
          third: { tcp: 8443 },
          udp: { udp: 51820 },
        },
      },
      1,
    );
    await vi.advanceTimersByTimeAsync(1000);
    const outcome = await run;
    expect(outcome).toMatchObject({
      ok: true,
      durationMs: 1000,
      data: [
        { kind: "measured", result: { verdict: "ok" } },
        { kind: "failed", error: { kind: "timeout" } },
        { kind: "failed", error: { kind: "timeout" } },
        { kind: "unsupported" },
      ],
    });
    expect(calls).toEqual([
      "/nodes/hosts",
      "/check-tcp",
      "/check-result/tcp",
      "/check-http",
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not cache a late discovery or reuse an expired signal on retry", async () => {
    const signals: AbortSignal[] = [];
    const probe = probeWith(
      {
        async getJson<T>(url: string, signal?: AbortSignal): Promise<T> {
          if (signal === undefined)
            throw new Error("expected an attempt signal");
          if (url.endsWith("/nodes/hosts")) {
            signals.push(signal);
            if (signals.length === 1) await once(signal, "abort");
            return inventory as T;
          }
          return (
            url.includes("/check-result/")
              ? { ru1: [{ time: 0.01 }] }
              : { request_id: "job" }
          ) as T;
        },
      },
      1,
    );
    const outcome = await runWithRetry(
      probe,
      { ...context, timeoutMs: 100 },
      1,
      5,
    );
    expect(outcome.ok).toBe(true);
    expect(signals.map((signal) => signal.aborted)).toEqual([true, false]);
  });

  it("keeps observations received before a later result request stalls", async () => {
    vi.useFakeTimers();
    let polls = 0;
    const probe = probeWith({
      async getJson<T>(url: string): Promise<T> {
        if (url.endsWith("/nodes/hosts"))
          return {
            nodes: { ...inventory.nodes, ru2: inventory.nodes.ru1 },
          } as T;
        if (url.includes("/check-result/")) {
          if (++polls === 1) return { ru1: [{ time: 0.02 }], ru2: null } as T;
          return new Promise<never>(() => {});
        }
        return { request_id: "job" } as T;
      },
    });

    const run = probe.run(context);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await run).toMatchObject({
      ok: true,
      data: [
        {
          kind: "measured",
          result: {
            verdict: "unknown",
            regions: [
              {
                decisive: { total: 2, reported: 1, passed: 1 },
                reportingPoints: ["ru1"],
              },
            ],
          },
        },
      ],
    });
    expect(polls).toBe(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not restore contradicted readings if the deadline passes while rejecting them", async () => {
    vi.useFakeTimers();
    const point = {
      id: "ru1",
      countryCode: "ru",
      network: "datacenter",
    } as const;
    const probe = new ReachabilityProbe({
      requesterFor: () => ({
        getJson: async () => {
          throw new Error("unexpected request");
        },
      }),
      createProvider: () => ({
        id: "fixture",
        listVantages: async () => [point],
        async probe({ onPartial }) {
          onPartial?.([{ vantage: point, method: "tcp", ok: true }]);
          vi.spyOn(performance, "now").mockReturnValue(context.timeoutMs + 1);
          throw new ProviderResponseError("conflicting results");
        },
      }),
    });
    try {
      expect(await probe.run(context)).toMatchObject({
        ok: false,
        error: { kind: "bad_response", detail: "conflicting results" },
      });
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("reports an attempt timeout even if the first endpoint failed for another reason", async () => {
    vi.useFakeTimers();
    const probe = probeWith({
      async getJson<T>(url: string): Promise<T> {
        if (url.endsWith("/nodes/hosts")) return inventory as T;
        if (url.includes("/check-tcp")) return { ok: 0 } as T;
        return new Promise<never>(() => {});
      },
    });

    const run = probe.run({
      ...context,
      endpoints: {
        ...context.endpoints,
        site: { https: "https://example.com/" },
      },
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(await run).toMatchObject({
      ok: false,
      error: { kind: "timeout" },
      failedData: [
        { endpoint: { name: "vpn" }, error: { kind: "bad_response" } },
        { endpoint: { name: "site" }, error: { kind: "timeout" } },
      ],
    });
  });

  it("isolates concurrent nodes and does not start a job after the budget runs out", async () => {
    vi.useFakeTimers();
    const calls: string[] = [];
    const probe = probeWith({
      async getJson<T>(url: string): Promise<T> {
        const path = new URL(url).pathname;
        calls.push(path);
        if (path === "/nodes/hosts") {
          await new Promise((resolve) => setTimeout(resolve, 200));
          return inventory as T;
        }
        return (
          path === "/check-tcp"
            ? { request_id: "job" }
            : { ru1: [{ time: 0.02 }] }
        ) as T;
      },
    });
    const short = probe.run({ ...context, timeoutMs: 100 });
    const long = probe.run({
      ...context,
      nodeName: "second",
      host: "192.0.2.2",
    });
    await vi.advanceTimersByTimeAsync(300);
    expect(await short).toMatchObject({
      ok: false,
      error: { kind: "timeout" },
      durationMs: 100,
    });
    expect(await long).toMatchObject({ ok: true, durationMs: 300 });
    expect(calls).toEqual([
      "/nodes/hosts",
      "/nodes/hosts",
      "/check-tcp",
      "/check-result/job",
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("direct HTTP cancellation", () => {
  it.each(["headers", "body"])(
    "aborts stalled %s on loopback",
    async (stage) => {
      const closed = Promise.withResolvers<void>();
      const server = createServer((_request, response) => {
        response.once("close", closed.resolve);
        if (stage === "body") {
          response.writeHead(200, { "content-type": "application/json" });
          response.write('{"nodes":');
        }
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      try {
        const address = server.address();
        if (!address || typeof address === "string")
          throw new Error("expected a loopback port");
        const direct = new DirectHttpRequester();
        const probe = probeWith({
          getJson: (url, signal) =>
            direct.getJson(
              `http://127.0.0.1:${address.port}${new URL(url).pathname}`,
              signal,
            ),
        });
        const outcome = await probe.run({ ...context, timeoutMs: 250 });
        expect(outcome).toMatchObject({
          ok: false,
          error: { kind: "timeout" },
        });
        await closed.promise;
      } finally {
        server.closeAllConnections();
        server.close();
      }
    },
  );
});
