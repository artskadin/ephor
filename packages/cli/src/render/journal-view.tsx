import type { IncidentEvent } from "@ephorate/core";
import { Box, Text, useInput } from "ink";
import { type ReactElement, useEffect } from "react";
import wrapAnsi from "wrap-ansi";
import type { JournalStore } from "./journal-store";
import { JournalTable } from "./journal-table";
import {
  coverageGapWindow,
  journalDestination,
  journalEventText,
  journalState,
  journalSubject,
  journalTime,
  terminalText,
  textLineIndex,
  textLineStarts,
} from "./journal-text";
import {
  JournalTimelineChart,
  TIMELINE_MIN_COLUMNS,
  TIMELINE_ROWS,
} from "./journal-timeline";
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
  const { period, nodeContains, list, gapsOnly, timelineEnabled } = snapshot;
  const shownPeriod = list?.scope.period ?? period.label;
  const shownNode = list ? list.scope.nodeContains : nodeContains;
  const shownGapsOnly = list?.gapsOnly ?? gapsOnly;
  const textStyle = terminalStyle(undefined, colour, palette);
  const filterStyle = terminalStyle("action", colour, palette);
  const detail = pane === "detail" ? snapshot.detail : undefined;
  const gap = pane === "detail" ? snapshot.gapDetail : undefined;
  const draft = pane === "list" ? snapshot.draft : undefined;
  const { readError } = focused ? snapshot : {};
  const { loading, error } = focused ? snapshot : { loading: false };
  const incident = detail?.data?.incident;
  const position = detail?.queue
    ? `Unread ${detail.queue.index + 1} of ${detail.queue.ids.length} · `
    : "";
  const heading = incident ? (
    `${position}#${incident.id} · ${journalSubject(incident.subject)} · ${journalState(incident.state, incident.subject)}${incident.unread ? " · unread" : ""} · Live`
  ) : detail ? (
    `${position}Incident #${detail.id}`
  ) : gap ? (
    `Gap #${gap.id} · Collector / observations`
  ) : (
    <>
      Node: <Text {...filterStyle}>{shownNode ?? "all"}</Text>
      {" · Period: "}
      <Text {...filterStyle}>{shownPeriod}</Text>
      {shownGapsOnly ? " · Gaps only" : ""}
      {loading &&
      list &&
      (shownPeriod !== period.label ||
        shownNode !== nodeContains ||
        shownGapsOnly !== gapsOnly)
        ? " · updating"
        : ""}
    </>
  );
  const destination = incident && journalDestination(incident.subject);
  const errorLabel =
    draft !== undefined ? "Node filter" : "Journal unavailable";
  const entries = list?.entries ?? [];
  const actions: readonly WatchAction[] =
    draft !== undefined
      ? [
          ["Enter", "apply"],
          ["Esc", "cancel"],
          ["Ctrl-U", "clear"],
        ]
      : gap
        ? [
            ["Esc", "close"],
            ["←→", "row"],
            ["q", "quit"],
          ]
        : detail
          ? [
              ["Esc", "close"],
              ["←→", detail.queue ? "incident" : "row"],
              ["↑↓", "scroll"],
              ["r", "new events"],
              ["q", "quit"],
              ["PgUp/PgDn", "page"],
            ]
          : [
              ...(gapsOnly ? ([["Esc", "all entries"]] as const) : []),
              ...(entries.length
                ? ([
                    ["↑↓", "select"],
                    ["Enter", "open"],
                  ] as const)
                : []),
              ["n", "filter node"],
              ["p", "period"],
              ["Tab", "nodes"],
              ["q", "quit"],
              ...(gapsOnly ? [] : ([["g", "gaps only"]] as const)),
              ["r", "reload list"],
              ...(entries.length ? ([["PgUp/PgDn", "page"]] as const) : []),
            ];

  // Reserve the header, footer and feedback before deciding which events fit.
  const width = Math.max(columns, 1);
  const available = Math.max(0, rows - 1);
  const hasData = detail
    ? detail.data !== undefined
    : gap !== undefined || list !== undefined;
  const headers = [
    heading,
    ...(draft !== undefined
      ? [`Node filter: ${terminalText(draft)}_  (name or part; empty = all)`]
      : []),
    ...(error ? [`${errorLabel}: ${terminalText(error)}`] : []),
    ...(readError ? [terminalText(readError)] : []),
    ...(loading && !hasData ? ["Loading…"] : []),
  ];
  const top = headers.slice(0, detail ? Math.max(0, available - 2) : available);
  const help = focused
    ? watchActionLines(actions, width).slice(
        0,
        Math.max(0, available - top.length - 1),
      )
    : [];
  const eventLines = (event: IncidentEvent) =>
    wrapped(
      `${journalTime(event.observedAt)}  ${incident ? journalEventText(event, incident.subject) : ""}`,
      width,
    );
  const addressLines = destination ? wrapped(destination, width) : [];
  // Keep the address position in the text, not in rows that change on resize.
  const addressLineStarts = textLineStarts(addressLines);
  const availableBody = available - top.length - help.length;
  const firstEvent = detail?.data?.events[detail.offset];
  const eventRows =
    firstEvent === undefined ? 1 : eventLines(firstEvent).length;
  const addressInBody =
    addressLines.length > 0 &&
    addressLines.length + Math.min(eventRows, availableBody) > availableBody;
  if (!addressInBody && addressLines.length > 0)
    top.splice(1, 0, ...addressLines);
  const bodyRows = available - top.length - help.length;
  const showAddress =
    addressInBody && detail?.offset === 0 && detail.addressOffset !== null;
  const addressOffset = Math.min(
    textLineIndex(addressLineStarts, detail?.addressOffset),
    Math.max(0, addressLines.length - bodyRows),
  );
  const timeline =
    detail?.data && incident && !showAddress
      ? eventPage(detail.data.events, detail.offset, bodyRows, eventLines)
      : undefined;
  // Only spend space on incident margins after fitting complete events.
  const addressPage = showAddress
    ? addressLines.slice(addressOffset, addressOffset + bodyRows)
    : [];
  const spareRows = bodyRows - (timeline?.lines.length ?? addressPage.length);
  const contentMargin = detail && spareRows > 0 ? 1 : 0;
  const actionsMargin =
    help.length > 0 &&
    (detail
      ? spareRows > contentMargin
      : bodyRows > (draft === undefined ? 1 : 0))
      ? 1
      : 0;
  const budget = detail ? bodyRows : bodyRows - actionsMargin;
  const timelineRoom =
    width >= TIMELINE_MIN_COLUMNS && budget >= TIMELINE_ROWS + 3;
  useEffect(() => {
    if (pane === "list" && focused) journal.setTimelineEnabled(timelineRoom);
  }, [journal, pane, focused, timelineRoom]);
  const chart = list?.timeline;
  const showChart =
    pane === "list" &&
    draft === undefined &&
    list !== undefined &&
    timelineEnabled &&
    timelineRoom;
  const timelineData =
    showChart && chart && "data" in chart ? chart.data : undefined;
  const canOpenTimelineHelp = timelineData !== undefined && !snapshot.loading;
  const chartRows = showChart
    ? chart && "error" in chart
      ? 1
      : TIMELINE_ROWS
    : 0;
  const tableBudget = budget - chartRows;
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
      else if ((detail || gap) && key.leftArrow) journal.moveCard(-1);
      else if ((detail || gap) && key.rightArrow) journal.moveCard(1);
      else if (gap) return;
      else if (canOpenTimelineHelp && input === "h") journal.openTimelineHelp();
      else if (!detail && input === "g") journal.filterGaps();
      else if (!detail && key.return) journal.openSelected();
      else if (!detail && input === "n") journal.beginFilter();
      else if (!detail && input === "p") journal.nextPeriod();
      else {
        const move = moveOf(input, key);
        if (move !== undefined)
          journal.move(
            move,
            timeline?.ids.length || Math.max(1, tableBudget - 1),
            addressInBody && bodyRows > 0
              ? { lineStarts: addressLineStarts, pageSize: bodyRows }
              : undefined,
          );
      }
    },
    { isActive: focused },
  );

  const showTable =
    !detail &&
    !gap &&
    draft === undefined &&
    list &&
    tableBudget > 0 &&
    entries.length > 0;
  let content: string[] = [];
  if (draft === undefined && budget > 0) {
    if (detail) {
      content = showAddress ? addressPage : (timeline?.lines ?? []);
      if (detail.data && !content.length && !loading) content = ["No events."];
    } else if (gap) {
      content = [
        ...wrapped(coverageGapWindow(gap), width),
        gap.reason === "restart"
          ? "Inferred at startup"
          : "Between collector ticks",
        ...wrapped("Interval without recorded collector activity.", width),
      ].slice(0, budget);
    } else if (list && entries.length === 0 && !error) {
      content = [
        gapsOnly
          ? "No collector gaps recorded in this period."
          : "No incidents or collector gaps recorded in this period.",
      ];
    }
  }

  return (
    <Box flexDirection="column">
      {top.map((text, index) => (
        <Text key={`top-${index}`} {...textStyle} wrap="truncate">
          {index === 0 && pane === "list" && timelineData === undefined
            ? "UTC · "
            : ""}
          {text}
        </Text>
      ))}
      {showChart &&
        (timelineData ? (
          <JournalTimelineChart
            data={timelineData}
            period={shownPeriod}
            showHelp={canOpenTimelineHelp}
            colour={colour}
            palette={palette}
          />
        ) : (
          <Box height={chartRows}>
            <Text {...textStyle} wrap="truncate">
              {chart && "error" in chart
                ? `Timeline unavailable: ${terminalText(chart.error)}`
                : "Loading timeline…"}
            </Text>
          </Box>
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
      {showTable && (
        <JournalTable
          entries={entries}
          selectedKey={snapshot.selectedKey}
          from={list.from}
          to={list.to}
          columns={width}
          rows={tableBudget}
          colour={colour}
          palette={palette}
        />
      )}
      {help.length > 0 && (
        <Box
          marginTop={
            content.length > 0 || showTable || draft !== undefined
              ? actionsMargin
              : 0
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
