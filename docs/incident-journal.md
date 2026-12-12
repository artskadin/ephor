# Incident journal: collector write path

`serve` records the journal in its SQLite database, whether `watch` is open
or not. A `check` through `serve` goes through the same writer. A standalone
`check` uses an in-memory database and has no durable journal.
The [journal API](incident-journal-api.md) reads incidents and updates
the read cursor. [`watch` has a Journal tab](watch-journal.md).
Collector-wide gaps are recorded in SQLite and available
[through the API](incident-journal-api.md#get-apicoverage-gaps-collector-wide-observation-gaps)
and [in `watch`](watch-journal.md#collector-wide-observation-gaps).
Provider errors are recorded
as measurement failures for the affected checks; grouping explicitly
shared provider failures is separate.

## What becomes an incident

- **Network**: a reporting point in a target country measured a failure.
  An unclassified (`unknown`) verdict can still carry a measured failure.
  Missing coverage alone is not a network incident, and cannot close one.
  Recovery requires a fresh success at all selected points in every
  configured target country. Controls help classify failures but do
  not open a network incident on their own.
- **System**: a measurement breached an operator-configured threshold, or
  the local port inventory differed from the expected ports. No default
  traffic threshold, active bandwidth test, or VPN handshake is added.
- **Measurement**: the probe failed, a local port inventory could not be
  read, or a target country yielded no observations. One missing point
  alongside reporting points in that country is not a separate incident.
  Resuming measurement closes a measurement episode, not necessarily
  the observed outage or threshold breach.

An [adapter](../packages/collector/src/journal/observations.ts) translates
one completed probe's metrics into assessments. It does not read stale
metrics or the node's rolled-up `status`. A repeated breach updates the
comparison baseline without appending a new event. A change in severity,
affected countries, or counts from the same reporting points can append
an event. A failed measurement leaves an observed episode open; returning
data may update it or confirm recovery. A later breach after recovery is
a new episode.

For the system probe, the collector accepts up to **512 KiB on stdout**
and **64 KiB on stderr** per child process, including local Bash, SSH
and `ssh -G` route inspection. The limits count bytes, even without a
newline. On overflow the collector stops the process, discards both
streams and records `system.up: false` with `bad_response`. It does not
retry that result, fall back to another route, or infer a port or disk
problem from truncated output.

On POSIX, a local `/bin/sh` supervisor keeps a separate process group
for each command until both output streams close. On overflow or timeout
the collector stops that group, including helpers that remain in it after
the command exits. Existing shared SSH connections and helpers that
started a separate session are outside the group. On Windows the
collector stops only the direct child.

The supervisor passes the command and arguments literally. A missing
command is a launch error. Once the shell finds the executable, it
reports shell exit statuses, including for a broken script interpreter
or a command terminated by a signal.

For comparison, a synthetic system snapshot with two traffic readings
used 543 bytes with three ports and 382,635 bytes with all 65,535 TCP
ports. An offline `ssh -G -F /dev/null` on macOS (OpenSSH 10.5p1)
produced 4,502 bytes of settings and 72 bytes of diagnostics. These are
sample sizes, not limits on a node's inventory.

The key of a network check includes the node name and the entry name,
transport and actual destination. For system checks, identity includes
the configured machine: local execution, the SSH alias, or the direct
SSH host and any explicit SSH port. Changing the public host does not split
system history if SSH still uses the same alias. Changes behind an unchanged
SSH alias are not inferred. Rule identity includes the target countries (sorted),
expected ports, or the threshold and, for traffic percentages, the
reference bandwidth for that direction only.

An open episode whose check is no longer monitored, or whose rule changed,
ends as `observation_stopped`, not `recovered`. When the API is enabled,
startup must bind its listener before reconciling old episodes. Requests
with a valid token receive `503` until reconciliation and collector startup
finish. An unchanged check keeps its open episode across restarts. The
journal does not replay old metrics.

## Collector-wide gaps

The collector normally gets a timer tick once a second. When two
consecutive ticks are more than five seconds apart, it records the
interval as a `coverage_gap`. This records a gap in the collector's
activity, not the reason for it: system sleep, a blocked process, or a
wall-clock jump forward can look the same.

Migration 6 adds `collector_coverage`, with one checkpoint per database
(one collector should own a database). The collector saves its latest
tick about every 30 seconds, and also at startup, on a gap, and
on orderly shutdown. At startup, a gap is recorded only if the last
saved tick is more than 35 seconds old. That threshold allows for the
checkpoint interval and normal tick delays; short interruptions may
go unrecorded. The saved tick is the last known point, not an exact
stop time. A new database or an upgrade with no saved checkpoint
does not infer a gap from old measurements.

A gap is a `journal_events` row with no incident ID. Its evidence
has `fromMs` and `toMs` (Unix milliseconds) and a `reason`: `tick_gap`
within a running process, or `restart` when detected on startup.
`observed_at` is the ending time in Unix seconds. The event and the
new checkpoint commit together. A failed write is logged and can be
retried while the process is still running. A gap itself does not
change any incident, mark an event read, or establish an outage or
a recovery.

## Storage

Migration 5 adds `incidents` (the episode's current state and subject
snapshot) and `journal_events` (material transitions and their evidence).
The unique partial index prevents two open episodes for the same kind
and check. The event index serves reads of a single episode. Metric
pruning does not delete journal rows. The journal has no retention policy
in this slice.

The [writer](../packages/collector/src/storage/journal.ts) runs inside
the same transaction as `metrics` and `metrics_latest`. A failed insert
into the journal rolls back the metrics for that run as well, so a
committed observation cannot silently skip its incident transition.
The task executor logs the failure and can run later tasks.

Example inspection against a local SQLite database:

```sql
SELECT id, kind, node_name, state, first_observed_at, ended_at, end_reason
FROM incidents
ORDER BY last_event_at DESC, id DESC;

SELECT observed_at, event_kind, evidence_json
FROM journal_events
WHERE incident_id = 42
ORDER BY id;
```

Timestamps say when Ephor observed a result, not when the service first
broke or recovered. A row snapshots its subject and events carry facts
so historical entries stay meaningful after config changes or metric
pruning.

## Timeline evidence

Migration 7 gives the timeline its own evidence. At collector startup
SQLite snapshots enabled checks, their scopes and schedules, including
the first eligible due time for each staggered probe. A restart starts
a new plan; an orderly stop closes it. After an unclean shutdown the
last durable collector tick or completed run, whichever is later,
bounds the previous plan. Changing a destination or rule cannot
credit its replacement to the old plan.
On-demand probes have a scope but no expected slots.

Each scheduled slot belongs to a node and probe. A stored result is
full only if it observed all configured checks for that run, including
all selected reporting points in every configured target and control
country for reachability. A measured connection failure counts as an
observation. A provider failure, zero selected points or no reporting
points cannot substitute for a measurement. `system` can fill its own
slot without filling a VPN slot. Slot times use the scheduler's
stagger, not the time a queued task starts. A late result after the
next due time remains an observed fact at completion but cannot fill
the earlier slot. Retries in one slot cannot count twice.

Measured warning and critical facts also survive without a new episode
event. A threshold on a recorded reachability metric can be more
severe than the endpoint verdict even when all points reported.
The incident track does not evaluate an `unknown` verdict's numeric code
against thresholds; measured reports can still show a breach.
A failed measurement does not produce either severity on the
incident track. These facts and slot evidence are written with the
metrics and incident transitions in one transaction. Raw history
pruning removes slot evidence and non-breach samples, leaving measured
breaches, transition events, and stored collector gaps. Before a
historical plan was recorded there is no coverage denominator.
