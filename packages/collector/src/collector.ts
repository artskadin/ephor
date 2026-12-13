import { randomUUID } from "node:crypto";
import {
  type Acknowledgement,
  buildNodeState,
  type CheckProgress,
  type Config,
  endpointScope,
  type Logger,
  type MetricPoint,
  type MetricStatus,
  type ProbeContext,
  type ProbeError,
  type QueueState,
  type ResolvedNode,
  reachabilityRegionScope,
  resolveConcurrency,
  resolveConfig,
  resolveEndpoints,
  type SshQueues,
  type Storage,
  type TimelineSchedule,
} from "@ephorate/core";
import { createExecutor } from "./execution/create-executor";
import { SshGates } from "./execution/ssh-gates";
import { inspectSshOptions } from "./execution/ssh-route";
import { CoverageJournal } from "./journal/coverage-journal";
import {
  incidentMonitors,
  incidentObservations,
  timelineSample,
  timelineSchedules,
} from "./journal/observations";
import { Pruner } from "./maintenance/pruner";
import type { ProbeRegistry } from "./probes/registry";
import { runWithRetry } from "./probes/with-retry";
import { systemClock } from "./scheduling/clock";
import { scheduleKey } from "./scheduling/jitter";
import {
  type ForcedRun,
  Scheduler,
  type Task,
  type TaskResult,
} from "./scheduling/scheduler";
import { TaskExecutor } from "./scheduling/task-executor";
import { waitBudgetMs } from "./scheduling/wait-budget";
import { WakeWatch } from "./scheduling/wake-watch";

interface CollectorOptions {
  config: Config;
  registry: ProbeRegistry;
  storage: Storage;
  logger: Logger;
}

export interface CheckRun extends ForcedRun {
  collectorId: string;
  /** Milliseconds the run can take under the current queues. */
  budgetMs: number;
}

export class Collector {
  private readonly collectorId = randomUUID();
  private readonly completedChecks = new Map<
    string,
    CheckProgress["completed"][number]
  >();
  private readonly scheduler: Scheduler;
  private readonly taskExecutor: TaskExecutor;
  private readonly resolvedNodes: ResolvedNode[];
  private readonly pruner: Pruner;
  /** Shared by every ssh probe: the limits are ssh's. */
  private readonly sshGates: SshGates;
  private readonly wakeWatch: WakeWatch;
  private readonly coverageJournal: CoverageJournal;
  private readonly timelineByPair = new Map<string, TimelineSchedule>();
  private timelineEpochId?: number | undefined;

  constructor(private readonly options: CollectorOptions) {
    this.resolvedNodes = resolveConfig(
      options.config,
      options.registry.descriptors(),
    );

    this.sshGates = new SshGates({
      inspect: inspectSshOptions,
      logger: options.logger.child({ component: "ssh" }),
    });

    this.scheduler = new Scheduler({
      clock: systemClock,
      onTasksDue: (tasks) => this.taskExecutor.submit(tasks),
    });

    this.taskExecutor = new TaskExecutor({
      concurrencyByProbe: resolveConcurrency(
        options.config,
        options.registry.descriptors(),
      ),
      handler: (task) => this.runProbe(task),
      onTaskFinished: (task, result) => this.finishTask(task, result),
      logger: options.logger,
    });

    this.scheduler.setNodes(this.resolvedNodes);

    this.pruner = new Pruner({
      storage: options.storage,
      clock: systemClock,
      retentionSeconds: options.config.storage.retention,
      runAt: options.config.storage.pruneAt,
      nodeNames: this.resolvedNodes.map((node) => node.config.name),
      logger: options.logger.child({ component: "pruner" }),
    });

    this.coverageJournal = new CoverageJournal(options.storage, options.logger);
    this.wakeWatch = new WakeWatch({
      clock: systemClock,
      onTick: (atMs, gapFromMs) => this.coverageJournal.tick(atMs, gapFromMs),
      onWake: (gapMs) =>
        options.logger.info("collector resumed after a gap", {
          gapSeconds: Math.round(gapMs / 1000),
        }),
    });
  }

  async start(beforeActivating?: () => Promise<void>): Promise<void> {
    await this.options.storage.migrate();
    await beforeActivating?.();
    await this.options.storage.reconcileIncidents(
      incidentMonitors(this.resolvedNodes),
      Math.floor(Date.now() / 1000),
    );

    const startedAtMs = systemClock.now();
    const schedules = timelineSchedules(this.resolvedNodes, startedAtMs);
    this.timelineEpochId = await this.options.storage.startTimeline(
      startedAtMs,
      schedules,
    );
    this.timelineByPair.clear();
    for (const schedule of schedules) {
      this.timelineByPair.set(
        scheduleKey(schedule.nodeName, schedule.probeName),
        schedule,
      );
    }
    await this.coverageJournal.start(systemClock.now());
    this.wakeWatch.start();
    this.scheduler.start(startedAtMs);
    this.pruner.start();
  }

  async stop(): Promise<void> {
    this.scheduler.stop();
    this.pruner.stop();
    this.wakeWatch.stop();
    await this.coverageJournal.stop();
    if (this.timelineEpochId !== undefined)
      await this.options.storage
        .stopTimeline(this.timelineEpochId, systemClock.now())
        .catch((cause: unknown) =>
          this.options.logger.error("timeline epoch could not be closed", {
            cause,
          }),
        );
  }

  /** The budget is computed here, where the queues are, for both callers. */
  runNow(nodeName?: string, probeNames?: readonly string[]): CheckRun {
    const run = this.scheduler.runNow(nodeName, probeNames);

    return {
      ...run,
      collectorId: this.collectorId,
      budgetMs: waitBudgetMs(run, (probeName) => this.queueState(probeName)),
    };
  }

  checkProgress(): CheckProgress {
    return {
      collectorId: this.collectorId,
      completed: [...this.completedChecks.values()],
    };
  }

  /** Throws for an unregistered probe: a missing limit is a bug, not zero. */
  queueState(probeName: string): QueueState {
    const queue = this.taskExecutor.queueState(probeName);

    if (!queue) {
      throw new Error(`no concurrency limit for probe "${probeName}"`);
    }

    return queue;
  }

  queues(): Record<string, QueueState> {
    return Object.fromEntries(this.taskExecutor.queues());
  }

  sshQueues(): SshQueues {
    return this.sshGates.queues();
  }

  get runningTasks(): number {
    return this.scheduler.runningTasks;
  }

  /** Disabled nodes already dropped. */
  get nodes(): readonly ResolvedNode[] {
    return this.resolvedNodes;
  }

  private finishTask(task: Task, result: TaskResult): void {
    this.scheduler.complete(task, result);
    const sequence = task.forcedSequence;
    if (sequence === undefined) return;

    const node = task.node.config.name;
    const probe = task.probeName;
    const key = scheduleKey(node, probe);
    // Polling clients have only the latest progress for each pair. A
    // later write must not confirm a result that was never recorded.
    const unrecordedThrough =
      result === "unrecorded"
        ? sequence
        : this.completedChecks.get(key)?.unrecordedThrough;
    this.completedChecks.set(key, {
      node,
      probe,
      sequence,
      ...(unrecordedThrough !== undefined && { unrecordedThrough }),
    });
  }

  private async runProbe(task: Task): Promise<void> {
    const probe = this.options.registry.get(task.probeName);
    const resolvedProbe = task.node.probes.get(task.probeName);
    const nodeConfig = task.node.config;

    if (!probe || !resolvedProbe) {
      throw new Error("task names a probe that is not resolved");
    }

    const timeoutMs = resolvedProbe.timeout * 1000;
    const startedAt = Math.floor(Date.now() / 1000);
    const epochId = this.timelineEpochId;
    const scheduledScope = this.timelineByPair.get(
      scheduleKey(nodeConfig.name, task.probeName),
    );
    const logger = this.options.logger.child({
      node: nodeConfig.name,
      probe: probe.descriptor.name,
    });

    const context: ProbeContext = {
      nodeName: nodeConfig.name,
      host: nodeConfig.host,
      endpoints: nodeConfig.endpoints,
      ports: nodeConfig.ports,
      bandwidth: nodeConfig.bandwidth,
      executor: createExecutor(nodeConfig, resolvedProbe, this.sshGates),
      logger,
      startedAt,
      timeoutMs,
      intervalSeconds: resolvedProbe.interval,
      settings: resolvedProbe.settings,
    };

    const outcome = await runWithRetry(probe, context, resolvedProbe.retries);

    const points: MetricPoint[] = [];
    const scope =
      probe.descriptor.name === "reachability" &&
      context.endpoints !== undefined
        ? {
            scope: endpointScope(
              resolveEndpoints(context.host, context.endpoints),
            ),
            regionScope: reachabilityRegionScope(context.settings),
          }
        : {};

    if (outcome.ok) {
      points.push(...probe.toMetrics(outcome.data, context));
      points.push({
        ts: startedAt,
        node: nodeConfig.name,
        metric: `${probe.descriptor.name}.up`,
        ok: true,
        meta: { ...scope, durationMs: outcome.durationMs },
      });

      logger.debug("probe finished", {
        durationMs: outcome.durationMs,
        points: points.length,
      });
    } else {
      if (outcome.failedData !== undefined) {
        points.push(...probe.toMetrics(outcome.failedData, context));
      }
      points.push({
        ts: startedAt,
        node: nodeConfig.name,
        metric: `${probe.descriptor.name}.up`,
        ok: false,
        meta: {
          ...scope,
          errorKind: outcome.error.kind,
          detail: probeErrorDetail(outcome.error),
          durationMs: outcome.durationMs,
        },
      });

      logger.warn("probe failed", {
        errorKind: outcome.error.kind,
        detail: probeErrorDetail(outcome.error),
        durationMs: outcome.durationMs,
      });
    }

    // A failed attempt replaces only `.up`; each older reading must
    // still identify the machine it came from.
    if (resolvedProbe.machineScope !== undefined) {
      for (const point of points) {
        point.meta = {
          ...point.meta,
          machineScope: resolvedProbe.machineScope,
        };
      }
    }

    const completedAtMs = Date.now();
    const observedAt = Math.floor(completedAtMs / 1000);
    const observations = incidentObservations(
      task.node,
      task.probeName,
      points,
    );
    await this.options.storage.write(points, {
      observedAt,
      observations,
      timeline:
        scheduledScope === undefined || epochId === undefined
          ? undefined
          : timelineSample(
              epochId,
              scheduledScope,
              observations,
              points,
              completedAtMs,
              task.scheduledAtMs,
            ),
    });

    // The measurement is stored; a failure here must not fail the task.
    await this.settleAcknowledgement(task.node).catch((cause: unknown) =>
      logger.error("acknowledgement not settled", { cause }),
    );
  }

  private async settleAcknowledgement(node: ResolvedNode): Promise<void> {
    const name = node.config.name;
    const now = Math.floor(Date.now() / 1000);
    const acknowledgement = (
      await this.options.storage.acknowledgements(now)
    ).find((each) => each.node === name);
    if (!acknowledgement) return;

    const points = await this.options.storage.latest(name);

    const [state] = buildNodeState({ nodes: [node], points, now });
    if (!state) {
      throw new Error(`buildNodeState returned nothing for node "${name}"`);
    }

    // Until every scheduled probe has run since the start or a wake, a stale
    // value may be the collector's own absence, not news of the node. A probe
    // run only when asked for may not run for months, and never goes stale.
    const awakeSince = Math.floor(this.wakeWatch.awakeSince / 1000);
    for (const [probeName, resolvedProbe] of node.probes) {
      if (!resolvedProbe.enabled || resolvedProbe.interval === null) continue;
      const up = state.metrics.find(
        (view) => view.metric === `${probeName}.up`,
      );
      if (up?.ts === undefined || up.ts < awakeSince) return;
    }

    if (!isAcknowledgementOver(acknowledgement, state.status)) return;

    await this.options.storage.unacknowledge(name);
    this.options.logger.info("acknowledgement cleared", {
      node: name,
      acknowledged: acknowledgement.status,
      status: state.status,
      untilOk: acknowledgement.untilOk,
    });
  }
}

function isAcknowledgementOver(
  acknowledgement: Acknowledgement,
  status: MetricStatus,
): boolean {
  return acknowledgement.untilOk
    ? status === "ok"
    : status !== acknowledgement.status;
}

function probeErrorDetail(error: ProbeError): string {
  switch (error.kind) {
    case "unreachable":
    case "auth_failed":
      return error.detail;
    case "not_configured":
      return `missing: ${error.what}`;
    case "bad_response":
      return error.detail ?? `status: ${error.status ?? "unknown"}`;
    case "internal":
      return error.cause instanceof Error
        ? error.cause.message
        : String(error.cause);
    default:
      return error.kind;
  }
}
