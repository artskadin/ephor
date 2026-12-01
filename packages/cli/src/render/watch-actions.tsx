import { Box, Text } from "ink";
import type { ReactElement } from "react";
import { wrappedHeight } from "./status-table";
import { terminalStyle } from "./terminal-style";
import type { WatchPalette } from "./watch-theme";

export type WatchAction = readonly [key: string, label: string];

export function watchActionLines(
  actions: readonly WatchAction[],
  columns: number,
): WatchAction[][] {
  const lines: WatchAction[][] = [];
  let line: WatchAction[] = [];
  let text = "";
  for (const action of actions) {
    const [key, label] = action;
    const hint = `[${key}] ${label}`;
    const candidate = text ? `${text} · ${hint}` : hint;
    // Measure plain text in terminal cells, then style the key separately.
    if (line.length && wrappedHeight(candidate, columns) > 1) {
      lines.push(line);
      line = [];
      text = hint;
    } else {
      text = candidate;
    }
    line.push(action);
  }
  if (line.length) lines.push(line);
  return lines;
}

export function WatchActions({
  lines,
  colour,
  palette,
}: {
  lines: readonly (readonly WatchAction[])[];
  colour: boolean;
  palette?: WatchPalette | undefined;
}): ReactElement {
  const muted = terminalStyle("muted", colour, palette);
  const action = terminalStyle("action", colour, palette);
  return (
    <Box flexDirection="column">
      {lines.map((line) => (
        <Text key={line[0]?.[0]} wrap="truncate">
          {line.map(([key, label], index) => (
            <Text key={key}>
              <Text {...muted}>{index === 0 ? "[" : " · ["}</Text>
              <Text {...action}>{key}</Text>
              <Text {...muted}>{`] ${label}`}</Text>
            </Text>
          ))}
        </Text>
      ))}
    </Box>
  );
}
