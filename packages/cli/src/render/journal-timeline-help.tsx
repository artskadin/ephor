import { Box, Text, useInput } from "ink";
import type { ReactElement } from "react";
import wrapAnsi from "wrap-ansi";
import type { JournalStore } from "./journal-store";
import { textLineIndex, textLineStarts } from "./journal-text";
import {
  INCIDENTS,
  type Mark,
  MIXED_GAP,
  OBSERVATIONS,
  PROBLEMS_LABEL,
} from "./journal-timeline";
import { terminalStyle } from "./terminal-style";
import { WatchActions, watchActionLines } from "./watch-actions";
import { moveOf } from "./watch-keys";
import type { WatchPalette } from "./watch-theme";

interface HelpRow {
  text: string;
  heading?: true;
  prefix?: { text: string; mark: Mark };
}

interface HelpLine {
  offset: number;
  text: string;
  heading?: true | undefined;
  marker?: { column: number; mark: Mark } | undefined;
}

function example(track: string, mark: Mark, text: string): HelpRow {
  return {
    prefix: { text: `  ${track.padEnd(12)} ${mark.symbol}    `, mark },
    text,
  };
}

function legendRows(entries: readonly [Mark, string, string][]): HelpRow[] {
  const width = Math.max(...entries.map(([, label]) => label.length));
  return entries.map(([mark, label, text]) => ({
    prefix: { text: `  ${mark.symbol}  ${label.padEnd(width)}  `, mark },
    text,
  }));
}

const HELP: readonly HelpRow[] = [
  {
    text: "Read one column at a time. Both rows describe the same UTC interval.",
  },
  { text: "" },
  example(
    PROBLEMS_LABEL,
    INCIDENTS.critical,
    "A critical problem was measured.",
  ),
  example(
    "Observations",
    OBSERVATIONS.full,
    "All expected checks returned complete results.",
  ),
  { text: "" },
  example(
    PROBLEMS_LABEL,
    INCIDENTS.none,
    "No warning or critical result was recorded.",
  ),
  example(
    "Observations",
    OBSERVATIONS.gap,
    "No results were confirmed. Health is unknown.",
  ),
  { text: "" },
  { heading: true, text: `${PROBLEMS_LABEL} — what did the checks find?` },
  { text: "Measurement errors appear in the journal, not on this track." },
  ...legendRows([
    [
      INCIDENTS.none,
      "No measured problem",
      "No warning or critical result was recorded.",
    ],
    [
      INCIDENTS.warn,
      "Warning",
      "A warning was measured; nothing critical was.",
    ],
    [
      INCIDENTS.critical,
      "Critical",
      "A critical result was measured at least once.",
    ],
  ]),
  { text: "" },
  { heading: true, text: "Observations — how much did we measure?" },
  ...legendRows([
    [
      OBSERVATIONS.full,
      "Full",
      "All expected checks gave complete results. No gap in collector activity was recorded.",
    ],
    [
      OBSERVATIONS.partial,
      "Partial",
      "Some results are known, but coverage is incomplete.",
    ],
    [
      OBSERVATIONS.gap,
      "Gap",
      "No confirmed results. Expected checks did not report, or there was a recorded gap in collector activity.",
    ],
    [
      MIXED_GAP,
      "Mixed with gap",
      "Results were recorded, but there was also a gap in collector activity during this interval.",
    ],
    [
      OBSERVATIONS.unknown,
      "Unknown",
      "Too little history to tell how much was measured.",
    ],
    [
      OBSERVATIONS.not_monitored,
      "Not monitored",
      "No matching checks were configured for this interval.",
    ],
  ]),
  { text: "" },
  { heading: true, text: "Time scale" },
  { text: "  Period  One symbol    Between ticks" },
  { text: "  24h     30 minutes    1 hour" },
  { text: "   7d      3 hours      6 hours" },
  { text: "  30d     12 hours      1 day" },
  { text: "" },
  {
    text: "A mark tells you what happened within an interval, not how long it lasted.",
  },
  {
    text: "Open an incident for exact event times. An open incident alone does not turn later intervals red.",
  },
];

export function JournalTimelineHelp({
  journal,
  offset,
  columns,
  rows,
  colour,
  palette,
  onQuit,
}: {
  journal: JournalStore;
  offset: number;
  columns: number;
  rows: number;
  colour: boolean;
  palette: WatchPalette | undefined;
  onQuit: () => void;
}): ReactElement {
  const width = Math.max(1, columns);
  const showTitle = rows > 1;
  const actions = watchActionLines(
    [
      ["Esc", "close"],
      ["↑↓", "scroll"],
      ["PgUp/PgDn", "page"],
      ["q", "quit"],
    ],
    width,
  ).slice(0, Math.max(1, rows - Number(showTitle) - 1));
  const available = Math.max(0, rows - Number(showTitle) - actions.length);
  const margin = available >= 3 ? 1 : 0;
  const budget = available - 2 * margin;
  const lines = helpLines(width);
  const lineStarts = lines.map((line) => line.offset);
  const first = Math.min(
    textLineIndex(lineStarts, offset),
    Math.max(0, lines.length - budget),
  );
  const text = terminalStyle(undefined, colour, palette);
  const heading = terminalStyle("action", colour, palette);

  useInput((input, key) => {
    if (key.escape) journal.back();
    else if (input === "q" || (key.ctrl && input === "c")) onQuit();
    else {
      const move = moveOf(input, key);
      if (move !== undefined && budget > 0)
        journal.moveTimelineHelp(move, { lineStarts, pageSize: budget });
    }
  });

  return (
    <Box flexDirection="column">
      {showTitle && (
        <Text {...heading} wrap="truncate">
          How to read the timeline
        </Text>
      )}
      <Box flexDirection="column" marginTop={margin} marginBottom={margin}>
        {lines.slice(first, first + budget).map((line) => (
          <Text
            key={line.offset}
            {...(line.heading ? heading : text)}
            wrap="truncate"
          >
            {line.marker ? (
              <>
                {line.text.slice(0, line.marker.column)}
                <Text
                  {...terminalStyle(line.marker.mark.role, colour, palette)}
                >
                  {line.marker.mark.symbol}
                </Text>
                {line.text.slice(
                  line.marker.column + line.marker.mark.symbol.length,
                )}
              </>
            ) : (
              line.text || " "
            )}
          </Text>
        ))}
      </Box>
      <WatchActions lines={actions} colour={colour} palette={palette} />
    </Box>
  );
}

function helpLines(width: number): HelpLine[] {
  const lines: HelpLine[] = [];
  let offset = 0;
  for (const { text, heading, prefix } of HELP) {
    const lead = prefix?.text ?? "";
    const markColumn = prefix ? lead.indexOf(prefix.mark.symbol) : -1;
    const separate = prefix !== undefined && width - lead.length < 20;
    if (separate) {
      for (const { text, offset: start } of wrapLines(lead.trimEnd(), width)) {
        const column = text.indexOf(prefix.mark.symbol);
        lines.push({
          text,
          offset: offset + start,
          marker: column >= 0 ? { column, mark: prefix.mark } : undefined,
        });
      }
    }
    const indent = " ".repeat(separate ? Math.min(4, width - 1) : lead.length);
    const wrapped = wrapLines(text, width - indent.length);
    for (const [index, { text: part, offset: start }] of wrapped.entries()) {
      const withPrefix = prefix !== undefined && !separate && index === 0;
      lines.push({
        text: `${withPrefix ? lead : indent}${part}`,
        // Anchor to the unwrapped text so a resize preserves the reading position.
        offset:
          offset +
          (withPrefix
            ? lead.length - lead.trimStart().length
            : lead.length + start),
        heading,
        marker: withPrefix
          ? { column: markColumn, mark: prefix.mark }
          : undefined,
      });
    }
    offset += lead.length + text.length + 1;
  }
  return lines;
}

function wrapLines(text: string, width: number): HelpLine[] {
  const wrapped = wrapAnsi(text, width, { hard: true, trim: false }).split(
    "\n",
  );
  const starts = textLineStarts(wrapped);
  return wrapped.flatMap((line, index) => {
    const content = line.trimStart();
    if (!content && text !== "") return [];
    const offset = (starts[index] ?? 0) + line.length - content.length;
    return [{ text: index === 0 ? line : content, offset }];
  });
}
