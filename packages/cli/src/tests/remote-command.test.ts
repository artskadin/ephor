import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProcessOutput } from "@ephorate/collector/process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runOverSsh } from "../remote-command";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function run(script: string, fleetResponse = false, timeoutMs = 3000) {
  const directory = mkdtempSync(join(tmpdir(), "ephor-ssh-output-"));
  directories.push(directory);
  const ssh = join(directory, "ssh");
  writeFileSync(ssh, `#!/bin/sh\nexec "${process.execPath}" "$0.cjs"\n`, {
    mode: 0o700,
  });
  writeFileSync(`${ssh}.cjs`, script);
  return runOverSsh({
    ssh,
    remote: "fixture",
    command: "fixture",
    fleetResponse,
    timeoutMs,
  });
}

describe.runIf(process.platform !== "win32")("SSH output", () => {
  it("accepts both byte limits and preserves a split UTF-8 character without LF", async () => {
    const result = await run(`
      const body = Buffer.from("я".repeat(524288));
      process.stdout.write(body.subarray(0, 1), () => process.stdout.write(body.subarray(1)));
      process.stderr.write("я".repeat(131072));
      process.exitCode = 17;
    `);
    expect(result.code).toBe(17);
    expect(result.stdout === "я".repeat(524288)).toBe(true);
    expect(result.stderr === "я".repeat(131072)).toBe(true);
  });

  it.each([
    { stream: "stdout", limit: 1048576, fleet: false },
    { stream: "stderr", limit: 262144, fleet: false },
    { stream: "stdout", limit: 33554432, fleet: true },
    { stream: "stderr", limit: 1048576, fleet: true },
  ])(
    "rejects one byte over $stream ($limit), discarding both streams",
    async ({ stream, limit, fleet }) => {
      const result = await run(
        `
      process.on("SIGTERM", () => {});
      process.${stream === "stdout" ? "stderr" : "stdout"}.write("fixture-private\\n");
      const output = process.${stream};
      const part = Buffer.from("я".repeat(32768));
      for (let index = 0; index < ${limit / 65536}; index++) output.write(part);
      output.write("!");
      setTimeout(() => process.exit(0), 5000);
    `,
        fleet,
      );
      expect(result).toMatchObject({
        code: 255,
        timedOut: false,
        stdout: "",
        stderr: `SSH command ${stream} exceeds ${limit} bytes`,
        outputLimit: { name: "CommandOutputLimitError", stream, limit },
      });
      expect(JSON.stringify(result)).not.toContain("fixture-private");
    },
  );

  it("preserves confirmed setup output on timeout, not a successful exit", async () => {
    const capture = vi.spyOn(ProcessOutput.prototype, "capture");
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    try {
      const pending = run(`
        process.on("SIGTERM", () => process.exit(0));
        process.stdout.write("key added\\n");
        setTimeout(() => process.exit(0), 5000);
      `);
      // Start-up time under load is unrelated to the timeout contract.
      const child = capture.mock.calls[0]?.[0];
      if (!child) throw new Error("expected SSH to start");
      await once(child.stdout, "data");
      vi.runAllTimers();
      const result = await pending;
      expect(result).toMatchObject({
        code: 255,
        timedOut: true,
        stdout: "key added\n",
      });
      expect(result.outputLimit).toBeUndefined();
    } finally {
      vi.useRealTimers();
      capture.mockRestore();
    }
  });
});
