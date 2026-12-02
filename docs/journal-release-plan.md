# Journal release plan

The unified Journal and its timeline are part of the first release. `Nodes`
answers what is happening now; Journal explains what was observed and what
changed, even if `watch` was closed. A successful public entry-point check
does not validate a VPN handshake or tunnel.

## Baseline

The collector already writes episodes, event evidence and collector-wide
gaps to SQLite. `watch` already has persistent selection across resize,
incident cards, an unread queue, period and historical node-name filters,
the `g` filter for gaps, UTC display, and Graphite, Limestone, terminal
and plain modes. The legacy incident API orders by opening ID and shows
the current card state, including in an older time window.

## Delivery stages

1. **Implemented: chronology, storage and API.** [`GET /api/journal`](incident-journal-api.md#get-apijournal-mixed-chronology)
   returns a single paged stream with one row per overlapping episode
   and one per recorded gap end. `UPDATED` is
   the last recorded episode transition before `to`, or the exact end of
   a gap. Rows are ordered globally by update time, with an immutable
   tie-breaker. The cursor preserves the event cutoff and filters across
   older pages, even if new events arrive within the window. Existing
   API callers keep their previous behavior.
2. **Implemented: unified table and UTC in `watch`.** `/api/journal` supplies
   `UPDATED | SCOPE | CHECK | STATE |
   LAST OBSERVATION` in real `watch`. Use one row per episode, so a failed
   disk threshold and a VPN outage on the same node are independent.
   Collector rows show `Collector | observations | Gap ended`, with
   duration in the table and exact bounds and detection reason on Enter.
   Keep gaps visible under the node filter, once each, without unread,
   severity, recovery, or `ack` effects. `g` can filter to gaps; Esc
   restores selection in the mixed list. Retain the distinct meanings of
   `Open`, `Recovered`, `Monitoring stopped`, `Measurement lost` and
   `Measurement resumed`. Colour the measured fact, keep IDs in details
   and avoid repeating state or the old gap banner. `UPDATED` is neither
   start time nor last successful poll. Label the computer clock UTC;
   preserve dates across midnight and full UTC timestamps in details.
3. **Implemented: data for the timeline.** The collector records historical
   schedules and observations, including repeats that do not append
   incident events. The [timeline API](incident-journal-api.md#get-apijournaltimeline)
   aggregates both tracks over the full window and historical node-name
   filter. Tests distinguish full and partial coverage on SQLite; the
   disk-backed 30-day fixture exercises millions of scheduled slots.
4. **Implemented: timeline and integration.** `watch` shows `Incidents` and `Observations` above
   the table on the same UTC axis, with distinct plain-mode symbols and a
   short legend. Use 48 × 30 min for 24h, 56 × 3h for 7d, and 60 × 12h
   for 30d. Label actual UTC hours/dates, including date changes. Reuse
   the table's exact bounds and name filter, including while paging or
   changing period; keep the prior frame until its replacement is ready.
   At 80 columns fit the 12-character track label, separator and all 60
   cells; at 100 use the extra space for the axis and legend. Below 80
   columns hide the graph; in short windows prioritize the table and
   navigation. The graph takes no focus and never marks events read.
   If the graph API is absent or fails, explain that and keep Journal
   usable.
5. **Accepted: release scenarios.** The bundled CLI was exercised with
   the real collector API and SQLite using local synthetic observations.
   The [operator guide](watch-journal.md) and [API reference](incident-journal-api.md)
   describe the verified behavior.

   - In the weekly fixture, Tuesday's network failure and Thursday's disk
     warning appear on the incident track. One Friday bucket has results
     for 24 of 30 expected runs. Saturday has both a gap-only bucket and
     a bucket with observations and a gap. The API and both timeline
     tracks agree.
   - After a restart with the same database, the replacement endpoint is
     healthy in `Nodes`. Its predecessor keeps the original address and
     `Monitoring stopped` in both `7d` and `30d`. Its card is reachable in
     a 40-column terminal as well.
   - The weekly view was checked in Graphite at 100 columns, Limestone
     and terminal at 80, and plain at 79, where only the table is shown.
     The empty database showed unknown coverage at 80 in plain mode,
     and the single-node restart was checked at 100 and 40 in plain mode.
   - Mixed-fleet `Nodes` was checked in Graphite across a resize from
     100 to 80 to 79 columns. Reachability stays separate from disk and
     stale system data; `status` and `check` retain full diagnostics.
     The terminal checks also covered historical name filters, pinned
     older pages, unread handling, scrolling, card return, and shell
     restoration.

## Evidence for the timeline

| Stored data | What it establishes | What it does not establish |
|---|---|---|
| [Episode events](incident-journal.md#what-becomes-an-incident) and their evidence | A recorded observation or transition, its subject, outcome and observed severity. An old destination stays attached to its episode. | Continuous failure while open. Repeated breaches can update the baseline without adding events; a failed check can leave an episode open. |
| [Persisted run metrics](../packages/collector/src/collector.ts) | A stored attempt or measurement for the timestamp and scope represented by that metric. Metric timestamps use the run start; journal observations use completion. [Reachability metrics](../packages/collector/src/probes/reachability/reachability-probe.ts) carry destination, transport, region scope, and, for measured verdicts, selected/reporting/passing counts. | All expected checks or run slots for a historical window. Points keyed by node, metric and second can replace each other. System points alone do not snapshot the historical machine and threshold rule. [Pruning](../packages/collector/src/storage/sqlite-storage.ts) removes raw history separately from journal facts. |
| [Recorded collector gaps](incident-journal.md#collector-wide-gaps) | An interval inferred from missing collector activity or the previous checkpoint. | Network failures, proof of coverage outside gaps, or an exact stop time. A checkpoint is not a historical schedule. |
| [Resolved inventory](../packages/collector/src/journal/observations.ts) | Expected checks for the running config and stop events for tracked open episodes. | The complete historical set of expected checks, rule and interval changes, or a record of all times when checks with no incident were disabled. |
| [Stored timeline evidence](incident-journal.md#timeline-evidence) | Historical scope and due slots from the new timeline writer, observations within a slot, and separate measured severity at completion. | Schedule or coverage before the writer starts recording. Pruned slots cannot later certify full coverage. |

Use the worst **measured** warning `▲` or critical fact `!` in each
`Incidents` cell; `─` means no recorded measured breach, not health. A
five-minute failure stays visible next to successes. Never spread a
transition across an entire episode, and never turn a measurement error
into a VPN outage. In `All nodes`, a critical cell means at least one check
was affected. System thresholds and port audits keep their own meaning.

`Observations`: `━` sufficient confirmed coverage, `▒` mixed or
incomplete, `░` known gap, `?` unavailable evidence. Distinguish known
`not monitored` from missing evidence. Complete coverage requires evidence
for the expected checks in scope: four reporting nodes out of five or a
system sample without an expected VPN observation cannot count as full.
Preserve a measured failure and an observation gap when both occur in
one cell. Retain known facts after pruning; leave unsupported claims as
`?`. Empty journal and absence of collector gaps prove neither health nor
coverage. Node replacement, rule changes and read or ack actions do not
recolour past observations.

## Acceptance scenarios and guardrails

- On Monday `prague/vpn` at `203.0.113.10:443` reports `RU 0/4, DE 3/3`.
  On Tuesday the same name points to `203.0.113.20:443` and works after a
  collector restart with the same DB. Current `Nodes` is healthy; the
  old 7d/30d episode shows the old address and `Monitoring stopped`, not
  recovery. The graph shows the observed failure without extending it
  to the replacement. Removed or renamed nodes remain searchable by old
  name. A port, transport or public destination change changes identity;
  replacing a VPS behind an unchanged public domain and port does not.
- Direct SSH changes can change system identity independently of network
  identity; a machine change hidden behind the same alias is not
  detected. Disabled checks and changed rules stop monitoring and are
  not recoveries; changing only an interval does not change public
  endpoint identity. A healthy replacement never heals the old subject.
- Include episodes open before `from`; preserve facts at the inclusive
  boundary and exclude facts at `to`. Simultaneous events stay distinct.
  At 07:25 a provider failure is `Measurement lost`; at 07:49 reappearing
  measurements can still report `blocked`. A collector gap at 07:00
  conveys neither fact. If `watch` was closed while `serve` ran, history
  remains. Collector sleep can produce a gap or unknown coverage. An
  empty new database knows none of the old history.
- Preserve `Nodes` compact reasons, `REACH` separate from disk/system
  state, stale snapshots, and full `status`/`check` diagnostics. Keep
  [theme roles](../packages/cli/src/render/watch-theme.ts) and plain/ANSI
  fallbacks. One `Journal (N unread)` badge
  counts all unread episodes independently of filters; unknown and zero
  are different. Selection, unread and state are separate signals.
  Preserve `i`, `n`, `p`, paging, event/episode navigation and Esc focus
  behaviour. Only a continuous prefix of fully displayed card events
  can be marked read. A gap or empty history is not `All healthy`.
- Passing a release review means an operator can distinguish recovery
  from resumed measurement, find a removed entry point in a week/month
  and open its original destination, and do the same via the table in a
  narrow terminal. Use one reviewed diff per stage and the offline checks
  in [AGENTS.md](../AGENTS.md). Local `tmp/` examples are optional.
  Active speed, unattended alerts and site work are separate.
