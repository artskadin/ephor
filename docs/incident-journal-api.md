# Journal API

These routes use the collector's existing bearer token. They work against
the recorded journal; they do not trigger probes. For example:

```sh
BASE=http://127.0.0.1:31556
curl -H "Authorization: Bearer $EPHOR_TOKEN" "$BASE/api/incidents?node=gateway"
```

The operations are deliberately separate: the list needs one row per
episode, the detail needs its events, and marking events read changes
state. The unread count does not fetch either cards or events.
The endpoint return types and input schemas live in
[`api/incidents.ts`](../packages/core/src/api/incidents.ts) and
[`api/journal.ts`](../packages/core/src/api/journal.ts).

## `GET /api/journal`: mixed chronology

Returns `{from, to, entries, nextCursor}` with one row per incident episode
or recorded collector gap end. The first request accepts:

| Query parameter | Meaning |
| --- | --- |
| `from`, `to` | Unix seconds, `[from,to)`. The default is the same rolling day as `/api/incidents`, including the collector's current second. |
| `nodeContains` | Case-insensitive, literal part of a recorded node name. Only incident rows are filtered. |
| `kind` | `incident` or `gap`. Omit for a mixed list. |
| `limit` | `1`–`200`, default `50`. |

An incident row is `{kind:"incident", updatedAtMs, incident}`. `incident`
has the same fields as an incident summary below, projected from the
last recorded transition strictly before `to`. A recovery or stop at
`to` is not shown. A recovery at `from` is included, and an episode still
open from before `from` keeps its actual last transition time. The
read cursor is capped at this row's last event; the global unread queue
and incident details are live.

A gap row is `{kind:"gap", updatedAtMs, gap}`. `gap` has the same fields
as in `/api/coverage-gaps`; `updatedAtMs` is its exact end, including
milliseconds. Only gap ends in `[from,to)` are listed. For example, a gap
ending at `from` is listed; a recorded gap crossing `to` is not yet a
`Gap ended` row for that window. The separate gap API still selects by
overlap.

Rows are ordered newest first by `updatedAtMs`, breaking ties by
descending **journal event ID** (the incident's `lastEventId` or the
gap's `id`). Identify the selected row by its kind and its episode or
gap ID, not by its index or update time. An episode ID and gap ID can
have the same number.

For an older page send only `cursor=nextCursor` (and optionally `limit`).
The opaque cursor fixes the window, filters, position and greatest event
ID visible on the first page. Newly written events, even backdated ones,
cannot change order or membership while paging. To include them, start
again without a cursor. `nextCursor: null` means the list is exhausted.
Reads neither acknowledge nor mark anything. The existing incident and
gap routes keep their previous ordering and window semantics.

## `GET /api/journal/timeline`

Returns `{from, to, buckets}` for the journal window, independently of
its selected row or page. Supply Unix seconds `from` and `to` from
`/api/journal` and `period=24h|7d|30d`. Windows are half-open, of the
selected length (or clamped at the epoch). The optional `nodeContains`
uses the same literal, case-insensitive historical name filter. Collector
gaps are global, even under a name filter. The time query must match
the rolling period; there is no unbounded history read.

Buckets are oldest first: 48 × 30 min for `24h`, 56 × 3 h for `7d`,
and 60 × 12 h for `30d`. Each has `from`, `to`, `incident`, `observations`,
`collectorGap`, `expectedSlots`, `measuredSlots`, and `fullSlots`.
An epoch-clamped window can have fewer buckets with a short last bucket.

- `incident`: `none`, `warn`, or `critical`, the worst measured breach at
  completion time. `none` is no stored breach, not health. A measurement
  failure is not a measured outage.
- `expectedSlots`: due runs from recorded plans inside the bucket.
  `measuredSlots` and `fullSlots` count slots with some or complete
  coverage before the window's upper bound. Repeats count once;
  results after the next due time do not fill earlier slots. The API
  never includes facts beyond `to` or the collector's current second.
- `observations`: `full` requires a known plan covering the scope
  throughout the bucket, retained evidence, at least one expected slot,
  all expected slots full, and no collector gap. `partial` has evidence
  but cannot establish full coverage. A measured breach or recovery
  from an old journal is evidence of a measurement without adding a
  scheduled slot.
  Stopping monitoring does not count as a measurement. With no
  observations, a recorded collector gap or known unfilled due slots
  can establish `gap`. `unknown` is insufficient evidence, including
  missing plans or pruned slot history without a remaining observation;
  `not_monitored` means the recorded plan had no matching checks
  throughout the bucket.
- `collectorGap`: a recorded collector gap overlaps this bucket. If
  the bucket also contains observations, `observations` is `partial`
  and `watch` shows `▓`. The overlap can count even when the end falls
  outside the requested window. The table only lists ends in its window.

For example, five nodes each have six expected runs in a `7d` bucket.
If four nodes report complete results and the fifth does not report,
the bucket has `expectedSlots: 30`, `measuredSlots: 24`, `fullSlots: 24`,
and `observations: "partial"`. With no recorded collector gap this
appears as `▒`. Measured incident severity is independent of those counts.

The [writer](incident-journal.md#timeline-evidence) preserves the
historical scope of each run. Timeline reads do not mark incidents read
or trigger probes.

## `GET /api/incidents`: list episodes

| Query parameter | Meaning |
| --- | --- |
| `node` | Exact recorded node name. An old name still works after the node leaves the config. No matching episodes is `200` with an empty array. |
| `nodeContains` | Case-insensitive substring of the recorded node name. Letters, digits, `-` and `_` are matched literally. Cannot be combined with `node`. |
| `from`, `to` | Unix seconds. `from` is inclusive, `to` exclusive. By default `to` is the server's current second plus one, and `from` is one day before `to`, clamped at the epoch. |
| `limit` | How many cards to return, `1`–`200`, default `50`. |
| `beforeId` | Optional cursor: return only incidents with a smaller opening ID. |

The window selects *overlapping episodes*, not only episodes that opened
inside it. Suppose window `[100, 200)` is selected:

| First seen | Ended | Included? |
| ---: | ---: | --- |
| 50 | — | Yes, the problem was still open during the window. |
| 50 | 99 | No, the episode ended before the window. |
| 50 | 100 | Yes, the recovery event falls on the first second of the window. |
| 200 | — | No, that first observation is at the exclusive upper bound. |

The card's state is current when queried; the window does not replay what
the card looked like at an earlier date. To select a calendar day rather
than the last 24 hours, the client supplies the two boundaries for that
day in its time zone, converted to Unix seconds.

Example response to
`GET /api/incidents?node=gateway&from=1799999100&to=1800000001&limit=1`:

```json
{
  "incidents": [
    {
      "id": 42,
      "subject": {
        "kind": "system",
        "nodeName": "gateway",
        "check": {
          "kind": "threshold",
          "metric": "system.disk_percent",
          "threshold": { "warn": 85, "critical": 95, "worseWhen": "above" }
        }
      },
      "state": "open",
      "firstObservedAt": 1799998900,
      "endedAt": null,
      "endReason": null,
      "lastEventAt": 1799999200,
      "lastEventId": 103,
      "readThroughEventId": null,
      "unread": true,
      "lastEvent": {
        "id": 103,
        "kind": "changed",
        "observedAt": 1799999200,
        "assessment": {
          "state": "breached",
          "severity": "critical",
          "evidence": { "kind": "threshold", "value": 96 }
        }
      }
    }
  ],
  "from": 1799999100,
  "to": 1800000001,
  "nextBeforeId": 42
}
```

**Next page:** repeat the filter and the returned `from` and `to`, adding
`beforeId=42`. `nextBeforeId: null` means there was no additional card at
the time of the read. Reusing the window matters: otherwise a moving
default `to` would make each page answer a different question.

**Why sort by opening ID, not last update?** A live update changes
`lastEventAt`, but not the incident's ID. A card on page two cannot jump
above the cursor just because a new event was appended. A newly opened
incident is above an existing cursor; refresh the first page to see it.
This is pagination of a live list, not a frozen database snapshot across
HTTP requests.

**Why no N+1?** The list reads the incident and joins at most its *last*
event in one SQL statement. It does not load the full timeline of each
card. Loading `limit + 1` rows tells the server whether another page
exists without a separate total count. See
[`journal-reader.ts`](../packages/collector/src/storage/journal-reader.ts).

## `GET /api/incidents/unread`: count or capture a queue

Returns `{"count":3}` across all stored history, without a node or time
filter. A card counts once if it has at least one event beyond its read
cursor, regardless of whether the episode is open or closed.

With `?queue=1`, the same response includes `ids`, sorted newest opening
ID first, for example `{"count":3,"ids":[43,42,17]}`. The count and IDs
come from the same snapshot. This returns all matching IDs, not the
cards or their events. Clients can keep the array while browsing even
if individual cards become read. Both requests are read-only.

## `GET /api/incidents/:id`: card and events

`id` is a positive incident ID. A valid ID with no such card returns `404`.
The optional `limit` is `1`–`200`, default `100`. `afterEventId` is an
exclusive event ID cursor; without it the page starts at the oldest event.

For example, `GET /api/incidents/42?limit=1` returns:

```json
{
  "incident": {
    "id": 42,
    "subject": {
      "kind": "system",
      "nodeName": "gateway",
      "check": {
        "kind": "threshold",
        "metric": "system.disk_percent",
        "threshold": { "warn": 85, "critical": 95, "worseWhen": "above" }
      }
    },
    "state": "open",
    "firstObservedAt": 1799998900,
    "endedAt": null,
    "endReason": null,
    "lastEventAt": 1799999200,
    "lastEventId": 103,
    "readThroughEventId": null,
    "unread": true
  },
  "events": [
    {
      "id": 101,
      "kind": "opened",
      "observedAt": 1799998900,
      "assessment": {
        "state": "breached",
        "severity": "warn",
        "evidence": { "kind": "threshold", "value": 90 }
      }
    }
  ],
  "nextAfterEventId": 101
}
```

Request `/api/incidents/42?afterEventId=101&limit=1` for the next page.
Events are ordered by ID, not by second: two events can share a timestamp,
and IDs can skip because other incidents also record events. A cursor past
the last event returns an empty page, not `404`. The cursor is a position,
not a request for that specific event. Configuration stops return
`kind: "observation_stopped"` with a `reason` (`not_monitored` or
`rule_changed`) instead of a measured `assessment`.

The card and that event page are read in one SQLite read transaction.
They agree within the response, but a later page may see newly appended
events. This route does **not** mark anything read: prefetching or retrying
the request must not consume unread events.

## `POST /api/incidents/:id/read`: advance the read cursor

Send the ID of the last event **actually shown**, not necessarily the
card's `lastEventId`. For example, after showing event `103`:

```sh
curl -X POST \
  -H "Authorization: Bearer $EPHOR_TOKEN" \
  -H "Content-Type: application/json" \
  --data '{"throughEventId":103}' \
  "$BASE/api/incidents/42/read"
```

If the collector wrote event `104` while that client was rendering, the
response is:

```json
{
  "readThroughEventId": 103,
  "unread": true
}
```

Once event `104` is shown, submitting `104` saves that larger cursor. A
retry of `103` cannot move it backwards: SQLite sets the cursor to the
maximum of the stored and submitted IDs. The update also checks that the
submitted event belongs to this incident. Unknown events and events from
another card both return `400`; an unknown incident returns `404`.
In contrast to the detail's pagination cursor, this ID proves which
events the caller intends to mark read. This operation is safe to retry
and is unrelated to `ack` notification suppression.

## `GET /api/coverage-gaps`: collector-wide observation gaps

This read-only route lists [recorded gaps](incident-journal.md#collector-wide-gaps)
separately from incidents. It uses the same bearer token and list
defaults as `/api/incidents`:

| Query parameter | Meaning |
| --- | --- |
| `from`, `to` | Unix seconds, interval `[from, to)`. Default `to` is the current collector second plus one; default `from` is a day before `to`, clamped at zero. |
| `limit` | `1`–`200`, default `50`. |
| `beforeId` | Optional cursor: return only gaps with a smaller journal event ID. |

A gap intersects the query if it starts before `to` and ends strictly
after `from`. A gap that ends exactly at `from`, or starts exactly at
`to`, does not intersect it. Crossing a boundary can make the same gap
appear in both neighboring windows. The response preserves the original
millisecond bounds even when part of a gap is outside the window.

Example response to `GET /api/coverage-gaps?from=100&to=200`:

```json
{
  "gaps": [
    { "id": 42, "fromMs": 90500, "toMs": 120125, "reason": "tick_gap" }
  ],
  "from": 100,
  "to": 200,
  "nextBeforeId": null
}
```

`reason` is `tick_gap` for an interval detected between live ticks, or
`restart` for one inferred at startup from the previous checkpoint.
Neither says what caused the gap or whether any node was reachable.
An empty result means no gaps were recorded in the window, not proof
of continuous coverage.

Gaps are ordered by descending journal event ID, not by wall-clock
time. For the next page, reuse the returned `from` and `to` with
`beforeId=nextBeforeId`. `null` means there is no next page at the time
of the read. The route does not accept `node`; gaps are not part of
incident history, the unread count, or incident read cursors.

## Errors and limits

| Status | Case |
| --- | --- |
| `200` | Successful read or cursor update, including empty result pages. |
| `400` | Invalid ID, range, page size, unknown GET query or read-body field, or an event not belonging to the incident. |
| `401` | Missing or incorrect bearer token. Authentication happens before route validation. |
| `404` | Syntactically valid incident ID not in the database. |
| `503` | The collector's API is bound but startup is not finished. |

An error uses the existing `{"error":"..."}` shape. URL numbers are whole
decimal numbers; no empty strings, exponent notation or repeated scalar
parameters. IDs in the JSON body are numbers rather than strings. Unsafe
integers beyond JavaScript's exact range are rejected. The GET responses
use `Cache-Control: no-store` because the journal can change. The
[`watch` Journal tab](watch-journal.md) uses the mixed route for the
table and the incident routes for unread and detail operations.
