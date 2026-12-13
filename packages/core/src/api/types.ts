import type { NodeState } from "../state/node-state";
import type { Acknowledgement } from "../storage/types";
import type { MetricPoint } from "../types/metrics";

// The wire shapes live in core so the collector that writes them and the
// client that reads them cannot drift apart.

export interface StateResponse {
  /** The collector's clock: ages on the client's would be off by the skew. */
  now: number;
  nodes: NodeState[];
  /**
   * The collector's ephor, for a client to say when it is another one.
   * None from a check run in the client's own process.
   */
  version?: string | undefined;
  /** Latest forced run finished for each pair, scoped to this daemon. */
  checkProgress?: CheckProgress;
}

interface CheckPair {
  node: string;
  probe: string;
}

export interface CheckProgress {
  collectorId: string;
  completed: (CheckPair & {
    sequence: number;
    /** A missing write breaks proof for this and earlier requests. */
    unrecordedThrough?: number;
  })[];
}

/** How busy one limit is: a probe's concurrency, ssh processes, one sshd. */
export interface QueueState {
  active: number;
  queued: number;
  limit: number;
}

/** Ssh's own limits below the probes; a run waiting here keeps its slot. */
export interface SshQueues {
  processes: QueueState;
  /**
   * Per sshd: `jump:<host>:<port>`, `proxy:<command>`, `node:<host>:<port>`,
   * or `node:<target as configured>` while the route is unresolved.
   */
  logins: Record<string, QueueState>;
}

export interface HealthResponse {
  ok: boolean;
  uptimeSeconds: number;
  runningTasks: number;
  nodes: number;
  probes: string[];
  /** Raw counts, not a verdict: `ok` stays true while a queue is behind. */
  queues: Record<string, QueueState>;
  ssh: SshQueues;
  version: string;
}

export interface NodeResponse {
  now: number;
  node: NodeState;
}

/** What `PUT` stored. */
export interface AcknowledgementResponse {
  acknowledgement: Acknowledgement;
}

/** What `DELETE` removed: `null` when there was none, not a 404. */
export interface RemovedAcknowledgementResponse {
  acknowledgement: Acknowledgement | null;
}

/** The state after a forced run; blocks at most `CHECK_MAX_WAIT_SECONDS`. */
export interface CheckResponse extends StateResponse {
  /** Unix seconds before the run was forced, not a run identifier. */
  startedAt: number;
  /** Every forced pair finished before the cap; a failed probe counts. */
  complete: boolean;
  /** Node names, retained for older clients. */
  pending: string[];
  /** Only on a capped run. Poll `/api/state`, never post again. */
  pendingTasks?: {
    collectorId: string;
    sequence: number;
    pairs: CheckPair[];
  };
  /** Asked for, but off on these nodes. A serve before it sends none. */
  notRun?: ProbeNotRun[] | undefined;
}

/** Only for a probe named, or one in use on other nodes: else noise. */
export interface ProbeNotRun {
  node: string;
  probe: string;
  /** A newer collector may report a reason this client does not know. */
  disabledReason: string;
}

export interface MetricsResponse {
  /** Newest first. */
  points: MetricPoint[];
  /**
   * More than `limit` points in the window. A page ends on a complete
   * instant, so the next one is `to = oldest.ts - 1`.
   */
  truncated: boolean;
  from: number;
  to: number;
  limit: number;
}

export interface ErrorResponse {
  error: string;
}
