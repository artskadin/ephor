import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RunProgram } from "../desktop-notifier";
import { desktopSoundPlayer } from "../desktop-sound";

const fixtures: string[] = [];

async function linuxPath(...players: string[]): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "ephor-audio-test-"));
  fixtures.push(directory);
  for (const player of players) {
    await writeFile(join(directory, player), "#!/bin/sh\nexit 0\n", {
      mode: 0o755,
    });
  }
  return directory;
}

async function checkWave(path: string): Promise<void> {
  const wave = await readFile(path);
  expect(wave.toString("ascii", 0, 4)).toBe("RIFF");
  expect(wave.readUInt32LE(4)).toBe(wave.length - 8);
  expect(wave.toString("ascii", 8, 16)).toBe("WAVEfmt ");
  expect(wave.readUInt16LE(20)).toBe(1);
  expect(wave.readUInt16LE(22)).toBe(1);
  expect(wave.toString("ascii", 36, 40)).toBe("data");
  expect(wave.readUInt32LE(40)).toBe(wave.length - 44);
  expect(wave.subarray(44).some((byte) => byte !== 0)).toBe(true);
}

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const directory of fixtures.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

describe("desktopSoundPlayer", () => {
  it("plays Glass on macOS with a cancellable afplay", async () => {
    const run = vi.fn<RunProgram>(async () => {});
    const signal = new AbortController().signal;
    const play = await desktopSoundPlayer("darwin", run);
    await play?.(signal);
    expect(run).toHaveBeenCalledWith(
      "afplay",
      ["/System/Library/Sounds/Glass.aiff"],
      signal,
    );
  });

  it("plays valid PCM through Windows PowerShell and removes the audio file", async () => {
    const temporaryRoot = join(await linuxPath(), "O’Brien");
    await mkdir(temporaryRoot);
    vi.stubEnv("TMPDIR", temporaryRoot);
    vi.stubEnv("TEMP", temporaryRoot);
    vi.stubEnv("TMP", temporaryRoot);
    let path: string | undefined;
    const run = vi.fn<RunProgram>(async (command, args) => {
      expect(command).toBe("powershell.exe");
      expect(args.slice(0, 3)).toEqual([
        "-NoProfile",
        "-NonInteractive",
        "-Command",
      ]);
      const script = args[3] ?? "";
      expect(script).toContain("SoundPlayer]::new($path)).PlaySync()");
      expect(script).not.toContain("O’Brien");
      const pathData = /FromBase64String\('([A-Za-z0-9+/=]+)'\)/u.exec(
        script,
      )?.[1];
      if (pathData === undefined) throw new Error("Missing SoundPlayer path");
      path = Buffer.from(pathData, "base64").toString("utf16le");
      expect(path).toContain("O’Brien");
      await checkWave(path);
    });
    const signal = new AbortController().signal;
    const play = await desktopSoundPlayer("win32", run);
    await play?.(signal);
    expect(run).toHaveBeenCalledOnce();
    expect(run.mock.calls[0]?.[2]).toBe(signal);
    if (path === undefined) throw new Error("Missing played file");
    await expect(access(path)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("chooses available Linux players in order and falls back when one fails", async () => {
    const searchPath = await linuxPath("aplay", "paplay", "pw-play");
    let path: string | undefined;
    const run = vi.fn<RunProgram>(async (command, args) => {
      path = args[0];
      if (path === undefined) throw new Error("Missing player path");
      await checkWave(path);
      if (basename(command) === "pw-play")
        throw new Error("No PipeWire session");
    });
    const play = await desktopSoundPlayer("linux", run, searchPath);
    await play?.(new AbortController().signal);
    expect(run.mock.calls.map(([command]) => basename(command))).toEqual([
      "pw-play",
      "paplay",
    ]);
    if (path === undefined) throw new Error("Missing played file");
    await expect(access(path)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not start a fallback player after aborting", async () => {
    const searchPath = await linuxPath("pw-play", "paplay");
    const controller = new AbortController();
    const run: RunProgram = vi.fn(async (_command, _args, signal) => {
      controller.abort();
      signal?.throwIfAborted();
    });
    const play = await desktopSoundPlayer("linux", run, searchPath);
    await expect(play?.(controller.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(run).toHaveBeenCalledOnce();
  });

  it("leaves sound to desktop notifications on Linux without a local player", async () => {
    expect(
      await desktopSoundPlayer("linux", undefined, await linuxPath()),
    ).toBeUndefined();
    expect(await desktopSoundPlayer("freebsd")).toBeUndefined();
  });
});
