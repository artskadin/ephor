import {
  CHECK_MAX_WAIT_SECONDS,
  type CheckResponse,
  createLogger,
} from "@ephorate/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../api-client";
import { type CollectorClient, runCheck } from "../commands/check";
import { UsageError } from "../exit-code";
import { NOW, stateOf } from "./test-server";

/**
 * The one decision the binary tests cannot reach without a network: a
 * refused connection to a collector that is not on this machine.
 */
function refusingClient(apiUrl: string): CollectorClient {
  return {
    apiUrl,
    check: () =>
      Promise.reject(
        new ApiError("refused", `cannot reach the collector at ${apiUrl}`),
      ),
    state: () => Promise.reject(new Error("not asked")),
  };
}

async function checkWith(
  client: CollectorClient,
  print: (line: string) => void = () => undefined,
): Promise<string[]> {
  const notes: string[] = [];

  await runCheck({
    configPath: "/nonexistent/config.yaml",
    request: {},
    client,
    json: true,
    colour: false,
    logger: createLogger({ write: () => undefined }),
    print,
    note: (line) => notes.push(line),
  });

  return notes;
}

describe("waiting for forced tasks", () => {
  const state = stateOf({ name: "achilles", status: "ok" });
  const system = { node: "achilles", probe: "system" };
  const reachability = { node: "achilles", probe: "reachability" };
  const pendingTasks = {
    collectorId: "first",
    sequence: 4,
    pairs: [system, reachability],
  };
  const client = (read: CollectorClient["state"]): CollectorClient => ({
    apiUrl: "http://127.0.0.1:31556",
    check: vi.fn(async () => ({
      ...state,
      startedAt: NOW,
      complete: false,
      pending: ["achilles"],
      pendingTasks,
    })),
    state: read,
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(["restarted", "lost progress", "stopped"])(
    "does not claim completion when the collector %s",
    async (reason) => {
      vi.useFakeTimers();
      const collector = client(async () => {
        if (reason === "stopped")
          throw new ApiError("refused", "collector stopped");
        if (reason === "lost progress") return state;
        return {
          ...state,
          checkProgress: {
            collectorId: "second",
            completed: pendingTasks.pairs.map((pair) => ({
              ...pair,
              sequence: 5,
            })),
          },
        };
      });
      const print = vi.fn();
      const failure = expect(checkWith(collector, print)).rejects.toThrow(
        reason === "stopped"
          ? "collector stopped"
          : "cannot confirm completion",
      );
      await vi.runAllTimersAsync();
      await failure;
      expect(print).not.toHaveBeenCalled();
      expect(collector.check).toHaveBeenCalledOnce();
    },
  );

  it("does not attribute another request's result to a lost write", async () => {
    vi.useFakeTimers();
    const collector = client(async () => ({
      ...state,
      checkProgress: {
        collectorId: "first",
        completed: [
          { ...system, sequence: 4 },
          { ...reachability, sequence: 5, unrecordedThrough: 4 },
        ],
      },
    }));
    const failure = expect(checkWith(collector)).rejects.toThrow(
      "could not record",
    );
    await vi.runAllTimersAsync();
    await failure;
    expect(collector.check).toHaveBeenCalledOnce();
  });

  it("aborts an outstanding poll at the deadline and retains just the unfinished pair", async () => {
    vi.useFakeTimers();
    const print = vi.fn();
    let active: AbortSignal | undefined;
    const collector = client(async (signal) => {
      const completed = [{ ...system, sequence: 4 }];
      if (active) {
        await new Promise<void>((resolve) =>
          signal?.addEventListener("abort", () => resolve(), { once: true }),
        );
        completed.push({ ...reachability, sequence: 4 });
      }
      active = signal;
      return { ...state, checkProgress: { collectorId: "first", completed } };
    });
    const notes = checkWith(collector, print);
    await vi.advanceTimersByTimeAsync(CHECK_MAX_WAIT_SECONDS * 1000);
    expect(active?.aborted).toBe(true);
    expect(await notes).toContainEqual(expect.stringContaining("incomplete"));
    expect(collector.check).toHaveBeenCalledOnce();
    const answer = JSON.parse(print.mock.calls[0]?.[0]) as CheckResponse;
    expect(answer).toMatchObject({
      complete: false,
      pending: ["achilles"],
      pendingTasks: { ...pendingTasks, pairs: [reachability] },
    });
  });
});

describe("runCheck with a failed connection", () => {
  it("does not run it again if the remote request may have arrived", async () => {
    const failure = new ApiError(
      "unreachable",
      "the ssh channel closed after the request",
    );
    await expect(
      checkWith({
        ...refusingClient("ssh://bastion"),
        remote: "bastion",
        check: () => Promise.reject(failure),
      }),
    ).rejects.toBe(failure);
  });

  it("does not run the probes here for a collector elsewhere", async () => {
    await expect(
      checkWith(refusingClient("http://203.0.113.7:31556")),
    ).rejects.toThrow(ApiError);
  });

  it("falls through to running here for a collector on this machine", async () => {
    // The fallback reads the config, which is not there: that error, not
    // the refusal, is the proof the fallback was taken.
    const failure = await checkWith(
      refusingClient("http://127.0.0.1:31556"),
    ).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain("Cannot read config file");
  });
});

describe("runCheck against an older serve", () => {
  // Measured: what a serve from before `skip` answers.
  const SAID = 'answered 400: (root): Unrecognized key: "skip"';

  function olderServe(apiUrl: string): CollectorClient {
    return {
      apiUrl,
      check: () =>
        Promise.reject(
          new ApiError("rejected", SAID, { rejectsCheckSelection: true }),
        ),
      state: () => Promise.resolve({ now: 0, nodes: [], version: "0.0.0-old" }),
    };
  }

  async function messageFor(client: CollectorClient): Promise<string> {
    const failure = await checkWith(client).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(UsageError);
    return (failure as Error).message;
  }

  it("names the update and the restart there for a remote collector", async () => {
    const message = await messageFor({
      ...olderServe("ssh://bastion"),
      remote: "bastion",
    });

    expect(message).toContain(SAID);
    expect(message).toContain("bastion has ephor 0.0.0-old");
    expect(message).toContain("ssh -- bastion npm i -g ephorate@");
    expect(message).toContain("ssh -- bastion systemctl --user restart ephor");
  });

  it("asks to restart a serve on this machine onto the new install", async () => {
    const message = await messageFor(olderServe("http://127.0.0.1:31556"));

    expect(message).toContain("takes one --probe and no --skip");
    expect(message).toContain("Restart it onto the ephor installed here");
  });

  // A serve that refuses `skip` also names its nodes the old way, so its
  // state fails too; that failure's words say which side to update.
  it("passes on what the failed state said about updating", async () => {
    const message = await messageFor({
      ...olderServe("http://127.0.0.1:31556"),
      state: () =>
        Promise.reject(
          new ApiError(
            "incompatible",
            "The ephor serve here runs ephor 0.0.0-old",
          ),
        ),
    });

    expect(message).toContain("give one probe, or update it");
    expect(message).toContain("runs ephor 0.0.0-old");
  });

  it("asks to update a collector at another address there", async () => {
    const message = await messageFor(olderServe("http://203.0.113.7:31556"));

    expect(message).toContain("Update it there and restart its serve");
  });
});
