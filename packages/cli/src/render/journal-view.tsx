import {
  formatDuration,
  type IncidentEvent,
  type RecordedCoverageGap,
} from "@ephorate/core";
import { Box, Text, useInput } from "ink";
import { type ReactElement, useEffect } from "react";
import wrapAnsi from "wrap-ansi";
import type { JournalStore } from "./journal-store";
import {
  coverageGapWindow,
  journalDestination,
  journalEventText,
  journalState,
  journalSubject,
  journalTime,
  terminalText,
} from "./journal-text";
import { terminalStyle } from "./terminal-style";
import {
  type WatchAction,
  WatchActions,
  watchActionLines,
} from "./watch-actions";
import { moveOf } from "./watch-keys";
import type { WatchPalette } from "./watch-theme";

interface JournalProps {
  journal: JournalStore;
  snapshot: ReturnType<JournalStore["read"]>;
  columns: number;
  rows: number;
  afterFrame?: (() => Promise<void>) | undefined;
  colour: boolean;
  palette?: WatchPalette | undefined;
  pane: "list" | "detail";
  focused: boolean;
  onQuit: () => void;
}

export function JournalView({
  journal,
  snapshot,
  columns,
  rows,
  afterFrame,
  colour,
  palette,
  pane,
  focused,
  onQuit,
}: JournalProps): ReactElement {
  const { period, nodeContains, list, coverage } = snapshot;
  const textStyle = terminalStyle(undefined, colour, palette);
  const filterStyle = terminalStyle("action", colour, palette);
  const detail = pane === "detail" ? snapshot.detail : undefined;
  const browsingGaps = pane === "list" && coverage.open;
  const draft = pane === "list" ? snapshot.draft : undefined;
  const { readError } = focused ? snapshot : {};
  const { loading, error } = focused
    ? browsingGaps
      ? coverage
      : snapshot
    : { loading: false };
  const incident = detail?.data?.incident;
  const position = detail?.queue
    ? `Unread ${detail.queue.index + 1} of ${detail.queue.ids.length} · `
    : "";
  const heading = incident ? (
    `${position}#${incident.id} · ${journalSubject(incident.subject)} · ${journalState(incident.state)}${incident.unread ? " · unread" : ""}`
  ) : detail ? (
    `${position}Incident #${detail.id}`
  ) : (
    <>
      {browsingGaps ? (
        "Collector observation gaps"
      ) : (
        <>
          Node: <Text {...filterStyle}>{nodeContains ?? "all"}</Text>
        </>
      )}
      {" · Period: "}
      <Text {...filterStyle}>{period.label}</Text>
    </>
  );
  const destination = incident && journalDestination(incident.subject);
  const errorLabel = browsingGaps
    ? "Coverage gaps unavailable"
    : draft !== undefined
      ? "Node filter"
      : "Journal unavailable";
  const cards = list?.incidents ?? [];
  const gaps = coverage.list?.gaps ?? [];
  const actions: readonly WatchAction[] =
    draft !== undefined
      ? [
          ["Enter", "apply"],
          ["Esc", "cancel"],
          ["Ctrl-U", "clear"],
        ]
      : detail
        ? [
            ["Esc", "close"],
            ["←→", "incident"],
            ["↑↓", "events"],
            ["r", "new events"],
            ["q", "quit"],
            ["PgUp/PgDn", "page"],
          ]
        : browsingGaps
          ? [
              ["Esc", "incidents"],
              ...(gaps.length > 0 ? ([["↑↓", "scroll"]] as const) : []),
              ["p", "period"],
              ["r", "reload gaps"],
              ["Tab", "nodes"],
              ["q", "quit"],
              ...(gaps.length > 0 ? ([["PgUp/PgDn", "page"]] as const) : []),
            ]
          : [
              ...(cards.length
                ? ([
                    ["↑↓", "select"],
                    ["Enter", "open"],
                  ] as const)
                : []),
              ["n", "filter node"],
              ["p", "period"],
              ["Tab", "nodes"],
              ["q", "quit"],
              ["g", "gaps"],
              ["r", "reload list"],
              ...(cards.length ? ([["PgUp/PgDn", "page"]] as const) : []),
            ];

  // Reserve the header, footer and feedback before deciding which events fit.
  const width = Math.max(columns, 1);
  const available = Math.max(0, rows - 1);
  const hasData = detail
    ? detail.data !== undefined
    : browsingGaps
      ? coverage.list !== undefined
      : list !== undefined;
  const headers = [
    heading,
    ...(draft !== undefined
      ? [`Node filter: ${terminalText(draft)}_  (name or part; empty = all)`]
      : []),
    ...(destination ? [destination] : []),
    ...(error ? [`${errorLabel}: ${terminalText(error)}`] : []),
    ...(readError ? [terminalText(readError)] : []),
    ...(loading && !hasData ? ["Loading…"] : []),
  ];
  if (headers.length + 1 < available) {
    if (browsingGaps)
      headers.push("Intervals with no recorded collector activity.");
    else if (pane === "list" && draft === undefined) {
      const latest = coverage.list?.gaps[0];
      const matchesTable =
        !list ||
        (coverage.window?.from === list.from && coverage.window.to === list.to);
      if (matchesTable && !coverage.error && latest) {
        const duration = formatDuration((latest.toMs - latest.fromMs) / 1000);
        headers.push(
          `Last observation gap: ${duration} · ended ${journalTime(latest.toMs / 1000)}`,
        );
      } else {
        const preview = !matchesTable
          ? "loading…"
          : coverage.error
            ? "unavailable"
            : coverage.list
              ? "none recorded in this period"
              : "loading…";
        headers.push(`Coverage gaps: ${preview}`);
      }
    }
  }
  const top = headers.slice(0, available);
  const help = focused
    ? watchActionLines(actions, width).slice(
        0,
        Math.max(0, available - top.length - 1),
      )
    : [];
  const bodyRows = available - top.length - help.length;
  const timeline =
    detail?.data && incident
      ? eventPage(detail.data.events, detail.offset, bodyRows, (event) =>
          wrapped(
            `${journalTime(event.observedAt)}  ${journalEventText(event, incident.subject)}`,
            width,
          ),
        )
      : undefined;
  // Only spend space on incident margins after fitting complete events.
  const spareRows = bodyRows - (timeline?.lines.length ?? 0);
  const contentMargin = detail && spareRows > 0 ? 1 : 0;
  const actionsMargin =
    help.length > 0 &&
    (detail
      ? spareRows > contentMargin
      : bodyRows > (draft === undefined ? 1 : 0))
      ? 1
      : 0;
  const budget = detail ? bodyRows : bodyRows - actionsMargin;
  const gapPage = browsingGaps
    ? coverageRows(gaps, coverage.selectedId, width, budget)
    : undefined;
  // Depend on the complete event IDs, not on a fetched page or a snapshot object.
  const visible = timeline?.ids.join(",") ?? "";
  const incidentId = incident?.id;
  useEffect(() => {
    if (incidentId === undefined || visible === "") return;
    let cancelled = false;
    // A React commit may wait for Ink's throttled stdout render.
    void Promise.resolve()
      .then(async () => {
        await afterFrame?.();
        if (!cancelled) journal.saw(incidentId, visible.split(",").map(Number));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [journal, incidentId, visible, afterFrame]);

  useInput(
    (input, key) => {
      if (key.ctrl && input === "c") {
        onQuit();
        return;
      }
      const currentDraft = journal.read().draft;
      if (currentDraft !== undefined) {
        if (key.escape) journal.back();
        else if (key.return) journal.applyFilter();
        else if (key.backspace || key.delete)
          journal.editFilter(currentDraft.slice(0, -1));
        else if (key.ctrl && input === "u") journal.editFilter("");
        else if (!key.ctrl && !key.meta) {
          // Ink can deliver a tab and following text in one input chunk.
          const text = input.replaceAll("\t", "");
          if (text && !/[\p{Cc}\p{Cf}]/u.test(text)) {
            journal.editFilter(currentDraft + text);
          }
        }
        return;
      }
      if (input === "q") onQuit();
      else if (key.escape) journal.back();
      else if (input === "r") journal.refresh();
      else if (detail && key.leftArrow) journal.nextIncident(-1);
      else if (detail && key.rightArrow) journal.nextIncident(1);
      else if (!detail && !browsingGaps && input === "g")
        journal.openCoverage();
      else if (!detail && !browsingGaps && key.return) journal.openSelected();
      else if (!detail && !browsingGaps && input === "n") journal.beginFilter();
      else if (!detail && input === "p") journal.nextPeriod();
      else {
        const move = moveOf(input, key);
        if (move !== undefined)
          journal.move(
            move,
            (gapPage?.count ?? timeline?.ids.length) || budget,
          );
      }
    },
    { isActive: focused },
  );

  const selected = Math.max(
    0,
    cards.findIndex(({ id }) => id === snapshot.selectedId),
  );
  const first = Math.max(0, selected - budget + 1);
  let content: string[] = [];
  if (draft === undefined && budget > 0) {
    if (detail) {
      content = timeline?.lines ?? [];
      if (detail.data && !content.length && !loading) content = ["No events."];
    } else if (gapPage) {
      content = gapPage.lines;
      if (!content.length && coverage.list && !error)
        content = ["No collector gaps recorded in this period."];
    } else if (cards.length > 0) {
      content = cards.slice(first, first + budget).map((card, index) => {
        const cursor = first + index === selected ? ">" : " ";
        const unread = card.unread ? "*" : " ";
        const repeatsRecovery =
          card.state === "recovered" && card.lastEvent.kind === "recovered";
        const preview = journalEventText(
          card.lastEvent,
          card.subject,
          !repeatsRecovery,
        );
        return `${cursor} ${unread} #${card.id}  ${journalState(card.state)}  ${journalSubject(card.subject)}  ${preview}`;
      });
    } else if (list && !error) {
      content = ["No incidents recorded in this period."];
    }
  }

  return (
    <Box flexDirection="column">
      {top.map((text, index) => (
        <Text key={`top-${index}`} {...textStyle} wrap="truncate">
          {text}
        </Text>
      ))}
      {content.length > 0 && (
        <Box flexDirection="column" marginTop={contentMargin}>
          {content.map((text, index) => (
            <Text key={`row-${index}`} {...textStyle} wrap="truncate">
              {text}
            </Text>
          ))}
        </Box>
      )}
      {help.length > 0 && (
        <Box
          marginTop={
            content.length > 0 || draft !== undefined ? actionsMargin : 0
          }
        >
          <WatchActions lines={help} colour={colour} palette={palette} />
        </Box>
      )}
    </Box>
  );
}

function wrapped(text: string, width: number): string[] {
  return wrapAnsi(text, width, { hard: true, trim: false }).split("\n");
}

function coverageRows(
  gaps: readonly RecordedCoverageGap[],
  selectedId: number | undefined,
  width: number,
  budget: number,
): { lines: string[]; count: number } {
  if (!gaps.length || budget <= 0) return { lines: [], count: 0 };
  const selected = Math.max(
    0,
    gaps.findIndex(({ id }) => id === selectedId),
  );
  const linesAt = (index: number): string[] => {
    const gap = gaps[index];
    if (!gap) return [];
    const marker = index === selected ? ">" : " ";
    const reason =
      gap.reason === "restart"
        ? "Inferred at startup"
        : "Between collector ticks";
    return wrapped(`${marker} ${coverageGapWindow(gap)} · ${reason}`, width);
  };
  const lines = linesAt(selected).slice(0, budget);
  let count = 1;
  for (let index = selected - 1; index >= 0 && lines.length < budget; index--) {
    const preceding = linesAt(index);
    if (lines.length + preceding.length > budget) break;
    lines.unshift(...preceding);
    count++;
  }
  for (
    let index = selected + 1;
    index < gaps.length && lines.length < budget;
    index++
  ) {
    const following = linesAt(index);
    if (lines.length + following.length > budget) break;
    lines.push(...following);
    count++;
  }
  return { lines, count };
}

function eventPage(
  events: readonly IncidentEvent[],
  offset: number,
  budget: number,
  linesFor: (event: IncidentEvent) => readonly string[],
): { lines: string[]; ids: number[] } {
  const lines: string[] = [];
  const ids: number[] = [];
  if (budget <= 0) return { lines, ids };
  for (const event of events.slice(offset)) {
    const rows = linesFor(event);
    if (lines.length + rows.length > budget) {
      if (lines.length === 0)
        lines.push(
          `Event #${event.id} does not fit. Enlarge the terminal to read it.`,
        );
      break;
    }
    lines.push(...rows);
    ids.push(event.id);
  }
  return { lines, ids };
}
