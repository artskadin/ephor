import { createRegistry } from "@ephorate/collector";
import {
  ConfigError,
  DISABLED_REASON_TEXT,
  loadConfig,
  ReachabilityRegionsSchema,
  type ResolvedNode,
  resolveConfig,
  resolveEndpoints,
} from "@ephorate/core";
import { UsageError } from "../exit-code";
import { terminalText } from "../render/journal-text";

interface ExplainOptions {
  configPath: string;
  nodeName: string | undefined;
  print: (line: string) => void;
}

export async function runConfigExplain(options: ExplainOptions): Promise<void> {
  const descriptors = createRegistry().descriptors();
  const config = await loadConfig(options.configPath, descriptors).catch(
    (error: unknown) => {
      throw error instanceof ConfigError
        ? new UsageError(error.message)
        : error;
    },
  );
  const selected = config.nodes.filter(
    ({ name }) => options.nodeName === undefined || name === options.nodeName,
  );
  if (selected.length === 0)
    throw new UsageError(
      `unknown node "${terminalText(options.nodeName ?? "")}"`,
    );

  const resolved = new Map(
    resolveConfig(config, descriptors).map((node) => [node.config.name, node]),
  );
  options.print(`Config: ${terminalText(options.configPath)}`);
  for (const { name } of selected) {
    const node = resolved.get(name);
    options.print("");
    options.print(node ? name : `${name} (disabled in config)`);
    if (node) {
      for (const line of describeNode(node)) options.print(terminalText(line));
    }
  }
}

function describeNode(node: ResolvedNode): string[] {
  const lines: string[] = [];
  for (const probe of node.probes.values()) {
    if (!probe.enabled) {
      lines.push(
        `  ${probe.name}: ${DISABLED_REASON_TEXT[probe.disabledReason]}`,
      );
      continue;
    }

    const schedule =
      probe.interval === null ? "manual only" : `every ${probe.interval}s`;
    let access = "";
    if (probe.executor === "local") {
      access = " · local Linux metrics on the machine running the collector";
    } else if (probe.executor !== undefined) {
      const target =
        probe.executor.alias === undefined
          ? "the node's host"
          : "the configured alias";
      access = ` · SSH via ${target} from the collector`;
    }
    lines.push(
      `  ${probe.name}: ${schedule}${access} · timeout ${probe.timeout}s · retries ${probe.retries}`,
    );

    if (probe.name === "reachability") {
      const { targets, control } = ReachabilityRegionsSchema.parse(
        probe.settings.regions,
      );
      lines.push(
        `    targets: ${targets.join(", ")} · control: ${control.join(", ") || "none"}`,
      );
      for (const endpoint of resolveEndpoints(
        node.config.host,
        node.config.endpoints,
      )) {
        const { target } = endpoint;
        const destination =
          target.method === "http"
            ? `${new URL(target.url).origin} (origin only)`
            : `${target.method} ${endpoint.destination}${target.method === "udp" ? " (not measured)" : ""}`;
        lines.push(`    ${endpoint.name}: ${destination}`);
      }
    }
  }
  return lines;
}
