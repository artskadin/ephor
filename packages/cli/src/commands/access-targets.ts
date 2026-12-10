import { createRegistry } from "@ephorate/collector";
import { ConfigError, loadConfig, resolveConfig } from "@ephorate/core";
import { UsageError } from "../exit-code";

interface AccessTargetsOptions {
  configPath: string;
  print: (line: string) => void;
}

/**
 * The nodes `serve` here reaches over ssh, for `setup-access` on another
 * machine: each with its alias, or none for the long form. Run over ssh,
 * never typed.
 */
export async function runAccessTargets(
  options: AccessTargetsOptions,
): Promise<void> {
  const descriptors = createRegistry().descriptors();
  const config = await loadConfig(options.configPath, descriptors).catch(
    (error: unknown) => {
      throw error instanceof ConfigError
        ? new UsageError(error.message)
        : error;
    },
  );

  const nodes = resolveConfig(config, descriptors)
    .filter(
      ({ config: node, probes }) =>
        !node.local &&
        node.ssh !== undefined &&
        descriptors.some(
          ({ name, requiresExecutor }) =>
            requiresExecutor && probes.get(name)?.enabled,
        ),
    )
    .map(({ config: node }) =>
      node.ssh?.alias === undefined
        ? { node: node.name }
        : { node: node.name, alias: node.ssh.alias },
    );

  options.print(JSON.stringify({ nodes }));
}
