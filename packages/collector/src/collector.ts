import {
  type Acknowledgement,
  buildNodeState,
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
} from "@ephorate/core";
import { createExecutor } from "./execution/create-executor";
import { SshGates } from "./execution/ssh-gates";
import { inspectSshOptions } from "./execution/ssh-route";
import { CoverageJournal } from "./journal/coverage-journal";
import { incidentMonitors, incidentObservations } from "./journal/observations";
import { Pruner } from "./maintenance/pruner";
import type { ProbeRegistry } from "./probes/registry";
import { runWithRetry } from "./probes/with-retry";
import { systemClock } from "./scheduling/clock";
import { type ForcedRun, Scheduler, type Task } from "./scheduling/scheduler";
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
  /** Milliseconds the run can take under the current queues. */
  budgetMs: number;
}

export class Collector {
  private readonly scheduler: Scheduler;
  private readonly taskExecutor: TaskExecutor;
  private readonly resolvedNodes: ResolvedNode[];
  private readonly pruner: Pruner;
  /** Shared by every ssh probe: the limits are ssh's. */
  private readonly sshGates: SshGates;
  private readonly wakeWatch: WakeWatch;
  private readonly coverageJournal: CoverageJournal;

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
      onTaskFinished: (task) => this.scheduler.complete(task),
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

    await this.coverageJournal.start(systemClock.now());
    this.wakeWatch.start();
    this.scheduler.start();
    this.pruner.start();
  }

  stop(): Promise<void> {
    this.scheduler.stop();
    this.pruner.stop();
    this.wakeWatch.stop();
    return this.coverageJournal.stop();
  }

  /** The budget is computed here, where the queues are, for both callers. */
  runNow(nodeName?: string, probeNames?: readonly string[]): CheckRun {
    const run = this.scheduler.runNow(nodeName, probeNames);

    return {
      ...run,
      budgetMs: waitBudgetMs(run, (probeName) => this.queueState(probeName)),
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

  private async runProbe(task: Task): Promise<void> {
    const probe = this.options.registry.get(task.probeName);
    const resolvedProbe = task.node.probes.get(task.probeName);
    const nodeConfig = task.node.config;

    if (!probe || !resolvedProbe) {
      this.options.logger.error("task names a probe that is not resolved", {
        node: nodeConfig.name,
        probe: task.probeName,
      });

      return;
    }

    const timeoutMs = resolvedProbe.timeout * 1000;
    const startedAt = Math.floor(Date.now() / 1000);

    const context: ProbeContext = {
      nodeName: nodeConfig.name,
      host: nodeConfig.host,
      endpoints: nodeConfig.endpoints,
      ports: nodeConfig.ports,
      bandwidth: nodeConfig.bandwidth,
      executor: createExecutor(nodeConfig, timeoutMs, this.sshGates),
      startedAt,
      timeoutMs,
      intervalSeconds: resolvedProbe.interval,
      settings: resolvedProbe.settings,
    };

    const outcome = await runWithRetry(probe, context, resolvedProbe.retries);

    const logger = this.options.logger.child({
      node: nodeConfig.name,
      probe: probe.descriptor.name,
    });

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

    const observedAt = Math.floor(Date.now() / 1000);
    await this.options.storage.write(points, {
      observedAt,
      observations: incidentObservations(task.node, task.probeName, points),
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

    // Until every scheduled probe has run since the start or a wake, a stale
    // value may be the collector's own absence, not news of the node. A probe
    // run only when asked for may not run for months, and never goes stale.
    const awakeSince = Math.floor(this.wakeWatch.awakeSince / 1000);
    for (const [probeName, resolvedProbe] of node.probes) {
      if (!resolvedProbe.enabled || resolvedProbe.interval === null) continue;
      const up = points.find((point) => point.metric === `${probeName}.up`);
      if (up === undefined || up.ts < awakeSince) return;
    }

    const [state] = buildNodeState({ nodes: [node], points, now });
    if (!state) {
      throw new Error(`buildNodeState returned nothing for node "${name}"`);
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
