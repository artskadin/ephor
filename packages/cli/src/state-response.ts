import {
  type Acknowledgement,
  type CheckRequest,
  type CheckResponse,
  isDecisiveCount,
  isMetricStatus,
  isVerdict,
  type NodeState,
  type ProbeNotRun,
  type StateResponse,
  selectProbeNames,
} from "@ephorate/core";

/** Validate the fields the client consumes while allowing added wire fields. */
export function isStateResponse(value: unknown): value is StateResponse {
  return (
    isRecord(value) &&
    Number.isFinite(value.now) &&
    (value.version === undefined || typeof value.version === "string") &&
    Array.isArray(value.nodes) &&
    value.nodes.every(isNodeState) &&
    (value.checkProgress === undefined ||
      (hasCollectorId(value.checkProgress) &&
        validPairs(value.checkProgress.completed, value.nodes, true)))
  );
}

export function isCheckResponse(
  value: unknown,
  request: CheckRequest,
): value is CheckResponse {
  if (!isStateResponse(value)) return false;
  const { startedAt, pending, complete, notRun, pendingTasks } =
    value as Partial<CheckResponse>;
  if (
    !Number.isFinite(startedAt) ||
    !isStringList(pending) ||
    complete !== (pending.length === 0) ||
    (notRun !== undefined &&
      (!Array.isArray(notRun) || !notRun.every(isProbeNotRun)))
  ) {
    return false;
  }

  if (pendingTasks !== undefined) {
    if (
      complete ||
      !hasCollectorId(pendingTasks) ||
      !isSequence(pendingTasks.sequence) ||
      !validPairs(pendingTasks.pairs, value.nodes, false)
    )
      return false;
    const names = new Set(pendingTasks.pairs.map(({ node }) => node));
    return (
      names.size === pending.length &&
      pending.every((name) => names.delete(name)) &&
      pendingTasks.pairs.every(
        ({ node, probe }) =>
          (request.node === undefined || node === request.node) &&
          selectProbeNames(request, [probe]).length === 1,
      )
    );
  }
  if (pending.length === 0) return true;
  const nodeNames = new Set(value.nodes.map(({ name }) => name));
  return pending.every((name) => nodeNames.has(name));
}

function hasCollectorId(value: unknown): value is Record<string, unknown> {
  return (
    isRecord(value) &&
    typeof value.collectorId === "string" &&
    value.collectorId.length > 0
  );
}

function isSequence(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function validPairs(
  value: unknown,
  nodes: NodeState[],
  completed: boolean,
): boolean {
  if (!Array.isArray(value)) return false;
  const available = new Map(
    nodes.map((node) => [node.name, new Set(node.probes)]),
  );
  return value.every(
    (pair) =>
      isRecord(pair) &&
      typeof pair.node === "string" &&
      typeof pair.probe === "string" &&
      available.get(pair.node)?.delete(pair.probe) &&
      (!completed ||
        (isSequence(pair.sequence) &&
          (pair.unrecordedThrough === undefined ||
            (isSequence(pair.unrecordedThrough) &&
              pair.unrecordedThrough <= pair.sequence)))),
  );
}

export function isProbeNotRun(value: unknown): value is ProbeNotRun {
  return (
    isRecord(value) &&
    typeof value.node === "string" &&
    typeof value.probe === "string" &&
    typeof value.disabledReason === "string"
  );
}

export function isAcknowledgement(value: unknown): value is Acknowledgement {
  return (
    isRecord(value) &&
    typeof value.node === "string" &&
    isMetricStatus(value.status) &&
    Number.isFinite(value.since) &&
    optionalNumber(value.until) &&
    typeof value.untilOk === "boolean" &&
    optionalString(value.note)
  );
}

function isNodeState(value: unknown): value is NodeState {
  return (
    isRecord(value) &&
    typeof value.name === "string" &&
    isMetricStatus(value.status) &&
    (value.reachability === null || isVerdict(value.reachability)) &&
    isStringList(value.probes) &&
    isStringList(value.reasons) &&
    Array.isArray(value.metrics) &&
    value.metrics.every(isMetricView) &&
    (value.endpoints === undefined ||
      (Array.isArray(value.endpoints) && value.endpoints.every(isEndpoint))) &&
    (value.acknowledged === undefined || isAcknowledgement(value.acknowledged))
  );
}

function isMetricView(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.metric === "string" &&
    typeof value.probe === "string" &&
    isMetricStatus(value.status) &&
    isMetricStatus(value.severity) &&
    value.severity !== "stale" &&
    (value.value === null || optionalNumber(value.value)) &&
    optionalNumber(value.ts) &&
    optionalNumber(value.ageSeconds) &&
    (value.expectedEverySeconds === null ||
      Number.isFinite(value.expectedEverySeconds)) &&
    (value.ok === undefined || typeof value.ok === "boolean") &&
    (value.breached === undefined ||
      value.breached === "warn" ||
      value.breached === "critical") &&
    (value.meta === undefined ||
      (isRecord(value.meta) &&
        (value.metric !== "system.ports" || isPortMetadata(value.meta))))
  );
}

function isPortMetadata(meta: Record<string, unknown>): boolean {
  return (
    optionalString(meta.detail) &&
    optionalString(meta.unreadable) &&
    [meta.listening, meta.missing, meta.undeclared].every(
      (list) =>
        list === undefined || (Array.isArray(list) && list.every(isPortLabel)),
    )
  );
}

export function isPortLabel(value: unknown): value is string | number {
  return typeof value === "string" || Number.isFinite(value);
}

function isEndpoint(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.name === "string" &&
    typeof value.destination === "string" &&
    (value.transport === "tcp" ||
      value.transport === "https" ||
      value.transport === "udp") &&
    isMetricStatus(value.status) &&
    (value.verdict === null || isVerdict(value.verdict)) &&
    optionalNumber(value.ageSeconds) &&
    optionalString(value.reason) &&
    optionalString(value.error) &&
    Array.isArray(value.regions) &&
    value.regions.every(isDecisiveCount) &&
    (value.attemptRegions === undefined ||
      (Array.isArray(value.attemptRegions) &&
        value.attemptRegions.every(isDecisiveCount)))
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringList(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === "string")
  );
}

function optionalNumber(value: unknown): boolean {
  return value === undefined || Number.isFinite(value);
}

function optionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}
