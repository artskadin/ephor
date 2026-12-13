import {
  endpointScope,
  type MetricPoint,
  machineScope,
  parseConfig,
  type QueryFilter,
  type ResolvedNode,
  reachabilityRegionScope,
  resolveConfig,
  resolveEndpoints,
  type Storage,
} from "@ephorate/core";
import { reachabilityProbeDescriptor } from "../../probes/reachability/reachability-probe";
import { systemProbeDescriptor } from "../../probes/system/system-probe";
import { FakeClock } from "../../scheduling/clock";
import { Scheduler, type Task } from "../../scheduling/scheduler";
import { withProbesOn } from "../../tests/fixtures/probes-on";
import type { ApiDeps } from "../handlers";

/**
 * Shared by the handler and server suites, so the two test the same world.
 *
 * The real descriptors rather than stand-ins: their intervals are what
 * staleness is judged against, and a fixture drifting from the shipped
 * numbers would make these tests agree with nothing that runs.
 */
export const TEST_PROBES = [systemProbeDescriptor, reachabilityProbeDescriptor];

export const NOW = 1_800_000_000;
const ENDPOINTS = { vpn: { tcp: 443 } };
export const FIXTURE_DESTINATION = "203.0.113.10:443";
export const SYSTEM_META = {
  machineScope: machineScope({ kind: "ssh_alias", alias: "achilles" }),
};
export const FIXTURE_SCOPE = endpointScope(
  resolveEndpoints("203.0.113.10", ENDPOINTS),
);
export const FIXTURE_REGION_SCOPE = reachabilityRegionScope({
  regions: { targets: ["ru"] },
});

/**
 * Answers `latest()` from a fixed list and records what it was asked. The
 * `latestCalls` log is how a test proves the single-node route asks for one
 * node rather than the fleet — a fake that ignores its argument would hide
 * that regression.
 *
 * The list is read on every call, not copied: a check test pushes the points
 * a forced run "wrote" and expects the next `latest()` to see them.
 */
export function storageOf(points: readonly MetricPoint[]): Storage & {
  latestCalls: (string | undefined)[];
} {
  const latestCalls: (string | undefined)[] = [];

  return {
    latestCalls,
    migrate: async () => {},
    reconcileIncidents: async () => {},
    checkpointCoverage: async () => {},
    startTimeline: async () => 1,
    stopTimeline: async () => {},
    journalTimeline: async ({ from, to }) => ({ from, to, buckets: [] }),
    listCoverageGaps: async () => [],
    listIncidents: async () => [],
    listJournal: async () => ({ entries: [], throughEventId: 0 }),
    unreadIncidents: async () => ({ count: 0 }),
    getIncident: async () => undefined,
    markIncidentRead: async () => ({ kind: "unknown_incident" }),
    write: async () => {},
    query: async (_filter: QueryFilter) => [],
    latest: async (node?: string) => {
      latestCalls.push(node);
      return points.filter(
        (point) => node === undefined || point.node === node,
      );
    },
    prune: async () => 0,
    acknowledge: async () => {},
    unacknowledge: async () => false,
    acknowledgements: async () => [],
    expireAcknowledgements: async () => 0,
    close: async () => {},
  };
}

/** What the fixture's `forceRun` says a run may take; a test that cares sets its own. */
export const BUDGET_MS = 60_000;

/** Two probe queues and one busy jump host: numbers a test can tell apart. */
export const QUEUES = {
  system: { active: 2, queued: 0, limit: 50 },
  reachability: { active: 0, queued: 0, limit: 50 },
};

export const SSH_QUEUES = {
  processes: { active: 2, queued: 0, limit: 50 },
  logins: { "jump:198.51.100.1:2222": { active: 2, queued: 0, limit: 8 } },
};

/**
 * The real scheduler over the given nodes, so a fake `forceRun` selects
 * exactly the pairs the daemon would — the selection is the scheduler's,
 * and a fixture re-implementing it would test its own copy. Dispatched
 * tasks land in `dispatched`; a test finishes one with
 * `scheduler.complete(task)`, as the executor would, unless asked to have
 * every task finish the moment it is dispatched.
 */
export function schedulerOf(
  nodes: readonly ResolvedNode[],
  options: { completeAtOnce?: boolean } = {},
): { scheduler: Scheduler; dispatched: Task[] } {
  const dispatched: Task[] = [];
  const scheduler = new Scheduler({
    clock: new FakeClock(NOW * 1000),
    onTasksDue: (tasks) => {
      dispatched.push(...tasks);
      if (options.completeAtOnce) {
        for (const task of tasks) scheduler.complete(task);
      }
    },
  });

  scheduler.setNodes([...nodes]);

  return { scheduler, dispatched };
}

/**
 * Two configured nodes: one watched, one switched off. The disabled one is
 * there so every suite can prove it stays out of the API's answers.
 *
 * A forced run finishes the moment it is dispatched, and the cap never runs
 * out: the default check is the one that goes well. A test about a check
 * that does not overrides `forceRun` and `sleep` together.
 */
export function depsOf(
  points: readonly MetricPoint[],
  overrides: Partial<ApiDeps> = {},
): ApiDeps {
  const config = parseConfig(
    withProbesOn(
      {
        nodes: [
          {
            name: "achilles",
            host: "203.0.113.10",
            ssh: "achilles",
            endpoints: ENDPOINTS,
          },
          { name: "retired", host: "203.0.113.11", enabled: false },
        ],
      },
      ["system", "reachability"],
    ),
    TEST_PROBES,
  );
  const nodes = resolveConfig(config, TEST_PROBES);
  const { scheduler } = schedulerOf(nodes, { completeAtOnce: true });

  return {
    storage: storageOf(points),
    nodes,
    probeNames: TEST_PROBES.map((probe) => probe.name),
    now: () => NOW,
    sleep: () => new Promise(() => {}),
    startedAt: NOW - 3600,
    runningTasks: () => 2,
    checkProgress: () => ({ collectorId: "fixture", completed: [] }),
    queues: () => QUEUES,
    sshQueues: () => SSH_QUEUES,
    forceRun: (node, probe) => ({
      ...scheduler.runNow(node, probe),
      collectorId: "fixture",
      budgetMs: BUDGET_MS,
    }),
    ...overrides,
  };
}
