import { createLogger } from "@ephorate/core";
import { describe, expect, it, vi } from "vitest";
import { deferred } from "../../scheduling/tests/deferred";
import { SshExecutor } from "../ssh-executor";
import { SshGates } from "../ssh-gates";
import type { CommandResult } from "../types";

const DIRECT = "hostname 203.0.113.10\nport 22\ncontrolmaster false\n";

const silent = () => createLogger({ level: "silent" });

describe("SshExecutor", () => {
  it("spawns ssh for the target with the script on stdin, through the gates", async () => {
    const spawned: {
      args: readonly string[];
      script: string;
      timeoutMs: number;
    }[] = [];
    const inspect = vi.fn(async () => DIRECT);
    const gates = new SshGates({
      inspect,
      logger: silent(),
    });
    const executor = new SshExecutor(
      { alias: "achilles" },
      "203.0.113.10",
      15_000,
      "achilles",
      {
        gates,
        spawn: async (
          command,
          args,
          script,
          timeoutMs,
        ): Promise<CommandResult> => {
          expect(command).toBe("ssh");
          spawned.push({ args, script, timeoutMs });

          return { stdout: "ok", stderr: "", exitCode: 0 };
        },
      },
    );

    const result = await executor.run("cat /proc/loadavg");

    expect(result.stdout).toBe("ok");
    expect(inspect).toHaveBeenCalledExactlyOnceWith(["--", "achilles"]);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]?.args).toEqual(
      expect.arrayContaining(["-o", "BatchMode=yes", "ForwardAgent=no"]),
    );
    expect(spawned[0]?.args.slice(-3)).toEqual(["--", "achilles", "bash -s"]);
    expect(spawned[0]?.script).toBe("cat /proc/loadavg");
    expect(spawned[0]?.timeoutMs).toBe(15_000);
  });

  it("rejects an invalid destination without inspecting or running SSH", async () => {
    const inspect = vi.fn(async () => DIRECT);
    const spawn = vi.fn(async () => ({ stdout: "", stderr: "", exitCode: 0 }));
    const gates = new SshGates({ inspect, logger: silent() });
    const executor = new SshExecutor(
      { alias: "-v" },
      "203.0.113.10",
      1000,
      "node",
      {
        spawn,
        gates,
      },
    );

    await expect(executor.run("true")).rejects.toThrow(
      "invalid SSH destination",
    );
    expect(inspect).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });

  it("waits for a place in the gates before spawning", async () => {
    const gates = new SshGates({
      inspect: async () => DIRECT,
      logger: silent(),
      perDoorLimit: 1,
    });
    const hold = deferred();
    const timeouts: number[] = [];

    const executorOf = () =>
      new SshExecutor({ alias: "achilles" }, "203.0.113.10", 1000, "achilles", {
        gates,
        spawn: async (
          _command,
          _args,
          _script,
          timeoutMs,
        ): Promise<CommandResult> => {
          timeouts.push(timeoutMs);
          await hold.promise;

          return { stdout: "", stderr: "", exitCode: 0 };
        },
      });

    const first = executorOf().run("true");
    const second = executorOf().run("true");
    for (let turn = 0; turn < 5; turn++) await new Promise(setImmediate);

    expect(timeouts).toHaveLength(1);

    hold.resolve();
    await Promise.all([first, second]);

    // The wait for a place is not taken out of the timeout: the second
    // session gets its whole budget once it starts.
    expect(timeouts).toEqual([1000, 1000]);
  });
});
