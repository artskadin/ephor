import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  buildNodeState,
  createLogger,
  type ProbeReading,
  parseConfig,
  type Vantage,
} from "@ephorate/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Collector } from "../collector";
import { ReachabilityProbe } from "../probes/reachability/reachability-probe";
import { ProbeRegistry } from "../probes/registry";
import { SystemProbe } from "../probes/system/system-probe";
import { ProviderResponseError } from "../reachability/provider-response-error";
import { serve } from "../serve";
import { SqliteStorage } from "../storage/sqlite-storage";

const startTime = 1_800_000_000;
const REGION_SETTINGS = { targets: ["ru"], control: ["de"] };
const LOGGER = createLogger({ level: "silent" });

interface IncidentRow {
  id: number;
  kind: string;
  subject_json: string;
  state: string;
  first_observed_at: number;
  last_event_at: number;
  ended_at: number | null;
  end_reason: string | null;
}

interface EventRow {
  observed_at: number;
  event_kind: string;
  evidence_json: string;
}

describe("collector incident journal", () => {
  let directory: string;
  let path: string;
  let now: number;
  let reader: DatabaseSync;
  let storage: SqliteStorage | undefined;
  let collector: Collector | undefined;
  let ruPassed: number;
  let ruPoints: string[];
  let badResponse: boolean;
  let omitControl: boolean;
  let disk: number;
  let systemFailure: boolean;
  let listeners: string | null;
  let sentBytes: number;
  let receivedBytes: number;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "ephor-journal-"));
    path = join(directory, "metrics.db");
    reader = new DatabaseSync(path);
    now = startTime;
    vi.spyOn(Date, "now").mockImplementation(() => now * 1000);
    ruPassed = 3;
    ruPoints = ["ru1", "ru2", "ru3"];
    badResponse = false;
    omitControl = false;
    disk = 50;
    systemFailure = false;
    listeners = "443";
    sentBytes = 600_000_000;
    receivedBytes = 0;
  });

  async function closeCollector() {
    await collector?.stop();
    collector = undefined;
    await storage?.close();
    storage = undefined;
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    await closeCollector();
    reader.close();
    rmSync(directory, { recursive: true, force: true });
  });

  async function start(
    options: {
      endpoint?: string;
      critical?: number;
      regions?: typeof REGION_SETTINGS;
      host?: string;
      ssh?: unknown;
      localSystem?: boolean;
      bandwidth?: { received: string; sent: string };
      thresholdMetric?: string;
      regionalCritical?: number;
      verdictCritical?: number;
      active?: boolean;
    } = {},
  ) {
    const registry = new ProbeRegistry();
    const system = new SystemProbe();
    registry.register({
      descriptor: system.descriptor,
      run: (context) =>
        system.run({
          ...context,
          executor: {
            run: async () =>
              systemFailure
                ? {
                    exitCode: 255,
                    stdout: "",
                    stderr: "Permission denied (publickey).",
                  }
                : {
                    exitCode: 0,
                    stderr: "",
                    stdout: JSON.stringify({
                      hostName: "fixture",
                      load1: 0.5,
                      load5: 0.5,
                      load15: 0.5,
                      cpuCount: 2,
                      uptimeSeconds: 1000,
                      memTotalKb: 1000,
                      memAvailableKb: 700,
                      diskTotalBytes: 100,
                      diskUsedBytes: disk,
                      listeningPorts: listeners,
                      network: [0, 5].map((offset) => ({
                        interface: "eth0",
                        bootId: "fixture",
                        uptimeSeconds: 1000 + offset,
                        sentBytes: sentBytes * (offset / 5),
                        receivedBytes: receivedBytes * (offset / 5),
                      })),
                    }),
                  },
          },
        }),
      toMetrics: system.toMetrics.bind(system),
    });
    registry.register(
      new ReachabilityProbe({
        createProvider: () => ({
          id: "fixture",
          async listVantages(): Promise<Vantage[]> {
            return [...ruPoints, "de1"].map((id) => ({
              id,
              countryCode: id.slice(0, 2),
              network: "datacenter",
            }));
          },
          async probe({ target, vantages }): Promise<ProbeReading[]> {
            if (badResponse)
              throw new ProviderResponseError(
                "fixture provider returned no result",
              );
            return vantages
              .filter((vantage) => !omitControl || vantage.countryCode !== "de")
              .map((vantage, index) => ({
                vantage,
                method: target.method,
                ok: vantage.countryCode === "de" || index < ruPassed,
              }));
          },
        }),
        requesterFor: () => ({
          getJson: () =>
            Promise.reject(new Error("unexpected network in an offline test")),
        }),
      }),
    );
    const config = parseConfig(
      {
        probes: {
          system: { retries: 0 },
          reachability: { regions: options.regions ?? REGION_SETTINGS },
        },
        nodes: [
          {
            name: "gateway",
            host: options.host ?? "203.0.113.10",
            ...(options.localSystem
              ? { probes: { system: { source: "local" } } }
              : { ssh: options.ssh ?? "fixture-admin" }),
            bandwidth: options.bandwidth,
            ports: [443],
            endpoints: { [options.endpoint ?? "vpn"]: { tcp: 443 } },
          },
        ],
        thresholds: {
          [options.thresholdMetric ?? "system.disk_percent"]: {
            warn: 85,
            critical: options.critical ?? 95,
          },
          ...(options.regionalCritical === undefined
            ? {}
            : {
                "reachability.endpoint.vpn.ru.tcp": {
                  critical: options.regionalCritical,
                  worseWhen: "below",
                },
              }),
          ...(options.verdictCritical === undefined
            ? {}
            : {
                "reachability.endpoint.vpn.verdict": {
                  critical: options.verdictCritical,
                  worseWhen: "above",
                },
              }),
        },
      },
      registry.descriptors(),
    );
    storage = new SqliteStorage(path, LOGGER);
    collector = new Collector({ config, registry, storage, logger: LOGGER });
    await collector.start();
    // Schedule nothing in the background; exercise the same pipeline with forced tasks.
    if (!options.active) await collector.stop();
  }

  async function measure(probe?: string) {
    if (collector === undefined) throw new Error("test collector not started");
    await collector.runNow(undefined, probe === undefined ? undefined : [probe])
      .finished;
    now += 60;
  }

  async function currentState() {
    if (!collector || !storage) throw new Error("test collector not started");
    const [state] = buildNodeState({
      nodes: collector.nodes,
      points: await storage.latest(),
      now,
    });
    if (!state) throw new Error("expected gateway state");
    return state;
  }

  function incidents(kind: string): IncidentRow[] {
    return reader
      .prepare("SELECT * FROM incidents WHERE kind = ? ORDER BY id")
      .all(kind) as unknown as IncidentRow[];
  }

  function events(incident: IncidentRow | undefined): EventRow[] {
    if (incident === undefined) throw new Error("expected an incident");
    return reader
      .prepare(`
      SELECT observed_at, event_kind, evidence_json FROM journal_events WHERE incident_id = ? ORDER BY id
    `)
      .all(incident.id) as unknown as EventRow[];
  }

  it("keeps an open incident unchanged when a restart records a collector gap", async () => {
    await start();
    ruPassed = 0;
    await measure("reachability");
    const [open] = incidents("network");
    expect(open?.state).toBe("open");
    const timeline = events(open);
    await closeCollector();

    await start();
    const row = reader
      .prepare(`
      SELECT incident_id, observed_at, evidence_json
      FROM journal_events WHERE event_kind = 'coverage_gap'
    `)
      .get();
    expect(row).toMatchObject({
      incident_id: null,
      observed_at: now,
      evidence_json: JSON.stringify({
        fromMs: startTime * 1000,
        toMs: now * 1000,
        reason: "restart",
      }),
    });
    expect(incidents("network")).toEqual([open]);
    expect(events(open)).toEqual(timeline);
  });

  it("does not reconcile incidents when a second serve cannot bind its API", async () => {
    await start();
    ruPassed = 0;
    await measure("reachability");
    const [open] = incidents("network");
    expect(open?.state).toBe("open");
    const timeline = events(open);
    const checkpoint = () =>
      reader.prepare("SELECT last_tick_ms FROM collector_coverage").get();
    const previousCheckpoint = checkpoint();
    expect(previousCheckpoint).toMatchObject({
      last_tick_ms: startTime * 1000,
    });
    const occupied = createServer();
    await new Promise<void>((resolve, reject) => {
      occupied.once("error", reject);
      occupied.listen(0, "127.0.0.1", resolve);
    });
    try {
      const address = occupied.address();
      if (address === null || typeof address === "string")
        throw new Error("expected a TCP listener");
      const configPath = join(directory, "replacement.yaml");
      writeFileSync(
        configPath,
        [
          "probes:",
          "  system: {}",
          "nodes:",
          "  - name: replacement",
          "    host: 203.0.113.11",
          "    probes: { system: { source: local } }",
          "api:",
          `  port: ${address.port}`,
        ].join("\n"),
      );
      await expect(
        serve({
          configPath,
          databasePath: path,
          token: "fixture",
          version: "test",
          logger: LOGGER,
        }),
      ).rejects.toMatchObject({ code: "EADDRINUSE" });
      expect(incidents("network")).toEqual([open]);
      expect(events(open)).toEqual(timeline);
      expect(checkpoint()).toEqual(previousCheckpoint);
      expect(
        reader
          .prepare(
            "SELECT id FROM journal_events WHERE event_kind = 'coverage_gap'",
          )
          .all(),
      ).toEqual([]);
    } finally {
      await new Promise<void>((resolve, reject) =>
        occupied.close((error) => (error ? reject(error) : resolve())),
      );
    }
    await measure("reachability");
    expect(incidents("network")).toHaveLength(1);
    expect(events(open)).toEqual(timeline);
  });

  it.each([
    { change: "host", host: "203.0.113.8", port: 22 },
    { change: "port", host: "203.0.113.7", port: 2222 },
  ])(
    "stops a disk incident when the same node name changes its direct SSH $change",
    async ({ host, port }) => {
      await start({ host: "203.0.113.7", ssh: { user: "monitor", port: 22 } });
      disk = 98;
      await measure("system");
      await closeCollector();

      await start({ host, ssh: { user: "monitor", port } });
      disk = 10;
      await measure("system");
      const [old] = incidents("system");
      expect(incidents("system")).toHaveLength(1);
      expect(old).toMatchObject({
        state: "observation_stopped",
        end_reason: "not_monitored",
      });
      expect(JSON.parse(old?.subject_json ?? "{}")).toMatchObject({
        machine: { kind: "ssh_host", host: "203.0.113.7", port: 22 },
      });
      expect(events(old).map(({ event_kind }) => event_kind)).toEqual([
        "opened",
        "observation_stopped",
      ]);
    },
  );

  it.each([
    { change: "SSH to local", before: {}, after: { localSystem: true } },
    { change: "local to SSH", before: { localSystem: true }, after: {} },
    { change: "SSH alias", before: {}, after: { ssh: "other-alias" } },
    {
      change: "direct SSH port",
      before: { ssh: { port: 22 } },
      after: { ssh: { port: 2222 } },
    },
  ])(
    "keeps the previous system readings in history only after changing $change",
    async ({ before, after }) => {
      await start(before);
      disk = 98;
      await measure();
      expect(await currentState()).toMatchObject({
        status: "critical",
        reachability: "ok",
      });
      await closeCollector();

      await start(after);
      const pending = await currentState();
      expect(pending.status).toBe("unknown");
      expect(pending.reachability).toBe("ok");
      expect(pending.metrics.filter((view) => view.probe === "system")).toEqual(
        [],
      );
      expect(pending.reasons).toEqual(["system has not reported yet"]);
      systemFailure = true;
      await measure("system");
      const failed = await currentState();
      expect(failed.status).toBe("warn");
      expect(failed.metrics.filter((view) => view.probe === "system")).toEqual([
        expect.objectContaining({ metric: "system.up", ok: false }),
      ]);
      expect(
        reader
          .prepare(
            "SELECT value FROM metrics WHERE node = 'gateway' AND metric = 'system.disk_percent'",
          )
          .all(),
      ).toEqual([{ value: 98 }]);
      expect(incidents("system")[0]?.state).toBe("observation_stopped");
      expect(incidents("measurement")[0]?.state).toBe("open");
    },
  );

  it("retains the old local machine key across restarts independently of the public endpoint", async () => {
    await start({ localSystem: true });
    systemFailure = true;
    await measure();
    const [open] = incidents("measurement");
    expect(open).toMatchObject({
      state: "open",
      subject_key: '["gateway","probe","system",{"kind":"local"}]',
      rule_key: "[]",
    });
    expect(incidents("network")).toEqual([]);
    await closeCollector();

    await start({ localSystem: true, host: "192.0.2.20" });
    expect(incidents("measurement")).toEqual([open]);
    expect((await currentState()).metrics).toContainEqual(
      expect.objectContaining({ metric: "system.up", ok: false }),
    );
    systemFailure = false;
    ruPassed = 0;
    await measure();
    expect(events(open).map(({ event_kind }) => event_kind)).toEqual([
      "opened",
      "recovered",
    ]);
    expect(incidents("network")[0]?.state).toBe("open");
  });

  it("keeps a system incident when the public host changes but the SSH alias does not", async () => {
    await start({ host: "203.0.113.7" });
    disk = 98;
    await measure("system");
    await closeCollector();
    await start({ host: "203.0.113.8" });
    expect(incidents("system")[0]?.state).toBe("open");
    expect((await currentState()).metrics).toContainEqual(
      expect.objectContaining({
        metric: "system.disk_percent",
        value: 98,
        status: "critical",
      }),
    );
    disk = 10;
    await measure("system");
    const [incident] = incidents("system");
    expect(incidents("system")).toHaveLength(1);
    expect(events(incident).map(({ event_kind }) => event_kind)).toEqual([
      "opened",
      "recovered",
    ]);
  });

  it.each([
    { direction: "sent", opposite: "received" },
    { direction: "received", opposite: "sent" },
  ] as const)(
    "uses only the $direction bandwidth in the ratio's incident rule",
    async ({ direction, opposite }) => {
      receivedBytes = sentBytes = 60_000_000;
      const baseline = { received: "100Mbit", sent: "100Mbit" };
      const thresholdMetric = `system.${direction}_percent`;
      await start({ bandwidth: baseline, thresholdMetric });
      await measure("system");
      const [before] = incidents("system");
      expect(before?.state).toBe("open");
      await closeCollector();

      const otherDirectionChanged = { ...baseline, [opposite]: "1Gbit" };
      await start({ bandwidth: otherDirectionChanged, thresholdMetric });
      await measure("system");
      expect(incidents("system")[0]?.state).toBe("open");
      expect(events(before)).toHaveLength(1);
      await closeCollector();

      await start({
        bandwidth: { ...otherDirectionChanged, [direction]: "1Gbit" },
        thresholdMetric,
      });
      await measure("system");
      expect(
        reader
          .prepare("SELECT value FROM metrics_latest WHERE metric = ?")
          .get(`system.${direction}_mbps`)?.value,
      ).toBe(96);
      const [after] = incidents("system");
      expect(incidents("system")).toHaveLength(1);
      expect(after).toMatchObject({
        state: "observation_stopped",
        end_reason: "rule_changed",
      });
      expect(events(after).map(({ event_kind }) => event_kind)).toEqual([
        "opened",
        "observation_stopped",
      ]);
    },
  );

  it("keeps an endpoint outage and a disk breach independent, and groups changes in one episode", async () => {
    await start();
    await measure();
    expect(incidents("network")).toEqual([]);
    expect(incidents("system")).toEqual([]);
    expect(
      reader
        .prepare(
          "SELECT value FROM metrics_latest WHERE metric = 'system.sent_mbps'",
        )
        .get()?.value,
    ).toBeGreaterThan(0);

    ruPassed = 2;
    disk = 96;
    await measure();
    await measure();
    ruPassed = 1;
    await measure();
    ruPassed = 0;
    await measure();
    ruPassed = 3;
    await measure();

    const [network] = incidents("network");
    expect(incidents("network")).toHaveLength(1);
    expect(network).toMatchObject({
      state: "recovered",
      first_observed_at: startTime + 60,
      ended_at: startTime + 300,
    });
    const timeline = events(network);
    expect(timeline.map(({ event_kind }) => event_kind)).toEqual([
      "opened",
      "changed",
      "changed",
      "recovered",
    ]);
    expect(JSON.parse(timeline[1]?.evidence_json ?? "{}")).toMatchObject({
      evidence: {
        countries: [
          expect.objectContaining({ country: "ru", passed: 1, reported: 3 }),
          expect.objectContaining({ country: "de", passed: 1 }),
        ],
      },
    });
    const [diskIncident] = incidents("system");
    expect(incidents("system")).toHaveLength(1);
    expect(diskIncident?.state).toBe("open");
    expect(JSON.parse(diskIncident?.subject_json ?? "{}")).toMatchObject({
      check: { metric: "system.disk_percent" },
    });
    expect(events(diskIncident).map(({ event_kind }) => event_kind)).toEqual([
      "opened",
    ]);

    ruPassed = 2;
    await measure("reachability");
    expect(incidents("network").map(({ state }) => state)).toEqual([
      "recovered",
      "open",
    ]);
  });

  it("keeps a measured outage open through a failed check, then closes only the measurement failure when data returns", async () => {
    await start();
    ruPassed = 0;
    await measure("reachability");
    badResponse = true;
    await measure("reachability");
    await measure("reachability");
    expect(incidents("network")[0]?.state).toBe("open");
    expect(incidents("measurement")[0]?.state).toBe("open");
    badResponse = false;
    await measure("reachability");
    const [outage] = incidents("network");
    expect(outage?.state).toBe("open");
    expect(events(outage).map(({ event_kind }) => event_kind)).toEqual([
      "opened",
      "measurement_lost",
      "measurement_resumed",
    ]);
    const [measurement] = incidents("measurement");
    expect(measurement?.state).toBe("recovered");
    expect(events(measurement).map(({ event_kind }) => event_kind)).toEqual([
      "opened",
      "recovered",
    ]);
  });

  it("records a real failure even with missing target coverage, without treating missing data as a failure", async () => {
    await start({ regions: { targets: ["ru", "kz"], control: [] } });
    await measure("reachability");
    expect(incidents("network")).toEqual([]);
    expect(incidents("measurement")).toHaveLength(1);
    ruPassed = 0;
    await measure("reachability");
    const [outage] = incidents("network");
    expect(outage?.state).toBe("open");
    expect(JSON.parse(events(outage)[0]?.evidence_json ?? "{}")).toMatchObject({
      evidence: {
        verdict: "unknown",
        countries: [
          expect.objectContaining({ country: "ru", passed: 0, reported: 3 }),
          expect.objectContaining({ country: "kz", passed: 0, reported: 0 }),
        ],
      },
    });
  });

  it("compares count changes only after a new point selection has become the baseline", async () => {
    await start();
    ruPassed = 2;
    await measure("reachability");
    ruPoints = ["ru1", "ru2", "ru4"];
    ruPassed = 1;
    await measure("reachability");
    expect(events(incidents("network")[0])).toHaveLength(1);
    ruPassed = 2;
    await measure("reachability");
    expect(
      events(incidents("network")[0]).map(({ event_kind }) => event_kind),
    ).toEqual(["opened", "changed"]);
  });

  it("reopens the database without duplicating the incident, and does not infer recovery from configuration", async () => {
    await start();
    ruPassed = 0;
    disk = 96;
    await measure();
    await closeCollector();
    await start();
    await measure();
    expect(events(incidents("network")[0])).toHaveLength(1);
    expect(events(incidents("system")[0])).toHaveLength(1);

    await closeCollector();
    await start({ endpoint: "entry", critical: 99 });
    const [oldEndpoint] = incidents("network");
    const [oldDisk] = incidents("system");
    expect(oldEndpoint).toMatchObject({
      state: "observation_stopped",
      end_reason: "not_monitored",
    });
    expect(oldDisk).toMatchObject({
      state: "observation_stopped",
      end_reason: "rule_changed",
    });
    await measure();
    expect(incidents("network").map(({ state }) => state)).toEqual([
      "observation_stopped",
      "open",
    ]);
    expect(incidents("system").map(({ state }) => state)).toEqual([
      "observation_stopped",
      "open",
    ]);
  });

  it("keeps the previous public address and its observed failure in the chronology after replacement", async () => {
    await start({ host: "203.0.113.10" });
    ruPassed = 0;
    await measure("reachability");
    now = startTime + 1800 + 30;
    await measure("reachability");
    expect(events(incidents("network")[0])).toHaveLength(1);
    await closeCollector();

    const replacedAt = now;
    await start({ host: "203.0.113.20" });
    const reopened = storage;
    if (reopened === undefined) throw new Error("test storage not open");
    ruPassed = ruPoints.length;
    await measure("reachability");
    const points = await reopened.query({ node: "gateway" });
    expect(
      points.filter(({ meta }) => meta?.verdict === "blocked"),
    ).toHaveLength(2);
    expect(points).toContainEqual(
      expect.objectContaining({
        meta: expect.objectContaining({
          destination: "203.0.113.20:443",
          verdict: "ok",
        }),
      }),
    );
    await reopened.prune(now);
    expect(await reopened.query({ node: "gateway" })).toEqual([]);
    const graph = await reopened.journalTimeline(
      { from: startTime, to: startTime + 86_400, period: "24h" },
      now * 1000,
    );
    expect(graph.buckets.slice(0, 3).map(({ incident }) => incident)).toEqual([
      "critical",
      "critical",
      "none",
    ]);

    const before = await reopened.listJournal({
      from: startTime,
      to: replacedAt,
      kind: "incident",
      limit: 50,
    });
    expect(before.entries).toMatchObject([
      {
        kind: "incident",
        incident: {
          subject: { endpoint: { destination: "203.0.113.10:443" } },
          state: "open",
          lastEvent: {
            observedAt: startTime,
            kind: "opened",
            assessment: { evidence: { verdict: "blocked" } },
          },
        },
      },
    ]);
    const after = await reopened.listJournal({
      from: startTime,
      to: now,
      kind: "incident",
      limit: 50,
    });
    expect(after.entries).toMatchObject([
      {
        kind: "incident",
        incident: {
          subject: { endpoint: { destination: "203.0.113.10:443" } },
          state: "observation_stopped",
          lastEvent: {
            observedAt: replacedAt,
            kind: "observation_stopped",
            reason: "not_monitored",
          },
        },
      },
    ]);
  });

  async function runScheduledUntil(until: number, beforeRun = () => {}) {
    const activeCollector = collector;
    const activeStorage = storage;
    if (activeCollector === undefined || activeStorage === undefined)
      throw new Error("test collector not started");
    const schedules = reader
      .prepare(`
      SELECT probe_name AS probe, first_due_at_ms AS due, interval_ms AS interval
      FROM timeline_schedules
    `)
      .all() as unknown as { probe: string; due: number; interval: number }[];
    const slots = schedules
      .flatMap(({ probe, due, interval }) => {
        const expected = [];
        for (let at = due; at < until * 1000; at += interval)
          expected.push({ probe, at });
        return expected;
      })
      .sort((left, right) => left.at - right.at);
    for (const { probe, at } of slots) {
      now = Math.ceil(at / 1000);
      beforeRun();
      await activeCollector.runNow("gateway", [probe]).finished;
    }
    return { activeStorage, activeCollector };
  }

  it("uses scheduled observations of the real probes to distinguish partial and full cells", async () => {
    await start({ active: true });
    const boundary = startTime + 1800;
    const until = boundary + 1800;
    const { activeStorage } = await runScheduledUntil(until, () => {
      omitControl = now < boundary;
    });
    const result = await activeStorage.journalTimeline(
      { from: startTime, to: startTime + 86_400, period: "24h" },
      until * 1000,
    );
    expect(result.buckets.slice(0, 3)).toMatchObject([
      { incident: "none", observations: "partial" },
      { incident: "none", observations: "full" },
      { incident: "none", observations: "unknown" },
    ]);
    expect(result.buckets[0]?.measuredSlots).toBe(
      result.buckets[0]?.expectedSlots,
    );
    expect(result.buckets[0]?.fullSlots).toBeLessThan(
      result.buckets[0]?.expectedSlots ?? 0,
    );
    expect(result.buckets[1]?.fullSlots).toBe(result.buckets[1]?.expectedSlots);
  });

  it("keeps a measured regional threshold critical even when the network verdict is partial", async () => {
    await start({ active: true, regionalCritical: 0.75 });
    ruPoints = ["ru1", "ru2"];
    ruPassed = 1;
    const until = startTime + 1800;
    const { activeCollector, activeStorage } = await runScheduledUntil(until);
    const [node] = buildNodeState({
      nodes: activeCollector.nodes,
      points: await activeStorage.latest(),
      now,
    });
    expect(node?.reachability).toBe("partial");
    expect(node?.metrics).toContainEqual(
      expect.objectContaining({
        metric: "reachability.endpoint.vpn.ru.tcp",
        value: 0.5,
        severity: "critical",
      }),
    );
    const graph = await activeStorage.journalTimeline(
      { from: startTime, to: startTime + 86_400, period: "24h" },
      until * 1000,
    );
    expect(graph.buckets[0]).toMatchObject({
      incident: "critical",
      observations: "full",
    });
  });

  it.each([
    {
      label: "missing target reports",
      targets: ["ru"],
      control: ["de"],
      points: [],
      networkSeverity: undefined,
      regionalCritical: undefined,
      incident: "none",
      observations: "partial",
    },
    {
      label: "observed failures without controls",
      targets: ["ru"],
      control: [],
      points: ["ru1", "ru2"],
      networkSeverity: "critical",
      regionalCritical: undefined,
      incident: "critical",
      observations: "full",
    },
    {
      label: "measured regional threshold with another target missing",
      targets: ["ru", "kz"],
      control: ["de"],
      points: ["ru1", "ru2"],
      networkSeverity: "warn",
      regionalCritical: 0.75,
      incident: "critical",
      observations: "partial",
    },
  ])(
    "separates the unknown verdict code from measured failures: $label",
    async ({
      targets,
      control,
      points,
      networkSeverity,
      regionalCritical,
      incident,
      observations,
    }) => {
      await start({
        active: true,
        verdictCritical: 3,
        regions: { targets, control },
        ...(regionalCritical === undefined ? {} : { regionalCritical }),
      });
      ruPoints = points;
      ruPassed = 0;
      const until = startTime + 1800;
      const { activeStorage } = await runScheduledUntil(until);
      expect(await activeStorage.latest()).toContainEqual(
        expect.objectContaining({
          metric: "reachability.endpoint.vpn.verdict",
          value: 4,
          meta: expect.objectContaining({ verdict: "unknown" }),
        }),
      );
      const network = incidents("network")[0];
      if (networkSeverity === undefined) expect(network).toBeUndefined();
      else {
        expect(
          JSON.parse(events(network)[0]?.evidence_json ?? "{}"),
        ).toMatchObject({
          severity: networkSeverity,
        });
      }
      const graph = await activeStorage.journalTimeline(
        { from: startTime, to: startTime + 86_400, period: "24h" },
        until * 1000,
      );
      expect(graph.buckets[0]).toMatchObject({ incident, observations });
    },
  );

  it("separates an unreadable port inventory and a failed SSH session from observed system problems", async () => {
    await start();
    disk = 96;
    listeners = "";
    await measure("system");
    listeners = null;
    await measure("system");
    systemFailure = true;
    await measure("system");
    expect(incidents("network")).toEqual([]);
    expect(incidents("system").map(({ state }) => state)).toEqual([
      "open",
      "open",
    ]);
    expect(incidents("measurement").map(({ state }) => state)).toEqual([
      "open",
      "open",
    ]);

    systemFailure = false;
    listeners = "443";
    await measure("system");
    expect(incidents("measurement").map(({ state }) => state)).toEqual([
      "recovered",
      "recovered",
    ]);
    const systemStates = incidents("system").map(({ subject_json, state }) => [
      JSON.parse(subject_json).check.kind,
      state,
    ]);
    expect(systemStates).toEqual([
      ["threshold", "open"],
      ["port_audit", "recovered"],
    ]);
  });

  it("does not commit metrics or a card if the event insert fails", async () => {
    await start();
    reader.exec(`
      CREATE TRIGGER fixture_reject_event BEFORE INSERT ON journal_events
      BEGIN SELECT RAISE(ABORT, 'fixture: cannot append event'); END
    `);
    ruPassed = 0;
    await measure("reachability");
    expect(incidents("network")).toEqual([]);
    expect(
      reader.prepare("SELECT COUNT(*) AS total FROM metrics").get()?.total,
    ).toBe(0);
    expect(
      reader.prepare("SELECT COUNT(*) AS total FROM metrics_latest").get()
        ?.total,
    ).toBe(0);
    reader.exec("DROP TRIGGER fixture_reject_event");
    await measure("reachability");
    expect(incidents("network")[0]?.state).toBe("open");
  });
});
