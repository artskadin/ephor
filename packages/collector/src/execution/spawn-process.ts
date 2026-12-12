import { spawn } from "node:child_process";
import type { Socket } from "node:net";
import { scheduleExpiry, sleep } from "../scheduling/clock";
import {
  CommandOutputLimitError,
  type CommandResult,
  CommandTimeoutError,
} from "./types";

// A snapshot with all 65,535 ports took 382,635 bytes in the fixture.
const OUTPUT_LIMITS = { stdout: 512 * 1024, stderr: 64 * 1024 };
const useProcessGroup = process.platform !== "win32";

// Keep the group ID reserved until both pipes drain, even if the command
// exits and a helper in another session still holds a pipe. Only the
// supervisor gets fd 3; its EOF releases the supervisor.
const SUPERVISE = `
  trap ':' TERM
  if ! command -v "$1" >/dev/null; then
    printf missing >&3
    exit 127
  fi
  "$@" 3<&-
  status=$?
  trap '' TERM
  exec 0<&- 1>&- 2>&-
  read -r release <&3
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
  return new Promise<CommandResult>((resolve, reject) => {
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
        control.end();
      };
      child.stdout.once("end", release);
      child.stderr.once("end", release);
    }

    function capture(stream: keyof typeof OUTPUT_LIMITS): () => string {
      const limit = OUTPUT_LIMITS[stream];
      let bytes: Buffer | undefined;
      let size = 0;
      child[stream].on("error", stop);
      child[stream].on("data", (chunk: Buffer) => {
        if (failure) return;
        if (size + chunk.byteLength > limit) {
          stop(new CommandOutputLimitError(stream, limit));
          return;
        }
        if (!bytes) {
          bytes = chunk;
        } else {
          if (bytes.length < size + chunk.byteLength) {
            const buffer = Buffer.allocUnsafe(limit);
            bytes.copy(buffer, 0, 0, size);
            bytes = buffer;
          }
          bytes.set(chunk, size);
        }
        size += chunk.byteLength;
      });
      return () => bytes?.toString("utf8", 0, size) ?? "";
    }

    const stdout = capture("stdout");
    const stderr = capture("stderr");
    child.stdin.on("error", () => {});
    child.on("error", (error) => {
      failure ??= error;
    });
    const cancelTimer = scheduleExpiry(performance.now() + timeoutMs, () =>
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
      resolve({
        stdout: stdout(),
        stderr: stderr(),
        exitCode: code ?? -1,
      });
    });

    child.stdin.end(scriptForStdin);
  });
}
