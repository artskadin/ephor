import type { Threshold } from "../config/schema";
import type { IncidentMonitor } from "./incidents";

/** One scheduled run must observe every check in its scope to count as full. */
export interface TimelineSchedule {
  nodeName: string;
  probeName: string;
  intervalMs: number | null;
  firstDueAtMs: number | null;
  checks: readonly IncidentMonitor[];
  controls: readonly string[];
  reachabilityThresholds?: Readonly<Record<string, Threshold>> | undefined;
}

export interface TimelineSample {
  epochId: number;
  nodeName: string;
  probeName: string;
  completedAtMs: number;
  dueAtMs?: number | undefined;
  coverage: "none" | "partial" | "full";
  severity: "none" | "warn" | "critical";
}
