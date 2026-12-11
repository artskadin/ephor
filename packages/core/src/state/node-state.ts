import { formatDuration } from "../config/duration";
import {
  DISABLED_REASON_TEXT,
  type ResolvedNode,
  type ResolvedProbe,
} from "../config/resolve";
import type { Threshold } from "../config/schema";
import {
  type EndpointObservation,
  endpointMetric,
  endpointScope,
  endpointTransport,
  type ResolvedEndpoint,
  resolveEndpoints,
} from "../reachability/endpoints";
import { reachabilityRegionScope } from "../reachability/regions";
import type { DecisiveCount, Verdict } from "../reachability/verdict";
import type { Acknowledgement } from "../storage/types";
import type { MetricPoint } from "../types/metrics";

/** `unknown` (never arrived) and `stale` (stopped arriving) stay apart. */
export type MetricStatus = "ok" | "warn" | "critical" | "stale" | "unknown";

// A record, not a list: adding a status breaks the build here, not a
// stored row somewhere that silently reads as `unknown`.
const METRIC_STATUSES: Readonly<Record<MetricStatus, true>> = {
  ok: true,
  warn: true,
  critical: true,
  stale: true,
  unknown: true,
};

/** For what comes back from storage or the wire as a plain string. */
export function isMetricStatus(value: unknown): value is MetricStatus {
  return typeof value === "string" && Object.hasOwn(METRIC_STATUSES, value);
}

/** What a value says on its own, whatever its age. */
export type MetricSeverity = Exclude<MetricStatus, "stale">;

type ThresholdLevel = "warn" | "critical";

export interface MetricView {
  metric: string;
  /** The part of the id before the first dot. */
  probe: string;
  /** Folds the age in first: a stale value is `stale` here whatever it says. */
  status: MetricStatus;
  /**
   * How the value read when measured: a threshold level, `false → warn`,
   * the verdict's own. Never drives the node's status; a table paints the
   * value by it and the age by `status`.
   */
  severity: MetricSeverity;
  /** A non-finite measurement can arrive as null after JSON serialization. */
  value?: number | null | undefined;
  ok?: boolean | undefined;
  meta?: Record<string, unknown> | undefined;
  ts?: number | undefined;
  ageSeconds?: number | undefined;
  /** For "expected every 30s"; `null`: the probe runs only when asked for. */
  expectedEverySeconds: number | null;
  breached?: ThresholdLevel | undefined;
}

export interface NodeState {
  /** The node's name in config.yaml. */
  name: string;
  status: MetricStatus;
  /** `null` when the probe is switched off for this node. */
  reachability: Verdict | null;
  endpoints?: EndpointState[];
  /** Enabled probes in registry order; enabled but silent is still listed. */
  probes: string[];
  metrics: MetricView[];
  /** Why the node is not `ok`. */
  reasons: string[];
  /** Its problem is known and owned; the status stays what it is. */
  acknowledged?: Acknowledgement | undefined;
}

interface EndpointState extends EndpointObservation {
  status: MetricStatus;
  ageSeconds?: number;
  reason?: string;
  attemptRegions?: DecisiveCount[];
}

interface NodeStateInput {
  nodes: readonly ResolvedNode[];
  /** What `Storage.latest()` returned. */
  points: readonly MetricPoint[];
  /** Unix seconds, injected so staleness is testable. */
  now: number;
  /** Those in force at `now`, from `Storage.acknowledgements(now)`. */
  acknowledgements?: readonly Acknowledgement[] | undefined;
}

/** The one metric named here: reachability is core's own concept. */
export const REACHABILITY_VERDICT_METRIC = "reachability.verdict";

const REACHABILITY_PROBE = "reachability";

/** Written for every probe, success or failure. */
const PROBE_LIVENESS_SUFFIX = ".up";

const VERDICT_SEVERITY: Readonly<Record<Verdict, MetricSeverity>> = {
  ok: "ok",
  partial: "warn",
  blocked: "critical",
  down: "critical",
  unknown: "unknown",
};

const VERDICT_REASON: Readonly<Record<Verdict, string | undefined>> = {
  ok: undefined,
  partial: "reachable from some vantage points only",
  blocked:
    "not reachable from the required regions while the control group answers",
  down: "not reachable from any region, the control group included",
  unknown: "not enough regions answered to decide",
};

// Worst wins. `stale` outranks `warn`: a node we cannot see may be in
// trouble right now.
export const STATUS_RANK: Readonly<Record<MetricStatus, number>> = {
  ok: 0,
  unknown: 1,
  warn: 2,
  stale: 3,
  critical: 4,
};

export function buildNodeState(input: NodeStateInput): NodeState[] {
  const byNode = new Map<string, MetricPoint[]>();

  for (const point of input.points) {
    const bucket = byNode.get(point.node);
    if (bucket) bucket.push(point);
    else byNode.set(point.node, [point]);
  }

  const acknowledged = new Map(
    (input.acknowledgements ?? []).map((each) => [each.node, each] as const),
  );

  return input.nodes.map((node) => {
    const state = buildNodeStateFor(
      node,
      byNode.get(node.config.name) ?? [],
      input.now,
    );
    const acknowledgement = acknowledged.get(node.config.name);
    if (acknowledgement !== undefined) state.acknowledged = acknowledgement;

    return state;
  });
}

function buildNodeStateFor(
  node: ResolvedNode,
  points: readonly MetricPoint[],
  now: number,
): NodeState {
  const enabledProbes = new Map(
    [...node.probes].filter(([, probe]) => probe.enabled),
  );

  const metrics: MetricView[] = [];
  const reasons: string[] = [];
  const reachabilityProbe = enabledProbes.get(REACHABILITY_PROBE);
  const endpoints =
    reachabilityProbe !== undefined
      ? resolveEndpoints(node.config.host, node.config.endpoints)
      : [];
  const scope = endpoints.length === 0 ? undefined : endpointScope(endpoints);
  const regionScope =
    scope === undefined || reachabilityProbe === undefined
      ? undefined
      : reachabilityRegionScope(reachabilityProbe.settings);
  const endpointsByName = new Map(
    endpoints.map((endpoint) => [endpoint.name, endpoint]),
  );
  const endpointPoints = points.filter((point) => {
    if (!reachabilityProbe?.metrics.has(point.metric)) return false;
    const endpoint = endpointsByName.get(endpointNameOf(point.metric));
    return (
      endpoint !== undefined &&
      point.meta?.regionScope === regionScope &&
      point.meta?.destination === endpoint.destination &&
      point.meta?.transport === endpointTransport(endpoint)
    );
  });
  const endpointVerdictTimes = new Map(
    endpointPoints.flatMap((point) => {
      const name = endpointNameOf(point.metric);
      return point.metric === endpointMetric(name, "verdict")
        ? [[name, point.ts] as const]
        : [];
    }),
  );
  const currentEndpointPoints = new Set(
    endpointPoints.filter(
      (point) =>
        isEndpointOutcomeMetric(point.metric) ||
        point.ts === endpointVerdictTimes.get(endpointNameOf(point.metric)),
    ),
  );
  let status: MetricStatus = "ok";

  if (enabledProbes.size === 0) {
    status = "unknown";
    const probeNamesWithoutExecutor = [...node.probes.values()].flatMap(
      (probe) =>
        !probe.enabled && probe.disabledReason === "no-executor"
          ? [probe.name]
          : [],
    );
    reasons.push(
      probeNamesWithoutExecutor.length > 0
        ? `no probes can run: ${probeNamesWithoutExecutor.join(", ")} (${DISABLED_REASON_TEXT["no-executor"]})`
        : "no probes enabled for this node: enable one under `probes:`",
    );
  }

  const worsenTo = (candidate: MetricStatus): void => {
    if (STATUS_RANK[candidate] > STATUS_RANK[status]) status = candidate;
  };

  for (const [name, probe] of enabledProbes) {
    // What the probe is not set to write now is a leftover of an older
    // config (`bandwidth` removed, a method dropped): `metrics_latest`
    // keeps it, a probe switched off keeps all of them.
    const forProbe = points.filter((point) => {
      const isLiveness = point.metric === `${name}${PROBE_LIVENESS_SUFFIX}`;
      if (!isLiveness && !probe.metrics.has(point.metric)) return false;
      if (probe.machineScope !== undefined)
        return point.meta?.machineScope === probe.machineScope;
      if (name !== REACHABILITY_PROBE || scope === undefined) return true;
      return isLiveness
        ? point.meta?.scope === scope && point.meta?.regionScope === regionScope
        : currentEndpointPoints.has(point);
    });

    if (forProbe.length === 0) {
      // Nobody promised a run: not having one is no news.
      if (probe.interval === null) continue;

      worsenTo("unknown");
      reasons.push(`${name} has not reported yet`);
      continue;
    }

    const staleViews: MetricView[] = [];
    const lastMeasurement = lastMeasurementTs(forProbe);

    for (const point of forProbe) {
      if (
        probe.interval === null &&
        isDroppedByLastRun(point, lastMeasurement)
      ) {
        continue;
      }

      const view = buildMetricView(point, probe, node.thresholds, now);
      metrics.push(view);
      if (
        name === REACHABILITY_PROBE &&
        isEndpointOutcomeMetric(point.metric)
      ) {
        if (view.breached !== undefined) {
          const reason = reasonFor(view, node.thresholds.get(point.metric));
          if (reason !== undefined) reasons.push(reason);
        }
        continue;
      }
      worsenTo(view.status);

      if (view.status === "stale") staleViews.push(view);

      const reason = reasonFor(view, node.thresholds.get(point.metric));
      if (reason !== undefined) reasons.push(reason);
    }

    // One line per silent probe, not one per value. A probe that answered
    // on time, and succeeded, but left values behind (a traffic rate needs
    // two readings) names those: "system last reported" would be untrue.
    if (staleViews.length > 0 && probe.interval !== null) {
      const oldest = Math.max(
        ...staleViews.map((view) => view.ageSeconds ?? 0),
      );
      const liveness = metrics.find(
        (view) => view.metric === `${name}${PROBE_LIVENESS_SUFFIX}`,
      );
      const hasAnsweredWell =
        liveness !== undefined &&
        liveness.ok === true &&
        liveness.status !== "stale";
      const lateSubject = hasAnsweredWell
        ? `${staleViews.map((view) => view.metric).join(", ")} last measured`
        : `${name} last reported`;
      reasons.push(
        `${lateSubject} ${formatDuration(oldest)} ago, ` +
          `expected every ${formatDuration(probe.interval)}`,
      );
    }
  }

  // `null` is "not measured", `unknown` is "measured and cannot tell".
  const measured = reachabilityProbe !== undefined;
  const verdictView = metrics.find(
    (view) => view.metric === REACHABILITY_VERDICT_METRIC,
  );
  const viewsByMetric = new Map(metrics.map((view) => [view.metric, view]));
  const endpointStates = endpoints.map((endpoint) =>
    endpointState(
      endpoint,
      viewsByMetric.get(endpointMetric(endpoint.name, "verdict")),
      viewsByMetric.get(endpointMetric(endpoint.name, "attempt")),
    ),
  );
  const verdict =
    endpoints.length === 0
      ? verdictFromView(verdictView)
      : summarizeEndpoints(endpointStates);
  const reachability = measured ? verdict : null;
  for (const state of endpointStates) {
    worsenTo(state.status);
    const reason = endpointProblemReason(state);
    if (reason !== undefined) reasons.push(reason);
  }

  if (measured && verdictView !== undefined) {
    const severity = VERDICT_SEVERITY[verdict];
    verdictView.severity = severity;

    // A stale verdict is reported but does not drive today's status.
    if (verdictView.status !== "stale") {
      verdictView.status = severity;
      worsenTo(severity);

      const reason =
        endpointStates.length === 0 ? VERDICT_REASON[verdict] : undefined;
      if (reason !== undefined) {
        const counts = countsText(verdictView.meta?.regions);
        reasons.push(counts === "" ? reason : `${reason}: ${counts}`);
      }
    }
  }

  return {
    name: node.config.name,
    status,
    reachability,
    ...(scope === undefined ? {} : { endpoints: endpointStates }),
    probes: [...enabledProbes.keys()],
    metrics,
    reasons,
  };
}

export function endpointProblemReason(
  endpoint: EndpointState,
): string | undefined {
  if (endpoint.status === "stale") return undefined;
  const reason =
    endpoint.error !== undefined
      ? `measurement failed: ${endpoint.error}`
      : endpoint.verdict === null
        ? undefined
        : VERDICT_REASON[endpoint.verdict];
  return reason === undefined ? undefined : `${endpoint.name}: ${reason}`;
}

function endpointState(
  endpoint: ResolvedEndpoint,
  measured: MetricView | undefined,
  attempt: MetricView | undefined,
): EndpointState {
  const transport = endpointTransport(endpoint);
  const base = {
    name: endpoint.name,
    transport,
    destination: endpoint.destination,
    verdict: null,
    regions: [],
  };
  if (transport === "udp") {
    return {
      ...base,
      status: "unknown",
      reason: "UDP checks are not supported",
    };
  }

  const error =
    attempt?.ok === false && typeof attempt.meta?.error === "string"
      ? attempt.meta.error
      : undefined;
  const verdict = measured === undefined ? null : verdictFromView(measured);
  const severity = verdict === null ? "unknown" : VERDICT_SEVERITY[verdict];
  const measuredStatus = withOutcomeSeverity(measured, severity);
  const attemptStatus =
    attempt === undefined
      ? "ok"
      : withOutcomeSeverity(attempt, error === undefined ? "ok" : "warn");
  const status =
    STATUS_RANK[measuredStatus] > STATUS_RANK[attemptStatus]
      ? measuredStatus
      : attemptStatus;
  const ageSeconds = measured?.ageSeconds ?? attempt?.ageSeconds;
  const counts = measured?.meta?.regions;
  const attemptCounts =
    error === undefined ? undefined : attempt?.meta?.regions;
  return {
    ...base,
    ...(ageSeconds === undefined ? {} : { ageSeconds }),
    ...(error === undefined ? {} : { error }),
    ...(Array.isArray(attemptCounts)
      ? { attemptRegions: attemptCounts.filter(isDecisiveCount) }
      : {}),
    ...(verdict === null
      ? {
          reason:
            error === undefined ? "no measurement yet" : "measurement failed",
        }
      : {}),
    verdict,
    regions: Array.isArray(counts) ? counts.filter(isDecisiveCount) : [],
    status,
  };
}

function withOutcomeSeverity(
  view: MetricView | undefined,
  severity: MetricSeverity,
): MetricStatus {
  if (view === undefined) return "unknown";
  if (
    STATUS_RANK[severity] > STATUS_RANK[view.severity] ||
    view.breached === undefined
  ) {
    view.severity = severity;
  }
  if (view.status !== "stale") view.status = view.severity;
  return view.status;
}

function endpointNameOf(metric: string): string {
  return metric.startsWith("reachability.endpoint.")
    ? (metric.split(".")[2] ?? "")
    : "";
}

function isEndpointOutcomeMetric(metric: string): boolean {
  const name = endpointNameOf(metric);
  return (
    name !== "" &&
    (metric === endpointMetric(name, "verdict") ||
      metric === endpointMetric(name, "attempt"))
  );
}

function summarizeEndpoints(endpoints: readonly EndpointState[]): Verdict {
  const fresh = endpoints.filter((endpoint) => endpoint.status !== "stale");
  for (const verdict of ["down", "blocked", "partial"] as const) {
    if (fresh.some((endpoint) => endpoint.verdict === verdict)) return verdict;
  }
  return fresh.length === endpoints.length &&
    fresh.every(
      (endpoint) => endpoint.verdict === "ok" && endpoint.error === undefined,
    )
    ? "ok"
    : "unknown";
}

// When the probe last measured, not when it last ran: `.up` is written on
// failure too, and counting it would drop the values a broken probe
// should keep showing.
function lastMeasurementTs(points: readonly MetricPoint[]): number {
  const timestamps = points
    .filter((point) => !point.metric.endsWith(PROBE_LIVENESS_SUFFIX))
    .map((point) => point.ts);

  return timestamps.length > 0
    ? Math.max(...timestamps)
    : Number.NEGATIVE_INFINITY;
}

// For a probe run only when asked for: there is no window to warn in, and
// a run stamps all its points with one second, so an older one is what the
// last run did not write.
function isDroppedByLastRun(
  point: MetricPoint,
  lastMeasurement: number,
): boolean {
  if (point.metric.endsWith(PROBE_LIVENESS_SUFFIX)) return false;

  return point.ts < lastMeasurement;
}

function buildMetricView(
  point: MetricPoint,
  probe: ResolvedProbe,
  thresholds: ReadonlyMap<string, Threshold>,
  now: number,
): MetricView {
  // A clock running ahead gives a point from the future.
  const ageSeconds = Math.max(0, now - point.ts);
  // A probe run only when asked for ages without going stale.
  const stale = probe.interval !== null && ageSeconds > probe.interval * 2;

  const view: MetricView = {
    metric: point.metric,
    probe: probe.name,
    status: "ok",
    severity: "ok",
    ts: point.ts,
    ageSeconds,
    expectedEverySeconds: probe.interval,
  };

  if (point.value !== undefined) view.value = point.value;
  if (point.ok !== undefined) view.ok = point.ok;
  if (point.meta !== undefined) view.meta = point.meta;

  const threshold = thresholds.get(point.metric);
  const breached =
    point.value !== undefined && threshold !== undefined
      ? exceededThresholdLevel(point.value, threshold)
      : undefined;

  if (breached !== undefined) {
    view.severity = breached;
  } else if (
    point.ok === false &&
    !isDecidedByVerdict(point.metric, probe.name)
  ) {
    // Probes do not describe their metrics yet, so every `false` is a warn.
    view.severity = "warn";
  }

  // A value too old to trust decides nothing; what it read stays in
  // `severity`.
  if (stale) {
    view.status = "stale";
    return view;
  }

  view.status = view.severity;
  if (breached !== undefined) view.breached = breached;

  return view;
}

// Region readings and the verdict itself: the verdict already weighed them,
// and each failing reading warning on its own would bury it. `.up` is not
// one of those: check-host refusing requests must mark the node.
function isDecidedByVerdict(metric: string, probe: string): boolean {
  return (
    probe === REACHABILITY_PROBE && !metric.endsWith(PROBE_LIVENESS_SUFFIX)
  );
}

/** Strictly past the bound: `warn: 85` leaves exactly 85 alone. */
export function exceededThresholdLevel(
  value: number,
  threshold: Threshold,
): ThresholdLevel | undefined {
  const past = (bound: number): boolean =>
    threshold.worseWhen === "above" ? value > bound : value < bound;

  if (threshold.critical !== undefined && past(threshold.critical)) {
    return "critical";
  }

  if (threshold.warn !== undefined && past(threshold.warn)) return "warn";

  return undefined;
}

function reasonFor(
  view: MetricView,
  threshold: Threshold | undefined,
): string | undefined {
  if (view.breached !== undefined && threshold !== undefined) {
    const bound =
      view.breached === "critical" ? threshold.critical : threshold.warn;
    const side = threshold.worseWhen === "above" ? "above" : "below";

    return `${view.metric} is ${view.value}, ${side} the ${view.breached} threshold of ${bound}`;
  }

  if (view.metric.endsWith(PROBE_LIVENESS_SUFFIX) && view.ok === false) {
    const kind = view.meta?.errorKind;
    const detail = view.meta?.detail;
    const cause = typeof kind === "string" ? kind : "unknown error";
    const suffix = typeof detail === "string" ? ` (${detail})` : "";

    return `${view.probe} probe failing: ${cause}${suffix}`;
  }

  if (view.status === "warn" && view.ok === false) {
    // The probe's own words, when it gave some: a list the table cuts short.
    const detail = view.meta?.detail;
    return typeof detail === "string" && detail !== ""
      ? `${view.metric}: ${detail}`
      : `${view.metric} reports a problem`;
  }

  return undefined;
}

// `ru 2/3 tcp, control eu 3/3 tcp`. Verdicts written before the counts
// were stored have none, and read as the bare reason.
function countsText(regions: unknown): string {
  if (!Array.isArray(regions)) return "";

  return regions
    .filter(isDecisiveCount)
    .map(
      (count) =>
        `${count.required ? "" : "control "}${count.region} ` +
        `${count.passed}/${count.total} ${count.method}`,
    )
    .join(", ");
}

export function isDecisiveCount(value: unknown): value is DecisiveCount {
  if (typeof value !== "object" || value === null) return false;

  const { region, required, method, passed, total, reported, invalid } =
    value as Record<string, unknown>;
  if (
    typeof region !== "string" ||
    typeof required !== "boolean" ||
    typeof method !== "string" ||
    !isCount(passed) ||
    !isCount(total) ||
    (reported !== undefined && !isCount(reported)) ||
    (invalid !== undefined && (!isCount(invalid) || invalid === 0))
  ) {
    return false;
  }

  const reportedCount = reported ?? total;
  return (
    passed <= reportedCount &&
    reportedCount <= total &&
    (invalid ?? 0) <= total - reportedCount
  );
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function verdictFromView(view: MetricView | undefined): Verdict {
  const verdict = view?.meta?.verdict;

  return isVerdict(verdict) ? verdict : "unknown";
}

export function isVerdict(value: unknown): value is Verdict {
  return typeof value === "string" && Object.hasOwn(VERDICT_SEVERITY, value);
}
