import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createLogger } from "@ephorate/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeClock } from "../../scheduling/clock";
import { WakeWatch } from "../../scheduling/wake-watch";
import { SqliteStorage } from "../../storage/sqlite-storage";
import { CoverageJournal } from "../coverage-journal";

const START_MS = 1_800_000_000_000;
const HOUR_MS = 3_600_000;

describe("collector coverage journal", () => {
  let directory: string;
  let reader: DatabaseSync;
  let storage: SqliteStorage;
  let messages: string[];
  let journal: CoverageJournal;
  let watch: WakeWatch;
  let clock: FakeClock;

  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), "ephor-coverage-"));
    const path = join(directory, "fixture.sqlite");
    storage = new SqliteStorage(path);
    await storage.migrate();
    reader = new DatabaseSync(path);
    messages = [];
    const logger = createLogger({
      level: "error",
      write: (message) => messages.push(message),
    });
    journal = new CoverageJournal(storage, logger);
    clock = new FakeClock(START_MS);
    watch = new WakeWatch({
      clock,
      onTick: (atMs, gapFromMs) => journal.tick(atMs, gapFromMs),
    });
    await journal.start(clock.now());
  });

  afterEach(async () => {
    await storage.close();
    reader.close();
    rmSync(directory, { recursive: true, force: true });
  });

  const savedAt = () =>
    reader.prepare("SELECT last_tick_ms AS at FROM collector_coverage").get()
      ?.at;

  const gaps = () =>
    reader
      .prepare(`
      SELECT incident_id AS incident, observed_at AS observedAt,
             json_extract(evidence_json, '$.fromMs') AS fromMs,
             json_extract(evidence_json, '$.toMs') AS toMs,
             json_extract(evidence_json, '$.reason') AS reason
      FROM journal_events WHERE event_kind = 'coverage_gap' ORDER BY id
    `)
      .all();

  async function tickAfter(ms: number) {
    clock.advance(ms);
    watch.tick();
    await new Promise<void>((resolve) => setImmediate(resolve));
  }

  it("checkpoints normal ticks periodically, with no gap on first startup or a quick restart", async () => {
    expect(savedAt()).toBe(START_MS);
    expect(gaps()).toEqual([]);
    for (let ticks = 0; ticks < 29; ticks++) await tickAfter(1000);
    expect(savedAt()).toBe(START_MS);
    await tickAfter(1000);
    expect(savedAt()).toBe(clock.now());
    await tickAfter(1000);
    await journal.stop();
    expect(savedAt()).toBe(clock.now());

    clock.advance(6000);
    const restarted = new CoverageJournal(
      storage,
      createLogger({ level: "silent" }),
    );
    await restarted.start(clock.now());
    expect(savedAt()).toBe(clock.now());
    expect(gaps()).toEqual([]);
  });

  it("records the last live tick, not the older checkpoint, once after a sleep", async () => {
    await tickAfter(1000);
    const lastTick = clock.now();
    expect(savedAt()).toBe(START_MS);
    await tickAfter(HOUR_MS);
    const wake = clock.now();
    expect(gaps()).toEqual([
      {
        incident: null,
        observedAt: Math.floor(wake / 1000),
        fromMs: lastTick,
        toMs: wake,
        reason: "tick_gap",
      },
    ]);
    expect(savedAt()).toBe(wake);
    await tickAfter(1000);
    await journal.stop();
    const restarted = new CoverageJournal(
      storage,
      createLogger({ level: "silent" }),
    );
    await restarted.start(clock.now());
    expect(gaps()).toHaveLength(1);
  });

  it("does not invent a gap on a backward clock adjustment", async () => {
    await tickAfter(-HOUR_MS);
    expect(savedAt()).toBe(clock.now());
    expect(gaps()).toEqual([]);
    await tickAfter(1000);
    expect(gaps()).toEqual([]);
  });

  it("rolls back a gap if its checkpoint fails and retries it without shifting the window", async () => {
    reader.exec(`
      CREATE TRIGGER reject_checkpoint BEFORE INSERT ON collector_coverage
      BEGIN
        SELECT RAISE(ABORT, 'fixture checkpoint error');
      END;
    `);
    await tickAfter(1000);
    const previous = clock.now();
    await tickAfter(HOUR_MS);
    const wake = clock.now();
    expect(savedAt()).toBe(START_MS);
    expect(gaps()).toEqual([]);
    expect(messages.join("")).toContain(
      "collector coverage checkpoint not saved",
    );

    reader.exec("DROP TRIGGER reject_checkpoint");
    for (let ticks = 0; ticks < 29; ticks++) await tickAfter(1000);
    expect(gaps()).toEqual([]);
    await tickAfter(1000);
    expect(gaps()).toEqual([
      expect.objectContaining({ fromMs: previous, toMs: wake }),
    ]);
    expect(savedAt()).toBe(clock.now());
  });
});
