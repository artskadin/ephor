import type { Ssh } from "@ephorate/core";
import { spawnProcess } from "./spawn-process";
import { buildSshArgs, sshTargetArgs } from "./ssh-args";
import type { SshGates } from "./ssh-gates";
import type { CommandExecutor, CommandResult, RunOptions } from "./types";

interface SshExecutorDeps {
  gates: SshGates;
  spawn?: typeof spawnProcess | undefined;
}

export class SshExecutor implements CommandExecutor {
  readonly kind = "ssh" as const;
  readonly label: string;

  constructor(
    private readonly sshConfig: Ssh,
    private readonly host: string,
    private readonly defaultTimeoutMs: number,
    nodeName: string,
    private readonly deps: SshExecutorDeps,
  ) {
    this.label = `ssh:${nodeName}`;
  }

  async run(script: string, options?: RunOptions): Promise<CommandResult> {
    const timeoutMs = options?.timeoutMs ?? this.defaultTimeoutMs;
    const connectTimeoutSec = Math.max(5, Math.floor(timeoutMs / 1000 / 3));
    const spawn = this.deps.spawn ?? spawnProcess;
    const targetArgs = sshTargetArgs(this.sshConfig, this.host);

    // The timeout bounds the ssh process, not the wait for a place to run it.
    return this.deps.gates.run(targetArgs, () =>
      spawn(
        "ssh",
        buildSshArgs(targetArgs, connectTimeoutSec),
        script,
        timeoutMs,
      ),
    );
  }
}
