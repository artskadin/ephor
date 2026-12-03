import { formatDuration, type JournalEntry } from "@ephorate/core";
import { Text } from "ink";
import type { ReactElement } from "react";
import stringWidth from "string-width";
import wrapAnsi from "wrap-ansi";
import {
  journalCheck,
  journalEntryKey,
  journalEventText,
  journalState,
  terminalText,
} from "./journal-text";
import { type TerminalRole, terminalStyle } from "./terminal-style";
import type { WatchPalette } from "./watch-theme";

interface TableProps {
  entries: readonly JournalEntry[];
  selectedKey: string | undefined;
  from: number;
  to: number;
  columns: number;
  rows: number;
  colour: boolean;
  palette: WatchPalette | undefined;
}

interface RowText {
  scope: string;
  check: string;
  state: string;
  fact: string;
  compactFact?: string;
  label?: "Measurement lost" | "Measurement resumed";
  role?: TerminalRole;
  unread: boolean;
}

const MARKERS = 4;
const MIN_FACT_WIDTH = 8;
const HEADINGS = [
  "UPDATED",
  "SCOPE",
  "CHECK",
  "STATE",
  "LAST OBSERVATION",
] as const;

export function JournalTable({
  entries,
  selectedKey,
  from,
  to,
  columns,
  rows,
  colour,
  palette,
}: TableProps): ReactElement {
  const selected = Math.max(
    0,
    entries.findIndex((entry) => journalEntryKey(entry) === selectedKey),
  );
  const showHeader = rows > 1;
  const count = rows - Number(showHeader);
  const first = Math.max(0, selected - count + 1);
  const visible = entries.slice(first, first + count);
  const dates = [
    utcParts(from * 1000).date,
    utcParts((to - 1) * 1000).date,
    ...visible.map((entry) => utcParts(entry.updatedAtMs).date),
  ];
  const sameDay = dates.every((date) => date === dates[0]);
  const sameYear = dates.every(
    (date) => date.slice(0, -6) === dates[0]?.slice(0, -6),
  );
  const updated = (entry: JournalEntry) => {
    const { date, time } = utcParts(entry.updatedAtMs);
    if (sameDay) return time;
    return `${sameYear ? date.slice(-5) : date} ${time}`;
  };
  const timeWidth = Math.max(
    HEADINGS[0].length,
    ...visible.map((entry) => updated(entry).length),
  );
  const checkWidth = 12;
  const stateWidth = 18;
  const factAndScope =
    columns - MARKERS - timeWidth - checkWidth - stateWidth - 4;
  const scopeWidth = Math.max(
    9,
    Math.min(12, factAndScope - HEADINGS[4].length),
  );
  const factWidth = factAndScope - scopeWidth;
  const wide = factWidth >= HEADINGS[4].length;
  const muted = terminalStyle("muted", colour, palette);
  const text = terminalStyle(undefined, colour, palette);
  const hasResumed =
    !wide &&
    visible.some(
      (entry) =>
        entry.kind === "incident" &&
        entry.incident.lastEvent.kind === "measurement_resumed",
    );
  const header = wide
    ? `${cell(HEADINGS[0], timeWidth)} ${cell(HEADINGS[1], scopeWidth)} ${cell(HEADINGS[2], checkWidth)} ${cell(HEADINGS[3], stateWidth)} ${HEADINGS[4]}`
    : `${cell(HEADINGS[0], timeWidth)} ${hasResumed ? "SCOPE · R=resumed" : "SCOPE/CHECK · FACT"}`;
  return (
    <>
      {showHeader && (
        <Text {...muted} wrap="truncate">
          {" ".repeat(MARKERS)}
          {header}
        </Text>
      )}
      {visible.map((entry, index) => {
        const row = rowText(entry);
        const key = journalEntryKey(entry);
        const prefix = `${first + index === selected ? ">" : " "} ${row.unread ? "*" : " "} `;
        const time = cell(updated(entry), timeWidth);
        const factStyle = terminalStyle(row.role, colour, palette);
        if (wide) {
          const label = observationLabel(row, factWidth);
          return (
            <Text key={key} {...text} wrap="truncate">
              {prefix}
              {time} {cell(row.scope, scopeWidth)} {cell(row.check, checkWidth)}{" "}
              {cell(row.state, stateWidth)} {label}
              <Text {...factStyle}>
                {clip(row.fact, factWidth - label.length)}
              </Text>
            </Text>
          );
        }
        const available = Math.max(1, columns - MARKERS - timeWidth - 2);
        const subjectText =
          entry.kind === "gap" ? row.scope : `${row.scope}/${row.check}`;
        const factSpace = Math.max(
          Math.ceil(available / 2),
          available - stringWidth(subjectText),
        );
        const fact =
          row.compactFact ??
          (row.label === "Measurement lost"
            ? "Measure lost"
            : row.state !== "Open"
              ? row.state
              : row.fact);
        const summary = clip(
          narrowObservation(entry, row, fact, factSpace),
          factSpace,
        );
        const subjectSpace = available - stringWidth(summary);
        const subject = clip(
          stringWidth(subjectText) > subjectSpace &&
            stringWidth(row.scope) <= subjectSpace
            ? row.scope
            : subjectText,
          subjectSpace,
        );
        return (
          <Text key={key} {...text} wrap="truncate">
            {prefix}
            {time} {subject} <Text {...factStyle}>{summary}</Text>
          </Text>
        );
      })}
    </>
  );
}

function narrowObservation(
  entry: JournalEntry,
  row: RowText,
  fact: string,
  width: number,
): string {
  if (entry.kind === "gap") {
    return stringWidth(fact) > width ? `Gap ${gapDuration(entry.gap)}` : fact;
  }
  if (row.label === "Measurement resumed") {
    const resumed = `Resumed ${fact}`;
    return stringWidth(resumed) <= width ? resumed : `R:${fact}`;
  }
  if (
    entry.incident.subject.kind === "measurement" &&
    entry.incident.state === "open" &&
    stringWidth(fact) + 2 + MIN_FACT_WIDTH <= width
  ) {
    return `${fact}: ${row.fact}`;
  }
  return fact;
}

function gapDuration(
  gap: Extract<JournalEntry, { kind: "gap" }>["gap"],
): string {
  return formatDuration((gap.toMs - gap.fromMs) / 1000);
}

function rowText(entry: JournalEntry): RowText {
  if (entry.kind === "gap") {
    const duration = gapDuration(entry.gap);
    return {
      scope: "Collector",
      check: "observations",
      state: "Gap ended",
      fact: `${duration} without recorded activity`,
      compactFact: `Gap ended ${duration}`,
      unread: false,
    };
  }
  const { lastEvent, subject, state, unread } = entry.incident;
  const row: RowText = {
    scope: terminalText(subject.nodeName),
    check: journalCheck(subject),
    state: journalState(state, subject),
    fact: journalEventText(lastEvent, subject, false),
    unread,
  };
  if (
    lastEvent.kind === "recovered" &&
    lastEvent.assessment.state === "healthy"
  ) {
    const { evidence } = lastEvent.assessment;
    if (evidence.kind === "network")
      row.compactFact = evidence.verdict === "ok" ? "Entry ok" : "Target ok";
  }
  if (lastEvent.kind === "measurement_lost") row.label = "Measurement lost";
  if (lastEvent.kind === "measurement_resumed")
    row.label = "Measurement resumed";
  if (
    lastEvent.kind !== "observation_stopped" &&
    lastEvent.assessment.state === "breached" &&
    lastEvent.assessment.evidence.kind !== "measurement"
  ) {
    const { evidence } = lastEvent.assessment;
    if (evidence.kind === "network") row.compactFact = evidence.verdict;
    if (evidence.kind === "threshold") {
      const quantity = row.fact.match(/^\S+(?: Mbit\/s)?/)?.[0];
      if (quantity !== undefined) row.compactFact = quantity;
    }
    row.role =
      lastEvent.assessment.severity === "critical" ? "critical" : "warning";
  }
  return row;
}

function observationLabel(row: RowText, width: number): string {
  if (row.label === undefined) return "";
  if (row.label.length + 2 + MIN_FACT_WIDTH <= width) return `${row.label}: `;
  return row.label === "Measurement resumed" ? "Resumed " : "Measure lost: ";
}

function utcParts(ms: number): { date: string; time: string } {
  const [date = "", time = ""] = new Date(ms).toISOString().split("T");
  return { date, time: time.slice(0, 5) };
}

function cell(text: string, width: number): string {
  const clipped = clip(text, width);
  return clipped + " ".repeat(width - stringWidth(clipped));
}

function clip(text: string, width: number): string {
  if (width <= 0) return "";
  if (stringWidth(text) <= width) return text;
  if (width === 1) return "…";
  const head =
    wrapAnsi(text, width - 1, { hard: true, trim: false })
      .split("\n")[0]
      ?.trimEnd() ?? "";
  return stringWidth(head) < width ? `${head}…` : "…";
}
