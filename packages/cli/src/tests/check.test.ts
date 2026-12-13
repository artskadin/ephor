import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type { CheckResponse, NodeState, StateResponse } from "@ephorate/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ephor, type Run } from "./run-binary";
import { closed, closedPortUrl, collectorOf, NOW, TOKEN } from "./test-server";

/**
 * `ephor check` as a process, without a daemon. The nodes' ssh targets do
 * not resolve, so `system` fails in milliseconds and nothing leaves the
 * machine; `reachability` is off for the same reason.
 */
let directory: string;

beforeEach(() => {
  const temporary = tmpdir();
  // The fake executables must be the only directory on PATH.
  const base = temporary.includes(delimiter) ? "/tmp" : temporary;
  directory = mkdtempSync(join(base, "ephor-cli-check-"));
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

function writeConfig(): string {
  const path = join(directory, "config.yaml");

  writeFileSync(
    path,
    [
      "nodes:",
      "  - name: achilles",
      "    host: 203.0.113.10",
      "    ssh: achilles.invalid",
      "  - name: antilochus",
      "    host: 203.0.113.11",
      "    ssh: antilochus.invalid",
      "probes:",
      "  reachability: { enabled: false }",
      // A DNS failure counts as transient: without this, two retries and
      // their sleeps make every run three seconds.
      "  system: { retries: 0, timeout: 2s }",
      "",
    ].join("\n"),
  );

  return path;
}

/** `ephor check <words>` on the test config, with an empty environment. */
function check(words: string[]): Promise<Run> {
  return ephor(["check", "--config", writeConfig(), ...words]);
}

describe("ephor check", () => {
  it.runIf(process.platform !== "win32")(
    "runs system locally only for the selected node and uses SSH for the other",
    async () => {
      const path = join(directory, "config.yaml");
      writeFileSync(
        path,
        `probes:
  system: { retries: 0 }
nodes:
  - name: gateway
    host: 192.0.2.1
    probes: { system: { source: local } }
  - name: berlin
    host: 192.0.2.2
    ssh: berlin-monitor
  - name: unprovisioned
    host: 192.0.2.3
`,
      );
      writeFileSync(
        join(directory, "bash"),
        "#!/bin/sh\necho fixture-local >&2\nexit 1\n",
        { mode: 0o700 },
      );
      writeFileSync(
        join(directory, "ssh"),
        `#!/bin/sh
if [ "$1" = -G ]; then
  printf 'hostname 192.0.2.2\\nport 22\\n'
  exit 0
fi
for arg in "$@"; do
  if [ "$arg" = berlin-monitor ]; then echo fixture-ssh >&2; exit 255; fi
done
exit 99
`,
        { mode: 0o700 },
      );

      const run = await ephor(["check", "--config", path, "--json"], {
        HOME: directory,
        PATH: directory,
      });

      expect(run.code, run.stderr).toBe(0);
      const result = JSON.parse(run.stdout) as CheckResponse;
      expect(result.nodes[0]?.reasons.join(" ")).toContain("fixture-local");
      expect(result.nodes[1]?.reasons.join(" ")).toContain("fixture-ssh");
      expect(result.nodes[2]?.probes).toEqual([]);
      expect(result.notRun).toEqual([
        {
          node: "unprovisioned",
          probe: "system",
          disabledReason: "no-executor",
        },
      ]);
    },
  );

  it("runs the probes here and prints the outcome as JSON", async () => {
    const run = await check(["--json"]);

    expect(run.code).toBe(0);
    const response = JSON.parse(run.stdout) as CheckResponse;
    expect(response).toMatchObject({ complete: true, pending: [] });
    expect(response.nodes.map((node) => node.name)).toEqual([
      "achilles",
      "antilochus",
    ]);
    expect(response.nodes[0]).toMatchObject({
      status: "warn",
      probes: ["system"],
    });
    // The real ssh ran and failed (a slow resolver turns NXDOMAIN into the
    // probe's timeout), as opposed to a missing ssh binary.
    const reason = response.nodes[0]?.reasons.join("\n") ?? "";
    expect(reason).toMatch(/Could not resolve hostname|timeout/);
    expect(reason).not.toContain("ENOENT");
  });

  it("draws only the node asked for; JSON keeps every node", async () => {
    const table = await check(["antilochus", "--plain"]);

    expect(table.code).toBe(0);
    expect(table.stdout).toContain("! antilochus");
    expect(table.stdout).not.toContain("achilles");

    const json = await check(["antilochus", "--json"]);
    const response = JSON.parse(json.stdout) as CheckResponse;
    expect(response.nodes.map((node) => node.name)).toEqual([
      "achilles",
      "antilochus",
    ]);
  });

  it("says what it is about to check on stderr, the table on stdout", async () => {
    const run = await check([]);

    expect(run.code).toBe(0);
    expect(run.stderr).toContain("checking every node: every probe");
    expect(run.stdout).toMatch(/^NODE\s+LOAD/);
    expect(run.stdout).toContain("! achilles");
    expect(run.stdout).toContain("! antilochus");
  });

  it("exits 2 on a node the config does not have, listing those it has", async () => {
    const run = await check(["hector"]);

    expect(run.code).toBe(2);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain('unknown node "hector"');
    expect(run.stderr).toContain("achilles");
  });

  it("exits 2 on a probe it does not know", async () => {
    const run = await check(["--probe", "speed"]);

    expect(run.code).toBe(2);
    expect(run.stderr).toContain('unknown probe "speed"');
  });

  it("exits 2 when the probe asked for is switched off", async () => {
    const run = await check(["--probe", "reachability"]);

    expect(run.code).toBe(2);
    expect(run.stderr).toContain("reachability is disabled");
  });

  it("runs only the probes named, and says which", async () => {
    const run = await check(["--probe", "system", "--json"]);
    const listed = await check(["--probe", "system,reachability", "--json"]);

    expect(run.code).toBe(0);
    expect(run.stderr).toContain("checking every node: system");
    // reachability is off in this config: a list naming it runs the rest.
    expect(listed.code).toBe(0);
    expect(listed.stderr).toContain(
      "checking every node: system, reachability",
    );
  });

  // reachability is off for every node here: named, it is news.
  it("says under the table which probes asked for did not run, and why", async () => {
    const table = await check(["--probe", "system,reachability", "--plain"]);
    const json = await check(["--probe", "system,reachability", "--json"]);
    const unnamed = await check(["--plain"]);

    expect(table.code).toBe(0);
    expect(table.stdout.trimEnd().split("\n").at(-1)).toBe(
      "not run: reachability on every node (off in the config)",
    );
    expect((JSON.parse(json.stdout) as CheckResponse).notRun).toEqual([
      { node: "achilles", probe: "reachability", disabledReason: "config" },
      { node: "antilochus", probe: "reachability", disabledReason: "config" },
    ]);
    expect(unnamed.stdout).not.toContain("not run");
  });

  it("exits 2 when --skip leaves nothing enabled to run", async () => {
    const run = await check(["--skip", "system"]);

    expect(run.code).toBe(2);
    expect(run.stderr).toContain(
      "nothing to check: every probe but system is disabled on every node",
    );
  });

  it("exits 2 on --probe and --skip together, and on an empty name", async () => {
    const both = await check(["--probe", "system", "--skip", "reachability"]);
    const empty = await check(["--probe", "system,"]);
    const unknown = await check(["--skip", "sped"]);

    expect(both.code).toBe(2);
    expect(both.stderr).toContain("--probe and --skip together");
    expect(empty.code).toBe(2);
    expect(empty.stderr).toContain("--probe takes probe names");
    expect(unknown.code).toBe(2);
    expect(unknown.stderr).toContain('unknown probe "sped"');
  });

  it("names the probes in --help", async () => {
    const run = await ephor(["check", "--help"]);

    expect(run.code).toBe(0);
    expect(run.stdout).toContain("system, reachability");
    expect(run.stdout).toContain("--skip <names>");
  });

  it("exits 2 on a config it cannot read, without a stack", async () => {
    const run = await ephor([
      "check",
      "--config",
      join(directory, "missing.yaml"),
    ]);

    expect(run.code).toBe(2);
    expect(run.stderr).toContain("Cannot read config file");
    expect(run.stderr).not.toContain("    at ");
  });
});

describe("ephor check through the daemon", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup();
  });

  /** Two nodes, `system` and `reachability` reported at `ts` for each. */
  function stateReportedAt(ts: number): StateResponse {
    return {
      now: ts,
      nodes: ["achilles", "antilochus"].map((name) => ({
        name,
        status: "ok",
        reachability: "ok",
        probes: ["system", "reachability"],
        metrics: ["system.up", "reachability.up"].map((metric) => ({
          metric,
          probe: metric.split(".")[0] as string,
          status: "ok",
          severity: "ok",
          ok: true,
          ts,
          ageSeconds: 0,
          expectedEverySeconds: 60,
        })),
        reasons: [],
      })),
    };
  }

  it("posts the request and prints the daemon's result", async () => {
    const startedAt = NOW - 10;
    const finished = stateReportedAt(NOW);
    const collector = await collectorOf(finished, {
      check: { ...finished, startedAt, complete: true, pending: [] },
    });
    cleanups.push(collector.close);

    const run = await ephor(["check", "antilochus", "--json"], {
      EPHOR_API_URL: collector.url,
      EPHOR_TOKEN: TOKEN,
    });

    expect(run.code).toBe(0);
    expect(collector.requests).toMatchObject([
      { method: "POST", url: "/api/check", body: '{"node":"antilochus"}' },
    ]);
    const response = JSON.parse(run.stdout) as CheckResponse;
    expect(response.complete).toBe(true);
    expect(response.nodes.map((node) => node.name)).toEqual([
      "achilles",
      "antilochus",
    ]);
    expect(run.stderr).toBe("");
  });

  it.each([false, true])(
    "rejects a pending node missing from the initial state without polling (other nodes: %s)",
    async (hasOtherNodes) => {
      const nodes = hasOtherNodes ? stateReportedAt(NOW).nodes : [];
      const pending = hasOtherNodes ? ["achilles", "prague"] : ["prague"];
      const requests: string[] = [];
      const server = createServer((request, response) => {
        requests.push(`${request.method} ${request.url}`);
        request.resume();
        if (request.method === "POST") {
          response.end(
            JSON.stringify({
              now: NOW,
              startedAt: NOW,
              complete: false,
              pending,
              nodes,
            }),
          );
        } else {
          response.writeHead(503);
          response.end(
            JSON.stringify({ error: "the fixture should not be polled" }),
          );
        }
      });
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      cleanups.push(() => closed(server));
      const { port } = server.address() as AddressInfo;

      const run = await ephor(["check", "--plain"], {
        EPHOR_API_URL: `http://127.0.0.1:${port}`,
        EPHOR_TOKEN: TOKEN,
      });

      expect(run.code).toBe(2);
      expect(run.stdout).toBe("");
      expect(run.stderr).toContain("is not a check result");
      expect(run.stderr).not.toContain("still running");
      expect(requests).toEqual(["POST /api/check"]);
    },
  );

  it("waits for the requested reachability run, not the next system sample or a newer second", async () => {
    const state = stateReportedAt(NOW);
    const pair = { node: "achilles", probe: "reachability" };
    const collectorId = "fixture";
    const progress = (sequence: number): StateResponse => ({
      ...state,
      checkProgress: {
        collectorId,
        completed: [
          { node: "achilles", probe: "system", sequence: 2 },
          { ...pair, sequence },
        ],
      },
    });
    const collector = await collectorOf(state, {
      check: {
        ...state,
        startedAt: NOW,
        complete: false,
        pending: ["achilles"],
        pendingTasks: { collectorId, sequence: 2, pairs: [pair] },
      },
      // The first GET is still the earlier dispatch. The second includes
      // a coalesced request. Even the readings and timestamps are identical.
      statesInOrder: [progress(1), progress(3)],
    });
    cleanups.push(collector.close);
    const run = await ephor(["check", "achilles", "--json"], {
      EPHOR_API_URL: collector.url,
      EPHOR_TOKEN: TOKEN,
    });
    expect(run.code, run.stderr).toBe(0);
    expect(
      collector.requests.map(({ method, url }) => `${method} ${url}`),
    ).toEqual(["POST /api/check", "GET /api/state", "GET /api/state"]);
    const result = JSON.parse(run.stdout) as CheckResponse;
    expect(result).toMatchObject({
      startedAt: NOW,
      complete: true,
      pending: [],
    });
    expect(result.pendingTasks).toBeUndefined();
  }, 15000);

  it("polls /api/state after an incomplete answer until every pair reported", async () => {
    const startedAt = NOW - 10;
    const before = stateReportedAt(startedAt - 60);
    const collector = await collectorOf(before, {
      check: {
        ...before,
        startedAt,
        complete: false,
        pending: ["achilles", "antilochus"],
      },
      // Two polls: still the old readings, then achilles alone.
      statesInOrder: [
        before,
        {
          ...before,
          nodes: [
            stateReportedAt(NOW).nodes[0] as NodeState,
            before.nodes[1] as NodeState,
          ],
        },
        stateReportedAt(NOW),
      ],
    });
    cleanups.push(collector.close);

    const run = await ephor(["check", "--json"], {
      EPHOR_API_URL: collector.url,
      EPHOR_TOKEN: TOKEN,
    });

    expect(run.code).toBe(0);
    expect(collector.requests.map((request) => request.url)).toEqual([
      "/api/check",
      "/api/state",
      "/api/state",
      "/api/state",
    ]);
    expect(run.stderr.split("\n").filter(Boolean)).toEqual([
      "still running on 2: achilles, antilochus",
      "still running on 1: antilochus",
    ]);
    const response = JSON.parse(run.stdout) as CheckResponse;
    expect(response).toMatchObject({ complete: true, pending: [] });
  }, 20_000);

  // Waiting for a skipped probe's `.up` would hold the check to its cap.
  it("polls only for the probes it asked for", async () => {
    const startedAt = NOW - 10;
    const before = stateReportedAt(startedAt - 60);
    const systemOnly: StateResponse = {
      ...before,
      nodes: before.nodes.map((node) => ({
        ...node,
        metrics: node.metrics.map((view) =>
          view.metric === "system.up" ? { ...view, ts: NOW } : view,
        ),
      })),
    };
    const collector = await collectorOf(before, {
      check: {
        ...before,
        startedAt,
        complete: false,
        pending: ["achilles", "antilochus"],
        notRun: [
          { node: "antilochus", probe: "speed", disabledReason: "config" },
        ],
      },
      // One poll for each of the two runs below.
      statesInOrder: [systemOnly, systemOnly],
    });
    cleanups.push(collector.close);

    const run = await ephor(["check", "--skip", "reachability", "--json"], {
      EPHOR_API_URL: collector.url,
      EPHOR_TOKEN: TOKEN,
    });
    const table = await ephor(["check", "--skip", "reachability", "--plain"], {
      EPHOR_API_URL: collector.url,
      EPHOR_TOKEN: TOKEN,
    });

    expect(run.code).toBe(0);
    expect(collector.requests.map((request) => request.url)).toEqual([
      "/api/check",
      "/api/state",
      "/api/check",
      "/api/state",
    ]);
    const response = JSON.parse(run.stdout) as CheckResponse;
    expect(response).toMatchObject({ complete: true, pending: [] });
    // The state polled has no such field: the check's answer carries it.
    expect(response.notRun).toEqual([
      { node: "antilochus", probe: "speed", disabledReason: "config" },
    ]);
    expect(table.stdout).toContain(
      "not run: speed on antilochus (off in the config)",
    );
  }, 20_000);

  it("exits 2 with the daemon's words for a node it does not have", async () => {
    const collector = await collectorOf(stateReportedAt(NOW), {
      check: { status: 404, error: 'unknown node "hector"' },
    });
    cleanups.push(collector.close);

    const run = await ephor(["check", "hector"], {
      EPHOR_API_URL: collector.url,
      EPHOR_TOKEN: TOKEN,
    });

    expect(run.code).toBe(2);
    expect(run.stderr).toContain('unknown node "hector"');
  });

  it("sends one probe as `probe`, several as `probes`, and `skip`", async () => {
    const finished = stateReportedAt(NOW);
    const collector = await collectorOf(finished, {
      check: { ...finished, startedAt: NOW, complete: true, pending: [] },
    });
    cleanups.push(collector.close);
    const environment = { EPHOR_API_URL: collector.url, EPHOR_TOKEN: TOKEN };

    await ephor(["check", "--probe", "system", "--json"], environment);
    await ephor(["check", "--probe", "system,reachability"], environment);
    await ephor(["check", "--skip", "system", "--json"], environment);

    expect(collector.requests.map((request) => request.body)).toEqual([
      '{"probe":"system"}',
      '{"probes":["system","reachability"]}',
      '{"skip":["system"]}',
    ]);
  });

  it("says an older serve takes one probe, in its own words too", async () => {
    const collector = await collectorOf(stateReportedAt(NOW), {
      check: { status: 400, error: '(root): Unrecognized key: "skip"' },
    });
    cleanups.push(collector.close);

    const run = await ephor(["check", "--skip", "system"], {
      EPHOR_API_URL: collector.url,
      EPHOR_TOKEN: TOKEN,
    });

    expect(run.code).toBe(2);
    expect(run.stderr).toContain('Unrecognized key: "skip"');
    expect(run.stderr).toContain(
      "takes one --probe and no --skip: give one probe, or update it",
    );
  });

  it.each([
    ["skip", ["--skip", "system"]],
    ["probes", ["--probe", "system,reachability"]],
  ] as const)(
    "recognizes an older collector when its unknown field %s also matches the token",
    async (field, args) => {
      const collector = await collectorOf(stateReportedAt(NOW), {
        token: field,
        check: { status: 400, error: `(root): Unrecognized key: "${field}"` },
      });
      cleanups.push(collector.close);

      const run = await ephor(["check", ...args], {
        EPHOR_API_URL: collector.url,
        EPHOR_TOKEN: field,
      });

      expect(run.code).toBe(2);
      expect(run.stderr).toContain('Unrecognized key: "[redacted]"');
      expect(run.stderr).toContain("takes one --probe and no --skip");
      expect(
        collector.requests.map(({ method, url }) => [method, url]),
      ).toEqual([
        ["POST", "/api/check"],
        ["GET", "/api/state"],
      ]);
    },
  );

  it.each([
    [503, [], '(root): Unrecognized key: "skip"'],
    [503, ["--skip", "system"], '(root): Unrecognized key: "skip"'],
    [400, [], '(root): Unrecognized key: "skip"'],
    [400, ["--skip", "system"], '(root): Unrecognized key: "probes"'],
    [
      400,
      ["--skip", "system"],
      'upstream error: (root): Unrecognized key: "skip"',
    ],
  ] as const)(
    "does not poll for compatibility after an unrelated %s with args %j",
    async (status, args, error) => {
      const collector = await collectorOf(stateReportedAt(NOW), {
        check: { status, error },
      });
      cleanups.push(collector.close);

      const run = await ephor(["check", ...args], {
        EPHOR_API_URL: collector.url,
        EPHOR_TOKEN: TOKEN,
      });

      expect(run.code).toBe(2);
      expect(
        collector.requests.map(({ method, url }) => [method, url]),
      ).toEqual([["POST", "/api/check"]]);
      expect(run.stderr).toContain(`answered ${status}: ${error}\n`);
      expect(run.stderr).not.toContain("takes one --probe");
    },
  );

  it("does not mistake cleaned rejection text for an old serve", async () => {
    const collector = await collectorOf(stateReportedAt(NOW), {
      check: { status: 400, error: '(root): Unrecognized\u2028key: "skip"' },
    });
    cleanups.push(collector.close);

    const run = await ephor(["check", "--skip", "system"], {
      EPHOR_API_URL: collector.url,
      EPHOR_TOKEN: TOKEN,
    });

    expect(run.code).toBe(2);
    expect(run.stderr).toContain(
      'answered 400: (root): Unrecognized key: "skip"\n',
    );
    expect(run.stderr).not.toContain("takes one --probe");
    expect(collector.requests.map(({ method, url }) => [method, url])).toEqual([
      ["POST", "/api/check"],
    ]);
  });

  it("runs here, saying so, when nothing listens on the port", async () => {
    const url = await closedPortUrl();
    const token = `${TOKEN}#secret`;
    const prefix = `/prefix/${encodeURIComponent(token)}`;
    const run = await ephor(["check", "--config", writeConfig(), "--json"], {
      EPHOR_API_URL: `${url}${prefix}`,
      EPHOR_TOKEN: token,
    });

    expect(run.code).toBe(0);
    expect(run.stderr).toContain(`at ${url}: ran once here`);
    expect(run.stderr).not.toContain(prefix);
    expect(run.stderr).not.toContain(token);
    expect(run.stderr).toContain("ran once here, nothing recorded");
    expect(run.stderr).toContain("checking every node: every probe");
    const response = JSON.parse(run.stdout) as CheckResponse;
    expect(response.nodes.map((node) => node.name)).toEqual([
      "achilles",
      "antilochus",
    ]);
  });

  it("does not run here when the daemon is there and rejects the token", async () => {
    const collector = await collectorOf(stateReportedAt(NOW));
    cleanups.push(collector.close);

    const run = await ephor(["check", "--config", writeConfig()], {
      EPHOR_API_URL: collector.url,
      EPHOR_TOKEN: "wrong",
    });

    expect(run.code).toBe(2);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("rejected the token");
    expect(run.stderr).not.toContain("checking");
  });
});
