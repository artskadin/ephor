import { createHash } from "node:crypto";
import type { IncidentMachine } from "../journal/incidents";
import type { ProbeDescriptor } from "../types/probe-contract";
import {
  type Config,
  executorFor,
  isEnabledInConfig,
  type Node,
  probeSpecificSettings,
  type Ssh,
  type Threshold,
} from "./schema";

/** `no-executor`: needs commands on the node and has no way in. */
export type ProbeDisabledReason = "no-executor" | "config";

/** For people: `check`'s "not run" line and `serve`'s start. */
export const DISABLED_REASON_TEXT: Readonly<
  Record<ProbeDisabledReason, string>
> = {
  config: "off in the config",
  "no-executor": "no SSH or local source configured",
};

/** How the probe runs on the node: timing, and its own config keys. */
interface ProbeParameters {
  name: string;
  executor: "local" | Ssh | undefined;
  machine?: IncidentMachine;
  machineScope?: string;
  /** Seconds; `null` when the probe runs only when asked for. */
  interval: number | null;
  /** Seconds. */
  timeout: number;
  retries: number;
  /** Its own keys (reachability's `regions`), checked by its shape. */
  settings: Readonly<Record<string, unknown>>;
  /** What a run may write on this node now, `.up` aside. */
  metrics: ReadonlySet<string>;
}

/** Off always says why. */
export type ResolvedProbe =
  | (ProbeParameters & { enabled: true })
  | (ProbeParameters & {
      enabled: false;
      disabledReason: ProbeDisabledReason;
    });

export interface ResolvedNode {
  /** The node's section of config.yaml, as parsed. */
  config: Node;
  probes: ReadonlyMap<string, ResolvedProbe>;
  /** By metric id, the node's own entries over the global ones. */
  thresholds: ReadonlyMap<string, Threshold>;
}

/** Narrowest wins: node, probe section, shared defaults, the probe's own. */
export function resolveNode(
  config: Config,
  node: Node,
  descriptors: readonly ProbeDescriptor[],
): ResolvedNode {
  const probes = new Map<string, ResolvedProbe>();
  const sharedDefaults = config.probeDefaults;

  for (const descriptor of descriptors) {
    const globalSection = config.probes[descriptor.name];
    const nodeSection = node.probes[descriptor.name];

    const enabledByConfig = isEnabledInConfig(config, node, descriptor.name);
    const executor = executorFor(node, descriptor);
    const machine =
      executor === undefined ? undefined : resolveMachine(node.host, executor);
    const canRun = !descriptor.requiresExecutor || executor !== undefined;
    const settings = probeSpecificSettings(globalSection);

    const parameters: ProbeParameters = {
      name: descriptor.name,
      executor,
      ...(machine === undefined
        ? {}
        : { machine, machineScope: machineScope(machine) }),
      // No shared layer for `interval`: `probeDefaults` refuses it.
      interval:
        nodeSection?.interval ??
        globalSection?.interval ??
        descriptor.defaults.interval,
      timeout:
        nodeSection?.timeout ??
        globalSection?.timeout ??
        sharedDefaults.timeout ??
        descriptor.defaults.timeout,
      retries:
        nodeSection?.retries ??
        globalSection?.retries ??
        sharedDefaults.retries ??
        descriptor.defaults.retries,
      settings,
      metrics: new Set(descriptor.listMetrics(node, settings)),
    };

    probes.set(
      descriptor.name,
      enabledByConfig && canRun
        ? { ...parameters, enabled: true }
        : {
            ...parameters,
            enabled: false,
            disabledReason: enabledByConfig ? "no-executor" : "config",
          },
    );
  }

  return {
    config: node,
    probes,
    thresholds: resolveThresholds(config, node),
  };
}

function resolveMachine(
  host: string,
  executor: "local" | Ssh,
): IncidentMachine {
  if (executor === "local") return { kind: "local" };
  // An SSH alias chooses the machine independently of the public host.
  if (executor.alias !== undefined)
    return { kind: "ssh_alias", alias: executor.alias };
  return {
    kind: "ssh_host",
    host,
    ...(executor.port === undefined ? {} : { port: executor.port }),
  };
}

// Keep the management address out of each metric returned by the API.
export function machineScope(machine: IncidentMachine): string {
  return createHash("sha256").update(JSON.stringify(machine)).digest("hex");
}

// A node's entry replaces the global one whole: merging `{ warn: 90 }` into
// `{ warn: 60, critical: 80 }` would put warn above critical.
function resolveThresholds(
  config: Config,
  node: Node,
): ReadonlyMap<string, Threshold> {
  const merged = { ...config.thresholds, ...node.thresholds };
  const resolved = new Map<string, Threshold>();

  for (const [metric, threshold] of Object.entries(merged)) {
    if (threshold === null) continue;
    resolved.set(metric, threshold);
  }

  return resolved;
}

export function resolveConfig(
  config: Config,
  descriptors: readonly ProbeDescriptor[],
): ResolvedNode[] {
  return config.nodes
    .filter((node) => node.enabled)
    .map((node) => resolveNode(config, node, descriptors));
}

/** Per probe, not per node: it caps a resource every node shares. */
export function resolveConcurrency(
  config: Config,
  descriptors: readonly ProbeDescriptor[],
): ReadonlyMap<string, number> {
  return new Map(
    descriptors.map((descriptor) => [
      descriptor.name,
      config.probes[descriptor.name]?.concurrency ??
        descriptor.defaults.concurrency,
    ]),
  );
}
