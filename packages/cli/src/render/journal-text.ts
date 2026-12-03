import type {
  CountryEvidence,
  IncidentDetailResponse,
  IncidentEvent,
  IncidentSubject,
  JournalEntry,
  RecordedCoverageGap,
} from "@ephorate/core";

const STATES = {
  open: "Open",
  recovered: "Recovered",
  observation_stopped: "Monitoring stopped",
} as const;
const EVENTS = {
  opened: "Opened",
  changed: "Changed",
  measurement_lost: "Measurement lost",
  measurement_resumed: "Measurement resumed",
  observation_stopped: "Observation stopped",
} as const;

export function journalState(
  state: IncidentDetailResponse["incident"]["state"],
  subject: IncidentSubject,
): string {
  if (subject.kind === "measurement" && state !== "observation_stopped") {
    return state === "recovered" ? "Data back" : "No data";
  }
  return STATES[state];
}

export function journalSubject(subject: IncidentSubject): string {
  return `${terminalText(subject.nodeName)} / ${journalCheck(subject)}`;
}

export function journalCheck(subject: IncidentSubject): string {
  let check: string;
  if (subject.kind === "network") {
    check = subject.endpoint.name;
  } else {
    switch (subject.check.kind) {
      case "threshold":
        check = subject.check.metric
          .replace(/^system\./u, "")
          .replace(/_percent$/u, "");
        break;
      case "port_audit":
        check = "ports";
        break;
      case "endpoint":
        check = `${subject.check.endpoint.name} measurement`;
        break;
      case "probe":
        check = `${subject.check.probe} measurement`;
        break;
      case "port_inventory":
        check = "port inventory";
        break;
    }
  }
  return terminalText(check);
}

export function journalEntryKey(entry: JournalEntry): string {
  const id = entry.kind === "incident" ? entry.incident.id : entry.gap.id;
  return `${entry.kind}:${id}`;
}

export function journalPrecedes(
  newer: JournalEntry,
  older: JournalEntry,
): boolean {
  const newerId =
    newer.kind === "incident" ? newer.incident.lastEventId : newer.gap.id;
  const olderId =
    older.kind === "incident" ? older.incident.lastEventId : older.gap.id;
  return (
    newer.updatedAtMs > older.updatedAtMs ||
    (newer.updatedAtMs === older.updatedAtMs && newerId > olderId)
  );
}

export function journalDestination(
  subject: IncidentSubject,
): string | undefined {
  const endpoint =
    subject.kind === "network"
      ? subject.endpoint
      : subject.kind === "measurement" && subject.check.kind === "endpoint"
        ? subject.check.endpoint
        : undefined;
  return endpoint === undefined
    ? undefined
    : terminalText(
        `${endpoint.transport.toUpperCase()} ${endpoint.destination}`,
      );
}

export function journalEventText(
  event: IncidentEvent,
  subject: IncidentSubject,
  includeKind = true,
): string {
  const eventLabel =
    event.kind === "recovered"
      ? journalState(event.kind, subject)
      : EVENTS[event.kind];
  const label = includeKind ? `${eventLabel}: ` : "";
  if (event.kind === "observation_stopped") {
    return `${label}${event.reason === "rule_changed" ? "observation rule changed" : "check no longer monitored"}`;
  }
  const { evidence } = event.assessment;
  switch (evidence.kind) {
    case "network":
      return terminalText(
        `${label}${evidence.verdict} · ${countriesText(evidence.countries)}`,
      );
    case "threshold": {
      const check =
        subject.kind === "system" && subject.check.kind === "threshold"
          ? subject.check
          : undefined;
      const unit = check?.metric.endsWith("_percent")
        ? "%"
        : check?.metric.endsWith("_mbps")
          ? " Mbit/s"
          : "";
      const level =
        event.assessment.state === "breached"
          ? event.assessment.severity
          : undefined;
      const bound = level === undefined ? undefined : check?.threshold[level];
      const comparison =
        bound === undefined
          ? ""
          : ` ${check?.threshold.worseWhen ?? "past"} ${level === "warn" ? "warning" : "critical"} threshold ${bound}${unit}`;
      return `${label}${evidence.value}${unit}${comparison}`;
    }
    case "port_audit": {
      const changes = [
        ...(evidence.missing.length
          ? [`missing ${evidence.missing.join(", ")}`]
          : []),
        ...(evidence.undeclared.length
          ? [`extra ${evidence.undeclared.join(", ")}`]
          : []),
      ];
      return `${label}${changes.length ? changes.join("; ") : "ports match configuration"}`;
    }
    case "measurement": {
      const reason = (evidence.detail ?? evidence.reason).replaceAll("_", " ");
      const coverage = evidence.countries?.length
        ? ` · ${countriesText(evidence.countries)}`
        : "";
      return terminalText(`${label}${reason}${coverage}`);
    }
  }
}

export function journalTime(seconds: number): string {
  return new Date(seconds * 1000)
    .toISOString()
    .replace("T", " ")
    .replace(".000Z", "Z");
}

export function coverageGapWindow({
  fromMs,
  toMs,
}: RecordedCoverageGap): string {
  const stamp = (ms: number) =>
    new Date(ms)
      .toISOString()
      .replace("T", " ")
      .replace(/\.000Z$/, "Z");
  return `${stamp(fromMs)} → ${stamp(toMs)}`;
}

/** Evidence may contain SSH stderr or text from a remote collector. */
export function terminalText(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ");
}

export function textLineStarts(lines: readonly string[]): number[] {
  let length = 0;
  return lines.map((line) => {
    const start = length;
    length += line.length;
    return start;
  });
}

export function textLineIndex(
  lineStarts: readonly number[],
  offset: number | null | undefined,
): number {
  return Math.max(
    0,
    lineStarts.findLastIndex((start) => start <= (offset ?? 0)),
  );
}

function countriesText(countries: readonly CountryEvidence[]): string {
  return countries
    .map(({ country, selected, reported, passed, role, invalid = 0 }) => {
      const label = `${country}${role === "control" ? " (control)" : ""}`;
      if (selected === 0) return `${label}: no points`;
      if (invalid > 0) {
        return reported === 0
          ? `${label}: no usable results (${invalid} rejected of ${selected} selected)`
          : `${label} ${passed}/${reported} (${reported}/${selected} usable, ${invalid} rejected)`;
      }
      if (reported === 0) return `${label}: no results (${selected} selected)`;
      return `${label} ${passed}/${reported}${selected === reported ? "" : ` (${reported}/${selected} reported)`}`;
    })
    .join(", ");
}
