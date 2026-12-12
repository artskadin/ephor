import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { spawnProcess } from "../spawn-process";
import { CommandTimeoutError } from "../types";

const stdoutLimit = 512 * 1024;
const stderrLimit = 64 * 1024;

describe("collector child processes", () => {
  it("accepts both streams at their byte limits and preserves a nonzero exit", async () => {
    const result = await spawnProcess(
      process.execPath,
      [
        "-e",
        `
        process.stdout.write("я".repeat(${stdoutLimit / 2}));
        process.stderr.write("x".repeat(${stderrLimit}));
        process.exitCode = 17;
      `,
      ],
      "",
      5000,
    );
    expect(result.exitCode).toBe(17);
    expect(result.stdout === "я".repeat(stdoutLimit / 2)).toBe(true);
    expect(result.stderr === "x".repeat(stderrLimit)).toBe(true);
  });

  it.each([
    ["stdout", stdoutLimit],
    ["stderr", stderrLimit],
  ] as const)(
    "stops a live writer one byte over the %s limit without a newline",
    async (stream, limit) => {
      const directory = mkdtempSync(join(tmpdir(), "ephor-process-"));
      const pidFile = join(directory, "pid");
      try {
        const failure = await spawnProcess(
          process.execPath,
          [
            "-e",
            `
          require("node:fs").writeFileSync(process.argv[1], String(process.pid));
          const output = process.${stream};
          output.write("я".repeat(${limit / 2}), () => output.write("!"));
          setInterval(() => {}, 1000);
        `,
            pidFile,
          ],
          "",
          1500,
        ).catch((error: unknown) => error);

        expect(failure).toMatchObject({
          name: "CommandOutputLimitError",
          stream,
          limit,
          message: `${stream} exceeds ${limit} bytes`,
        });
        const pid = Number(readFileSync(pidFile, "utf8"));
        expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  it("rejects oversized output from a writer that would exit successfully", async () => {
    const result = spawnProcess(
      process.execPath,
      ["-e", `process.stdout.write("{}".padEnd(${stdoutLimit + 1}))`],
      "",
      5000,
    );
    await expect(result).rejects.toMatchObject({
      name: "CommandOutputLimitError",
      stream: "stdout",
    });
  });

  it.runIf(process.platform !== "win32").each([
    { reason: "overflow", parentExits: true, detached: false },
    { reason: "timeout", parentExits: false, detached: false },
    { reason: "timeout", parentExits: true, detached: false },
    { reason: "overflow", parentExits: true, detached: true },
  ])(
    "stops only its group on $reason (parent exits: $parentExits, helper detached: $detached)",
    async ({ reason, parentExits, detached }) => {
      let connection: Socket | undefined;
      const server = createServer((socket) => {
        connection = socket;
        socket.write("ready");
      });
      try {
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        const address = server.address();
        if (!address || typeof address === "string")
          throw new Error("expected a loopback port");

        // No further writes to the pipes, so closing them cannot stop it.
        const writer = `
          process.on("SIGTERM", () => {});
          const socket = require("node:net").connect(${address.port}, "127.0.0.1");
          socket.on("close", () => process.exit(0));
          socket.on("data", data => {
            if (String(data) === "ready") process.send("ready");
            else socket.write("alive");
          });
          if ("${reason}" === "overflow") {
            process.on("disconnect", () => process.stderr.write("x".repeat(${stderrLimit + 1})));
          }
          setTimeout(() => process.exit(1), 6000);
        `;
        // The helper inherits the command's pipes even after its exit.
        const parent = `
          const { spawn } = require("node:child_process");
          const writer = spawn(process.execPath, ["-e", process.argv[1]], {
            detached: ${detached},
            stdio: ["ignore", "inherit", "inherit", "ipc"],
          });
          if (${parentExits}) writer.once("message", () => process.exit(0));
        `;
        await expect(
          spawnProcess(
            process.execPath,
            ["-e", parent, writer],
            "",
            reason === "overflow" ? 3000 : 1000,
          ),
        ).rejects.toMatchObject(
          reason === "overflow"
            ? { name: "CommandOutputLimitError", stream: "stderr" }
            : { name: "CommandTimeoutError" },
        );
        if (!connection) throw new Error("helper did not connect");
        if (detached) {
          const reply = once(connection, "data", {
            signal: AbortSignal.timeout(1000),
          });
          connection.write("ping");
          expect(String((await reply)[0])).toBe("alive");
        } else {
          await expect.poll(() => connection?.destroyed).toBe(true);
        }
      } finally {
        connection?.destroy();
        server.close();
      }
    },
  );

  it("preserves literal arguments and distinguishes exit 127 from a missing command", async () => {
    const args = ["$(printf unexpected)", "'; exit 1", "", "two words"];
    const result = await spawnProcess(
      process.execPath,
      [
        "-e",
        "console.log(JSON.stringify(process.argv.slice(1))); process.exitCode = 127",
        "--",
        ...args,
      ],
      "",
      5000,
    );
    expect(result.exitCode).toBe(127);
    expect(JSON.parse(result.stdout)).toEqual(args);
  });

  it("keeps timeout failures distinct from overflow", async () => {
    await expect(
      spawnProcess(
        process.execPath,
        ["-e", "setInterval(() => {}, 1000)"],
        "",
        50,
      ),
    ).rejects.toBeInstanceOf(CommandTimeoutError);
  });

  it("does not turn a 25-day timeout into a one-millisecond timer", async () => {
    const result = await spawnProcess(
      process.execPath,
      ["-e", "process.stdin.pipe(process.stdout)"],
      "fixture",
      25 * 86_400_000,
    );
    expect(result.stdout).toBe("fixture");
  });

  it("propagates a spawn failure", async () => {
    await expect(
      spawnProcess("ephor-missing-fixture-command", [], "", 5000),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });
});
