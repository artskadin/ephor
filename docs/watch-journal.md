# The Journal tab in `ephor watch`

`watch` starts on **Nodes**. Press **Tab** to switch to **Journal**.
The journal shows one row per episode or ended collector gap, newest
update first. `*` means an incident has unread events; `>` is the
selection. An empty list says no incidents or gaps were recorded in
the selected period, not that all services worked.

Nodes labels the last snapshot above the table if the collector stops
answering or returns an unusable answer. The current node state is then
unknown; the snapshot stays visible until a successful poll replaces it.
`No nodes enabled` describes a successful answer with an empty inventory.
A Journal error is reported separately from the Nodes state.

## Themes

`ephor watch --theme dark`, `--theme light`, and `--theme terminal`
select Graphite, Limestone, and the terminal's own colours. By default,
`watch` uses Graphite when the terminal reports true colour. Both
branded themes fall back to the terminal palette on limited-colour
terminals. `--plain` and a non-empty `NO_COLOR` always win.

The branded background only applies inside the alternate screen that
`watch` opens; leaving `watch` restores the previous terminal screen.
`status` and `check` keep using the terminal palette.

## Reading the node table

The clock after the Journal tab and its unread badge shows the current
UTC time from the computer.
`updated` below Nodes is the time of the last successful poll.
The clock is labeled `UTC`. Poll times and full timestamps in details
use `Z` for the same zone.

The line below each node's values shows how old the measurements are.
An age such as `stale 5m` marks a measurement that is too old to be
current, even in `--plain`. `status` and `check` also show measurement
ages. A green `ok` in `REACH` summarizes confirmed reachability of the
configured public endpoints; it does not confirm a working VPN tunnel.
Nodes shows details for endpoint problems, stale measurements, and gaps
in the reported results. Use `ephor status` to see the full country
breakdown for every endpoint, including successful ones. In a count
like `RU 0/3`, the denominator is the number of reporting points.
Nodes shows port problems under the node; `ephor status` also lists
listening ports.

| Key | Journal list |
| --- | --- |
| `↑` / `↓` or `k` / `j` | Select a row. Moving past the loaded rows fetches an older page. |
| `PgUp` / `PgDn` | Move by a screen of rows. |
| `Enter` | Open the selected incident or gap over the table. |
| `g` | Filter to collector-wide observation gaps. `Esc` returns to the mixed table. |
| `n` | Search recorded node names by any part, ignoring case. This also finds old node names. An empty field selects all nodes. `Enter` applies, `Esc` cancels, `Ctrl-U` clears the field. `Tab` does not switch tabs while editing. |
| `p` | Cycle the rolling `24h`, `7d`, and `30d` windows. |
| `r` | Reload the newest journal page with the same filters. Inside an incident card, check for new events. |
| `Tab` | Go back to Nodes. |
| `q` / `Ctrl-C` | Quit. In the node-name field, `q` is text. |

The first page refreshes on the watch poll and stays visible while
waiting for its replacement. Once older pages are loaded they keep
their window and position; `r` returns to the newest page.
This table requires a collector with [`GET /api/journal`](incident-journal-api.md#get-apijournal-mixed-chronology).
`UPDATED` is the latest incident transition before the list's upper time
bound, or the end of a gap. It is not the start of the problem or the
last successful poll. The card opens live incident details, which may
include changes after the current list window.
In compact rows `R:` identifies a resumed measurement still reporting
the displayed result. `Data back` closes a measurement incident;
`Entry ok` or `Target ok` reflects observed reachability, not VPN
tunnel health. The card shows the original destination and event text.

## Collector-wide observation gaps

`Collector / observations` identifies a gap row even with a node filter.
The row gives the duration and the time it ended; **Enter** shows its
original bounds and how it was detected. **`g`** can isolate gap rows
without changing the current window. If older pages have pinned it,
automatic polls leave the gap view pinned too; **`r`** loads the newest
window. **`Esc`** restores the mixed
selection if the period and node filter have not changed. The node filter
only affects incidents.

A gap detected at startup spans the last saved collector activity and
startup; the saved time is not the exact time the collector stopped.
A gap between collector ticks means a timer callback arrived late
while the process was running. A gap has no unread marker and says
nothing about whether a monitored node was reachable during that time.
An empty gap filter means no gaps were recorded in the selected period.

## Open a card without leaving Nodes

The badge next to Journal shows the collector's unread incident count
across all stored history, independent of the selected tab or filters.
It is hidden at zero; `unread unknown` means the count is not available.
In Nodes, the keys below the table explain what you can do:

```text
[Nodes]  Journal (3 unread)  • 19:05:03 UTC
...
[Tab] journal · [i] open unread · [q] quit
```

**`i`** opens the newest unread card over Nodes. **`←` / `→`** move
between cards in the unread queue. The queue keeps its original order
and members even after you read a card. Close it and press `i` again to
get a fresh queue. The badge is a terminal notice, not a desktop
notification. If the collector does not support it, Nodes still works.

## Browse open cards

If opened with **Enter** in Journal, **`←` / `→`** follow the filtered
table order, including cards already read, and skip gap rows. At the
end of a loaded page, **`→`** loads older pages using the same cursor.
**`Esc`** closes the overlay and, in Journal, selects the last open card.

**`↑` / `↓`** or **`k` / `j`** scroll the card, and **`PgUp` / `PgDn`**
move by a page. If a long destination does not fit above the events,
scroll down through the address and then into the events. At the end
of a loaded event page, moving forward loads the next. **`r`** checks
for newer events; the open card does not automatically load them.
Event times are shown in UTC.

## What gets marked read

Seeing a list row or a notice does not mark anything. The client waits
for the overlay frame to be written, then sends the latest event in
the continuous prefix it has displayed in full. Scrolling past an
unseen event does not mark that event or the ones after it. If an event
cannot fit in the terminal, enlarge it to read that event. A resize
does not discard selection or start a new read session. Switching cards
does not forget events already shown, even if an earlier event is still
missing from the prefix.

For example, if the overlay shows events through `103` and the collector
adds `104` while that frame is displayed, `104` remains unread. Reading
the journal does not change notification acknowledgements.

If a read mark cannot be saved, `watch` shows the error even on another
card and retries on the next successful poll or on `r`. On normal exit,
it finishes pending marks (with one retry after an in-flight failure)
and reports any it could not save. These pending marks live only in the
running client; they are not persisted across restarts.
