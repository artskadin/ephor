import {
  createLogger,
  type IncidentAssessment,
  type IncidentListResponse,
  type IncidentObservation,
  type JournalPage,
} from "@ephorate/core";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SqliteStorage } from "../../storage/sqlite-storage";
import { createApiServer } from "../server";
import { depsOf, NOW } from "./fixtures";

const TOKEN = "fixture-token";
const HEADERS = { authorization: `Bearer ${TOKEN}` };

function threshold(
  nodeName: string,
  assessment: IncidentAssessment,
): IncidentObservation {
  return {
    subject: {
      nodeName,
      kind: "system",
      check: {
        kind: "threshold",
        metric: "system.disk_percent",
        threshold: { warn: 85, critical: 95, worseWhen: "above" },
      },
    },
    subjectKey: JSON.stringify([nodeName, "threshold", "system.disk_percent"]),
    ruleKey: JSON.stringify(["above", 85, 95]),
    assessment,
  };
}

const warn: IncidentAssessment = {
  state: "breached",
  severity: "warn",
  evidence: { kind: "threshold", value: 90 },
};
const critical: IncidentAssessment = {
  state: "breached",
  severity: "critical",
  evidence: { kind: "threshold", value: 96 },
};
const healthy: IncidentAssessment = {
  state: "healthy",
  evidence: { kind: "threshold", value: 80 },
};

describe("incident API with SQLite", () => {
  let storage: SqliteStorage;
  let server: FastifyInstance;
  let now: number;

  beforeEach(async () => {
    storage = new SqliteStorage(":memory:");
    await storage.migrate();
    now = NOW;
    const logger = createLogger({ level: "silent" });
    server = createApiServer({
      settings: { enabled: true, bind: "127.0.0.1", port: 31_556 },
      deps: depsOf([], { storage, now: () => now }),
      token: TOKEN,
      logger,
      version: "fixture",
    });
  });

  afterEach(async () => {
    await server.close();
    await storage.close();
  });

  const write = (
    nodeName: string,
    at: number,
    assessment: IncidentAssessment = warn,
  ) =>
    storage.write([], {
      observedAt: at,
      observations: [threshold(nodeName, assessment)],
    });

  const get = (url: string) => server.inject({ url, headers: HEADERS });
  const mark = (id: number, throughEventId: unknown) =>
    server.inject({
      method: "POST",
      url: `/api/incidents/${id}/read`,
      headers: HEADERS,
      payload: { throughEventId },
    });

  it("keeps standalone gaps out of incident history and read cursors", async () => {
    await write("gateway", NOW - 30);
    await storage.checkpointCoverage({
      kind: "running",
      atMs: NOW * 1000,
      gaps: [{ fromMs: (NOW - 10) * 1000, toMs: NOW * 1000 }],
    });

    const gaps = (await get("/api/coverage-gaps")).json();
    expect(gaps.gaps).toEqual([expect.objectContaining({ id: 2 })]);
    const list = (await get("/api/incidents")).json();
    expect(list.incidents).toEqual([
      expect.objectContaining({ id: 1, lastEventId: 1 }),
    ]);
    expect((await get("/api/incidents/1")).json().events).toEqual([
      expect.objectContaining({ id: 1, kind: "opened" }),
    ]);
    expect((await mark(1, 2)).statusCode).toBe(400);
    expect((await get("/api/incidents/unread?queue=1")).json()).toEqual({
      count: 1,
      ids: [1],
    });
  });

  it("orders the mixed journal by last update and keeps same-second pages stable when new facts arrive", async () => {
    const observed = NOW - 60;
    await write("prague", observed - 2);
    await write("oslo", observed - 1);
    await write("oslo", observed, critical);
    await storage.checkpointCoverage({
      kind: "running",
      atMs: observed * 1000 + 1,
      gaps: [{ fromMs: (observed - 10) * 1000, toMs: observed * 1000 + 1 }],
    });
    await write("prague", observed, critical);

    const first = await get(`/api/journal?to=${NOW}&limit=1`);
    expect(first.statusCode).toBe(200);
    expect(first.headers["cache-control"]).toBe("no-store");
    const page = first.json<JournalPage>();
    expect(page.entries).toMatchObject([
      { kind: "gap", updatedAtMs: observed * 1000 + 1, gap: { id: 4 } },
    ]);

    await write("prague", observed + 1, healthy);
    await write("oslo", observed + 2, healthy);
    await write("new", observed + 3);
    await storage.checkpointCoverage({
      kind: "running",
      atMs: (observed + 10) * 1000,
      gaps: [{ fromMs: (observed + 4) * 1000, toMs: (observed + 10) * 1000 }],
    });
    await write("backdated", observed - 4);
    await storage.checkpointCoverage({
      kind: "running",
      atMs: (observed + 10) * 1000,
      gaps: [{ fromMs: (observed - 9) * 1000, toMs: (observed - 3) * 1000 }],
    });
    now += 60;

    const second = (
      await get(`/api/journal?cursor=${page.nextCursor}&limit=1`)
    ).json<JournalPage>();
    expect(second).toMatchObject({
      from: page.from,
      to: NOW,
      entries: [
        {
          kind: "incident",
          updatedAtMs: observed * 1000,
          incident: { id: 1, state: "open", lastEvent: { id: 5 } },
        },
      ],
    });
    const third = (
      await get(`/api/journal?cursor=${second.nextCursor}&limit=1`)
    ).json<JournalPage>();
    expect(third).toMatchObject({
      from: page.from,
      to: NOW,
      nextCursor: null,
      entries: [
        {
          kind: "incident",
          incident: { id: 2, state: "open", lastEvent: { id: 3 } },
        },
      ],
    });
    const refreshed = (await get(`/api/journal?to=${NOW}`)).json<JournalPage>();
    expect(refreshed.entries).toMatchObject([
      { kind: "gap", gap: { id: 9 } },
      { kind: "incident", incident: { subject: { nodeName: "new" } } },
      { kind: "incident", incident: { id: 2, state: "recovered" } },
      { kind: "incident", incident: { id: 1, state: "recovered" } },
      { kind: "gap", gap: { id: 4 } },
      { kind: "gap", gap: { id: 11 } },
      { kind: "incident", incident: { subject: { nodeName: "backdated" } } },
    ]);
  });

  it("projects overlapping episodes and gap ends inside a half-open historical window", async () => {
    const from = NOW - 80;
    const to = NOW - 40;
    await write("ends-before", from - 10);
    await write("ends-before", from - 1, healthy);
    await write("recovers-at-from", from - 10);
    await write("recovers-at-from", from, healthy);
    await write("quiet-open", from - 20);
    await write("measured-again", from - 10);
    await write("measured-again", to - 10, {
      state: "not_measured",
      evidence: { kind: "measurement", reason: "timeout" },
    });
    await write("measured-again", to - 10, critical);
    await write("measured-again", to, healthy);
    await write("starts-at-to", to);
    await storage.checkpointCoverage({
      kind: "running",
      atMs: (to + 2) * 1000,
      gaps: [
        { fromMs: (from - 10) * 1000, toMs: from * 1000 },
        { fromMs: (to - 2) * 1000, toMs: to * 1000 },
        { fromMs: to * 1000, toMs: (to + 2) * 1000 },
      ],
    });
    expect((await mark(4, 9)).statusCode).toBe(200);

    const page = (
      await get(`/api/journal?from=${from}&to=${to}`)
    ).json<JournalPage>();
    expect(page).toMatchObject({ from, to, nextCursor: null });
    expect(page.entries).toMatchObject([
      {
        kind: "incident",
        incident: {
          subject: { nodeName: "measured-again" },
          state: "open",
          endedAt: null,
          endReason: null,
          lastEvent: {
            id: 8,
            kind: "measurement_resumed",
            assessment: critical,
          },
          readThroughEventId: 8,
          unread: false,
        },
      },
      { kind: "gap", updatedAtMs: from * 1000, gap: { toMs: from * 1000 } },
      {
        kind: "incident",
        incident: {
          subject: { nodeName: "recovers-at-from" },
          state: "recovered",
          endedAt: from,
          endReason: "recovery_observed",
        },
      },
      {
        kind: "incident",
        updatedAtMs: (from - 20) * 1000,
        incident: { subject: { nodeName: "quiet-open" }, state: "open" },
      },
    ]);
    const old = (
      await get(`/api/incidents?from=${from}&to=${to}&node=measured-again`)
    ).json<IncidentListResponse>();
    expect(old.incidents[0]).toMatchObject({
      state: "recovered",
      lastEventId: 9,
    });
  });

  it("carries the historical node filter through mixed pages without filtering collector gaps", async () => {
    await write("old-Oslo", NOW - 3);
    await storage.checkpointCoverage({
      kind: "running",
      atMs: (NOW - 2) * 1000,
      gaps: [{ fromMs: (NOW - 10) * 1000, toMs: (NOW - 2) * 1000 }],
    });
    await write("helsinki", NOW - 1);
    // Incident 2 and gap event 2 are distinct rows in the unfiltered feed.
    const all = (await get("/api/journal")).json<JournalPage>();
    expect(all.entries).toMatchObject([
      { kind: "incident", incident: { id: 2 } },
      { kind: "gap", gap: { id: 2 } },
      { kind: "incident", incident: { id: 1 } },
    ]);

    const page = (
      await get("/api/journal?nodeContains=SLO&limit=1")
    ).json<JournalPage>();
    expect(page.entries).toMatchObject([{ kind: "gap", gap: { id: 2 } }]);
    const older = (
      await get(`/api/journal?cursor=${page.nextCursor}`)
    ).json<JournalPage>();
    expect(older.entries).toMatchObject([
      { kind: "incident", incident: { subject: { nodeName: "old-Oslo" } } },
    ]);
    expect(older.nextCursor).toBeNull();
    const gaps = (
      await get("/api/journal?kind=gap&nodeContains=missing")
    ).json<JournalPage>();
    expect(gaps.entries).toMatchObject([{ kind: "gap", gap: { id: 2 } }]);
    const incidents = (
      await get("/api/journal?kind=incident&nodeContains=missing")
    ).json<JournalPage>();
    expect(incidents.entries).toEqual([]);
    expect((await get("/api/incidents/unread?queue=1")).json()).toEqual({
      count: 2,
      ids: [2, 1],
    });
  });

  it.each([
    "cursor=bad",
    "cursor=eyJmcm9tIjo0Mn0",
    "cursor=bad&from=1",
    "from=8&to=8",
    "kind=other",
  ])("rejects an invalid journal query: %s", async (query) => {
    expect((await get(`/api/journal?${query}`)).statusCode).toBe(400);
  });

  it.each([
    { method: "GET", url: "/api/incidents?from=bad" },
    { method: "GET", url: "/api/journal?cursor=bad" },
    { method: "GET", url: "/api/incidents/bad" },
    { method: "GET", url: "/api/incidents/unread" },
    { method: "POST", url: "/api/incidents/1/read" },
  ] as const)(
    "requires authentication before validation for $method $url",
    async ({ method, url }) => {
      const response = await server.inject({ method, url });
      expect(response.statusCode).toBe(401);
    },
  );

  it("uses a day by default, including incidents opened during the current second", async () => {
    await write("gateway", NOW);
    const response = await get("/api/incidents");
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.json()).toMatchObject({
      from: NOW + 1 - 86_400,
      to: NOW + 1,
      nextBeforeId: null,
      incidents: [
        {
          subject: {
            nodeName: "gateway",
            kind: "system",
            check: { metric: "system.disk_percent" },
          },
          firstObservedAt: NOW,
          lastEventId: 1,
          state: "open",
          endedAt: null,
          endReason: null,
          readThroughEventId: null,
          unread: true,
          lastEvent: {
            id: 1,
            kind: "opened",
            observedAt: NOW,
            assessment: warn,
          },
        },
      ],
    });
    expect(response.json().incidents[0]).not.toHaveProperty("events");
    expect(response.json().incidents[0]).not.toHaveProperty("subject_key");
  });

  it("finds episodes overlapping the window, including nodes no longer configured", async () => {
    const from = NOW - 100;
    const to = NOW - 50;
    await write("ends-before", from - 40);
    await write("ends-before", from - 1, healthy);
    await write("retired", from - 20);
    await write("retired", from, healthy);
    await write("still-open", from - 10);
    await write("starts-inside", to - 1);
    await write("starts-at-end", to);

    const response = await get(`/api/incidents?from=${from}&to=${to}`);
    expect(response.statusCode).toBe(200);
    expect(
      response
        .json()
        .incidents.map(
          (incident: { subject: { nodeName: string } }) =>
            incident.subject.nodeName,
        ),
    ).toEqual(["starts-inside", "still-open", "retired"]);
    const filtered = await get(
      `/api/incidents?from=${from}&to=${to}&node=retired`,
    );
    expect(filtered.statusCode).toBe(200);
    expect(filtered.json().incidents).toHaveLength(1);
    expect(filtered.json().incidents[0]).toMatchObject({
      state: "recovered",
      endedAt: from,
      subject: { nodeName: "retired" },
    });
    const missing = await get("/api/incidents?node=missing");
    expect(missing.statusCode).toBe(200);
    expect(missing.json()).toMatchObject({ incidents: [], nextBeforeId: null });
  });

  it("searches recorded node names by literal substring before paginating", async () => {
    const from = NOW - 100;
    const to = NOW + 1;
    await write("old-oslo", from - 20);
    await write("old-oslo", from - 1, healthy);
    await write("Oslo", NOW - 4);
    await write("north-oslo_1", NOW - 3);
    await write("north-osloX1", NOW - 2);
    await write("prague", NOW - 1);
    const path = `/api/incidents?from=${from}&to=${to}`;
    const names = (page: IncidentListResponse) =>
      page.incidents.map(({ subject }) => subject.nodeName);

    const response = await get(`${path}&nodeContains=OSL&limit=1`);
    expect(response.statusCode).toBe(200);
    const first = response.json<IncidentListResponse>();
    expect(names(first)).toEqual(["north-osloX1"]);
    expect(first.nextBeforeId).not.toBeNull();
    const rest = await get(
      `${path}&nodeContains=osl&beforeId=${first.nextBeforeId}`,
    );
    expect(names(rest.json<IncidentListResponse>())).toEqual([
      "north-oslo_1",
      "Oslo",
    ]);

    const literal = await get(`${path}&nodeContains=_1`);
    expect(names(literal.json<IncidentListResponse>())).toEqual([
      "north-oslo_1",
    ]);
    const exact = await get(`${path}&node=osl`);
    expect(exact.json<IncidentListResponse>().incidents).toEqual([]);
  });

  it.each(["nodeContains=", "nodeContains=%25", "node=Oslo&nodeContains=osl"])(
    "rejects an invalid or ambiguous node search: %s",
    async (query) => {
      expect((await get(`/api/incidents?${query}`)).statusCode).toBe(400);
    },
  );

  it("paginates by immutable opening id despite new incidents and updates", async () => {
    await write("first", NOW - 3);
    await write("second", NOW - 2);
    await write("third", NOW - 1);
    const first = (await get("/api/incidents?limit=2")).json();
    expect(first.incidents.map(({ id }: { id: number }) => id)).toEqual([3, 2]);
    expect(first.nextBeforeId).toBe(2);

    await write("first", NOW, critical);
    await write("new", NOW);
    now += 5;
    const second = (
      await get(
        `/api/incidents?limit=2&beforeId=${first.nextBeforeId}&from=${first.from}&to=${first.to}`,
      )
    ).json();
    expect(
      second.incidents.map(
        ({ id, lastEvent }: { id: number; lastEvent: { kind: string } }) => [
          id,
          lastEvent.kind,
        ],
      ),
    ).toEqual([[1, "changed"]]);
    expect(second.nextBeforeId).toBeNull();
  });

  it("counts unread cards across all history and returns a queue of only their IDs on demand", async () => {
    await write("retired", NOW - 3 * 86_400);
    await write("retired", NOW - 2 * 86_400, healthy);
    for (let id = 2; id <= 13; id++) {
      await write(`node-${id}`, NOW);
      if (id >= 4) expect((await mark(id, id + 1)).statusCode).toBe(200);
    }
    await write("node-3", NOW, critical);

    const count = await get("/api/incidents/unread");
    expect(count.statusCode).toBe(200);
    expect(count.headers["cache-control"]).toBe("no-store");
    expect(count.json()).toEqual({ count: 3 });
    const queue = await get("/api/incidents/unread?queue=1");
    expect(queue.json()).toEqual({ count: 3, ids: [3, 2, 1] });
    expect((await get("/api/incidents/unread?queue=true")).statusCode).toBe(
      400,
    );

    // Reading only the opening event still leaves the changed event unread.
    expect((await mark(3, 4)).json()).toEqual({
      readThroughEventId: 4,
      unread: true,
    });
    expect((await get("/api/incidents/unread")).json()).toEqual({ count: 3 });
    expect((await mark(3, 15)).json()).toEqual({
      readThroughEventId: 15,
      unread: false,
    });
    expect((await get("/api/incidents/unread?queue=1")).json()).toEqual({
      count: 2,
      ids: [2, 1],
    });
  });

  it("reads one episode's events by id, without marking anything read", async () => {
    await write("gateway", NOW, warn);
    await write("other", NOW, warn);
    await write("gateway", NOW, critical);
    await write("gateway", NOW, healthy);
    const firstResponse = await get("/api/incidents/1?limit=2");
    expect(firstResponse.statusCode).toBe(200);
    expect(firstResponse.headers["cache-control"]).toBe("no-store");
    const first = firstResponse.json();
    expect(first).toMatchObject({
      incident: {
        id: 1,
        lastEventId: 4,
        state: "recovered",
        lastEventAt: NOW,
        unread: true,
        readThroughEventId: null,
      },
      events: [
        { id: 1, kind: "opened" },
        { id: 3, kind: "changed" },
      ],
      nextAfterEventId: 3,
    });
    const second = (
      await get(
        `/api/incidents/1?afterEventId=${first.nextAfterEventId}&limit=2`,
      )
    ).json();
    expect(second).toMatchObject({
      incident: { unread: true, readThroughEventId: null },
      events: [
        { id: 4, kind: "recovered", observedAt: NOW, assessment: healthy },
      ],
      nextAfterEventId: null,
    });
    expect(
      (await get("/api/incidents/1?afterEventId=4")).json().events,
    ).toEqual([]);
    expect((await get("/api/incidents/999")).statusCode).toBe(404);
  });

  it("returns configuration stops as a reason, not a measured recovery", async () => {
    await write("gateway", NOW - 10);
    await storage.reconcileIncidents([], NOW);
    const response = await get("/api/incidents/1");
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      incident: {
        state: "observation_stopped",
        endReason: "not_monitored",
        endedAt: NOW,
      },
      events: [
        { kind: "opened" },
        { kind: "observation_stopped", reason: "not_monitored" },
      ],
    });
  });

  it("keeps unseen events unread and does not rewind the cursor", async () => {
    await write("gateway", NOW - 1);
    const shown = (await get("/api/incidents/1")).json().events[0].id;
    await write("other", NOW, warn);
    await write("gateway", NOW, critical);

    const previous = await mark(1, shown);
    expect(previous.statusCode).toBe(200);
    expect(previous.json()).toEqual({
      readThroughEventId: shown,
      unread: true,
    });
    const list = (await get("/api/incidents?node=gateway")).json();
    expect(list.incidents[0]).toMatchObject({
      readThroughEventId: shown,
      unread: true,
    });
    const latest = (await get(`/api/incidents/1?afterEventId=${shown}`)).json()
      .events[0].id;
    expect((await mark(1, latest)).json()).toEqual({
      readThroughEventId: latest,
      unread: false,
    });
    expect((await mark(1, latest)).json()).toEqual({
      readThroughEventId: latest,
      unread: false,
    });
    expect((await mark(1, shown)).json()).toEqual({
      readThroughEventId: latest,
      unread: false,
    });
  });

  it("rejects another incident's event and an unknown event without changing the cursor", async () => {
    await write("gateway", NOW);
    await write("other", NOW);
    expect((await mark(1, 2)).statusCode).toBe(400);
    expect((await mark(1, 999)).statusCode).toBe(400);
    expect((await mark(999, 1)).statusCode).toBe(404);
    expect((await get("/api/incidents/1")).json().incident).toMatchObject({
      readThroughEventId: null,
      unread: true,
    });
  });

  it.each([
    "/api/incidents?from=",
    "/api/incidents?from=2&to=2",
    "/api/incidents?from=3&to=2",
    `/api/incidents?from=${NOW + 1}`,
    "/api/incidents?to=0",
    "/api/incidents?limit=201",
    "/api/incidents?limit=2&limit=4",
    "/api/incidents?beforeId=0",
    "/api/incidents?offset=1",
    "/api/incidents/9007199254740992",
    "/api/incidents/-1",
    "/api/incidents/1e3",
    "/api/incidents/1?afterEventId=0",
    "/api/incidents/1?limit=0",
  ])("rejects malformed input: %s", async (path) => {
    const response = await get(path);
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: expect.any(String) });
  });

  it.each(["1", 0, 1.5, 9_007_199_254_740_992, null])(
    "requires a positive, safe integer in the JSON read body (%s)",
    async (value) => {
      await write("gateway", NOW);
      expect((await mark(1, value)).statusCode).toBe(400);
      expect((await get("/api/incidents/1")).json().incident.unread).toBe(true);
    },
  );
});
