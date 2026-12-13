import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
  buildNodeState,
  createLogger,
  type Logger,
  type Probe,
  type ProbeDescriptor,
  parseConfig,
} from "@ephorate/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Collector } from "../collector";
import { SSH_TOTAL_LIMIT } from "../execution/ssh-gates";
import { createRegistry } from "../probes/create-registry";
import { ProbeRegistry } from "../probes/registry";
import { longestRunMs } from "../probes/with-retry";
import { SqliteStorage } from "../storage/sqlite-storage";

/**
 * The real pipeline — scheduler, executor, retry, storage — around a probe
 * that succeeds at once. Nothing is faked but the measurement, so what these
 * tests cover is the wiring the API's fixtures stand in for.
 */
const FAST: ProbeDescriptor = {
  name: "fast",
  requiresExecutor: false,
  summary: "a test probe",
  defaults: { interval: 60, timeout: 10, retries: 0, concurrency: 2 },
  listMetrics: () => [],
  listAllMetrics: () => [],
};

const fastProbe: Probe<Record<string, never>> = {
  descriptor: FAST,
  run: async () => ({ ok: true, data: {}, durationMs: 1 }),
  toMetrics: () => [],
};

let storage: SqliteStorage | undefined;

async function collectorOf(): Promise<Collector> {
  const registry = new ProbeRegistry();
  registry.register(fastProbe);

  const config = parseConfig(
    {
      probes: { fast: {} },
      nodes: [
        { name: "pupa", host: "203.0.113.10" },
        { name: "lupa", host: "203.0.113.11" },
        { name: "mupa", host: "203.0.113.12" },
      ],
    },
    registry.descriptors(),
  );

  storage = new SqliteStorage(":memory:");
  await storage.migrate();

  return new Collector({
    config,
    registry,
    storage,
    logger: createLogger({ level: "silent" }),
  });
}

afterEach(async () => {
  await storage?.close();
  storage = undefined;
});

describe("Collector.runNow", () => {
  it.runIf(process.platform !== "win32")(
    "discards excessive system output, records measurement failures and frees the queues",
    async () => {
      const base = tmpdir().includes(delimiter) ? "/tmp" : tmpdir();
      const root = mkdtempSync(join(base, "ephor-collector-output-"));
      const calls = join(root, "calls");
      const logs: string[] = [];
      try {
        vi.stubEnv("PATH", root);
        vi.stubEnv("HOME", root);
        vi.stubEnv("FIXTURE_NODE", process.execPath);
        for (const command of ["bash", "ssh"]) {
          writeFileSync(
            join(root, command),
            `#!/bin/sh\nexec "$FIXTURE_NODE" "$HOME/writer.cjs" "$@"\n`,
            { mode: 0o700 },
          );
        }
        writeFileSync(
          join(root, "writer.cjs"),
          `
const { appendFileSync } = require("node:fs");
const args = process.argv.slice(2);
const inspect = args[0] === "-G";
const local = args[0] === "-s";
appendFileSync(process.env.HOME + "/calls", JSON.stringify(args) + "\\n");
if (inspect && args.includes("remote")) {
  process.stdout.write("hostname 192.0.2.2\\nport 22\\n");
} else {
  const snapshot = JSON.stringify({ hostName: "fixture-private", load1: 1, cpuCount: 2,
    uptimeSeconds: 100, memTotalKb: 100, memAvailableKb: 50, diskTotalBytes: 100,
    diskUsedBytes: 98, listeningPorts: "", network: null });
  if (local || inspect) process.stdout.write(snapshot.padEnd(524289));
  else {
    process.stdout.write(snapshot);
    process.stderr.write("fixture-private".padEnd(65537));
  }
}
`,
        );
        const registry = createRegistry();
        const config = parseConfig(
          {
            probes: { system: { retries: 1, concurrency: 1 } },
            thresholds: { "system.disk_percent": { warn: 85, critical: 95 } },
            nodes: [
              {
                name: "here",
                host: "192.0.2.1",
                probes: { system: { source: "local" } },
              },
              { name: "remote", host: "192.0.2.2", ssh: "remote" },
              { name: "route", host: "192.0.2.3", ssh: "route" },
            ],
          },
          registry.descriptors(),
        );
        storage = new SqliteStorage(":memory:");
        await storage.migrate();
        const collector = new Collector({
          config,
          registry,
          storage,
          logger: createLogger({
            format: "json",
            write: (line) => logs.push(line),
          }),
        });

        await collector.runNow().finished;

        const points = await storage.latest();
        expect(points).toHaveLength(3);
        for (const node of ["here", "remote", "route"]) {
          expect(points.find((point) => point.node === node)).toMatchObject({
            metric: "system.up",
            ok: false,
            meta: {
              errorKind: "bad_response",
              detail:
                node === "remote"
                  ? "stderr exceeds 65536 bytes"
                  : "stdout exceeds 524288 bytes",
            },
          });
        }
        const incidents = await storage.listIncidents({
          from: 0,
          to: Math.floor(Date.now() / 1000) + 1,
          limit: 10,
        });
        expect(incidents.map(({ subject }) => subject.kind)).toEqual([
          "measurement",
          "measurement",
          "measurement",
        ]);
        expect(JSON.stringify({ points, incidents, logs })).not.toContain(
          "fixture-private",
        );
        expect(collector.queueState("system")).toMatchObject({
          active: 0,
          queued: 0,
        });
        expect(collector.sshQueues()).toMatchObject({
          processes: { active: 0, queued: 0 },
          logins: {},
        });
        const commands = readFileSync(calls, "utf8")
          .trimEnd()
          .split("\n")
          .map((line): string[] => JSON.parse(line));
        expect(commands).toHaveLength(4);
        expect(commands.filter((args) => args.includes("route"))).toEqual([
          expect.arrayContaining(["-G"]),
        ]);
      } finally {
        vi.unstubAllEnvs();
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("forces the pairs asked for and settles once they have written", async () => {
    const collector = await collectorOf();

    const run = collector.runNow("pupa");

    expect(run.tasks.map((task) => task.node.config.name)).toEqual(["pupa"]);
    await run.finished;

    const points = await storage?.latest("pupa");

    expect(points?.find((point) => point.metric === "fast.up")?.ok).toBe(true);
    expect(run.unfinished()).toEqual([]);
  });

  it("does not let a later forced check cover a failed write", async () => {
    const collector = await collectorOf();
    if (!storage) throw new Error("expected fixture storage");
    vi.spyOn(storage, "write").mockRejectedValueOnce(new Error("write failed"));
    const failed = collector.runNow("pupa");
    await failed.finished;
    expect(failed.unfinished).toThrow("could not confirm storage");

    const next = collector.runNow("pupa");
    await next.finished;
    expect(next.unfinished()).toEqual([]);
    expect(failed.unfinished).toThrow("could not confirm storage");
    expect(collector.checkProgress().completed).toEqual([
      {
        node: "pupa",
        probe: "fast",
        sequence: next.sequence,
        unrecordedThrough: failed.sequence,
      },
    ]);
  });

  // Three pairs through a limit of two: the third waits for a slot, and the
  // budget has to say so.
  it("budgets the run from the queue it has just filled", async () => {
    const collector = await collectorOf();

    const run = collector.runNow();

    expect(run.tasks).toHaveLength(3);
    expect(run.budgetMs).toBe(2 * longestRunMs(10_000, 0));

    await run.finished;
  });
});

describe("Collector.queueState", () => {
  it("answers for a registered probe and refuses an unknown one", async () => {
    const collector = await collectorOf();

    expect(collector.queueState("fast")).toEqual({
      active: 0,
      queued: 0,
      limit: 2,
    });
    expect(() => collector.queueState("ghost")).toThrow(/no concurrency limit/);
  });
});

describe("Collector.queues", () => {
  it("lists every registered probe, and the ssh limits at rest", async () => {
    const collector = await collectorOf();

    expect(collector.queues()).toEqual({
      fast: { active: 0, queued: 0, limit: 2 },
    });
    expect(collector.sshQueues()).toEqual({
      processes: { active: 0, queued: 0, limit: SSH_TOTAL_LIMIT },
      logins: {},
    });
  });
});

describe("Collector: acknowledgements after a write", () => {
  /** Read at every run: the test moves the node between statuses. */
  let level = 0;

  const GAUGE: ProbeDescriptor = {
    name: "gauge",
    requiresExecutor: false,
    summary: "a test probe",
    defaults: { interval: 60, timeout: 10, retries: 0, concurrency: 2 },
    listMetrics: () => ["gauge.level"],
    listAllMetrics: () => ["gauge.level"],
  };

  const gaugeProbe: Probe<{ level: number }> = {
    descriptor: GAUGE,
    run: async () => ({ ok: true, data: { level }, durationMs: 1 }),
    toMetrics: (data, context) => [
      {
        ts: context.startedAt,
        node: context.nodeName,
        metric: "gauge.level",
        value: data.level,
      },
    ],
  };

  // Never runs: a disabled probe must not hold the check back forever.
  const idleProbe: Probe<Record<string, never>> = {
    descriptor: { ...FAST, name: "idle" },
    run: async () => ({ ok: true, data: {}, durationMs: 1 }),
    toMetrics: () => [],
  };

  // Enabled, never asked for in the test below: with no interval it may not
  // run for months, and the check must not wait for it.
  const manualProbe: Probe<Record<string, never>> = {
    descriptor: {
      ...FAST,
      name: "manual",
      defaults: { ...FAST.defaults, interval: null },
    },
    run: async () => ({ ok: true, data: {}, durationMs: 1 }),
    toMetrics: () => [],
  };

  async function gaugedCollector(
    target: SqliteStorage = new SqliteStorage(":memory:"),
    logger: Logger = createLogger({ level: "silent" }),
  ): Promise<Collector> {
    const registry = new ProbeRegistry();
    registry.register(fastProbe);
    registry.register(gaugeProbe);
    registry.register(idleProbe);
    registry.register(manualProbe);

    const config = parseConfig(
      {
        probes: { fast: {}, gauge: {}, manual: {} },
        nodes: [{ name: "pupa", host: "203.0.113.10" }],
        thresholds: { "gauge.level": { warn: 50, critical: 90 } },
      },
      registry.descriptors(),
    );

    storage = target;
    await storage.migrate();

    return new Collector({ config, registry, storage, logger });
  }

  const nowSeconds = () => Math.floor(Date.now() / 1000);

  // Loud when unset: `storage?.` would make "not acknowledged" pass vacuously.
  function db(): SqliteStorage {
    if (!storage) throw new Error("no storage: build the collector first");
    return storage;
  }

  async function acknowledge(untilOk: boolean): Promise<void> {
    await db().acknowledge({
      node: "pupa",
      since: nowSeconds(),
      status: "warn",
      untilOk,
    });
  }

  async function isAcknowledged(): Promise<boolean> {
    const inForce = await db().acknowledgements(nowSeconds());
    return inForce.some((each) => each.node === "pupa");
  }

  async function statusOf(collector: Collector): Promise<string | undefined> {
    const [state] = buildNodeState({
      nodes: collector.nodes,
      points: await db().latest("pupa"),
      now: nowSeconds(),
    });
    return state?.status;
  }

  it("clears the default kind once the status changes, not before", async () => {
    const collector = await gaugedCollector();
    level = 60;
    await collector.runNow("pupa").finished;
    await acknowledge(false);

    level = 70;
    await collector.runNow("pupa").finished;
    expect(await statusOf(collector)).toBe("warn");
    expect(await isAcknowledged()).toBe(true);

    level = 95;
    await collector.runNow("pupa").finished;
    expect(await statusOf(collector)).toBe("critical");
    expect(await isAcknowledged()).toBe(false);
  });

  it("keeps the sticky kind through a worse status, clears it at ok", async () => {
    const collector = await gaugedCollector();
    level = 60;
    await collector.runNow("pupa").finished;
    await acknowledge(true);

    level = 95;
    await collector.runNow("pupa").finished;
    expect(await statusOf(collector)).toBe("critical");
    expect(await isAcknowledged()).toBe(true);

    level = 10;
    await collector.runNow("pupa").finished;
    expect(await statusOf(collector)).toBe("ok");
    expect(await isAcknowledged()).toBe(false);
  });

  // A restart after downtime: the first probe back sees the others stale.
  it("waits for every scheduled probe after the start", async () => {
    const collector = await gaugedCollector();
    const longAgo = nowSeconds() - 3600;
    await db().write([
      { ts: longAgo, node: "pupa", metric: "gauge.level", value: 60 },
      { ts: longAgo, node: "pupa", metric: "gauge.up", ok: true },
      { ts: longAgo, node: "pupa", metric: "fast.up", ok: true },
    ]);
    await acknowledge(false);

    level = 60;
    await collector.runNow("pupa", ["gauge"]).finished;
    expect(await statusOf(collector)).toBe("stale");
    expect(await isAcknowledged()).toBe(true);

    await collector.runNow("pupa", ["fast"]).finished;
    expect(await statusOf(collector)).toBe("warn");
    expect(await isAcknowledged()).toBe(true);

    level = 95;
    await collector.runNow("pupa", ["gauge"]).finished;
    expect(await isAcknowledged()).toBe(false);
  });

  it("logs a failure to settle and keeps the measurement", async () => {
    class BrokenStorage extends SqliteStorage {
      override async acknowledgements(): Promise<never> {
        throw new Error("disk I/O error");
      }
    }
    const lines: string[] = [];
    const collector = await gaugedCollector(
      new BrokenStorage(":memory:"),
      createLogger({
        level: "error",
        format: "json",
        write: (line) => lines.push(line),
      }),
    );

    level = 60;
    await collector.runNow("pupa").finished;

    const points = await db().latest("pupa");
    expect(points.find((point) => point.metric === "gauge.level")?.value).toBe(
      60,
    );
    expect(lines.join("\n")).toMatch(/acknowledgement not settled/);
    expect(lines.join("\n")).toMatch(/disk I\/O error/);
    expect(lines.join("\n")).not.toMatch(/unhandled error/);
  });
});
