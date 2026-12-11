import {
  createLogger,
  type HttpRequester,
  type ProbeReading,
  type Vantage,
} from "@ephorate/core";
import { describe, expect, it } from "vitest";
import { ReachabilityProbe } from "../../probes/reachability/reachability-probe";
import { CheckHostProvider } from "../check-host-provider";
import { ProviderResponseError } from "../provider-response-error";

/**
 * Answers from a script of canned responses, recording what was asked. Time
 * is injected too, so polling is exercised without any real waiting.
 */
class ScriptedRequester implements HttpRequester {
  readonly urls: string[] = [];

  constructor(
    private readonly answer: (url: string, call: number) => unknown,
  ) {}

  async getJson<T>(url: string): Promise<T> {
    const call = this.urls.length;
    this.urls.push(url);

    const response = this.answer(url, call);

    if (response instanceof Error) throw response;

    return response as T;
  }
}

/** Two Moscow nodes, one in Berlin, one in Lisbon. */
const NODES_RESPONSE = {
  nodes: {
    "ru1.node.check-host.net": {
      asn: "AS1",
      ip: "1.1.1.1",
      location: ["ru", "Russia", "Moscow"],
    },
    "ru2.node.check-host.net": {
      asn: "AS2",
      ip: "1.1.1.2",
      location: ["ru", "Russia", "Moscow"],
    },
    "de1.node.check-host.net": {
      asn: "AS3",
      ip: "1.1.1.3",
      location: ["de", "Germany", "Berlin"],
    },
    "pt1.node.check-host.net": {
      asn: "AS4",
      ip: "1.1.1.4",
      location: ["pt", "Portugal", "Lisbon"],
    },
    "us1.node.check-host.net": {
      asn: "AS5",
      ip: "203.0.113.5",
      location: ["us", "United States", "Fixture"],
    },
  },
};

const REGIONS = { targets: ["ru"], control: ["de", "pt"] };

/**
 * Time is always injected. With a zero poll interval and a real clock, a
 * check whose results never complete would spin until the deadline — the
 * clock has to move in step with the fake sleep, not independently of it.
 */
function providerWith(
  answer: (url: string, call: number) => unknown,
  overrides: { now?: () => number; vantageTtlMs?: number } = {},
) {
  const requester = new ScriptedRequester(answer);
  let clock = 1_000_000;

  const provider = new CheckHostProvider({
    regions: REGIONS,
    vantageTtlMs: overrides.vantageTtlMs ?? 86_400_000,
    pollIntervalMs: 1000,
    pollTimeoutMs: 30_000,
    now: overrides.now ?? (() => clock),
    sleep: async (ms) => {
      clock += ms;
    },
  });

  return { provider, requester };
}

const TARGET = { method: "tcp", host: "203.0.113.10", port: 443 } as const;
const HTTPS_TARGET = {
  method: "http",
  url: "https://vpn.example.com:8443/client/path?format=text",
} as const;

function vantage(id: string, region: string): Vantage {
  return { id, countryCode: region, network: "datacenter" };
}

function readingFor(
  readings: readonly ProbeReading[],
  id: string,
): ProbeReading {
  const found = readings.find((reading) => reading.vantage.id === id);

  if (!found) throw new Error(`no reading for ${id}`);

  return found;
}

describe("listVantages", () => {
  it.each([
    null,
    [],
    {},
    { nodes: [] },
    { nodes: { ru1: null } },
    { nodes: { ru1: { location: "ru" } } },
    { nodes: { ru1: { location: ["rus", "Russia", "Moscow"] } } },
    { nodes: { ru1: { location: ["ru", "Russia", 42] } } },
    { nodes: { "": { location: ["ru", "Russia", "Moscow"] } } },
    { nodes: { "ru\n1": { location: ["ru", "Russia", "Moscow"] } } },
    { nodes: {}, error: "fixture-private" },
    { ok: false, ...NODES_RESPONSE },
  ])("rejects malformed discovery without caching it: %j", async (invalid) => {
    const { provider, requester } = providerWith((_url, call) =>
      call === 0 ? invalid : NODES_RESPONSE,
    );
    await expect(provider.listVantages(requester)).rejects.toBeInstanceOf(
      ProviderResponseError,
    );
    expect(await provider.listVantages(requester)).toHaveLength(4);
    expect(requester.urls).toHaveLength(2);
  });

  it("uses points in both control countries and ignores unconfigured countries", async () => {
    const { provider, requester } = providerWith(() => NODES_RESPONSE);

    const vantages = await provider.listVantages(requester);

    expect(vantages.map((v) => `${v.countryCode}:${v.id}`)).toEqual([
      "ru:ru1.node.check-host.net",
      "ru:ru2.node.check-host.net",
      "de:de1.node.check-host.net",
      "pt:pt1.node.check-host.net",
    ]);
  });

  it("sends all eligible countries in a single provider job", async () => {
    const { provider, requester } = providerWith((url) => {
      if (url.endsWith("/nodes/hosts")) return NODES_RESPONSE;
      if (url.includes("/check-result/")) {
        return Object.fromEntries(
          Object.keys(NODES_RESPONSE.nodes).map((id) => [id, [{ time: 0.01 }]]),
        );
      }
      return { request_id: "fixture" };
    });
    const vantages = await provider.listVantages(requester);
    const readings = await provider.probe({
      target: TARGET,
      vantages,
      requester,
    });
    const starts = requester.urls.filter(
      (url) => new URL(url).pathname === "/check-tcp",
    );
    expect(starts).toHaveLength(1);
    expect(new URL(starts[0] ?? "").searchParams.getAll("node")).toEqual(
      vantages.map(({ id }) => id),
    );
    expect(new Set(readings.map(({ vantage }) => vantage.countryCode))).toEqual(
      new Set(["ru", "de", "pt"]),
    );
  });

  it("caches the list instead of refetching on every check", async () => {
    const { provider, requester } = providerWith(() => NODES_RESPONSE);

    await provider.listVantages(requester);
    await provider.listVantages(requester);

    expect(requester.urls).toHaveLength(1);
  });

  it.each([
    { vantageTtlMs: 86_400_000, emptyTtlMs: 300_000 },
    { vantageTtlMs: 60_000, emptyTtlMs: 60_000 },
  ])(
    "retries empty discovery after $emptyTtlMs ms with a $vantageTtlMs ms refresh",
    async ({ vantageTtlMs, emptyTtlMs }) => {
      let clock = 1_000_000;
      const { provider, requester } = providerWith(
        (_url, call) => (call === 0 ? { nodes: {} } : NODES_RESPONSE),
        { now: () => clock, vantageTtlMs },
      );
      expect(await provider.listVantages(requester)).toEqual([]);

      clock += emptyTtlMs - 1;
      expect(await provider.listVantages(requester)).toEqual([]);
      expect(requester.urls).toHaveLength(1);

      clock++;
      expect(await provider.listVantages(requester)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ countryCode: "ru" }),
        ]),
      );
      expect(requester.urls).toHaveLength(2);
    },
  );

  it("refetches once the cache is older than the configured lifetime", async () => {
    let clock = 1_000_000;
    const { provider, requester } = providerWith(() => NODES_RESPONSE, {
      vantageTtlMs: 1000,
      now: () => clock,
    });

    await provider.listVantages(requester);
    clock += 1001;
    await provider.listVantages(requester);

    expect(requester.urls).toHaveLength(2);
  });

  // A clock that does not advance with the sleep must not turn the poll loop
  // into an endless one; both are injectable, so the pair can disagree.
  it("bounds the polling by count as well as by the clock", async () => {
    const requester = new ScriptedRequester((url) =>
      url.includes("/check-result/")
        ? { ru1: [{ time: 0.01 }], de1: null }
        : { ok: 1, request_id: "r" },
    );

    const frozen = new CheckHostProvider({
      regions: REGIONS,
      vantageTtlMs: 86_400_000,
      pollIntervalMs: 1000,
      pollTimeoutMs: 10_000,
      now: () => 0,
      sleep: async () => {},
    });

    await frozen.probe({
      target: TARGET,
      vantages: [vantage("ru1", "ru"), vantage("de1", "eu")],
      requester,
    });

    const polls = requester.urls.filter((url) =>
      url.includes("/check-result/"),
    );

    expect(polls).toHaveLength(10);
  });
});

describe("probe", () => {
  const VANTAGES = [vantage("ru1", "ru"), vantage("de1", "eu")];

  /** Start call, then one result call carrying the given payload. */
  function scriptFor(results: Record<string, unknown>) {
    return (url: string) =>
      url.includes("/check-result/") ? results : { ok: 1, request_id: "req-1" };
  }

  it.each([
    null,
    [],
    {},
    { request_id: 7 },
    { request_id: " " },
    { request_id: "." },
    { request_id: ".." },
    { request_id: "\ud800" },
    { request_id: "r", nodes: null },
    { request_id: "r", nodes: [] },
    { request_id: "r", nodes: { ru1: false } },
    { request_id: "r", ok: 0 },
    { request_id: "r", ok: "1" },
    { request_id: "r", error: "fixture-private" },
    { error: "fixture-private" },
  ])("rejects a malformed start before polling: %j", async (start) => {
    const { provider, requester } = providerWith(() => start);
    const failure = await provider
      .probe({ target: TARGET, vantages: VANTAGES, requester })
      .catch((cause: unknown) => cause);
    expect(failure).toBeInstanceOf(ProviderResponseError);
    expect((failure as Error).message).not.toContain("fixture-private");
    expect(requester.urls).toHaveLength(1);
  });

  it("keeps an opaque request ID in a single result path segment", async () => {
    const id = "job/next?foo=a#part%2F";
    const { provider, requester } = providerWith((_url, call) =>
      call === 0
        ? { request_id: id }
        : { ru1: [{ time: 0 }], de1: [{ time: 0 }] },
    );

    await provider.probe({ target: TARGET, vantages: VANTAGES, requester });
    const result = new URL(requester.urls[1] ?? "");
    expect(result.pathname.split("/").map(decodeURIComponent)).toEqual([
      "",
      "check-result",
      id,
    ]);
    expect(result.search).toBe("");
    expect(result.hash).toBe("");
  });

  it.each([true, false])(
    "waits for the requested IDs despite an extra result (accepted list present: %s)",
    async (explicit) => {
      const { provider, requester } = providerWith((_url, call) => {
        if (call === 0)
          return {
            request_id: "r",
            ...(explicit ? { nodes: { ru1: [], de1: [], outside: [] } } : {}),
          };
        if (call === 1)
          return {
            outside: [{ time: 0 }],
            other: [{ time: 0 }],
            ru1: [{ time: 0.1 }],
            de1: null,
          };
        return { de1: [{ error: "Connection timed out" }] };
      });

      const readings = await provider.probe({
        target: TARGET,
        vantages: VANTAGES,
        requester,
      });
      expect(requester.urls).toHaveLength(3);
      expect(readings).toHaveLength(2);
      expect(readingFor(readings, "ru1")).toMatchObject({ ok: true, rtt: 0.1 });
      expect(readingFor(readings, "de1")).toMatchObject({
        ok: false,
        error: "Connection timed out",
      });
    },
  );

  it("does not count a rejected point even if it replies before an accepted point", async () => {
    const { provider, requester } = providerWith((_url, call) => {
      if (call === 0) return { request_id: "r", nodes: { ru1: [] } };
      if (call === 1) return { de1: [{ time: 0.02 }] };
      return { ru1: [{ time: 0.03 }] };
    });

    const readings = await provider.probe({
      target: TARGET,
      vantages: VANTAGES,
      requester,
    });
    expect(requester.urls).toHaveLength(3);
    expect(readingFor(readings, "ru1").ok).toBe(true);
    expect(readingFor(readings, "de1")).toMatchObject({
      observed: false,
      error: "no response",
    });
  });

  it.each([
    { repeat: { ru1: [{ time: 0.01, address: "192.0.2.1" }] } },
    { repeat: { ru1: [{ address: "192.0.2.1", time: 0.01 }] } },
    { repeat: { ru1: null } },
    { repeat: {} },
  ])(
    "keeps a completed reading across compatible polls: $repeat",
    async ({ repeat }) => {
      const { provider, requester } = providerWith((_url, call) => {
        if (call === 0) return { request_id: "r" };
        if (call === 1)
          return { ru1: [{ time: 0.01, address: "192.0.2.1" }], de1: null };
        return { ...repeat, de1: [{ time: 0.02 }] };
      });

      const readings = await provider.probe({
        target: TARGET,
        vantages: VANTAGES,
        requester,
      });
      expect(readingFor(readings, "ru1")).toMatchObject({
        ok: true,
        rtt: 0.01,
      });
      expect(readingFor(readings, "de1")).toMatchObject({
        ok: true,
        rtt: 0.02,
      });
      expect(requester.urls).toHaveLength(3);
    },
  );

  it("rejects conflicting HTTPS readings without quoting the remote payload", async () => {
    const { provider, requester } = providerWith((_url, call) => {
      if (call === 0) return { request_id: "r" };
      if (call === 1) return { ru1: [[1, 0.01]], de1: null };
      return { ru1: [[0, 0.02, "fixture-private"]], de1: [[1, 0.02]] };
    });

    await expect(
      provider.probe({ target: HTTPS_TARGET, vantages: VANTAGES, requester }),
    ).rejects.toMatchObject({
      name: "ProviderResponseError",
      message: "check-host.net returned conflicting results for the same point",
    });
  });

  it.each([{}, { outside: [] }])(
    "does not poll when no requested point was accepted: %j",
    async (nodes) => {
      const { provider, requester } = providerWith(() => ({
        request_id: "r",
        nodes,
      }));
      const readings = await provider.probe({
        target: TARGET,
        vantages: VANTAGES,
        requester,
      });
      expect(requester.urls).toHaveLength(1);
      expect(readings).toHaveLength(2);
      for (const reading of readings)
        expect(reading).toMatchObject({
          observed: false,
          error: "no response",
        });
    },
  );

  it("sends the full HTTPS URL, including the port, path and query", async () => {
    const { provider, requester } = providerWith(
      scriptFor({ ru1: [[1, 0.01]], de1: [[1, 0.02]] }),
    );

    await provider.probe({
      target: HTTPS_TARGET,
      vantages: VANTAGES,
      requester,
    });

    const start = new URL(requester.urls[0] ?? "");
    expect(start.pathname).toBe("/check-http");
    expect(start.searchParams.get("host")).toBe(HTTPS_TARGET.url);
  });

  it("names every vantage point in the start call", async () => {
    const { provider, requester } = providerWith(
      scriptFor({ ru1: [{ time: 0.01 }], de1: [{ time: 0.02 }] }),
    );

    await provider.probe({
      target: TARGET,
      vantages: VANTAGES,
      requester,
    });

    const start = requester.urls[0] ?? "";

    expect(start).toContain("node=ru1");
    expect(start).toContain("node=de1");
    expect(new URL(start).searchParams.get("host")).toBe("203.0.113.10:443");
  });

  it("reads a successful tcp result as reachable with a round-trip time", async () => {
    const { provider, requester } = providerWith(
      scriptFor({ ru1: [{ time: 0.016 }], de1: [{ time: 0.031 }] }),
    );

    const readings = await provider.probe({
      target: TARGET,
      vantages: VANTAGES,
      requester,
    });

    expect(readingFor(readings, "ru1")).toMatchObject({
      ok: true,
      method: "tcp",
      rtt: 0.016,
    });
  });

  it("reads a failed tcp result as unreachable, keeping the reason", async () => {
    const { provider, requester } = providerWith(
      scriptFor({
        ru1: [{ error: "Connection timed out" }],
        de1: [{ time: 0.031 }],
      }),
    );

    const readings = await provider.probe({
      target: TARGET,
      vantages: VANTAGES,
      requester,
    });

    expect(readingFor(readings, "ru1")).toMatchObject({
      ok: false,
      error: "Connection timed out",
    });
    expect(readingFor(readings, "de1").ok).toBe(true);
  });

  it.each([
    { timeout: false, verdict: "unknown", passed: 2 },
    { timeout: true, verdict: "partial", passed: 1 },
  ])(
    "keeps usable TCP answers and reports rejected points once ($verdict)",
    async ({ timeout, verdict, passed }) => {
      const answerCheck = scriptFor({
        "ru1.node.check-host.net": [{}],
        "ru2.node.check-host.net": [{ time: 0.02 }],
        "ru3.node.check-host.net": [
          timeout ? { error: "Connection timed out" } : { time: 0.03 },
        ],
        "ru4.node.check-host.net": [
          { time: "https://provider.invalid/?token=test-secret" },
        ],
        "de1.node.check-host.net": [{ time: 0.03 }],
        "pt1.node.check-host.net": [{ time: 0.04 }],
      });
      const nodes = {
        ...NODES_RESPONSE.nodes,
        "ru3.node.check-host.net":
          NODES_RESPONSE.nodes["ru1.node.check-host.net"],
        "ru4.node.check-host.net":
          NODES_RESPONSE.nodes["ru1.node.check-host.net"],
      };
      const { provider, requester } = providerWith((url) =>
        url.endsWith("/nodes/hosts") ? { nodes } : answerCheck(url),
      );
      const probe = new ReachabilityProbe({
        createProvider: () => provider,
        requesterFor: () => requester,
      });

      const logs: string[] = [];
      const logger = createLogger({
        format: "json",
        write: (line) => logs.push(line),
      }).child({ node: "test-node" });
      const outcome = await probe.run({
        nodeName: "test-node",
        logger,
        host: TARGET.host,
        endpoints: { vpn: { tcp: 443 } },
        ports: [],
        startedAt: 0,
        timeoutMs: 1000,
        intervalSeconds: 300,
        settings: { regions: REGIONS },
      });

      expect(outcome).toMatchObject({
        ok: true,
        data: [
          {
            kind: "measured",
            result: {
              verdict,
              regions: [
                {
                  decisive: {
                    region: "ru",
                    total: 4,
                    reported: 2,
                    invalid: 2,
                    passed,
                  },
                },
                { decisive: { region: "de", total: 1, passed: 1 } },
                { decisive: { region: "pt", total: 1, passed: 1 } },
              ],
            },
          },
        ],
      });
      expect(logs).toHaveLength(1);
      expect(JSON.parse(logs[0] ?? "")).toMatchObject({
        level: "warn",
        msg: "reachability measurement incomplete",
        node: "test-node",
        endpoint: "vpn",
        method: "tcp",
        countries: [
          {
            country: "ru",
            selected: 4,
            usable: 2,
            invalid: 2,
            rejected: [
              {
                point: "ru1.node.check-host.net",
                reason: "missing_time_or_error",
              },
              { point: "ru4.node.check-host.net", reason: "time_not_number" },
            ],
          },
        ],
      });
      expect(logs[0]).not.toMatch(/https:\/\/|test-secret/);
    },
  );

  it.each([
    { result: {}, reason: "expected_array" },
    { result: [], reason: "empty_array" },
    { result: [null], reason: "invalid_entry" },
    { result: [{ time: null }], reason: "time_not_number" },
    { result: [{ time: "0.03" }], reason: "time_not_number" },
    { result: [{ time: -0.01 }], reason: "invalid_time" },
    { result: [{ error: null }], reason: "invalid_error" },
    { result: [{ error: " " }], reason: "invalid_error" },
    { result: [{ error: "\u0000\u200b" }], reason: "invalid_error" },
  ])(
    "marks an invalid TCP point as unobserved: $result",
    async ({ result, reason }) => {
      const { provider, requester } = providerWith(
        scriptFor({ ru1: result, de1: [{ time: 0.03 }] }),
      );
      const readings = await provider.probe({
        target: TARGET,
        vantages: VANTAGES,
        requester,
      });

      expect(readingFor(readings, "ru1")).toMatchObject({
        ok: false,
        observed: false,
        invalidReason: reason,
      });
      expect(readingFor(readings, "de1").ok).toBe(true);
    },
  );

  it.each([
    { result: null },
    { result: [] },
    { result: "unavailable" },
    { result: { error: "fixture-private" } },
    { result: { ok: false, ru1: [{ time: 0.01 }], de1: [{ time: 0.02 }] } },
  ])("rejects a malformed result envelope: $result", async ({ result }) => {
    const { provider, requester } = providerWith((url) =>
      url.includes("/check-result/") ? result : { request_id: "r" },
    );
    await expect(
      provider.probe({ target: TARGET, vantages: VANTAGES, requester }),
    ).rejects.toThrow("check-host.net returned an invalid result response");
  });

  // The provider decides success; an HTTP error may have a status and RTT.
  it("reads the numeric flag of an http result", async () => {
    const { provider, requester } = providerWith(
      scriptFor({
        ru1: [[1, 0.13, "OK", "200", "1.1.1.1"]],
        de1: [[0, 0.5, "Connection refused", null, null]],
      }),
    );

    const readings = await provider.probe({
      target: HTTPS_TARGET,
      vantages: VANTAGES,
      requester,
    });

    expect(readingFor(readings, "ru1")).toMatchObject({ ok: true, rtt: 0.13 });
    expect(readingFor(readings, "de1")).toMatchObject({
      ok: false,
      error: "Connection refused",
    });
  });

  it.each([
    { result: {}, reason: "expected_array" },
    { result: [], reason: "empty_array" },
    { result: [{}], reason: "invalid_entry" },
    {
      result: [
        [1, 0.02],
        [0, 0.03, "Timeout"],
      ],
      reason: "invalid_entry",
    },
    { result: [null], reason: "invalid_entry" },
    { result: [["1", 0.02]], reason: "invalid_flag" },
    { result: [[2, 0.02]], reason: "invalid_flag" },
    { result: [[1, null]], reason: "time_not_number" },
    { result: [[1, "0.02"]], reason: "time_not_number" },
    { result: [[1, -0.02]], reason: "invalid_time" },
    { result: [[1, Infinity]], reason: "invalid_time" },
    {
      result: [[1, 0.01, { message: "unexpected" }, "200", "192.0.2.1"]],
      reason: "invalid_entry",
    },
    { result: [[1, 0.01, null]], reason: "invalid_entry" },
    { result: [[1, 0.01, 200]], reason: "invalid_entry" },
    { result: [[0, 0.02, " "]], reason: "invalid_error" },
    { result: [[0, null, "\u0000", null, null]], reason: "invalid_error" },
    {
      result: [[0, null, " \t\u0085\u200b\u202e\u2060\n"]],
      reason: "invalid_error",
    },
    { result: [[0, null, "\ufe0f"]], reason: "invalid_error" },
    { result: [[0, 0.02, null]], reason: "invalid_error" },
    { result: [[0, "bad", "Timeout"]], reason: "time_not_number" },
    { result: [[0, -1, "Timeout"]], reason: "invalid_time" },
  ])(
    "rejects only the malformed HTTPS point: $result",
    async ({ result, reason }) => {
      const { provider, requester } = providerWith(
        scriptFor({ ru1: [[1, 0.03]], de1: result }),
      );

      const readings = await provider.probe({
        target: HTTPS_TARGET,
        vantages: VANTAGES,
        requester,
      });
      expect(readingFor(readings, "ru1")).toMatchObject({
        ok: true,
        method: "http",
        rtt: 0.03,
      });
      expect(readingFor(readings, "de1")).toMatchObject({
        ok: false,
        method: "http",
        observed: false,
        invalidReason: reason,
      });
    },
  );

  it("keeps a reported HTTPS failure without a time distinct from a missing result", async () => {
    const { provider, requester } = providerWith(
      scriptFor({ ru1: [[0, null, "Connection refused"]], de1: null }),
    );
    const readings = await provider.probe({
      target: HTTPS_TARGET,
      vantages: VANTAGES,
      requester,
    });
    expect(readingFor(readings, "ru1")).toEqual({
      vantage: VANTAGES[0],
      method: "http",
      ok: false,
      error: "Connection refused",
    });
    expect(readingFor(readings, "de1")).toEqual({
      vantage: VANTAGES[1],
      method: "http",
      ok: false,
      observed: false,
      error: "no response",
    });
  });

  it("reports HTTPS rejections once and keeps only usable observations in country metrics", async () => {
    const answer = scriptFor({
      "ru1.node.check-host.net": [[1, 0.02, "Moved Permanently", "301"]],
      "ru2.node.check-host.net": [[1, "fixture-private"]],
      "de1.node.check-host.net": [[0, 0.03, "Not Found", "404"]],
      "pt1.node.check-host.net": [[true, 0.04]],
    });
    const { provider, requester } = providerWith((url) =>
      url.endsWith("/nodes/hosts") ? NODES_RESPONSE : answer(url),
    );
    const probe = new ReachabilityProbe({
      createProvider: () => provider,
      requesterFor: () => requester,
    });
    const logs: string[] = [];
    const context = {
      nodeName: "gateway",
      host: TARGET.host,
      endpoints: { site: { https: HTTPS_TARGET.url } },
      logger: createLogger({
        format: "json",
        write: (line) => logs.push(line),
      }),
      ports: [],
      startedAt: 10,
      timeoutMs: 1000,
      intervalSeconds: 300,
      settings: { regions: REGIONS },
    };
    const outcome = await probe.run(context);
    if (!outcome.ok) throw new Error("expected a measured HTTPS endpoint");
    const points = probe.toMetrics(outcome.data, context);
    expect(
      points.find(({ metric }) => metric.endsWith(".verdict"))?.meta,
    ).toMatchObject({
      verdict: "unknown",
      regions: [
        {
          region: "ru",
          method: "http",
          passed: 1,
          reported: 1,
          total: 2,
          invalid: 1,
        },
        { region: "de", passed: 0, total: 1 },
        { region: "pt", passed: 0, reported: 0, total: 1, invalid: 1 },
      ],
      reportingPoints: {
        ru: ["ru1.node.check-host.net"],
        de: ["de1.node.check-host.net"],
        pt: [],
      },
    });
    expect(
      points.find(({ metric }) => metric.endsWith(".ru.http")),
    ).toMatchObject({
      value: 1,
      meta: { rtt: 0.02, reported: 1, total: 2 },
    });
    expect(
      points.find(({ metric }) => metric.endsWith(".pt.http")),
    ).toBeUndefined();
    expect(logs).toHaveLength(1);
    expect(JSON.parse(logs[0] ?? "")).toMatchObject({
      msg: "reachability measurement incomplete",
      method: "http",
      endpoint: "site",
      countries: [
        {
          country: "ru",
          selected: 2,
          usable: 1,
          invalid: 1,
          rejected: [
            { point: "ru2.node.check-host.net", reason: "time_not_number" },
          ],
        },
        {
          country: "pt",
          selected: 1,
          usable: 0,
          invalid: 1,
          rejected: [
            { point: "pt1.node.check-host.net", reason: "invalid_flag" },
          ],
        },
      ],
    });
    expect(logs[0]).not.toMatch(/https:\/\/|fixture-private/);
    expect(JSON.stringify(points)).not.toContain("fixture-private");
  });

  // A vantage that never reported is not the same as one that reported a
  // failure, and the verdict must not count it as evidence either way.
  it.each([null, undefined])(
    "marks a missing or null TCP answer as unobserved, not invalid (%j)",
    async (result) => {
      const { provider, requester } = providerWith(
        scriptFor({
          ru1: [{ time: 0.01 }],
          ...(result === undefined ? {} : { de1: result }),
        }),
      );

      const readings = await provider.probe({
        target: TARGET,
        vantages: VANTAGES,
        requester,
      });

      expect(readingFor(readings, "de1")).toMatchObject({
        ok: false,
        observed: false,
        error: "no response",
      });
      expect(readingFor(readings, "de1")).not.toHaveProperty("invalidReason");
    },
  );

  // The service drops a vantage point it cannot use and says so in the start
  // response. Waiting for a result it will never send would burn the whole
  // deadline on every check.
  it("waits only for the vantage points the service accepted", async () => {
    const { provider, requester } = providerWith((url) =>
      url.includes("/check-result/")
        ? { ru1: [{ time: 0.01 }] }
        : { ok: 1, request_id: "r", nodes: { ru1: [] } },
    );

    await provider.probe({
      target: TARGET,
      vantages: VANTAGES,
      requester,
    });

    const polls = requester.urls.filter((url) =>
      url.includes("/check-result/"),
    );

    expect(polls).toHaveLength(1);
  });

  it("still reports a vantage the service dropped as no response", async () => {
    const { provider, requester } = providerWith((url) =>
      url.includes("/check-result/")
        ? { ru1: [{ time: 0.01 }] }
        : { ok: 1, request_id: "r", nodes: { ru1: [] } },
    );

    const readings = await provider.probe({
      target: TARGET,
      vantages: VANTAGES,
      requester,
    });

    expect(readingFor(readings, "de1")).toMatchObject({
      ok: false,
      observed: false,
      error: "no response",
    });
  });

  it("stops polling as soon as every vantage has reported", async () => {
    const { provider, requester } = providerWith((url, call) => {
      if (!url.includes("/check-result/")) return { ok: 1, request_id: "r" };

      // First poll: only one of the two has answered.
      return call === 1
        ? { ru1: [{ time: 0.01 }], de1: null }
        : { ru1: [{ time: 0.01 }], de1: [{ time: 0.02 }] };
    });

    await provider.probe({
      target: TARGET,
      vantages: VANTAGES,
      requester,
    });

    const polls = requester.urls.filter((url) =>
      url.includes("/check-result/"),
    );

    expect(polls).toHaveLength(2);
  });

  // Partial readings still produce a verdict; hanging produces nothing.
  it("returns what arrived when the results never complete", async () => {
    const { provider, requester } = providerWith((url) =>
      url.includes("/check-result/")
        ? { ru1: [{ time: 0.01 }], de1: null }
        : { ok: 1, request_id: "r" },
    );

    const readings = await provider.probe({
      target: TARGET,
      vantages: VANTAGES,
      requester,
    });

    expect(readingFor(readings, "ru1").ok).toBe(true);
    expect(readingFor(readings, "de1")).toMatchObject({ error: "no response" });
  });

  it("fails loudly when the service refuses to start a check", async () => {
    const { provider, requester } = providerWith(() => ({
      error: "too many requests",
    }));

    await expect(
      provider.probe({
        target: TARGET,
        vantages: VANTAGES,
        requester,
      }),
    ).rejects.toThrow("too many requests");
  });
});
