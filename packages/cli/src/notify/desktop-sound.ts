import { access, constants, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { type RunProgram, runProgram } from "./desktop-notifier";

export type PlaySound = (signal: AbortSignal) => Promise<void>;

const LINUX_PLAYERS = ["pw-play", "paplay", "aplay"];

export async function desktopSoundPlayer(
  platform: NodeJS.Platform,
  run: RunProgram = runProgram,
  searchPath = process.env.PATH ?? "/usr/bin:/bin",
): Promise<PlaySound | undefined> {
  if (platform === "darwin") {
    return (signal) =>
      run("afplay", ["/System/Library/Sounds/Glass.aiff"], signal);
  }
  if (platform === "win32") {
    return (signal) =>
      withSoundFile(signal, (path) => {
        const pathData = Buffer.from(path, "utf16le").toString("base64");
        return run(
          "powershell.exe",
          [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            `$ErrorActionPreference = 'Stop'; $path = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${pathData}')); ([System.Media.SoundPlayer]::new($path)).PlaySync()`,
          ],
          signal,
        );
      });
  }
  if (platform !== "linux") return undefined;

  const directories = searchPath.split(delimiter);
  const found = await Promise.all(
    LINUX_PLAYERS.map(async (command) => {
      for (const directory of directories) {
        const path = resolve(directory, command);
        const isExecutable = await access(path, constants.X_OK).then(
          () => true,
          () => false,
        );
        if (isExecutable) return path;
      }
      return undefined;
    }),
  );
  const players = found.filter((path) => path !== undefined);
  if (players.length === 0) return undefined;

  return (signal) =>
    withSoundFile(signal, async (path) => {
      let lastError: unknown;
      for (const player of players) {
        signal.throwIfAborted();
        try {
          await run(player, [path], signal);
          return;
        } catch (error) {
          lastError = error;
        }
      }
      throw lastError;
    });
}

async function withSoundFile(
  signal: AbortSignal,
  play: (path: string) => Promise<void>,
): Promise<void> {
  signal.throwIfAborted();
  const directory = await mkdtemp(join(tmpdir(), "ephor-alert-"));
  try {
    const path = join(directory, "alert.wav");
    await writeFile(path, alertWave(), { signal });
    await play(path);
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  }
}

function alertWave(): Buffer {
  // Mono, 16-bit PCM: readable by Windows SoundPlayer and Linux players.
  const sampleRate = 16_000;
  const sampleCount = 5600;
  const bytesPerSample = 2;
  const dataBytes = sampleCount * bytesPerSample;
  const headerBytes = 44;
  const wave = Buffer.alloc(headerBytes + dataBytes);
  wave.write("RIFF", 0);
  wave.writeUInt32LE(wave.length - 8, 4);
  wave.write("WAVEfmt ", 8);
  wave.writeUInt32LE(16, 16);
  wave.writeUInt16LE(1, 20);
  wave.writeUInt16LE(1, 22);
  wave.writeUInt32LE(sampleRate, 24);
  wave.writeUInt32LE(sampleRate * bytesPerSample, 28);
  wave.writeUInt16LE(bytesPerSample, 32);
  wave.writeUInt16LE(16, 34);
  wave.write("data", 36);
  wave.writeUInt32LE(dataBytes, 40);

  for (let index = 0; index < sampleCount; index++) {
    const seconds = index / sampleRate;
    const fade = Math.sin((Math.PI * index) / sampleCount) ** 2;
    const tone = Math.sin(2 * Math.PI * 880 * seconds);
    wave.writeInt16LE(
      Math.round(12_000 * fade * tone),
      headerBytes + index * bytesPerSample,
    );
  }
  return wave;
}
