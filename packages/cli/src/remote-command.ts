import {
  CommandOutputLimitError,
  CommandTimeoutError,
  ProcessOutput,
  runProcess,
} from "@ephorate/collector/process";
import { terminalText } from "./render/journal-text";
import { FLEET_RESPONSE_BYTES, SSH_STDERR_BYTES } from "./ssh-limits";

interface SshProcessOptions {
  /** Written to the command's stdin, then closed. */
  input?: string | undefined;
  /** None: the command ends, or ssh ends a dead link by `ServerAlive`. */
  timeoutMs?: number | undefined;
  /** A pretty-printed check result includes the entire inventory. */
  fleetResponse?: boolean;
  /** `ssh`; a test puts its own in place. */
  ssh?: string | undefined;
}

interface RemoteCommandOptions extends SshProcessOptions {
  /** The ssh alias, or `user@host`, of the machine running `ephor serve`. */
  remote: string;
  /** One line for the remote shell; words in it quoted with `quoteForShell`. */
  command: string;
  /** Setup uses the same direct route that the operator reviewed. */
  destination?: SshDestination | undefined;
}

export interface SshDestination {
  hostname: string;
  port: number;
  user: string;
}

interface RemoteCommandResult {
  /** ssh's exit code: the command's, or 255 when ssh itself failed. */
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  outputLimit?: CommandOutputLimitError;
}

/**
 * Runs `command` on `remote` over ssh. A failure is a result, never an
 * exception: what it means depends on the command.
 */
export function runOverSsh(
  options: RemoteCommandOptions,
): Promise<RemoteCommandResult> {
  const { remote, command, destination } = options;
  return runSshProcess(
    [
      "-o",
      "BatchMode=yes",
      "-o",
      "ForwardAgent=no",
      "-o",
      "ConnectTimeout=10",
      "-o",
      "LogLevel=ERROR",
      "-o",
      "ControlPath=none",
      "-o",
      "ServerAliveInterval=5",
      "-o",
      "ServerAliveCountMax=2",
      ...(destination === undefined
        ? []
        : [
            "-o",
            `HostName=${destination.hostname}`,
            "-o",
            `User=${destination.user}`,
            "-p",
            String(destination.port),
            "-o",
            "CanonicalizeHostname=no",
            "-o",
            "StrictHostKeyChecking=yes",
            "-o",
            "ClearAllForwardings=yes",
            "-o",
            "ForwardX11=no",
            "-o",
            "ProxyJump=none",
            "-o",
            "ProxyCommand=none",
          ]),
      "--",
      remote,
      command,
    ],
    options,
  );
}

export async function runSshProcess(
  args: readonly string[],
  options: SshProcessOptions,
): Promise<RemoteCommandResult> {
  const stdout = new ProcessOutput(
    "stdout",
    options.fleetResponse ? FLEET_RESPONSE_BYTES : 1024 * 1024,
  );
  const stderr = new ProcessOutput(
    "stderr",
    options.fleetResponse ? 1024 * 1024 : SSH_STDERR_BYTES,
  );

  try {
    const code = await runProcess(
      options.ssh ?? "ssh",
      args,
      options.timeoutMs,
      (child, stop) => {
        stdout.capture(child, stop);
        stderr.capture(child, stop);
        child.stdin.end(options.input);
      },
    );
    return {
      code: code < 0 ? 255 : code,
      stdout: stdout.text(),
      stderr: stderr.text(),
      timedOut: false,
    };
  } catch (error) {
    if (error instanceof CommandOutputLimitError) {
      return {
        code: 255,
        stdout: "",
        stderr: `SSH command ${error.message}`,
        timedOut: false,
        outputLimit: error,
      };
    }
    // Setup can still report a confirmed key change before a timeout.
    if (error instanceof CommandTimeoutError) {
      return {
        code: 255,
        stdout: stdout.text(),
        stderr: stderr.text(),
        timedOut: true,
      };
    }
    return {
      code: 255,
      stdout: "",
      stderr: error instanceof Error ? error.message : String(error),
      timedOut: false,
    };
  }
}

/** For ssh's exit 127, the shell's "not found": nvm's PATH is not loaded. */
export function notOnPathMessage(remote: string, said: string): string {
  return (
    `ephor or node is not on ${terminalText(remote)}'s PATH for commands run over ` +
    `ssh (${terminalText(said)}): install ephor there (npm i -g ephorate). With node ` +
    `in a home directory (nvm, a tarball), set its PATH ${BASHRC_FIRST_LINE}`
  );
}

export const BASHRC_FIRST_LINE =
  "on the first line of ~/.bashrc there: Debian's returns early for the " +
  "non-interactive shell ssh runs commands in";

// One word for the remote shell, whatever it holds.
export function quoteForShell(text: string): string {
  return `'${text.replaceAll("'", `'\\''`)}'`;
}
