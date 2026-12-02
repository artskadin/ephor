import type { DatabaseSync } from "node:sqlite";
import { createLogger, type Logger } from "@ephorate/core";

export interface Migration {
  /** Starting at 1; never reused, never reordered. */
  version: number;
  name: string;
  /** A migration touching rows says what it did to them. */
  apply(database: DatabaseSync, logger: Logger): void;
}

// Existing entries are frozen: databases in the wild have run them.
export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "metrics",
    apply(database) {
      // `IF NOT EXISTS` adopts databases created before migrations existed.
      database.exec(`
        CREATE TABLE IF NOT EXISTS metrics (
          ts     INTEGER NOT NULL,
          node   TEXT    NOT NULL,
          metric TEXT    NOT NULL,
          value  REAL,
          ok     INTEGER,
          meta   TEXT
        )
      `);

      database.exec(`
        CREATE INDEX IF NOT EXISTS idx_metrics_lookup
        ON metrics (node, metric, ts DESC)
      `);

      database.exec(`
        CREATE INDEX IF NOT EXISTS idx_metrics_ts
        ON metrics (ts)
      `);
    },
  },
  {
    version: 2,
    name: "metrics-latest",
    apply(database, logger) {
      // A forced run in the same second as a scheduled one could leave two
      // rows; collapsed before the unique index refuses to build.
      const collapsed = database
        .prepare(
          `DELETE FROM metrics
           WHERE rowid NOT IN (
             SELECT MAX(rowid) FROM metrics GROUP BY node, metric, ts
           )`,
        )
        .run();

      if (Number(collapsed.changes) > 0) {
        logger.warn("collapsed points duplicated for the same instant", {
          removed: Number(collapsed.changes),
        });
      }

      // Replaced, not added: one B-tree serves both the upsert and
      // "newest first".
      database.exec("DROP INDEX IF EXISTS idx_metrics_lookup");
      database.exec(`
        CREATE UNIQUE INDEX idx_metrics_lookup
        ON metrics (node, metric, ts DESC)
      `);

      database.exec(`
        CREATE TABLE metrics_latest (
          node   TEXT    NOT NULL,
          metric TEXT    NOT NULL,
          ts     INTEGER NOT NULL,
          value  REAL,
          ok     INTEGER,
          meta   TEXT,
          PRIMARY KEY (node, metric)
        )
      `);

      database.exec(`
        INSERT INTO metrics_latest (node, metric, ts, value, ok, meta)
        SELECT node, metric, ts, value, ok, meta FROM (
          SELECT *,
                 ROW_NUMBER() OVER (
                   PARTITION BY node, metric ORDER BY ts DESC
                 ) AS rn
          FROM metrics
        )
        WHERE rn = 1
      `);
    },
  },
  {
    version: 3,
    name: "acknowledgements",
    apply(database) {
      database.exec(`
        CREATE TABLE acknowledgements (
          node  TEXT    PRIMARY KEY,
          note  TEXT,
          since INTEGER NOT NULL,
          until INTEGER
        )
      `);
    },
  },
  {
    version: 4,
    name: "acknowledgement-kinds",
    apply(database) {
      database.exec(`
        ALTER TABLE acknowledgements
        ADD COLUMN status TEXT NOT NULL DEFAULT 'unknown'
      `);
      database.exec(`
        ALTER TABLE acknowledgements
        ADD COLUMN until_ok INTEGER NOT NULL DEFAULT 0
      `);
      // Version 3 had one kind, "until the node is ok": its rows keep it.
      database.exec("UPDATE acknowledgements SET until_ok = 1");
    },
  },
  {
    version: 5,
    name: "incident-journal",
    apply(database) {
      database.exec(`
        CREATE TABLE incidents (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          kind TEXT NOT NULL CHECK (kind IN ('network', 'system', 'measurement')),
          node_name TEXT,
          subject_key TEXT NOT NULL,
          rule_key TEXT NOT NULL,
          subject_json TEXT NOT NULL CHECK (json_valid(subject_json)),
          state TEXT NOT NULL CHECK (state IN ('open', 'recovered', 'observation_stopped')),
          first_observed_at INTEGER NOT NULL,
          last_observed_at INTEGER NOT NULL,
          last_assessment_json TEXT NOT NULL CHECK (json_valid(last_assessment_json)),
          last_event_at INTEGER NOT NULL,
          last_event_id INTEGER,
          read_through_event_id INTEGER,
          ended_at INTEGER,
          end_reason TEXT,
          CHECK (
            (state = 'open' AND ended_at IS NULL AND end_reason IS NULL) OR
            (state <> 'open' AND ended_at IS NOT NULL AND end_reason IS NOT NULL)
          ),
          CHECK (state <> 'recovered' OR end_reason IS 'recovery_observed')
        ) STRICT;

        CREATE TABLE journal_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          incident_id INTEGER REFERENCES incidents(id) ON DELETE CASCADE,
          observed_at INTEGER NOT NULL,
          event_kind TEXT NOT NULL CHECK (event_kind IN (
            'opened', 'changed', 'measurement_lost', 'measurement_resumed',
            'recovered', 'observation_stopped', 'coverage_gap'
          )),
          evidence_json TEXT NOT NULL CHECK (json_valid(evidence_json)),
          CHECK ((incident_id IS NULL) = (event_kind = 'coverage_gap'))
        ) STRICT;

        CREATE UNIQUE INDEX incidents_one_open
          ON incidents (kind, subject_key)
          WHERE state = 'open';
        CREATE INDEX journal_events_by_incident ON journal_events (incident_id);
      `);
    },
  },
  {
    version: 6,
    name: "collector-coverage",
    apply(database) {
      database.exec(`
        CREATE TABLE collector_coverage (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
          last_tick_ms INTEGER NOT NULL
        ) STRICT;
      `);
    },
  },
  {
    version: 7,
    name: "journal-timeline",
    apply(database) {
      database.exec(`
        CREATE TABLE timeline_epochs (
          id INTEGER PRIMARY KEY,
          started_at_ms INTEGER NOT NULL,
          ended_at_ms INTEGER,
          last_run_at_ms INTEGER,
          CHECK (ended_at_ms IS NULL OR ended_at_ms >= started_at_ms)
        ) STRICT;

        CREATE TABLE timeline_schedules (
          epoch_id INTEGER NOT NULL REFERENCES timeline_epochs(id),
          node_name TEXT NOT NULL,
          probe_name TEXT NOT NULL,
          interval_ms INTEGER,
          first_due_at_ms INTEGER,
          scope_json TEXT NOT NULL CHECK (json_valid(scope_json)),
          PRIMARY KEY (epoch_id, node_name, probe_name),
          CHECK (interval_ms IS NULL OR interval_ms > 0),
          CHECK ((interval_ms IS NULL) = (first_due_at_ms IS NULL))
        ) STRICT, WITHOUT ROWID;

        CREATE TABLE timeline_slots (
          due_at_ms INTEGER NOT NULL,
          epoch_id INTEGER NOT NULL,
          node_name TEXT NOT NULL,
          probe_name TEXT NOT NULL,
          measured_at_ms INTEGER NOT NULL,
          full_at_ms INTEGER,
          PRIMARY KEY (due_at_ms, epoch_id, node_name, probe_name),
          FOREIGN KEY (epoch_id, node_name, probe_name)
            REFERENCES timeline_schedules(epoch_id, node_name, probe_name)
        ) STRICT, WITHOUT ROWID;

        CREATE TABLE timeline_samples (
          observed_at_ms INTEGER NOT NULL,
          node_name TEXT NOT NULL,
          severity INTEGER NOT NULL CHECK (severity IN (0, 1, 2)),
          PRIMARY KEY (observed_at_ms, node_name)
        ) STRICT, WITHOUT ROWID;

        CREATE TABLE timeline_retention (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
          pruned_before_ms INTEGER NOT NULL
        ) STRICT;

        CREATE INDEX journal_events_observed_time ON journal_events (observed_at);
      `);
    },
  },
];

/** An explicit level never parses `EPHOR_LOG_LEVEL`; safe at import. */
export const SILENT_LOGGER: Logger = createLogger({ level: "silent" });

export class MigrationError extends Error {
  constructor(message: string, options?: { cause: unknown }) {
    super(message, options);
    this.name = "MigrationError";
  }
}

/** One transaction per migration: a failure leaves the previous version. */
export function applyMigrations(
  database: DatabaseSync,
  migrations: readonly Migration[] = MIGRATIONS,
  logger: Logger = SILENT_LOGGER,
): void {
  assertSequential(migrations);

  let currentVersion: number;
  try {
    database.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version    INTEGER PRIMARY KEY,
        name       TEXT    NOT NULL,
        applied_at INTEGER NOT NULL
      )
    `);

    currentVersion = readCurrentVersion(database);
  } catch (error) {
    throw new MigrationError(
      "could not read the schema version of the database; if another " +
        "collector is running against the same file, stop it first",
      { cause: error },
    );
  }
  const knownVersion = migrations.at(-1)?.version ?? 0;

  if (currentVersion > knownVersion) {
    throw new MigrationError(
      `database schema is at version ${currentVersion}, but this build knows ` +
        `only up to ${knownVersion}. Downgrading is not supported — run the ` +
        `version of ephor that created this database, or restore a backup.`,
    );
  }

  let appliedVersion = currentVersion;

  for (const migration of migrations) {
    if (migration.version <= appliedVersion) continue;

    // Announced before it starts: minutes of silence look like a hang.
    const migrationLogger = logger.child({
      migration: migration.version,
      name: migration.name,
    });
    migrationLogger.info("applying migration");
    const startedAt = performance.now();

    try {
      // IMMEDIATE takes the write lock at once, so two collectors on one
      // file cannot both run the migration; inside the try, so losing the
      // lock is reported as this migration failing.
      database.exec("BEGIN IMMEDIATE");
      migration.apply(database, migrationLogger);
      database
        .prepare(
          `INSERT INTO schema_migrations (version, name, applied_at)
           VALUES (?, ?, unixepoch())`,
        )
        .run(migration.version, migration.name);
      database.exec("COMMIT");
      appliedVersion = migration.version;

      migrationLogger.info("migration applied", {
        durationMs: Math.round(performance.now() - startedAt),
      });
    } catch (error) {
      rollbackQuietly(database);
      throw new MigrationError(
        `migration ${migration.version} (${migration.name}) failed; the ` +
          `database is left at version ${appliedVersion}`,
        { cause: error },
      );
    }
  }
}

// SQLite rolls back by itself on a full disk, and `ROLLBACK` then complains;
// that complaint must not replace the error that matters.
function rollbackQuietly(database: DatabaseSync): void {
  try {
    database.exec("ROLLBACK");
  } catch {
    // Already rolled back.
  }
}

function readCurrentVersion(database: DatabaseSync): number {
  const row = database
    .prepare("SELECT MAX(version) AS version FROM schema_migrations")
    .get() as { version: number | null } | undefined;

  return row?.version ?? 0;
}

/** A gap or a duplicate is two branches picking one number: a bug. */
function assertSequential(migrations: readonly Migration[]): void {
  migrations.forEach((migration, index) => {
    const expected = index + 1;
    if (migration.version !== expected) {
      throw new MigrationError(
        `migrations must be numbered 1..n in order: expected version ` +
          `${expected} at position ${index}, found ${migration.version} ` +
          `(${migration.name})`,
      );
    }
  });
}
