import type { Node, ResolvedProbe } from "@ephorate/core";
import { LocalExecutor } from "./local-executor";
import { SshExecutor } from "./ssh-executor";
import type { SshGates } from "./ssh-gates";
import type { CommandExecutor } from "./types";

export function createExecutor(
  node: Node,
  probe: ResolvedProbe,
  gates: SshGates,
): CommandExecutor | undefined {
  const defaultTimeoutMs = probe.timeout * 1000;
  const { executor } = probe;
  if (executor === "local") {
    return new LocalExecutor(defaultTimeoutMs);
  }

  if (executor) {
    return new SshExecutor(executor, node.host, defaultTimeoutMs, node.name, {
      gates,
    });
  }

  return undefined;
}
