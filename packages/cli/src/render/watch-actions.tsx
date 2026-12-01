import { Box, Text } from "ink";
import type { ReactElement } from "react";
import { wrappedHeight } from "./status-table";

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
}: {
  lines: readonly (readonly WatchAction[])[];
  colour: boolean;
}): ReactElement {
  return (
    <Box flexDirection="column">
      {lines.map((line) => (
        <Text key={line[0]?.[0]} wrap="truncate">
          {line.map(([key, label], index) => (
            <Text key={key}>
              <Text dimColor={colour}>{index === 0 ? "[" : " · ["}</Text>
              <Text {...(colour ? { color: "cyan", bold: true } : {})}>
                {key}
              </Text>
              <Text dimColor={colour}>{`] ${label}`}</Text>
            </Text>
          ))}
        </Text>
      ))}
    </Box>
  );
}
