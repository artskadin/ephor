import type { NodeState, StateResponse } from "@ephorate/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../../api-client";
import type { Notify } from "../../notify/desktop-notifier";
import type { PlaySound } from "../../notify/desktop-sound";
import { type WatchSource, WatchStore } from "../watch-store";

const NOW_MS = 1_800_000_000_000;

function stateOf(status: NodeState["status"]): StateResponse {
  return {
    now: NOW_MS / 1000,
    nodes: [
      {
        name: "achilles",
        status,
        reachability: "ok",
        probes: ["reachability"],
        metrics: [],
        reasons: status === "ok" ? [] : [`achilles is ${status}`],
      },
    ],
  };
}

/** Answers in order; the last answer repeats. A rejection is an outage. */
function sourceOf(...answers: (StateResponse | Error)[]): WatchSource & {
  calls: number;
} {
  const source = {
    apiUrl: "http://127.0.0.1:31556",
    calls: 0,
    state(): Promise<StateResponse> {
      const answer = answers[Math.min(source.calls, answers.length - 1)];
      source.calls += 1;

      if (answer === undefined) throw new Error("no answers given");

      return answer instanceof Error
        ? Promise.reject(answer)
        : Promise.resolve(answer);
    },
  };

  return source;
}

async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 2000;

  while (!condition()) {
    if (Date.now() > deadline) throw new Error("condition never held");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const stores: WatchStore[] = [];

function storeOf(
  source: WatchSource,
  tick = () => NOW_MS,
  notify?: Notify,
  notifyOn: "warn" | "critical" = "warn",
  playSound?: PlaySound,
): WatchStore {
  const store = new WatchStore({
    source,
    initial: stateOf("ok"),
    intervalMs: 10,
    now: tick,
    notify,
    notifyOn,
    playSound,
  });
  stores.push(store);
  store.start();

  return store;
}

afterEach(() => {
  for (const store of stores.splice(0)) store.stop();
});

describe("WatchStore", () => {
  it("starts from the initial state and takes each poll's answer", async () => {
    const source = sourceOf(stateOf("warn"));
    const store = storeOf(source);

    expect(store.read().state.nodes[0]?.status).toBe("ok");
    await until(() => store.read().state.nodes[0]?.status === "warn");
    expect(store.read().outage).toBeUndefined();
  });

  it("keeps the last state through an outage, dated from its first failure", async () => {
    let clock = NOW_MS;
    const source = sourceOf(stateOf("warn"), new Error("gone"));
    const store = storeOf(source, () => clock);

    await until(() => store.read().state.nodes[0]?.status === "warn");
    clock += 1000;
    await until(() => store.read().outage !== undefined);
    const first = store.read().outage;
    clock += 1000;
    await until(() => source.calls >= 5);

    expect(store.read().state.nodes[0]?.status).toBe("warn");
    expect(store.read().outage).toEqual(first);
    expect(first).toEqual({
      sinceMs: NOW_MS + 1000,
      message: "gone",
      kind: "unreachable",
    });
    expect(store.read().updatedMs).toBe(NOW_MS);
  });

  it("clears the outage on the next good answer", async () => {
    const source = sourceOf(new Error("gone"), stateOf("warn"));
    const store = storeOf(source);

    await until(() => store.read().outage !== undefined);
    await until(() => store.read().outage === undefined);
    expect(store.read().state.nodes[0]?.status).toBe("warn");
  });

  it("notifies subscribers on each poll, and no more after stop()", async () => {
    const source = sourceOf(stateOf("warn"));
    const store = storeOf(source);
    let notified = 0;
    store.subscribe(() => {
      notified += 1;
    });

    await until(() => notified >= 2);
    store.stop();
    const callsAtStop = source.calls;
    const notifiedAtStop = notified;
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(source.calls).toBe(callsAtStop);
    expect(notified).toBe(notifiedAtStop);
  });

  it.each([true, false])(
    "sounds once per transition into warn or critical (local player: %s)",
    async (local) => {
      const sent = vi.fn<Notify>(async () => {});
      const played = vi.fn<PlaySound>(async () => {});
      const source = sourceOf(
        stateOf("warn"),
        stateOf("warn"),
        stateOf("critical"),
        stateOf("critical"),
        stateOf("stale"),
        stateOf("ok"),
      );
      const store = storeOf(
        source,
        () => NOW_MS,
        sent,
        "warn",
        local ? played : undefined,
      );

      await until(() => source.calls >= 7);

      expect(sent.mock.calls).toEqual([
        ["ephor: achilles", "ok → warn · achilles is warn", !local],
        ["ephor: achilles", "warn → critical · achilles is critical", !local],
        ["ephor: achilles", "critical → stale · achilles is stale", false],
        ["ephor: achilles", "stale → ok", false],
      ]);
      expect(store.read().notificationsFailed).toBeUndefined();
      expect(played).toHaveBeenCalledTimes(local ? 2 : 0);
    },
  );

  it.each([false, true])(
    "requests notification sound only once per poll (local player failed: %s)",
    async (playerFailed) => {
      const sent = vi.fn<Notify>(async () => {});
      const played = vi.fn<PlaySound>(async () => {
        throw new Error("No audio session");
      });
      const fleet = (...statuses: NodeState["status"][]): StateResponse => ({
        now: NOW_MS / 1000,
        nodes: statuses.flatMap((status, index) =>
          stateOf(status).nodes.map((node) => ({
            ...node,
            name: `node-${index}`,
            reasons: [],
          })),
        ),
      });
      const initial = fleet("ok", "ok");
      const source = sourceOf(
        fleet("critical", "ok"),
        initial,
        fleet("warn", "critical"),
        fleet("critical", "warn"),
      );
      const store = new WatchStore({
        source,
        initial,
        intervalMs: 10,
        now: () => NOW_MS,
        notify: sent,
        playSound: playerFailed ? played : undefined,
      });
      stores.push(store);
      store.start();

      await until(() => source.calls >= 5);

      expect(sent.mock.calls).toEqual([
        ["ephor: node-0", "ok → critical", !playerFailed],
        ["ephor: node-0", "critical → ok", false],
        ["ephor: node-0", "ok → warn", true],
        ["ephor: node-1", "ok → critical", false],
        ["ephor: node-0", "warn → critical", true],
        ["ephor: node-1", "critical → warn", false],
      ]);
      expect(played).toHaveBeenCalledTimes(playerFailed ? 1 : 0);
    },
  );

  it.each(["notifications", "sound"] as const)(
    "switches only the failed channel (%s) off and reports why",
    async (failed) => {
      const source = sourceOf(
        stateOf("warn"),
        stateOf("ok"),
        stateOf("critical"),
      );
      const sent = vi.fn<Notify>(async () => {
        if (failed === "notifications")
          throw new Error("spawn osascript ENOENT");
      });
      const played = vi.fn<PlaySound>(async () => {
        if (failed === "sound") throw new Error("spawn afplay ENOENT");
      });
      const store = storeOf(source, () => NOW_MS, sent, "warn", played);
      await until(() => source.calls >= 5);

      expect(sent).toHaveBeenCalledTimes(failed === "notifications" ? 1 : 3);
      expect(played).toHaveBeenCalledTimes(failed === "sound" ? 1 : 2);
      expect(store.read().notificationsFailed).toBe(
        failed === "notifications" ? "spawn osascript ENOENT" : undefined,
      );
      expect(store.read().soundFailed).toBe(
        failed === "sound" ? "spawn afplay ENOENT" : undefined,
      );
      if (failed === "sound") expect(sent.mock.calls.at(-1)?.[2]).toBe(true);
    },
  );

  it("does not overlap sounds and cancels playback when watch stops", async () => {
    const sent = vi.fn<Notify>(async () => {});
    const played = vi.fn<PlaySound>(async (signal) => {
      await new Promise<void>((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        });
      });
    });
    const source = sourceOf(stateOf("warn"), stateOf("critical"));
    const store = storeOf(source, () => NOW_MS, sent, "warn", played);

    await until(() => sent.mock.calls.length === 2);
    expect(played).toHaveBeenCalledTimes(1);
    const signal = played.mock.calls[0]?.[0];
    expect(signal?.aborted).toBe(false);
    store.stop();
    expect(signal?.aborted).toBe(true);
    await Promise.resolve();
    expect(store.read().soundFailed).toBeUndefined();
  });

  it("plays alerts on a platform without a desktop notifier", async () => {
    const played = vi.fn<PlaySound>(async () => {});
    const source = sourceOf(stateOf("critical"));
    storeOf(source, () => NOW_MS, undefined, "warn", played);
    await until(() => source.calls >= 3);
    expect(played).toHaveBeenCalledOnce();
  });

  it("at critical, keeps quiet about ok → warn", async () => {
    const sent: string[] = [];
    const source = sourceOf(stateOf("warn"));
    storeOf(
      source,
      () => NOW_MS,
      async (title) => {
        sent.push(title);
      },
      "critical",
    );

    await until(() => source.calls >= 4);

    expect(sent).toEqual([]);
  });

  it("says a collector that answers unreadably needs an update", async () => {
    const sent: [string, string][] = [];
    const source = sourceOf(
      new ApiError("incompatible", "The ephor serve here runs ephor 0.0.0"),
    );
    const store = storeOf(
      source,
      () => NOW_MS,
      async (title, body) => {
        sent.push([title, body]);
      },
    );

    await until(() => sent.length >= 1);

    expect(sent[0]?.[0]).toBe("ephor: collector needs an update");
    expect(store.read().outage?.kind).toBe("incompatible");
  });

  it("updates the diagnosis during an interruption without moving its start", async () => {
    let now = NOW_MS;
    let failure = new ApiError("refused", "connection refused");
    const sent: string[] = [];
    const store = storeOf(
      {
        apiUrl: "http://127.0.0.1:31556",
        state: async () => {
          throw failure;
        },
      },
      () => now,
      async (title) => {
        sent.push(title);
      },
    );
    await until(() => store.read().outage?.kind === "unreachable");
    now += 10_000;
    failure = new ApiError(
      "incompatible",
      "collector returned the old state shape",
    );
    await until(() => store.read().outage?.kind === "incompatible");
    expect(store.read().outage).toEqual({
      sinceMs: NOW_MS,
      kind: "incompatible",
      message: failure.message,
    });
    expect(store.read().updatedMs).toBe(NOW_MS);
    expect(sent).toEqual(["ephor: collector unreachable"]);
  });

  it("replaces a startup refusal with a token error in the same interruption", async () => {
    let now = NOW_MS;
    let failure = new ApiError(
      "rejected",
      "answered 503: collector is starting",
    );
    const sent: string[] = [];
    const store = storeOf(
      {
        apiUrl: "http://127.0.0.1:31556",
        state: async () => {
          throw failure;
        },
      },
      () => now,
      async (title) => {
        sent.push(title);
      },
    );
    now += 1_000;
    await until(
      () =>
        store.read().outage?.message.includes("collector is starting") ?? false,
    );
    const first = store.read().outage;
    now += 10_000;
    failure = new ApiError("unauthorized", "the collector rejected the token");
    await until(() => store.read().outage?.message === failure.message);

    expect(store.read().outage).toEqual({ ...first, message: failure.message });
    expect(store.read().updatedMs).toBe(NOW_MS);
    expect(sent).toEqual(["ephor: collector API request rejected"]);
  });

  // With the collector gone no node can turn stale in `watch`: the loss
  // and the return are news of their own, at any level.
  it("says when the collector goes silent and when it answers again", async () => {
    const sent: [string, string][] = [];
    const source = sourceOf(
      new Error("cannot reach the collector at http://127.0.0.1:31556"),
      new Error("still gone"),
      stateOf("ok"),
    );
    storeOf(
      source,
      () => NOW_MS,
      async (title, body) => {
        sent.push([title, body]);
      },
      "critical",
    );

    await until(() => sent.length >= 2);

    expect(sent[0]).toEqual([
      "ephor: collector unreachable",
      "cannot reach the collector at http://127.0.0.1:31556",
    ]);
    expect(sent[1]?.[0]).toBe("ephor: collector back");
    expect(sent[1]?.[1]).toMatch(
      /^http:\/\/127\.0\.0\.1:31556 answers again, no usable state since \d\d:\d\d:\d\d$/,
    );
    expect(sent).toHaveLength(2);
  });

  // Eight nodes change, two of them into critical: at `critical` that is
  // two notifications of their own, not "8 nodes changed".
  it("counts the summary after the level's filter", async () => {
    const sent: string[] = [];
    const node = stateOf("ok").nodes[0] as NodeState;
    const initial: StateResponse = {
      ...stateOf("ok"),
      nodes: Array.from({ length: 8 }, (_, index) => ({
        ...node,
        name: `node-${index}`,
      })),
    };
    const next: StateResponse = {
      ...initial,
      nodes: initial.nodes.map((each, index) => ({
        ...each,
        status: index < 2 ? "critical" : "warn",
      })),
    };
    const source = sourceOf(next);
    const store = new WatchStore({
      source,
      initial,
      intervalMs: 10,
      now: () => NOW_MS,
      notify: async (title) => {
        sent.push(title);
      },
      notifyOn: "critical",
    });
    stores.push(store);
    store.start();

    await until(() => source.calls >= 3);

    expect(sent).toEqual(["ephor: node-0", "ephor: node-1"]);
  });

  it("requests one sound for a summary with an unsuppressed warning", async () => {
    const sent = vi.fn<Notify>(async () => {});
    const played = vi.fn<PlaySound>(async () => {});
    const node = stateOf("warn").nodes[0] as NodeState;
    const initial: StateResponse = {
      ...stateOf("warn"),
      nodes: Array.from({ length: 6 }, (_, index) => ({
        ...node,
        name: `node-${index}`,
        status: index === 0 ? "ok" : "warn",
      })),
    };
    const source = sourceOf({
      ...initial,
      nodes: initial.nodes.map((each, index) => ({
        ...each,
        status: index === 0 ? "warn" : "ok",
      })),
    });
    const store = new WatchStore({
      source,
      initial,
      intervalMs: 10,
      now: () => NOW_MS,
      notify: sent,
      playSound: played,
    });
    stores.push(store);
    store.start();

    await until(() => source.calls >= 3);

    expect(sent.mock.calls).toEqual([
      ["ephor: 6 nodes changed", "1 warn, 5 ok", false],
    ]);
    expect(played).toHaveBeenCalledTimes(1);
  });
});

describe("WatchStore with acknowledged nodes", () => {
  const base = stateOf("ok").nodes[0] as NodeState;

  /** `acknowledged`: the indexes holding one, taken in warn, sticky. */
  function fleet(
    statuses: readonly ("ok" | "warn" | "critical")[],
    acknowledged: readonly number[] = [],
    untilOk = true,
  ): StateResponse {
    return {
      now: NOW_MS / 1000,
      nodes: statuses.map((status, index) => ({
        ...base,
        name: `node-${index}`,
        status,
        reasons: [],
        ...(acknowledged.includes(index)
          ? {
              acknowledged: {
                node: `node-${index}`,
                since: NOW_MS / 1000 - 60,
                status: "warn" as const,
                untilOk,
              },
            }
          : {}),
      })),
    };
  }

  async function sentBetween(
    initial: StateResponse,
    next: StateResponse,
  ): Promise<string[]> {
    const sent: string[] = [];
    const source = sourceOf(next);
    const store = new WatchStore({
      source,
      initial,
      intervalMs: 10,
      now: () => NOW_MS,
      notify: async (title, body) => {
        sent.push(`${title} / ${body}`);
      },
    });
    stores.push(store);
    store.start();
    await until(() => source.calls >= 3);

    return sent;
  }

  it("keeps quiet while the newer answer still carries one", async () => {
    await expect(
      sentBetween(fleet(["warn"], [0]), fleet(["critical"], [0])),
    ).resolves.toEqual([]);
  });

  it("speaks of a status the default kind does not cover, still listed", async () => {
    await expect(
      sentBetween(fleet(["warn"], [0], false), fleet(["critical"], [0], false)),
    ).resolves.toEqual(["ephor: node-0 / warn → critical"]);
  });

  it("speaks as usual once the daemon has dropped it", async () => {
    await expect(
      sentBetween(fleet(["warn"], [0]), fleet(["critical"])),
    ).resolves.toEqual(["ephor: node-0 / warn → critical"]);
  });

  // Seven nodes change, two of them covered: five of their own, under the
  // summary's six.
  it("counts the summary without the acknowledged", async () => {
    const sent = await sentBetween(
      fleet(Array(7).fill("ok"), [0, 1]),
      fleet(Array(7).fill("warn"), [0, 1]),
    );

    expect(sent).toHaveLength(5);
    expect(sent.every((line) => !line.includes("nodes changed"))).toBe(true);
    expect(sent.some((line) => /node-[01] /.test(line))).toBe(false);
  });
});
