import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import type { Socket } from "node:net";
import { scheduleExpiry, sleep } from "../scheduling/clock";
import {
  CommandOutputLimitError,
  type CommandResult,
  CommandTimeoutError,
} from "./types";

export { CommandOutputLimitError, CommandTimeoutError };

// A snapshot with all 65,535 ports took 382,635 bytes in the fixture.
const OUTPUT_LIMITS = { stdout: 512 * 1024, stderr: 64 * 1024 };
const useProcessGroup = process.platform !== "win32";

// Keep the group ID reserved until both pipes drain, even if the command
// exits and a helper in another session still holds a pipe. If the owner
// dies without sending the release line, stop this private group even
// when the command never reads stdin.
const SUPERVISE = `
  trap ':' TERM
  if ! command -v "$1" >/dev/null; then
    printf missing >&3
    exit 127
  fi
  (
    trap '' TERM
    read -r release <&3 || kill -KILL 0
  ) </dev/null >/dev/null 2>&1 &
  watcher=$!
  "$@" 3<&-
  status=$?
  trap '' TERM
  exec 0<&- 1>&- 2>&-
  wait "$watcher"
  exit "$status"
`;

// Node can wait for the leader only. Allow helpers to exit, but don't
// hold the slot indefinitely for zombies waiting to be reaped by init.
async function waitForGroupExit(groupId: number): Promise<void> {
  for (let delayMs = 1; delayMs <= 64; delayMs *= 2) {
    await sleep(delayMs);
    try {
      process.kill(-groupId, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
    }
  }
}

export async function spawnProcess(
  command: string,
  args: readonly string[],
  scriptForStdin: string,
  timeoutMs: number,
): Promise<CommandResult> {
  const stdout = new ProcessOutput("stdout", OUTPUT_LIMITS.stdout);
  const stderr = new ProcessOutput("stderr", OUTPUT_LIMITS.stderr);
  const exitCode = await runProcess(command, args, timeoutMs, (child, stop) => {
    stdout.capture(child, stop);
    stderr.capture(child, stop);
    child.stdin.end(scriptForStdin);
  });
  return { stdout: stdout.text(), stderr: stderr.text(), exitCode };
}

export class ProcessOutput {
  private bytes: Buffer | undefined;
  private size = 0;

  constructor(
    private readonly stream: "stdout" | "stderr",
    private readonly limit: number,
  ) {}

  capture(
    child: ChildProcessWithoutNullStreams,
    stop: (error: Error) => void,
  ): void {
    child[this.stream].on("data", (chunk: Buffer) => {
      const next = this.size + chunk.byteLength;
      if (next > this.limit) {
        stop(new CommandOutputLimitError(this.stream, this.limit));
        return;
      }
      if (!this.bytes) {
        this.bytes = chunk;
      } else {
        if (next > this.bytes.length) {
          // A fleet response can be large. Grow with it, not with the cap.
          const capacity = Math.min(
            this.limit,
            Math.max(next, this.bytes.length * 2),
          );
          const buffer = Buffer.allocUnsafe(capacity);
          this.bytes.copy(buffer, 0, 0, this.size);
          this.bytes = buffer;
        }
        this.bytes.set(chunk, this.size);
      }
      this.size = next;
    });
  }

  text(): string {
    return this.bytes?.toString("utf8", 0, this.size) ?? "";
  }
}

/** Owns the local process group for both buffered commands and SSH pipes. */
export function runProcess(
  command: string,
  args: readonly string[],
  timeoutMs: number | undefined,
  connect: (
    child: ChildProcessWithoutNullStreams,
    stop: (error: Error) => void,
  ) => void,
): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    // On POSIX, detached starts a new session and process group. An
    // existing SSH master stays outside it. Keep the child referenced.
    const child = useProcessGroup
      ? spawn("/bin/sh", ["-c", SUPERVISE, "ephor", command, ...args], {
          detached: true,
          stdio: ["pipe", "pipe", "pipe", "pipe"],
        })
      : spawn(command, args);
    // EMFILE and ENFILE leave stdio unset and emit the error on nextTick.
    if (child.pid === undefined) {
      child.once("error", reject);
      return;
    }

    // Neither 0 (our own group) nor -1 (all processes) is a safe target.
    const groupId = useProcessGroup && child.pid > 1 ? child.pid : undefined;
    const control = child.stdio[3] as Socket | undefined;
    let failure: Error | undefined;
    let escalation: NodeJS.Timeout | undefined;

    function signalGroup(signal: NodeJS.Signals): boolean {
      if (
        groupId === undefined ||
        child.exitCode !== null ||
        child.signalCode !== null
      ) {
        return false;
      }
      try {
        return process.kill(-groupId, signal);
      } catch {
        return false;
      }
    }

    function forceStop(): void {
      if (!signalGroup("SIGKILL")) child.kill("SIGKILL");
      control?.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
    }

    function stop(error: Error): void {
      if (failure) return;
      failure = error;
      // Give the supervisor a chance to reap the command before killing
      // the entire group, including helpers that ignore SIGTERM.
      if (signalGroup("SIGTERM")) escalation = setTimeout(forceStop, 25);
      else forceStop();
      child.stdin.destroy();
      // Closing stderr now could kill the supervisor with SIGPIPE when
      // it reports the command's termination, before we can escalate.
      child.stdout.pause();
      child.stderr.pause();
    }

    if (control) {
      control.on("error", stop);
      control.once("data", () => {
        failure ??= Object.assign(new Error(`spawn ${command} ENOENT`), {
          code: "ENOENT",
        });
      });
      let openOutputs = 2;
      const release = () => {
        if (--openOutputs !== 0 || failure) return;
        // The supervisor closes its copies only after the command exits.
        // Commit to completion before giving up ownership of the group.
        cancelTimer();
        control.end("done\n");
      };
      child.stdout.once("end", release);
      child.stderr.once("end", release);
    }

    child.stdout.on("error", stop);
    child.stderr.on("error", stop);
    child.stdin.on("error", () => {});
    child.on("error", (error) => {
      failure ??= error;
    });
    const cancelTimer =
      timeoutMs === undefined
        ? () => {}
        : scheduleExpiry(performance.now() + timeoutMs, () =>
            stop(new CommandTimeoutError(timeoutMs)),
          );

    // Keep the concurrency slot until the process has actually exited.
    child.once("close", async (code) => {
      cancelTimer();
      clearTimeout(escalation);
      if (failure) {
        if (groupId !== undefined) await waitForGroupExit(groupId);
        reject(failure);
        return;
      }
      resolve(code ?? -1);
    });

    connect(child, stop);
  });
}
