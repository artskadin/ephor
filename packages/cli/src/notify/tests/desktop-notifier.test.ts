import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  desktopNotifier,
  type RunProgram,
  runProgram,
} from "../desktop-notifier";

function recording(): RunProgram & { calls: [string, string[]][] } {
  const run = Object.assign(
    async (command: string, args: string[]): Promise<void> => {
      run.calls.push([command, args]);
    },
    { calls: [] as [string, string[]][] },
  );

  return run;
}

describe("desktopNotifier", () => {
  it("uses osascript on macOS, with the text escaped for AppleScript", async () => {
    const run = recording();
    const notify = desktopNotifier("darwin", run);

    await notify?.('ephor: "quoted"', 'back\\slash and "quotes"');

    expect(run.calls).toEqual([
      [
        "osascript",
        [
          "-e",
          'display notification "back\\\\slash and \\"quotes\\"" with title "ephor: \\"quoted\\""',
        ],
      ],
    ]);
  });

  it("uses notify-send on Linux, the texts as arguments", async () => {
    const run = recording();
    const notify = desktopNotifier("linux", run);

    await notify?.("ephor: german", "-- <ssh> says a & b");

    expect(run.calls).toEqual([
      [
        "notify-send",
        [
          "--hint=boolean:suppress-sound:true",
          "--",
          "ephor: german",
          "-- &lt;ssh&gt; says a &amp; b",
        ],
      ],
    ]);
  });

  it("requests a Linux sound with the notification but leaves macOS sound to the local player", async () => {
    const run = recording();
    await desktopNotifier("darwin", run)?.("ephor", "critical", true);
    await desktopNotifier("linux", run)?.("ephor", "warn", true);
    expect(run.calls).toEqual([
      [
        "osascript",
        ["-e", 'display notification "critical" with title "ephor"'],
      ],
      [
        "notify-send",
        ["--hint=string:sound-name:message-new-instant", "--", "ephor", "warn"],
      ],
    ]);
  });

  it("keeps sending banners if an older notify-send rejects a boolean hint", async () => {
    const run = vi.fn<RunProgram>(async (_command, args) => {
      if (args[0] === "--hint=boolean:suppress-sound:true")
        throw new Error(
          'Invalid hint type "boolean". Valid types are int, double, string and byte.',
        );
    });
    const notify = desktopNotifier("linux", run);
    await notify?.("ephor", "first", false);
    await notify?.("ephor", "second", false);
    await notify?.("ephor", "audible", true);
    expect(run.mock.calls).toEqual([
      [
        "notify-send",
        ["--hint=boolean:suppress-sound:true", "--", "ephor", "first"],
      ],
      ["notify-send", ["--", "ephor", "first"]],
      ["notify-send", ["--", "ephor", "second"]],
      [
        "notify-send",
        [
          "--hint=string:sound-name:message-new-instant",
          "--",
          "ephor",
          "audible",
        ],
      ],
    ]);
  });

  it("has nothing to offer on other platforms", () => {
    expect(desktopNotifier("win32", recording())).toBeUndefined();
    expect(desktopNotifier("freebsd", recording())).toBeUndefined();
  });

  it("passes a failure on, so the caller can stop trying", async () => {
    const notify = desktopNotifier("linux", async () => {
      throw new Error("spawn notify-send ENOENT");
    });

    await expect(notify?.("t", "b")).rejects.toThrow("ENOENT");
  });
});

describe("runProgram", () => {
  it("resolves when the program exits 0", async () => {
    await expect(
      runProgram(process.execPath, ["-e", "process.exit(0)"]),
    ).resolves.toBeUndefined();
  });

  it("rejects with ENOENT for a program that is not there", async () => {
    await expect(
      runProgram("ephor-no-such-program", ["x"]),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects when the program fails", async () => {
    await expect(
      runProgram(process.execPath, ["-e", "process.exit(1)"]),
    ).rejects.toBeInstanceOf(Error);
  });

  it("aborts and waits for a child that ignores SIGTERM", async () => {
    const directory = await mkdtemp(join(tmpdir(), "ephor-child-test-"));
    const pidFile = join(directory, "child.pid");
    const controller = new AbortController();
    const run = runProgram(
      process.execPath,
      [
        "-e",
        `process.on("SIGTERM", () => {});
        require("node:fs").writeFileSync(process.argv[1], String(process.pid));
        setInterval(() => {}, 1000);`,
        pidFile,
      ],
      controller.signal,
    );
    const outcome = run.catch((error: unknown) => error);
    try {
      const pid = await vi.waitFor(
        async () => {
          const pid = Number(await readFile(pidFile, "utf8"));
          expect(pid).toBeGreaterThan(0);
          return pid;
        },
        { timeout: 2000 },
      );
      let neededCleanup = false;
      const cleanup = setTimeout(() => {
        neededCleanup = true;
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // The child may have exited before the cleanup timer fired.
        }
      }, 1000);
      try {
        controller.abort();
        await expect(outcome).resolves.toMatchObject({ name: "AbortError" });
        expect(neededCleanup).toBe(false);
        expect(() => process.kill(pid, 0)).toThrow();
      } finally {
        clearTimeout(cleanup);
      }
    } finally {
      controller.abort();
      await outcome;
      await rm(directory, { recursive: true, force: true });
    }
  });
});
