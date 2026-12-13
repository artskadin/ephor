import {
  CHECK_MAX_WAIT_SECONDS,
  createLogger,
  endpointScope,
  type MetricPoint,
  machineScope,
  type ProbeOutcome,
  parseConfig,
  reachabilityRegionScope,
  resolveConfig,
  resolveEndpoints,
} from "@ephorate/core";
import { describe, expect, it, vi } from "vitest";
import { Collector } from "../../collector";
import { ProbeRegistry } from "../../probes/registry";
import type { Task } from "../../scheduling/scheduler";
import { SqliteStorage } from "../../storage/sqlite-storage";
import { withProbesOn } from "../../tests/fixtures/probes-on";
import { getState, postCheck } from "../handlers";
import { depsOf, NOW, schedulerOf, TEST_PROBES } from "./fixtures";

/** Two reachable nodes and one with no ssh, so `system` cannot run there. */
const ENDPOINTS = { vpn: { tcp: 443 } };
const FLEET = {
  nodes: [
    { name: "achilles", host: "203.0.113.10", ssh: "achilles" },
    { name: "antilochus", host: "203.0.113.11", ssh: "antilochus" },
    { name: "german", host: "203.0.113.12" },
  ].map((node) => ({ ...node, endpoints: ENDPOINTS })),
};

const pairOf = (task: Task): string =>
  `${task.node.config.name}/${task.probeName}`;

/**
 * A check in progress. The real scheduler picks the pairs; the test says
 * when they finish and whether the cap runs out — by default it never does,
 * so an answer means the run finished. When it does run out, the clock
 * moves by the same amount: time and sleep are one thing.
 */
function checkWorld(configInput: Record<string, unknown> = FLEET) {
  const points: MetricPoint[] = [];
  const nodes = resolveConfig(
    parseConfig(
      withProbesOn(configInput, ["system", "reachability"]),
      TEST_PROBES,
    ),
    TEST_PROBES,
  );
  const { scheduler, dispatched } = schedulerOf(nodes);
  const sleeps: number[] = [];
  const clock = { now: NOW };
  const cap = {
    runsOut: false,
    budgetMs: 60_000,
    signal: undefined as AbortSignal | undefined,
  };

  const deps = depsOf(points, {
    nodes,
    now: () => clock.now,
    forceRun: (node, probe) => ({
      ...scheduler.runNow(node, probe),
      collectorId: "fixture",
      budgetMs: cap.budgetMs,
    }),
    sleep: (ms, signal): Promise<void> => {
      sleeps.push(ms);
      cap.signal = signal;

      if (!cap.runsOut) {
        return new Promise((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason));
        });
      }

      clock.now += ms / 1000;

      return Promise.resolve();
    },
  });

  return { points, nodes, scheduler, dispatched, sleeps, clock, cap, deps };
}

/**
 * What a finished run leaves behind: `<probe>.up` for every dispatched
 * pair, then the completion the executor would report.
 */
function finish(
  world: ReturnType<typeof checkWorld>,
  outcome: { ok?: boolean } = {},
): void {
  for (const task of world.dispatched) {
    const { config } = task.node;
    world.points.push({
      ts: world.clock.now,
      node: config.name,
      metric: `${task.probeName}.up`,
      ok: outcome.ok ?? true,
      ...(task.probeName === "system" && {
        meta: {
          machineScope: machineScope({ kind: "ssh_alias", alias: config.name }),
        },
      }),
      ...(task.probeName === "reachability" && {
        meta: {
          scope: endpointScope(resolveEndpoints(config.host, config.endpoints)),
          regionScope: reachabilityRegionScope(
            task.node.probes.get("reachability")?.settings ?? {},
          ),
        },
      }),
    });
    world.scheduler.complete(task);
  }
}

function collectorWithSlowReachability(
  storage: SqliteStorage,
  wait: () => Promise<void>,
  outcome: ProbeOutcome<unknown>,
) {
  const registry = new ProbeRegistry();
  for (const descriptor of TEST_PROBES) {
    registry.register({
      descriptor,
      run: async () => {
        if (descriptor.name === "reachability") await wait();
        return outcome;
      },
      toMetrics: () => [],
    });
  }
  return new Collector({
    config: parseConfig(
      withProbesOn({ nodes: [FLEET.nodes[0]] }, registry.names()),
      registry.descriptors(),
    ),
    registry,
    storage,
    logger: createLogger({ level: "silent" }),
  });
}

describe("postCheck", () => {
  it.each(["waiting", "polling"])(
    "keeps a recorded system result when another request loses its write while the first is %s",
    async (phase) => {
      const storage = new SqliteStorage(":memory:");
      const release = Promise.withResolvers<void>();
      const collector = collectorWithSlowReachability(
        storage,
        () => release.promise,
        { ok: true, data: {}, durationMs: 1 },
      );
      const cap = Promise.withResolvers<void>();
      const deps = depsOf([], {
        storage,
        nodes: collector.nodes,
        forceRun: (node, probes) => collector.runNow(node, probes),
        checkProgress: () => collector.checkProgress(),
        sleep: () => cap.promise,
      });
      try {
        await storage.migrate();
        const first = postCheck(deps, { node: "achilles" });
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(collector.runningTasks).toBe(1);
        expect(collector.checkProgress().completed).toMatchObject([
          { probe: "system" },
        ]);
        if (phase === "polling") {
          cap.resolve();
          expect((await first)?.pendingTasks?.pairs).toEqual([
            { node: "achilles", probe: "reachability" },
          ]);
        }

        vi.spyOn(storage, "write").mockRejectedValueOnce(
          new Error("write failed"),
        );
        await expect(
          postCheck(
            { ...deps, sleep: () => new Promise(() => {}) },
            { node: "achilles", probe: "system" },
          ),
        ).rejects.toThrow("could not confirm storage");

        release.resolve();
        const answer = await first;
        if (phase === "waiting") {
          expect(answer).toMatchObject({ complete: true, pending: [] });
        } else {
          await vi.waitFor(() => expect(collector.runningTasks).toBe(0));
          expect(
            (await getState(deps)).checkProgress?.completed,
          ).toContainEqual({
            node: "achilles",
            probe: "reachability",
            sequence: answer?.pendingTasks?.sequence,
          });
        }
        expect(
          (await storage.latest()).map((point) => point.metric).sort(),
        ).toEqual(["reachability.up", "system.up"]);
      } finally {
        release.resolve();
        await collector.stop();
        await storage.close();
      }
    },
  );

  it("confirms a failed measurement even when SQLite replaces an identical same-second reading", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(NOW * 1000);
    const storage = new SqliteStorage(":memory:");
    const release = Promise.withResolvers<void>();
    let hold = false;
    const collector = collectorWithSlowReachability(
      storage,
      () => (hold ? release.promise : Promise.resolve()),
      {
        ok: false,
        error: { kind: "bad_response", detail: "fixture" },
        durationMs: 1,
      },
    );
    let finished: Promise<void> | undefined;
    const deps = depsOf([], {
      storage,
      nodes: collector.nodes,
      forceRun: (node, probes) => {
        const run = collector.runNow(node, probes);
        finished = run.finished;
        return run;
      },
      checkProgress: () => collector.checkProgress(),
      // Let the unblocked probe finish before ending the API wait.
      sleep: () => new Promise((resolve) => setImmediate(resolve)),
    });
    try {
      await storage.migrate();
      const previous = collector.runNow();
      await previous.finished;
      hold = true;
      const answer = await postCheck(deps, { node: "achilles" });
      const pending = answer?.pendingTasks;
      if (!pending) throw new Error("expected a pending check");
      const pair = { node: "achilles", probe: "reachability" };
      expect(pending.pairs).toEqual([pair]);
      expect(pending.sequence).toBeGreaterThan(previous.sequence);
      const before = await getState(deps);
      expect(before.checkProgress?.completed).toContainEqual({
        ...pair,
        sequence: previous.sequence,
      });
      release.resolve();
      await finished;
      const after = await getState(deps);
      expect(after.nodes).toEqual(before.nodes);
      expect(after.nodes[0]?.metrics).toContainEqual(
        expect.objectContaining({
          metric: "reachability.up",
          ok: false,
          ts: NOW,
        }),
      );
      expect(after.checkProgress?.collectorId).toBe(pending.collectorId);
      expect(after.checkProgress?.completed).toContainEqual({
        ...pair,
        sequence: pending.sequence,
      });
    } finally {
      release.resolve();
      await finished;
      clock.mockRestore();
      await collector.stop();
      await storage.close();
    }
  });

  it("is undefined for a node that is not configured, and forces nothing", async () => {
    const world = checkWorld();

    await expect(
      postCheck(world.deps, { node: "nobody" }),
    ).resolves.toBeUndefined();
    expect(world.dispatched).toEqual([]);
  });

  it("is undefined for a node that is switched off", async () => {
    const world = checkWorld({
      nodes: [{ name: "retired", host: "203.0.113.10", enabled: false }],
    });

    await expect(
      postCheck(world.deps, { node: "retired" }),
    ).resolves.toBeUndefined();
  });

  it("refuses a probe nobody registered, naming the ones that exist", async () => {
    const world = checkWorld();

    await expect(postCheck(world.deps, { probe: "speed" })).rejects.toThrow(
      /unknown probe "speed"\. Available: system, reachability/,
    );
    expect(world.dispatched).toEqual([]);
  });

  // `check german system` on a node without ssh must not come back green
  // and empty: nothing ran, and the answer has to say so and why.
  it("refuses a probe that cannot run on the named node, and says why", async () => {
    const world = checkWorld();

    await expect(
      postCheck(world.deps, { node: "german", probe: "system" }),
    ).rejects.toThrow(
      /system is disabled on german: no SSH or local source configured/,
    );
  });

  it("refuses a probe the config switched off on the named node", async () => {
    const world = checkWorld({
      nodes: [
        {
          name: "achilles",
          host: "203.0.113.10",
          ssh: "achilles",
          endpoints: ENDPOINTS,
          probes: { system: { enabled: false } },
        },
      ],
    });

    await expect(
      postCheck(world.deps, { node: "achilles", probe: "system" }),
    ).rejects.toThrow(
      /system is disabled on achilles: the config does not switch it on there/,
    );
  });

  it("refuses a node with every probe switched off", async () => {
    const world = checkWorld({
      nodes: [
        {
          name: "achilles",
          host: "203.0.113.10",
          probes: { reachability: { enabled: false } },
        },
        // A config where nothing runs is refused before this.
        { name: "antilochus", host: "203.0.113.11", endpoints: ENDPOINTS },
      ],
    });

    await expect(postCheck(world.deps, { node: "achilles" })).rejects.toThrow(
      /every probe is disabled on achilles/,
    );
  });

  it("refuses a probe switched off everywhere", async () => {
    const world = checkWorld({
      ...FLEET,
      probes: { reachability: { enabled: false } },
    });

    await expect(
      postCheck(world.deps, { probe: "reachability" }),
    ).rejects.toThrow(/reachability is disabled on every node/);
  });

  it("refuses a config with nothing enabled at all", async () => {
    // The config refuses it while a node is enabled; none is here.
    const world = checkWorld({
      nodes: FLEET.nodes.map((node) => ({ ...node, enabled: false })),
    });

    await expect(postCheck(world.deps, {})).rejects.toThrow(
      /nothing to check: every probe is disabled on every node/,
    );
  });

  it("forces exactly what was asked", async () => {
    const world = checkWorld();

    const answer = postCheck(world.deps, { node: "achilles", probe: "system" });

    expect(world.dispatched.map(pairOf)).toEqual(["achilles/system"]);

    finish(world);
    await answer;
  });

  it("forces every enabled pair of the fleet when asked for nothing in particular", async () => {
    const world = checkWorld();

    const answer = postCheck(world.deps, {});

    expect(world.dispatched.map(pairOf)).toEqual([
      "achilles/system",
      "achilles/reachability",
      "antilochus/system",
      "antilochus/reachability",
      "german/reachability",
    ]);

    finish(world);
    await answer;
  });

  it("takes startedAt before the run and reads the clock again after it", async () => {
    const world = checkWorld();

    const answer = postCheck(world.deps, { node: "achilles" });
    world.clock.now += 10;
    finish(world);
    const response = await answer;

    expect(response?.startedAt).toBe(NOW);
    expect(response?.now).toBe(NOW + 10);
  });

  it("is complete once every forced pair has finished, with nobody pending", async () => {
    const world = checkWorld();

    const answer = postCheck(world.deps, { node: "achilles" });
    finish(world);
    const response = await answer;

    expect(response).toMatchObject({ complete: true, pending: [] });
  });

  it("is incomplete when the cap runs out first, and names who is still pending", async () => {
    const world = checkWorld();
    world.cap.runsOut = true;

    const response = await postCheck(world.deps, { node: "achilles" });

    expect(response).toMatchObject({ complete: false, pending: ["achilles"] });
    // The wait was time: the answer's clock is that much past its start.
    expect(response?.now).toBe(NOW + (world.sleeps[0] ?? 0) / 1000);
    // The state is still answered: the caller sees what there is so far.
    expect(response?.nodes.map((node) => node.name)).toEqual([
      "achilles",
      "antilochus",
      "german",
    ]);
  });

  // A probe that failed wrote `.up: false` and is done; the answer is bad,
  // not missing, and polling for it would wait forever.
  it("counts a failed probe as finished", async () => {
    const world = checkWorld();

    const answer = postCheck(world.deps, { node: "achilles" });
    finish(world, { ok: false });
    const response = await answer;

    expect(response).toMatchObject({ complete: true, pending: [] });
  });

  it("names as pending the forced pairs still running, and nothing else", async () => {
    const world = checkWorld();
    world.cap.runsOut = true;

    const answer = postCheck(world.deps, {});
    for (const task of world.dispatched) {
      if (task.node.config.name === "achilles") world.scheduler.complete(task);
    }
    const response = await answer;

    expect(response).toMatchObject({
      complete: false,
      pending: ["antilochus", "german"],
    });
  });

  it("keeps a node pending until each of its forced probes is done", async () => {
    const world = checkWorld();
    world.cap.runsOut = true;

    const answer = postCheck(world.deps, { node: "achilles" });
    for (const task of world.dispatched) {
      if (task.probeName === "system") world.scheduler.complete(task);
    }
    const response = await answer;

    expect(response).toMatchObject({
      complete: false,
      pending: ["achilles"],
      pendingTasks: {
        collectorId: "fixture",
        sequence: expect.any(Number),
        pairs: [{ node: "achilles", probe: "reachability" }],
      },
    });
  });

  it("waits the collector's budget when it fits under the ceiling", async () => {
    const world = checkWorld();
    world.cap.budgetMs = 5_000;

    const answer = postCheck(world.deps, { node: "achilles" });
    finish(world);
    await answer;

    expect(world.sleeps).toEqual([5_000]);
  });

  it("never waits past the ceiling", async () => {
    const world = checkWorld();
    world.cap.budgetMs = 10 * CHECK_MAX_WAIT_SECONDS * 1000;

    const answer = postCheck(world.deps, { node: "achilles" });
    finish(world);
    await answer;

    expect(world.sleeps).toEqual([CHECK_MAX_WAIT_SECONDS * 1000]);
  });

  // The losing side of the race must not keep its timer: a three-second
  // check would otherwise leave a four-minute handle behind.
  it("cancels the cap timer once the run has finished", async () => {
    const world = checkWorld();

    const answer = postCheck(world.deps, { node: "achilles" });
    expect(world.cap.signal?.aborted).toBe(false);

    finish(world);
    await answer;

    expect(world.cap.signal?.aborted).toBe(true);
  });

  // On shutdown the collector aborts every waiting sleep; the check answers
  // with what it has rather than holding `api.close()` for minutes.
  it("gives up at once when its sleep is cut short from outside", async () => {
    const world = checkWorld();
    world.deps.sleep = () => Promise.reject(new Error("shutting down"));

    const response = await postCheck(world.deps, { node: "achilles" });

    expect(response).toMatchObject({ complete: false, pending: ["achilles"] });
  });
});
