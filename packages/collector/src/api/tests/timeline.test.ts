import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  createLogger,
  type IncidentDetailResponse,
  type IncidentObservation,
  type JournalTimeline,
  type TimelineSample,
  type TimelineSchedule,
} from "@ephorate/core";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyMigrations, MIGRATIONS } from "../../storage/migrations";
import { SqliteStorage } from "../../storage/sqlite-storage";
import { createApiServer } from "../server";
import { depsOf, NOW } from "./fixtures";

const TOKEN = "timeline-fixture";
const HALF_HOUR = 1800;
const FROM = NOW - 86_400;
const FROM_MS = FROM * 1000;

function diskBreach(nodeName: string): IncidentObservation {
  return {
    subject: {
      kind: "system",
      nodeName,
      check: {
        kind: "threshold",
        metric: "system.disk_percent",
        threshold: { warn: 85, critical: 95, worseWhen: "above" },
      },
    },
    subjectKey: `${nodeName}/disk`,
    ruleKey: "disk:85:95",
    assessment: {
      state: "breached",
      severity: "critical",
      evidence: { kind: "threshold", value: 97 },
    },
  };
}

function scheduled(
  nodeName: string,
  firstDueAtMs = FROM_MS + 1000,
): TimelineSchedule {
  const { assessment: _assessment, ...monitor } = diskBreach(nodeName);
  return {
    nodeName,
    probeName: "system",
    intervalMs: HALF_HOUR * 1000,
    firstDueAtMs,
    checks: [monitor],
    controls: [],
  };
}

describe("journal timeline API with SQLite", () => {
  let storage: SqliteStorage;
  let server: FastifyInstance;
  let now: number;

  function serverFor(database: SqliteStorage): FastifyInstance {
    return createApiServer({
      deps: depsOf([], { storage: database, now: () => now }),
      settings: { enabled: true, bind: "127.0.0.1", port: 31_556 },
      logger: createLogger({ level: "silent" }),
      token: TOKEN,
      version: "fixture",
    });
  }

  beforeEach(async () => {
    storage = new SqliteStorage(":memory:");
    await storage.migrate();
    now = NOW;
    server = serverFor(storage);
  });
  afterEach(async () => {
    await server.close();
    await storage.close();
  });

  const get = (params: string, api = server) =>
    api.inject({
      url: `/api/journal/timeline?${params}`,
      headers: { authorization: `Bearer ${TOKEN}` },
    });

  async function timeline(extra = "", api = server): Promise<JournalTimeline> {
    const response = await get(
      `period=24h&from=${FROM}&to=${NOW}${extra}`,
      api,
    );
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    return response.json<JournalTimeline>();
  }

  function write(
    sample: TimelineSample,
    observations: IncidentObservation[] = [],
  ) {
    return storage.write([], {
      observedAt: Math.floor(sample.completedAtMs / 1000),
      observations,
      timeline: sample,
    });
  }

  it("keeps a measurement one second before a tick in the preceding bucket", async () => {
    const tick = FROM + 1 + 20 * HALF_HOUR;
    await storage.write([], {
      observedAt: tick - 1,
      observations: [
        {
          ...diskBreach("oslo"),
          assessment: {
            state: "breached",
            severity: "warn",
            evidence: { kind: "threshold", value: 90 },
          },
        },
      ],
    });
    const response = await get(`period=24h&from=${FROM + 1}&to=${NOW + 1}`);
    expect(response.statusCode).toBe(200);
    expect(
      response.json<JournalTimeline>().buckets.slice(19, 21),
    ).toMatchObject([
      { from: tick - HALF_HOUR, to: tick, incident: "warn" },
      { from: tick, incident: "none" },
    ]);
  });

  it.each([
    ["24h", 86_400, 48, 1800],
    ["7d", 604_800, 56, 10_800],
    ["30d", 2_592_000, 60, 43_200],
  ])(
    "returns the promised cells for an empty %s window without implying health",
    async (period, span, count, width) => {
      const from = NOW - span;
      const response = await get(`period=${period}&from=${from}&to=${NOW}`);
      expect(response.statusCode).toBe(200);
      const result = response.json<JournalTimeline>();
      expect(result).toMatchObject({ from, to: NOW });
      expect(result.buckets).toHaveLength(count);
      expect(result.buckets[0]).toMatchObject({ from, to: from + width });
      expect(result.buckets.at(-1)).toMatchObject({
        from: NOW - width,
        to: NOW,
      });
      expect(
        result.buckets.every(
          ({ incident, observations }) =>
            incident === "none" && observations === "unknown",
        ),
      ).toBe(true);
    },
  );

  it("uses the historical denominator, preserving a short measured failure and a collector gap together", async () => {
    const names = ["prague", "oslo", "vienna", "paris", "rome"];
    const epochId = await storage.startTimeline(
      FROM_MS,
      names.map((name) => scheduled(name)),
    );
    const due = FROM_MS + 1000;
    for (const nodeName of names.slice(0, 4)) {
      await write({
        epochId,
        nodeName,
        probeName: "system",
        dueAtMs: due,
        completedAtMs: due + 2000,
        coverage: "full",
        severity: nodeName === "prague" ? "critical" : "none",
      });
    }
    // A repeat in the same slot cannot supply Rome's missing observation.
    await write({
      epochId,
      nodeName: "prague",
      probeName: "system",
      dueAtMs: due,
      completedAtMs: due + 10_000,
      coverage: "full",
      severity: "none",
    });
    for (const nodeName of names) {
      await write({
        epochId,
        nodeName,
        probeName: "system",
        dueAtMs: due + HALF_HOUR * 1000,
        completedAtMs: due + HALF_HOUR * 1000 + 500,
        coverage: "full",
        severity: "none",
      });
    }
    const gap = { fromMs: FROM_MS + 10_000, toMs: FROM_MS + 310_000 };
    await storage.checkpointCoverage({
      kind: "running",
      atMs: gap.toMs,
      gaps: [gap],
    });

    const series = await timeline();
    expect(series.buckets.slice(0, 3)).toMatchObject([
      {
        incident: "critical",
        observations: "partial",
        collectorGap: true,
        expectedSlots: 5,
        measuredSlots: 4,
        fullSlots: 4,
      },
      {
        incident: "none",
        observations: "full",
        collectorGap: false,
        expectedSlots: 5,
        measuredSlots: 5,
        fullSlots: 5,
      },
      {
        incident: "none",
        observations: "gap",
        collectorGap: false,
        expectedSlots: 5,
        measuredSlots: 0,
        fullSlots: 0,
      },
    ]);
    const rome = await timeline("&nodeContains=ROM");
    expect(rome.buckets.slice(0, 2)).toMatchObject([
      {
        observations: "gap",
        collectorGap: true,
        expectedSlots: 1,
        measuredSlots: 0,
        incident: "none",
      },
      { observations: "full", expectedSlots: 1, measuredSlots: 1 },
    ]);
  });

  it("does not treat partial results or a later retry as full coverage at an earlier cutoff", async () => {
    const epochId = await storage.startTimeline(FROM_MS, [scheduled("prague")]);
    const due = FROM_MS + 1000;
    const sample = {
      epochId,
      nodeName: "prague",
      probeName: "system",
      dueAtMs: due,
    } as const;
    await write({
      ...sample,
      completedAtMs: due + 1000,
      coverage: "partial",
      severity: "warn",
    });
    await write({
      ...sample,
      completedAtMs: due + 3000,
      coverage: "full",
      severity: "none",
    });
    now = FROM + 2;
    expect((await timeline()).buckets[0]).toMatchObject({
      expectedSlots: 1,
      measuredSlots: 1,
      fullSlots: 0,
      incident: "warn",
      observations: "partial",
    });
    now = NOW;
    expect((await timeline()).buckets[0]).toMatchObject({
      expectedSlots: 1,
      measuredSlots: 1,
      fullSlots: 1,
      incident: "warn",
      observations: "full",
    });
  });

  it("keeps historical facts after pruning and distinguishes an explicitly unmonitored scope", async () => {
    const switchTime = FROM + 2 * HALF_HOUR;
    const epochId = await storage.startTimeline((FROM + HALF_HOUR) * 1000, [
      scheduled("retired-oslo", (FROM + HALF_HOUR + 1) * 1000),
    ]);
    const observed = (FROM + HALF_HOUR + 10) * 1000;
    await write(
      {
        epochId,
        nodeName: "retired-oslo",
        probeName: "system",
        dueAtMs: (FROM + HALF_HOUR + 1) * 1000,
        completedAtMs: observed,
        coverage: "full",
        severity: "critical",
      },
      [diskBreach("retired-oslo")],
    );
    await storage.stopTimeline(epochId, switchTime * 1000);
    await storage.startTimeline(switchTime * 1000, [
      scheduled("new-oslo", (switchTime + 1) * 1000),
    ]);
    await storage.prune(switchTime);

    const result = await timeline("&nodeContains=retired");
    expect(result.buckets.slice(0, 3)).toMatchObject([
      { incident: "none", observations: "unknown", expectedSlots: 0 },
      {
        incident: "critical",
        observations: "partial",
        expectedSlots: 1,
        measuredSlots: 0,
      },
      { incident: "none", observations: "not_monitored", expectedSlots: 0 },
    ]);
    const fresh = await timeline("&nodeContains=new");
    expect(fresh.buckets[1]?.incident).toBe("none");
  });

  it("keeps a legacy measurement failure off the incident track", async () => {
    await storage.write([], {
      observedAt: FROM + 60,
      observations: [
        {
          subject: {
            kind: "measurement",
            nodeName: "prague",
            check: { kind: "probe", probe: "reachability" },
          },
          subjectKey: "prague/reachability",
          ruleKey: "measurement",
          assessment: {
            state: "breached",
            severity: "warn",
            evidence: { kind: "measurement", reason: "timeout" },
          },
        },
      ],
    });
    expect((await timeline()).buckets[0]).toMatchObject({
      incident: "none",
      observations: "unknown",
    });
  });

  it("keeps a completed slot beyond the last durable tick without filling the restart gap", async () => {
    const due = FROM_MS + 60_000;
    const epochId = await storage.startTimeline(FROM_MS, [
      scheduled("prague", due),
    ]);
    await storage.checkpointCoverage({
      kind: "running",
      atMs: FROM_MS + 1000,
      gaps: [],
    });
    await write({
      epochId,
      nodeName: "prague",
      probeName: "system",
      dueAtMs: due,
      completedAtMs: due,
      coverage: "full",
      severity: "none",
    });

    const restarted = FROM_MS + 2_400_000;
    await storage.startTimeline(restarted, []);
    await storage.checkpointCoverage({
      kind: "startup",
      atMs: restarted,
      gapAfterMs: 35_000,
    });

    const result = await timeline("&nodeContains=prague");
    expect(result.buckets.slice(0, 3)).toMatchObject([
      {
        incident: "none",
        observations: "partial",
        collectorGap: true,
        expectedSlots: 1,
        measuredSlots: 1,
        fullSlots: 1,
      },
      {
        observations: "gap",
        collectorGap: true,
        expectedSlots: 0,
        measuredSlots: 0,
      },
      { observations: "not_monitored", expectedSlots: 0 },
    ]);
  });

  it("keeps measured recovery from version 6 after migration and pruning, but does not count a monitoring stop", async () => {
    const directory = mkdtempSync(join(tmpdir(), "ephor-timeline-legacy-"));
    const path = join(directory, "fixture.db");
    const sqlite = new DatabaseSync(path);
    try {
      applyMigrations(
        sqlite,
        MIGRATIONS.filter(({ version }) => version <= 6),
      );
    } finally {
      sqlite.close();
    }

    const legacy = new SqliteStorage(path);
    const api = serverFor(legacy);
    try {
      const breach = diskBreach("prague");
      const recoveryAt = FROM + HALF_HOUR + 90;
      const recovered: IncidentObservation = {
        ...breach,
        assessment: {
          state: "healthy",
          evidence: { kind: "threshold", value: 40 },
        },
      };
      await legacy.write(
        [
          {
            ts: FROM + 90,
            node: "prague",
            metric: "system.disk_percent",
            value: 97,
          },
        ],
        {
          observedAt: FROM + 90,
          observations: [breach, diskBreach("retired")],
        },
      );
      await legacy.write(
        [
          {
            ts: recoveryAt,
            node: "prague",
            metric: "system.disk_percent",
            value: 40,
          },
        ],
        { observedAt: recoveryAt, observations: [recovered] },
      );
      await legacy.reconcileIncidents([], FROM + 2 * HALF_HOUR + 90);
      for (const bucket of [0, 1, 2]) {
        const start = FROM_MS + bucket * HALF_HOUR * 1000;
        const gap = { fromMs: start + 180_000, toMs: start + 300_000 };
        await legacy.checkpointCoverage({
          kind: "running",
          atMs: gap.toMs,
          gaps: [gap],
        });
      }

      await legacy.migrate();
      await legacy.prune(FROM + 3 * HALF_HOUR);
      expect(await legacy.query({ node: "prague" })).toEqual([]);
      const detail = await api.inject({
        url: "/api/incidents/1",
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      expect(detail.statusCode).toBe(200);
      expect(detail.json<IncidentDetailResponse>().events.at(-1)).toMatchObject(
        {
          kind: "recovered",
          assessment: recovered.assessment,
        },
      );

      const noSlots = {
        collectorGap: true,
        expectedSlots: 0,
        measuredSlots: 0,
        fullSlots: 0,
      };
      expect((await timeline("", api)).buckets.slice(0, 3)).toMatchObject([
        { ...noSlots, incident: "critical", observations: "partial" },
        { ...noSlots, incident: "none", observations: "partial" },
        { ...noSlots, incident: "none", observations: "gap" },
      ]);
    } finally {
      await api.close();
      await legacy.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("does not paint the unmonitored portion of a bucket as full", async () => {
    const due = FROM_MS + 1000;
    const epochId = await storage.startTimeline(FROM_MS, [
      scheduled("retired-oslo", due),
    ]);
    await write({
      epochId,
      nodeName: "retired-oslo",
      probeName: "system",
      dueAtMs: due,
      completedAtMs: due + 1000,
      coverage: "full",
      severity: "none",
    });
    const changedAt = FROM_MS + 60_000;
    await storage.stopTimeline(epochId, changedAt);
    await storage.startTimeline(changedAt, [
      scheduled("new-oslo", changedAt + 1000),
    ]);

    expect(
      (await timeline("&nodeContains=retired")).buckets.slice(0, 2),
    ).toMatchObject([
      {
        observations: "partial",
        expectedSlots: 1,
        measuredSlots: 1,
        fullSlots: 1,
      },
      { observations: "not_monitored", expectedSlots: 0, measuredSlots: 0 },
    ]);
  });

  it.each([0, 60])(
    "shows a recorded gap whose end is %i seconds beyond the right edge",
    async (offset) => {
      const due = (NOW - 120) * 1000;
      const epochId = await storage.startTimeline(FROM_MS, [
        scheduled("prague", due),
      ]);
      await write({
        epochId,
        nodeName: "prague",
        probeName: "system",
        dueAtMs: due,
        completedAtMs: due + 1000,
        coverage: "full",
        severity: "none",
      });
      const toMs = (NOW + offset) * 1000;
      await storage.checkpointCoverage({
        kind: "running",
        atMs: toMs,
        gaps: [{ fromMs: (NOW - 60) * 1000, toMs }],
      });
      now = NOW + 120;
      expect((await timeline()).buckets.at(-1)).toMatchObject({
        observations: "partial",
        collectorGap: true,
        expectedSlots: 1,
        fullSlots: 1,
      });
    },
  );

  it("rejects an invalid or oversized window and requires a bearer token", async () => {
    expect(
      (await get(`period=24h&from=${FROM - 1}&to=${NOW}`)).statusCode,
    ).toBe(400);
    expect(
      (await get(`period=24h&from=${FROM}&to=${NOW}&limit=2`)).statusCode,
    ).toBe(400);
    expect((await get(`period=24h&from=${NOW}&to=${NOW}`)).statusCode).toBe(
      400,
    );
    expect(
      (await server.inject({ url: "/api/journal/timeline" })).statusCode,
    ).toBe(401);
  });
});
