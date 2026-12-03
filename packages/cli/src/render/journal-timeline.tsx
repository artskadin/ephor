import {
  formatDuration,
  type JournalTimeline,
  type JournalTimelineQuery,
  TIMELINE_BUCKET_SECONDS,
  type TimelineBucket,
} from "@ephorate/core";
import { Box, Text } from "ink";
import type { ReactElement } from "react";
import { type TerminalRole, terminalStyle } from "./terminal-style";
import type { WatchPalette } from "./watch-theme";

const LABEL_WIDTH = 12;
export const TIMELINE_MIN_COLUMNS = 80;
export const TIMELINE_ROWS = 8;
export const PROBLEMS_LABEL = "Problems";

export const INCIDENTS = {
  none: { symbol: "─", role: "muted" },
  warn: { symbol: "▲", role: "warning" },
  critical: { symbol: "!", role: "critical" },
} as const satisfies Record<TimelineBucket["incident"], Mark>;

export const OBSERVATIONS = {
  full: { symbol: "━", role: "success" },
  partial: { symbol: "▒", role: "warning" },
  gap: { symbol: "░", role: "muted" },
  unknown: { symbol: "?", role: "muted" },
  not_monitored: { symbol: "·", role: "muted" },
} as const satisfies Record<TimelineBucket["observations"], Mark>;

export const MIXED_GAP: Mark = { symbol: "▓", role: "warning" };
const SYMBOLS_PER_TICK = 2;
const AXIS_LABEL_STEPS = {
  "24h": 12,
  "7d": 8,
  "30d": 10,
} as const;

export interface Mark {
  symbol: string;
  role: TerminalRole;
}

interface TimelineProps {
  data: JournalTimeline;
  period: JournalTimelineQuery["period"];
  showHelp: boolean;
  colour: boolean;
  palette: WatchPalette | undefined;
}

interface AxisLabel {
  tick: number;
  padding: number;
  text: string;
}

export function JournalTimelineChart({
  data,
  period,
  showHelp,
  colour,
  palette,
}: TimelineProps): ReactElement {
  const muted = terminalStyle("muted", colour, palette);
  const accent = terminalStyle("action", colour, palette);
  const text = terminalStyle(undefined, colour, palette);
  const start = utc(data.from);
  const end = utc(data.to);
  const { labels, ticks } = axis(data, period);
  const labelledTicks = new Set(labels.map(({ tick }) => tick));
  const legendEntry = ({ symbol, role }: Mark, caption: string) => (
    <>
      <Text {...terminalStyle(role, colour, palette)}>{symbol}</Text>
      <Text {...muted}> {caption}</Text>
    </>
  );
  return (
    <Box flexDirection="column" marginBottom={1}>
      <Text {...muted} wrap="truncate">
        {label("Timeline")}
        {`${start.date} ${start.clock} → ${end.date} ${end.clock} UTC · ${formatDuration(TIMELINE_BUCKET_SECONDS[period])} per symbol`}
      </Text>
      <Text wrap="truncate">
        {labels.map(({ tick, padding, text: stamp }) => (
          <Text key={tick}>
            {" ".repeat(padding)}
            <Text {...accent}>{stamp}</Text>
          </Text>
        ))}
      </Text>
      <Text wrap="truncate">
        <Text {...muted}>
          {label(
            `${formatDuration(TIMELINE_BUCKET_SECONDS[period] * SYMBOLS_PER_TICK)} ticks`,
          )}
        </Text>
        {ticks.map((symbol, tick) => (
          <Text key={tick} {...(labelledTicks.has(tick) ? accent : muted)}>
            {symbol}
          </Text>
        ))}
      </Text>
      <Text {...text} wrap="truncate">
        {label(PROBLEMS_LABEL)}
        {data.buckets.map(({ from, incident }) => (
          <Text
            key={from}
            {...terminalStyle(INCIDENTS[incident].role, colour, palette)}
          >
            {INCIDENTS[incident].symbol}
          </Text>
        ))}
      </Text>
      <Text {...text} wrap="truncate">
        {label("Observations")}
        {data.buckets.map((bucket) => {
          const value =
            bucket.collectorGap && bucket.observations === "partial"
              ? MIXED_GAP
              : OBSERVATIONS[bucket.observations];
          return (
            <Text
              key={bucket.from}
              {...terminalStyle(value.role, colour, palette)}
            >
              {value.symbol}
            </Text>
          );
        })}
      </Text>
      <Text wrap="truncate">
        {legendEntry(INCIDENTS.none, "no measured problem")}{" "}
        {legendEntry(INCIDENTS.warn, "warning")}{" "}
        {legendEntry(INCIDENTS.critical, "critical")}
        <Text {...muted}> · Measurement errors excluded</Text>
      </Text>
      <Text wrap="truncate">
        {legendEntry(OBSERVATIONS.full, "full")}{" "}
        {legendEntry(OBSERVATIONS.partial, "partial")}{" "}
        {legendEntry(OBSERVATIONS.gap, "gap")}{" "}
        {legendEntry(MIXED_GAP, "mixed with gap")}{" "}
        {legendEntry(OBSERVATIONS.unknown, "unknown")}{" "}
        {legendEntry(OBSERVATIONS.not_monitored, "not monitored")}
        {showHelp && (
          <>
            {"  "}
            <Text {...accent}>[h]</Text>
            <Text {...muted}> help</Text>
          </>
        )}
      </Text>
    </Box>
  );
}

function label(text: string): string {
  return `${text.padEnd(LABEL_WIDTH)} `;
}

function utc(seconds: number): { date: string; clock: string } {
  const [date = "", time = ""] = new Date(seconds * 1000)
    .toISOString()
    .split("T");
  return { date, clock: time.slice(0, 8) };
}

function axis(
  { to, buckets }: JournalTimeline,
  period: JournalTimelineQuery["period"],
): { labels: AxisLabel[]; ticks: string[] } {
  const step = AXIS_LABEL_STEPS[period];
  const points = buckets.flatMap(({ from }, index) =>
    index % step === 0 ? [{ at: index, time: from }] : [],
  );
  // The right tick is just past the last cell, at the exclusive bound.
  points.push({ at: buckets.length, time: to });
  const ticks: string[] = Array.from(
    { length: buckets.length + 1 },
    (_, index) => (index % SYMBOLS_PER_TICK === 0 ? "┬" : "─"),
  );
  ticks[0] = "├";
  ticks[buckets.length] = "┤";
  const labels: AxisLabel[] = [];
  let usedColumns = 0;
  let previousDate: string | undefined;
  for (const { at, time } of points) {
    const stamp = utc(time);
    const day = stamp.date.slice(-5);
    const clock = stamp.clock.slice(0, 5);
    const text =
      period !== "24h"
        ? day
        : previousDate !== undefined && stamp.date !== previousDate
          ? `${day}·${clock}`
          : clock;
    const anchor = period === "24h" ? text.lastIndexOf(":") : text.indexOf("-");
    const start = LABEL_WIDTH + 1 + at - anchor;
    if (at !== 0 && start <= usedColumns) continue;
    labels.push({ tick: at, padding: start - usedColumns, text });
    usedColumns = start + text.length;
    previousDate = stamp.date;
    if (at > 0 && at < buckets.length) ticks[at] = "┳";
  }
  return { labels, ticks };
}
