# The Journal tab in `ephor watch`

`watch` starts on **Nodes**. Press **Tab** to switch to **Journal**.
The journal shows one row per episode. `*` means the incident has unread
events; `>` is the current selection. An empty list says no incidents
were recorded in the selected period, not that all services worked.

| Key | Journal list |
| --- | --- |
| `↑` / `↓` or `k` / `j` | Select a card. Moving past the loaded cards fetches an older page. |
| `PgUp` / `PgDn` | Move by a screen of cards. |
| `Enter` | Open the selected card over the table. |
| `n` | Enter an exact node name, including an old name from the journal. An empty field selects all nodes. `Enter` applies, `Esc` cancels, `Ctrl-U` clears the field. |
| `p` | Cycle the rolling `24h`, `7d`, and `30d` windows. |
| `r` | Reload the newest page with the same filters. |
| `Tab` | Go back to Nodes. |
| `q` / `Ctrl-C` | Quit. In the node-name field, `q` is text. |

The first page refreshes on the watch poll. Once older pages are loaded
they keep their window and position; `r` returns to the newest page.

## Open a card without leaving Nodes

Nodes shows the collector's unread count across all stored history,
independent of the Journal filters:

```text
3 unread incidents · i to open · Tab for Journal
```

**`i`** opens the newest unread card over Nodes. **`←` / `→`** move
between cards in the unread queue. The queue keeps its original order
and members even after you read a card. Close it and press `i` again to
get a fresh queue. The line is a terminal notice, not a desktop
notification. If the collector does not support it, Nodes still works.

## Browse open cards

If opened with **Enter** in Journal, **`←` / `→`** follow the filtered
table order, including cards already read. At the end of a loaded
page, **`→`** loads the next page using the same filters and window.
**`Esc`** closes the overlay and, in Journal, selects the last open card.

**`↑` / `↓`** or **`k` / `j`** scroll events, and **`PgUp` / `PgDn`**
move by a page. At the end of a loaded page, moving forward loads the
next. **`r`** checks for newer events; the open card does not automatically
load them. Event times are shown in UTC.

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
