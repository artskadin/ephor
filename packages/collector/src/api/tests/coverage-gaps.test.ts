import { type CoverageGapListResponse, createLogger } from "@ephorate/core";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SqliteStorage } from "../../storage/sqlite-storage";
import { createApiServer } from "../server";
import { depsOf, NOW } from "./fixtures";

const PATH = "/api/coverage-gaps";
const TOKEN = "fixture-token";
const HEADERS = { authorization: `Bearer ${TOKEN}` };

describe("coverage gaps API with SQLite", () => {
  let storage: SqliteStorage;
  let server: FastifyInstance;
  let now: number;
  let ready: boolean;

  beforeEach(async () => {
    storage = new SqliteStorage(":memory:");
    await storage.migrate();
    now = NOW;
    ready = true;
    server = createApiServer({
      settings: { enabled: true, bind: "127.0.0.1", port: 31_556 },
      deps: depsOf([], { storage, now: () => now }),
      isReady: () => ready,
      token: TOKEN,
      logger: createLogger({ level: "silent" }),
      version: "fixture",
    });
  });

  afterEach(async () => {
    await server.close();
    await storage.close();
  });

  const get = (query = "") =>
    server.inject({ url: PATH + query, headers: HEADERS });
  const recordGap = (fromMs: number, toMs: number) =>
    storage.checkpointCoverage({
      kind: "running",
      atMs: toMs,
      gaps: [{ fromMs, toMs }],
    });

  it("applies authentication and the collector readiness gate before parsing the query", async () => {
    const url = `${PATH}?limit=bad`;
    ready = false;
    expect((await server.inject({ url })).statusCode).toBe(401);
    expect((await server.inject({ url, headers: HEADERS })).statusCode).toBe(
      503,
    );
  });

  it("returns an empty default window without saying monitoring was continuous", async () => {
    const response = await get();
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.json()).toEqual({
      gaps: [],
      from: NOW + 1 - 86_400,
      to: NOW + 1,
      nextBeforeId: null,
    });
  });

  it("includes a gap ending in the current second and returns its original milliseconds", async () => {
    const toMs = NOW * 1000 + 125;
    await recordGap(toMs - 2 * 86_400_000, toMs - 86_400_000);
    const fromMs = toMs - 125_600;
    await storage.checkpointCoverage({
      kind: "running",
      atMs: fromMs,
      gaps: [],
    });
    await storage.checkpointCoverage({
      kind: "startup",
      atMs: toMs,
      gapAfterMs: 35_000,
    });
    const response = await get();
    expect(response.statusCode).toBe(200);
    expect(response.json().gaps).toEqual([
      { id: 2, fromMs, toMs, reason: "restart" },
    ]);
  });

  it("includes a midnight-spanning gap on both days and excludes an exact touch", async () => {
    const midnight = Date.UTC(2027, 0, 16) / 1000;
    const boundaryMs = midnight * 1000;
    await recordGap(boundaryMs - 20_000, boundaryMs);
    await recordGap(boundaryMs - 10_000, boundaryMs + 1);
    await recordGap(boundaryMs, boundaryMs + 20_000);

    const previous = await get(`?from=${midnight - 86_400}&to=${midnight}`);
    const current = await get(`?from=${midnight}&to=${midnight + 86_400}`);
    expect(previous.statusCode).toBe(200);
    expect(current.statusCode).toBe(200);
    expect(
      previous.json<CoverageGapListResponse>().gaps.map(({ id }) => id),
    ).toEqual([2, 1]);
    expect(current.json<CoverageGapListResponse>().gaps).toEqual([
      {
        id: 3,
        fromMs: boundaryMs,
        toMs: boundaryMs + 20_000,
        reason: "tick_gap",
      },
      {
        id: 2,
        fromMs: boundaryMs - 10_000,
        toMs: boundaryMs + 1,
        reason: "tick_gap",
      },
    ]);
  });

  it("pages by event id when newer entries arrive or the clock moves", async () => {
    const atMs = NOW * 1000;
    await recordGap(atMs - 30_000, atMs - 20_000);
    await recordGap(atMs - 50_000, atMs - 40_000);
    await recordGap(atMs - 10_000, atMs);
    const first = (await get("?limit=2")).json<CoverageGapListResponse>();
    expect(first.gaps.map(({ id }) => id)).toEqual([3, 2]);
    expect(first.nextBeforeId).toBe(2);

    now += 2 * 86_400;
    await recordGap(atMs - 20_000, atMs - 10_000);
    const next = await get(
      `?from=${first.from}&to=${first.to}&limit=2&beforeId=${first.nextBeforeId}`,
    );
    expect(next.statusCode).toBe(200);
    expect(next.json()).toEqual({
      gaps: [expect.objectContaining({ id: 1 })],
      from: first.from,
      to: first.to,
      nextBeforeId: null,
    });
  });

  it.each([
    "?node=gateway",
    "?from=-1",
    "?to=1.5",
    "?from=100&to=100",
    "?from=101&to=100",
    `?from=${NOW + 1}`,
    "?to=0",
    "?to=9007199254741",
    "?beforeId=0",
    "?beforeId=9007199254740992",
    "?limit=0",
    "?limit=201",
    "?limit=1&limit=2",
  ])("rejects an invalid query: %s", async (query) => {
    const response = await get(query);
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: expect.any(String) });
  });
});
