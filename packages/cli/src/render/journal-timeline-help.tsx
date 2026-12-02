import { Box, Text, useInput } from "ink";
import type { ReactElement } from "react";
import wrapAnsi from "wrap-ansi";
import type { JournalStore } from "./journal-store";
import { textLineIndex, textLineStarts } from "./journal-text";
import { terminalStyle } from "./terminal-style";
import { WatchActions, watchActionLines } from "./watch-actions";
import { moveOf } from "./watch-keys";
import type { WatchPalette } from "./watch-theme";

const HELP = [
  "Ruler",
  "Each symbol covers the duration in the timeline heading. A ruler tick can span several symbols.",
  "Short labels omit seconds; the heading gives the exact UTC range. An interval includes its start, but not its end.",
  "A symbol summarizes the whole interval. Open the incident card for the time of a specific event.",
  "Incidents",
  "─ no recorded breach: the journal has no measured breach in this interval. That does not establish health.",
  "▲ warning: a warning was measured in this interval.",
  "! critical: a critical breach was measured in this interval. An open incident or measurement error alone does not count.",
  "Observations",
  "━ full: all expected checks gave complete results, with no collector gap. A measured failure also counts as a result.",
  "▒ partial: some results are known, but coverage is incomplete. For example, four of five nodes reported.",
  "░ gap: no confirmed results, with a recorded collector gap or expected checks that did not report. This does not establish a node outage.",
  "▓ mixed with gap: the interval contains observations and a recorded collector gap.",
  "? unknown: history is insufficient to determine coverage. The historical schedule or retained results may be missing.",
  "· not monitored: the recorded configuration had no checks in scope throughout this interval.",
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
  const { lines, lineStarts } = helpLines(width);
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
          Timeline help
        </Text>
      )}
      <Box flexDirection="column" marginTop={margin} marginBottom={margin}>
        {lines.slice(first, first + budget).map((line, index) => (
          <Text key={first + index} {...text} wrap="truncate">
            {line || " "}
          </Text>
        ))}
      </Box>
      <WatchActions lines={actions} colour={colour} palette={palette} />
    </Box>
  );
}

function helpLines(width: number): { lines: string[]; lineStarts: number[] } {
  const lines: string[] = [];
  const lineStarts: number[] = [];
  let offset = 0;
  for (const paragraph of HELP) {
    if (lines.length > 0) {
      // The paragraph separator has its own offset, independent of wrapping.
      lines.push("");
      lineStarts.push(offset);
      offset++;
    }
    const wrapped = wrapAnsi(paragraph, width, {
      hard: true,
      trim: false,
    }).split("\n");
    lines.push(...wrapped);
    lineStarts.push(...textLineStarts(wrapped).map((start) => offset + start));
    offset += paragraph.length;
  }
  return { lines, lineStarts };
}
