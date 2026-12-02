import { execFile } from "node:child_process";

export type Notify = (
  title: string,
  body: string,
  sound?: boolean,
) => Promise<void>;

/** Runs a program to completion; rejects when it is missing or fails. */
export type RunProgram = (
  command: string,
  args: string[],
  signal?: AbortSignal,
) => Promise<void>;

/** A stuck notification or audio helper must not stall `watch`. */
const PROGRAM_TIMEOUT_MS = 5000;

export const runProgram: RunProgram = async (command, args, signal) => {
  signal?.throwIfAborted();
  const result = Promise.withResolvers<void>();
  const child = execFile(
    command,
    args,
    {
      timeout: PROGRAM_TIMEOUT_MS,
      killSignal: "SIGKILL",
      windowsHide: true,
    },
    (error) => {
      if (error) result.reject(error);
      else result.resolve();
    },
  );
  const closed = new Promise<void>((resolve) => {
    child.once("close", () => resolve());
  });
  const abort = () => {
    // execFile's native abort uses SIGTERM regardless of its timeout signal.
    child.kill("SIGKILL");
    result.reject(new DOMException("The operation was aborted", "AbortError"));
  };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    await result.promise;
  } finally {
    // The abort callback can fire while the player still has its WAV open.
    await closed;
    signal?.removeEventListener("abort", abort);
  }
};

/**
 * The platform's own notification centre: `osascript` on macOS (shown as
 * coming from Script Editor; an icon of our own needs a signed app),
 * `notify-send` on Linux. Elsewhere, `undefined`: nothing to show with.
 */
export function desktopNotifier(
  platform: NodeJS.Platform,
  run: RunProgram = runProgram,
): Notify | undefined {
  if (platform === "darwin") {
    return (title, body) =>
      run("osascript", [
        "-e",
        `display notification ${appleScriptString(body)} with title ${appleScriptString(title)}`,
      ]);
  }

  if (platform === "linux") {
    let supportsSuppressSound = true;
    return async (title, body, sound) => {
      const args = ["--", title, pangoText(body)];
      if (sound)
        return run("notify-send", [
          "--hint=string:sound-name:message-new-instant",
          ...args,
        ]);
      if (supportsSuppressSound) {
        try {
          return await run("notify-send", [
            "--hint=boolean:suppress-sound:true",
            ...args,
          ]);
        } catch (error) {
          if (
            !(error instanceof Error) ||
            !error.message
              .trimEnd()
              .endsWith(
                'Invalid hint type "boolean". Valid types are int, double, string and byte.',
              )
          )
            throw error;
          supportsSuppressSound = false;
        }
      }
      return run("notify-send", args);
    };
  }

  return undefined;
}

// Most notification servers read the body as Pango markup: an `&` or `<`
// from ssh's stderr would garble or drop it.
function pangoText(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/** The text sits inside an AppleScript literal: `"` and `\` need escaping. */
function appleScriptString(text: string): string {
  return `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}
