import {
  type Acknowledgement,
  buildNodeState,
  type MetricPoint,
  machineScope,
  type ProbeDescriptor,
  parseConfig,
  resolveConfig,
  type StateResponse,
} from "@ephorate/core";
import { Box, Text } from "ink";
import { cleanup, render } from "ink-testing-library";
import type { ReactElement } from "react";
import { afterAll, describe, expect, it, vi } from "vitest";
import { frameOf } from "../frame";
import {
  nodeHeights,
  PORTS_CELL_WIDTH,
  StatusTable,
  statusTableWidth,
} from "../status-table";

// Ink paints through chalk, which decides at import whether the process
// may use colour; under a test runner it may not. Forced on before ink is
// imported, so a tint asked for is a tint written and the tests can see it.
// Each test file runs in its own process, so nothing else sees the change;
// it is undone anyway.
vi.hoisted(() => {
  process.env.FORCE_COLOR = "1";
});

afterAll(() => {
  cleanup();
  delete process.env.FORCE_COLOR;
});

const NOW = 1_800_000_000;

/**
 * Two probes with the shipped intervals: a minute for `system`, five for
 * `reachability`. Only the names, intervals and metric ids matter to the
 * table, so the descriptors are written here rather than borrowed from the
 * collector, which the client does not depend on.
 */
const SYSTEM_METRICS = [
  "system.load_percent",
  "system.mem_percent",
  "system.disk_percent",
  "system.ports",
  "system.received_mbps",
  "system.sent_mbps",
  "system.received_percent",
  "system.sent_percent",
];

const SYSTEM: ProbeDescriptor = {
  name: "system",
  requiresExecutor: true,
  summary: "a test probe",
  defaults: { interval: 60, timeout: 20, retries: 0, concurrency: 50 },
  listMetrics: () => SYSTEM_METRICS,
  listAllMetrics: () => SYSTEM_METRICS,
};

const REACHABILITY: ProbeDescriptor = {
  name: "reachability",
  requiresExecutor: false,
  summary: "a test probe",
  defaults: { interval: 300, timeout: 60, retries: 0, concurrency: 50 },
  listMetrics: () => ["reachability.verdict"],
  listAllMetrics: () => ["reachability.verdict"],
};

const PROBES = [SYSTEM, REACHABILITY];

/**
 * States come from `buildNodeState` over real points, not from literals:
 * the ages, statuses and reasons the table shows are the collector's, and
 * a hand-written `NodeState` would test the table against itself.
 */
function stateOf(
  config: Record<string, unknown>,
  points: readonly MetricPoint[],
  acknowledgements: Acknowledgement[] = [],
): StateResponse {
  // As `ephor init` writes it; a section the test wrote wins.
  const parsed = parseConfig(
    {
      ...config,
      probes: {
        system: {},
        reachability: {},
        ...(config.probes as Record<string, unknown> | undefined),
      },
    },
    PROBES,
  );

  return {
    now: NOW,
    nodes: buildNodeState({
      nodes: resolveConfig(parsed, PROBES),
      points: points.map((point) =>
        point.metric.startsWith("system.")
          ? {
              ...point,
              meta: {
                machineScope: machineScope({
                  kind: "ssh_alias",
                  alias: point.node,
                }),
                ...point.meta,
              },
            }
          : point,
      ),
      now: NOW,
      acknowledgements,
    }),
  };
}

const at = (secondsAgo: number) => NOW - secondsAgo;

function systemPoints(
  node: string,
  ts: number,
  values: { load: number; mem: number; disk: number },
  ports: { ok: boolean; missing?: string[]; undeclared?: number[] } = {
    ok: true,
  },
): MetricPoint[] {
  return [
    { ts, node, metric: "system.up", ok: true },
    { ts, node, metric: "system.load_percent", value: values.load },
    { ts, node, metric: "system.mem_percent", value: values.mem },
    { ts, node, metric: "system.disk_percent", value: values.disk },
    // An idle node, as odysseus read in a quiet hour.
    { ts, node, metric: "system.received_mbps", value: 0.3 },
    { ts, node, metric: "system.sent_mbps", value: 0.2 },
    {
      ts,
      node,
      metric: "system.ports",
      value: 1,
      ok: ports.ok,
      meta: {
        listening: [443],
        undeclared: ports.undeclared ?? [],
        missing: ports.missing ?? [],
      },
    },
  ];
}

function reachabilityPoints(
  node: string,
  ts: number,
  verdict: "ok" | "down",
): MetricPoint[] {
  return [
    { ts, node, metric: "reachability.up", ok: true },
    {
      ts,
      node,
      metric: "reachability.verdict",
      value: verdict === "ok" ? 0 : 3,
      ok: verdict === "ok",
      meta: { verdict },
    },
  ];
}

/**
 * Five nodes, one of each kind: fine; a declared port nobody listens on;
 * no ssh and unreachable; both probes gone quiet on bad news — a disk past
 * its critical bound, an unreachable verdict — so a stale value has
 * something to say; just added.
 */
const FLEET = {
  // One bound, so the fixture must say which side of it is bad.
  thresholds: { "system.disk_percent": { critical: 95, worseWhen: "above" } },
  nodes: [
    { name: "achilles", host: "203.0.113.10", ssh: "achilles", ports: [443] },
    {
      name: "antilochus",
      host: "203.0.113.11",
      ssh: "antilochus",
      ports: [443],
    },
    { name: "german", host: "203.0.113.12", ports: [443] },
    { name: "hector", host: "203.0.113.13", ssh: "hector", ports: [443] },
    { name: "patroclus", host: "203.0.113.14", ssh: "patroclus" },
  ],
};

const FLEET_POINTS: MetricPoint[] = [
  ...systemPoints("achilles", at(30), { load: 3.2, mem: 41, disk: 62 }),
  ...reachabilityPoints("achilles", at(60), "ok"),
  ...systemPoints(
    "antilochus",
    at(30),
    { load: 2, mem: 40, disk: 87 },
    { ok: false, missing: ["443"] },
  ),
  ...reachabilityPoints("antilochus", at(60), "ok"),
  ...reachabilityPoints("german", at(120), "down"),
  ...systemPoints("hector", at(300), { load: 1, mem: 35, disk: 96 }),
  ...reachabilityPoints("hector", at(900), "down"),
];

/**
 * The last frame ink drew for the table. The library's stream is 100
 * columns wide; the fixtures stay well under that, so nothing wraps.
 */
function frame(
  state: StateResponse,
  colour: boolean,
  details: "full" | "compact" = "full",
): string {
  return (
    render(
      <StatusTable state={state} colour={colour} details={details} />,
    ).lastFrame() ?? ""
  );
}

/** The cells of a line, as a reader sees them: split on the column gaps. */
const cells = (line: string | undefined): string[] =>
  (line ?? "").trim().split(/\s{2,}/);

/**
 * The tinted runs of a line: the code that opened each, and its text. Ink
 * closes a run before it opens the next (seen on the bytes), so after
 * splitting on the escape byte the pieces alternate: an opening
 * `[<code>m<text>`, then a closing one. The byte is split on as a string,
 * as `stripped` does: a control character in a regex is a lint error.
 */
const spans = (line: string | undefined): [string, string][] => {
  const runs: [string, string][] = [];
  const pieces = (line ?? "").split("\u001b").slice(1);

  for (let index = 0; index < pieces.length; index += 2) {
    const opened = /^\[(\d+)m(.*)$/.exec(pieces[index] ?? "");
    if (opened) runs.push([opened[1] ?? "", opened[2] ?? ""]);
  }

  return runs;
};

/** The text without escape codes: what a `--plain` run prints. */
const stripped = (text: string): string =>
  text
    .split("\u001b")
    .map((piece, index) =>
      index === 0 ? piece : piece.replace(/^\[[0-9;]*m/, ""),
    )
    .join("");

/**
 * A node's lines, from its name to the next node: found by name, so a test
 * does not depend on where the order puts it. A node's own line is the one
 * that does not start with a space once the colour is gone.
 */
function blockOf(lines: readonly string[], name: string): string[] {
  const isNodeLine = (line: string) => !stripped(line).startsWith(" ");
  const start = lines.findIndex(
    (line, index) =>
      index > 0 &&
      isNodeLine(line) &&
      stripped(line).replace(/^! /, "").split(/\s/)[0] === name,
  );
  if (start === -1) throw new Error(`no node "${name}" in the table`);

  const next = lines.findIndex(
    (line, index) => index > start && isNodeLine(line),
  );
  return lines.slice(start, next === -1 ? undefined : next);
}

describe("StatusTable", () => {
  const plain = frame(stateOf(FLEET, FLEET_POINTS), false);
  const lines = plain.split("\n");

  it("neutralizes controls in names, port labels, notes and reasons before styling", () => {
    const state: StateResponse = {
      now: NOW,
      nodes: [
        {
          name: "gate\r\u202eA",
          status: "warn",
          reachability: "blocked",
          probes: ["system", "reachability"],
          metrics: [
            {
              metric: "system.ports",
              probe: "system",
              status: "ok",
              severity: "ok",
              expectedEverySeconds: 30,
              meta: { listening: ["22\u009b ssh\nextra"] },
            },
          ],
          endpoints: [
            {
              name: "vp\u202en",
              transport: "tcp",
              destination: "203.0.113.10:443",
              status: "critical",
              verdict: "blocked",
              regions: [],
            },
          ],
          acknowledged: {
            node: "gate\r\u202eA",
            status: "warn",
            since: NOW,
            untilOk: false,
            note: "operator\u2029note",
          },
          reasons: ["provider\u001b[2J\r\nforged\u2028line"],
        },
      ],
    };
    const output = frame(state, false);
    const coloured = frame(state, true);

    expect(output).toContain("! gate  A");
    expect(output).toContain("22  ssh extra");
    expect(output).toContain(": operator note");
    expect(output).toContain("provider [2J  forged line");
    expect(output).toContain("vp n · TCP");
    expect(coloured).toContain("\u001b[31mblocked");
    for (const control of [
      "\r",
      "\u009b",
      "\u202e",
      "\u2028",
      "\u2029",
      "\u001b[2J",
    ]) {
      expect(coloured).not.toContain(control);
    }
    expect(stripped(coloured)).toBe(output);
  });

  it("distinguishes an absent country, a silent point and an observed failure in plain output", () => {
    const output = frame(
      {
        now: NOW,
        nodes: [
          {
            name: "gateway",
            status: "unknown",
            reachability: "unknown",
            probes: ["reachability"],
            metrics: [],
            reasons: [],
            endpoints: [
              {
                name: "vpn",
                transport: "tcp",
                destination: "203.0.113.10:443",
                verdict: "unknown",
                status: "unknown",
                regions: [
                  {
                    region: "ru",
                    required: true,
                    method: "tcp",
                    passed: 0,
                    total: 2,
                  },
                  {
                    region: "kz",
                    required: true,
                    method: "tcp",
                    passed: 0,
                    total: 0,
                  },
                  {
                    region: "de",
                    required: false,
                    method: "tcp",
                    passed: 0,
                    total: 1,
                    reported: 0,
                  },
                ],
              },
            ],
          },
        ],
      },
      false,
    ).replace(/\s+/g, " ");
    expect(output).toContain("ru 0/2 reporting points");
    expect(output).toContain("kz: no provider points");
    expect(output).toContain("de (control): no results from 1 selected point");
  });

  it("names each public endpoint and shows what was actually measured without colour", () => {
    const output = frame(
      {
        now: NOW,
        nodes: [
          {
            name: "gateway",
            status: "unknown",
            reachability: "unknown",
            probes: ["reachability"],
            metrics: [],
            reasons: [],
            endpoints: [
              {
                name: "vpn",
                transport: "tcp",
                destination: "203.0.113.10:443",
                verdict: "ok",
                status: "ok",
                regions: [
                  {
                    region: "ru",
                    required: true,
                    method: "tcp",
                    passed: 3,
                    total: 3,
                  },
                ],
              },
              {
                name: "wire",
                transport: "udp",
                destination: "203.0.113.10:51820",
                verdict: null,
                status: "unknown",
                reason: "UDP checks are not supported",
                regions: [],
              },
            ],
          },
        ],
      },
      false,
    );
    expect(output).toContain(
      "vpn · TCP 203.0.113.10:443 · ok: TCP connections: ru 3/3 reporting points",
    );
    expect(output).toContain(
      "wire · UDP 203.0.113.10:51820 · not measured: UDP checks are not supported",
    );
    expect(output).not.toContain("VPN works");
  });

  it("draws a header, then values with their own ages under them", () => {
    expect(cells(lines[0])).toEqual([
      "NODE",
      "REACH",
      "LOAD",
      "MEM",
      "DISK",
      "TRAFFIC",
      "PORTS",
    ]);
    const achilles = blockOf(lines, "achilles");
    expect(cells(achilles[0])).toEqual([
      "achilles",
      "ok",
      "3%",
      "41%",
      "62%",
      "↓0.3 ↑0.2 Mbit/s",
      "443",
    ]);
    expect(cells(achilles[1])).toEqual([
      "1m",
      "30s",
      "30s",
      "30s",
      "30s",
      "30s",
    ]);
    expect(achilles).toHaveLength(2);
  });

  // Critical, stale, warn, unknown, ok; within a status, by name.
  it("puts the worst nodes first", () => {
    const names = lines
      .slice(1)
      .filter((line) => !line.startsWith(" "))
      .map((line) => line.replace(/^! /, "").split(" ")[0]);

    expect(names).toEqual([
      "german",
      "hector",
      "antilochus",
      "patroclus",
      "achilles",
    ]);
  });

  it("orders nodes of one status by name, by code unit", () => {
    const state = stateOf(
      {
        nodes: ["b", "B", "a"].map((name, index) => ({
          name,
          host: `203.0.113.${20 + index}`,
        })),
      },
      [],
    );
    expect(new Set(state.nodes.map((node) => node.status))).toEqual(
      new Set(["unknown"]),
    );
    const names = frame(state, false)
      .split("\n")
      .filter((line, index) => index > 0 && !line.startsWith(" "))
      .map((line) => line.replace(/^! /, "").split(" ")[0]);

    expect(names).toEqual(["B", "a", "b"]);
  });

  it("marks a node that is not ok, and says why under it", () => {
    const antilochus = blockOf(lines, "antilochus");
    expect(cells(antilochus[0])).toEqual([
      "! antilochus",
      "ok",
      "2%",
      "40%",
      "87%",
      "↓0.3 ↑0.2 Mbit/s",
      "missing 443",
    ]);
    expect(cells(antilochus[1])).toEqual([
      "1m",
      "30s",
      "30s",
      "30s",
      "30s",
      "30s",
    ]);
    expect(antilochus[2]).toBe("    – system.ports reports a problem");
  });

  it("dashes the columns of a probe the node does not have, with no age", () => {
    const german = blockOf(lines, "german");
    expect(cells(german[0])).toEqual([
      "! german",
      "down",
      "-",
      "-",
      "-",
      "-",
      "-",
    ]);
    expect(cells(german[1])).toEqual(["2m"]);
    expect(german[2]).toBe(
      "    – not reachable from any region, the control group included",
    );
  });

  it("keeps stale values on show, with their age and one reason per quiet probe", () => {
    const hector = blockOf(lines, "hector");
    expect(cells(hector[0])).toEqual([
      "! hector",
      "down",
      "1%",
      "35%",
      "96%",
      "↓0.3 ↑0.2 Mbit/s",
      "443",
    ]);
    expect(cells(hector[1])).toEqual([
      "stale 15m",
      "stale 5m",
      "stale 5m",
      "stale 5m",
      "stale 5m",
      "stale 5m",
    ]);
    // The old `down` and the disk past its bound are shown, not argued
    // about: the reasons are about the silence, the values speak for
    // themselves, in colour where there is any.
    expect(hector[2]).toBe(
      "    – system last reported 5m ago, expected every 1m",
    );
    expect(hector[3]).toBe(
      "    – reachability last reported 15m ago, expected every 5m",
    );
  });

  it("gives a node that never reported dashes, no age line, and its reasons", () => {
    const patroclus = blockOf(lines, "patroclus");
    expect(cells(patroclus[0])).toEqual([
      "! patroclus",
      "-",
      "-",
      "-",
      "-",
      "-",
      "-",
    ]);
    expect(patroclus.slice(1)).toEqual([
      "    – system has not reported yet",
      "    – reachability has not reported yet",
    ]);
    expect(lines).toHaveLength(16);
  });

  it("lines every column up under its header, ages included", () => {
    const header = lines[0] ?? "";
    const starts = [
      "NODE",
      "REACH",
      "LOAD",
      "MEM",
      "DISK",
      "TRAFFIC",
      "PORTS",
    ].map((title) => header.indexOf(title));

    // Every cell on a value or age line begins where its header does. A
    // cell may hold single spaces ("missing 443"); two spaces end it.
    for (const row of lines.slice(1).filter((line) => !line.startsWith("  "))) {
      for (const cell of row.matchAll(/\S+(?: \S+)*/g)) {
        expect(starts).toContain(cell.index);
      }
    }
    const ageLines = ["achilles", "antilochus", "german", "hector"].map(
      (name) => blockOf(lines, name)[1],
    );
    for (const row of ageLines) {
      for (const cell of (row ?? "").matchAll(/\S+(?: \S+)*/g)) {
        expect(starts).toContain(cell.index);
      }
    }
  });

  it("never ends a line in spaces", () => {
    for (const line of lines) expect(line).toBe(line.trimEnd());
  });

  it("draws a probe's columns only when some node has the probe", () => {
    const noReachability = frame(
      stateOf(
        { ...FLEET, probes: { reachability: { enabled: false } } },
        FLEET_POINTS,
      ),
      false,
    );

    expect(cells(noReachability.split("\n")[0])).toEqual([
      "NODE",
      "LOAD",
      "MEM",
      "DISK",
      "TRAFFIC",
      "PORTS",
    ]);
    expect(noReachability).not.toContain("REACH");
  });

  it("paints the value by what it says, the age by its staleness, the name by the node", () => {
    const coloured = frame(stateOf(FLEET, FLEET_POINTS), true);
    const colouredLines = coloured.split("\n");

    const block = (name: string) => blockOf(colouredLines, name);
    const achilles = block("achilles");
    expect(spans(achilles[0])).toEqual([["32", "ok"]]);
    expect(spans(achilles[1])).toEqual([
      ["2", "1m"],
      ...Array.from({ length: 5 }, () => ["2", "30s"]),
    ]);
    // A fresh problem: the name and the value in the tint of the problem,
    // the fresh ages muted — it is not the age that is wrong.
    const antilochus = block("antilochus");
    expect(spans(antilochus[0])).toEqual([
      ["33", "! antilochus"],
      ["32", "ok"],
      ["33", "missing 443"],
    ]);
    expect(spans(antilochus[1])).toEqual(spans(achilles[1]));
    expect(spans(antilochus[2])).toEqual([
      ["2", "system.ports reports a problem"],
    ]);
    const german = block("german");
    expect(spans(german[0])).toEqual([
      ["31", "! german"],
      ["31", "down"],
    ]);
    expect(spans(german[1])).toEqual([["2", "2m"]]);
    // Stale: the name says the node went quiet, each value keeps the tint
    // of what it said — `down` and a disk past its critical bound red, the
    // rest plain — and every stale age is yellow: how old, not how bad.
    const hector = block("hector");
    expect(spans(hector[0])).toEqual([
      ["33", "! hector"],
      ["31", "down"],
      ["31", "96%"],
    ]);
    expect(spans(hector[1])).toEqual([
      ["33", "stale 15m"],
      ...Array.from({ length: 5 }, () => ["33", "stale 5m"]),
    ]);
    expect(spans(block("patroclus")[0])).toEqual([]);
    // The escape codes are the only difference: the columns line up the
    // same, and stripping them gives the plain table back.
    expect(stripped(coloured)).toBe(plain);
  });

  // The one-shot path `status` uses: its own stream, one frame, no cursor
  // movement — and the same frame the testing library sees.
  it("is what frameOf prints for a one-shot command, at the width it asks for", async () => {
    const state = stateOf(FLEET, FLEET_POINTS);
    const width = statusTableWidth(state);

    // The width is the longest line and not a character more: ink lays
    // out a cell per column per line, and a fleet pays for every spare one.
    expect(width).toBe(Math.max(...lines.map((line) => line.length)));
    await expect(
      frameOf(<StatusTable state={state} colour={false} />, width),
    ).resolves.toBe(plain);
  });

  // No nodes is a valid answer, not an error: the header alone, as wide as
  // its one column. Built by hand — there is no fleet to build it from.
  it("draws an empty fleet as the header alone", async () => {
    const empty: StateResponse = { now: NOW, nodes: [] };

    expect(frame(empty, false)).toBe("NODE");
    expect(statusTableWidth(empty)).toBe("NODE".length);
    await expect(
      frameOf(<StatusTable state={empty} colour={false} />, "NODE".length),
    ).resolves.toBe("NODE");
  });

  // Ink catches a throw in a component and draws an error overview in its
  // place; printed as data with exit 0, that would be a wrong answer
  // dressed as a complete one. The command must fail instead.
  it("fails loudly through frameOf when the component throws", async () => {
    const Broken = (): ReactElement => {
      throw new Error("a bug in the table");
    };

    await expect(frameOf(<Broken />, 80)).rejects.toThrow("a bug in the table");
  });
});

describe("StatusTable in a window narrower than the table", () => {
  const staleEndpoint: StateResponse = {
    now: NOW,
    nodes: [
      {
        name: "gateway",
        status: "stale",
        reachability: "unknown",
        probes: ["reachability"],
        metrics: [],
        reasons: [],
        endpoints: [
          {
            name: "vpn",
            transport: "tcp",
            destination: "203.0.113.10:443",
            verdict: "down",
            status: "stale",
            ageSeconds: 900,
            regions: [],
          },
        ],
      },
    ],
  };

  it("colours only the last measured failure in the details of a stale endpoint", () => {
    const colour = frame(staleEndpoint, true);
    const plain = frame(staleEndpoint, false);
    const block = blockOf(colour.split("\n"), "gateway");

    expect(cells(stripped(block[0] ?? ""))).toEqual(["! gateway", "unknown"]);
    expect(spans(block[1])).toEqual([["33", "stale 15m"]]);
    expect(spans(block[2])).toEqual([
      ["2", "vpn · TCP 203.0.113.10:443 · "],
      ["31", "down"],
      ["2", " (stale): no regional result"],
    ]);
    expect(stripped(colour)).toBe(plain);
  });

  it("keeps a stale marker in a narrow cell without changing the displayed verdict", async () => {
    const width = 17;
    const plain = await frameOf(
      <StatusTable state={staleEndpoint} colour={false} />,
      width,
    );
    const colour = await frameOf(
      <StatusTable state={staleEndpoint} colour />,
      width,
    );
    const rows = plain.split("\n");
    expect(rows[1]).toMatch(/unknow$/);
    expect(rows[2]?.trim()).toBe("stale");
    expect(
      stripped(colour)
        .split("\n")
        .map((line) => line.trimEnd()),
    ).toEqual(rows);
  });

  // `watch` draws at the window's width: cells must neither shrink nor
  // wrap, or the header stacks letter by letter; the right edge is cut.
  it("keeps every line on one row, cut at the window's edge", async () => {
    const state = stateOf(FLEET, FLEET_POINTS);
    const wide = frame(state, false).split("\n");
    const narrow = (
      await frameOf(<StatusTable state={state} colour={false} />, 40)
    ).split("\n");

    expect(statusTableWidth(state)).toBeGreaterThan(40);
    // Table lines are the wide ones cut at 40, no ellipsis, none added;
    // reasons wrap, so only the lines before the first reason compare.
    const tableLines = wide.findIndex((line) => line.startsWith("  "));
    expect(narrow.slice(0, tableLines)).toEqual(
      wide.slice(0, tableLines).map((line) => line.slice(0, 40).trimEnd()),
    );
    for (const line of narrow) expect(line.length).toBeLessThanOrEqual(40);

    const hector = blockOf(narrow, "hector");
    const reasons = hector.slice(2);
    expect(reasons.length).toBeGreaterThan(
      blockOf(wide, "hector").slice(2).length,
    );
    expect(reasons.filter((line) => line.startsWith("    – "))).toHaveLength(2);
    expect(reasons.every((line) => /^( {4}– | {6})/.test(line))).toBe(true);
    expect(nodeHeights(state, 40)).toContainEqual({
      nodeName: "hector",
      height: hector.length,
    });
  });

  it("clips a tall node at the bottom instead of squeezing its wrapped reasons", async () => {
    const state: StateResponse = {
      now: NOW,
      nodes: [
        {
          name: "gateway",
          status: "warn",
          reachability: null,
          probes: [],
          metrics: [],
          reasons: Array.from(
            { length: 10 },
            (_, index) =>
              `reason ${index}: transport failed; retry the connection later`,
          ),
        },
      ],
    };
    const columns = 40;
    const visibleRows = 10;
    const full = (
      await frameOf(<StatusTable state={state} colour={false} />, columns)
    ).split("\n");
    const clipped = (
      await frameOf(
        <Box flexDirection="column">
          <StatusTable state={state} colour={false} height={visibleRows} />
          <Text>Footer</Text>
        </Box>,
        columns,
      )
    ).split("\n");

    expect(full.length).toBeGreaterThan(visibleRows);
    expect(full[3]).toMatch(/^ {6}\S/);
    expect(clipped).toEqual([...full.slice(0, visibleRows), "Footer"]);
  });

  it("measures and renders tabs in diagnostic text as spaces", async () => {
    const state: StateResponse = {
      now: NOW,
      nodes: [
        {
          name: "gateway",
          status: "warn",
          reachability: null,
          probes: [],
          metrics: [],
          reasons: ["system probe failing:\trefused (END)"],
        },
      ],
    };
    const columns = 40;
    const output = await frameOf(
      <StatusTable state={state} colour={false} />,
      columns,
    );
    const lines = output.split("\n");
    const reason = lines
      .slice(2)
      .map((line) => line.trim())
      .join(" ");

    expect(reason).toBe("– system probe failing: refused (END)");
    expect(lines.every((line) => line.length <= columns)).toBe(true);
    expect(nodeHeights(state, columns)).toEqual([
      { nodeName: "gateway", height: lines.length - 1 },
    ]);
  });
});

describe("StatusTable compact details", () => {
  it.each(["system.ports reports a problem", "system.ports: missing 443"])(
    "shows the missing port once when the collector reason is %s",
    (reason) => {
      const state: StateResponse = {
        now: NOW,
        nodes: [
          {
            name: "oslo",
            status: "warn",
            reachability: null,
            probes: ["system"],
            metrics: [
              {
                metric: "system.ports",
                probe: "system",
                status: "warn",
                severity: "warn",
                ok: false,
                meta: { missing: ["443"] },
                expectedEverySeconds: 30,
              },
            ],
            reasons: [reason],
          },
        ],
      };
      const compact = frame(state, false, "compact");
      expect(compact.match(/missing 443/g)).toHaveLength(1);
      expect(compact).not.toContain("reports a problem");
    },
  );

  it("omits the port column while keeping port problems, including stale ones", () => {
    const state = stateOf(
      FLEET,
      FLEET_POINTS.map((point) =>
        point.node === "hector" && point.metric === "system.ports"
          ? { ...point, ok: false, meta: { missing: ["443"] } }
          : point,
      ),
    );
    const compact = frame(state, false, "compact");
    const full = frame(state, false);
    expect(compact.split("\n")[0]).not.toContain("PORTS");
    expect(full.split("\n")[0]).toContain("PORTS");
    expect(compact).toContain("ports · missing 443 (stale 5m)");
    expect(compact).not.toContain("system.ports reports a problem");
  });

  const observation = {
    name: "vpn",
    transport: "tcp",
    destination: "203.0.113.13:443",
    verdict: "ok",
    status: "ok",
    ageSeconds: 21,
    regions: [
      { region: "ru", required: true, method: "tcp", passed: 3, total: 3 },
      { region: "de", required: false, method: "tcp", passed: 3, total: 3 },
    ],
  } satisfies NonNullable<StateResponse["nodes"][number]["endpoints"]>[number];

  it("dates the measured down endpoint when another endpoint failed to measure", () => {
    const state: StateResponse = {
      now: NOW,
      nodes: [
        {
          name: "prague",
          status: "critical",
          reachability: "down",
          probes: ["reachability"],
          metrics: [
            {
              metric: "reachability.endpoint.site.attempt",
              probe: "reachability",
              status: "warn",
              severity: "warn",
              ageSeconds: 240,
              expectedEverySeconds: 300,
            },
          ],
          reasons: [],
          endpoints: [
            {
              ...observation,
              status: "critical",
              verdict: "down",
              ageSeconds: 17,
              regions: observation.regions.map((region) => ({
                ...region,
                passed: 0,
              })),
            },
            {
              ...observation,
              name: "site",
              transport: "https",
              destination: "https://vpn.example.com/",
              status: "warn",
              error: "bad_response: HTTP 503",
            },
          ],
        },
      ],
    };
    const output = frame(state, false, "compact");
    const block = blockOf(output.split("\n"), "prague");
    expect(cells(block[0])).toEqual(["! prague", "down"]);
    expect(cells(block[1])).toEqual(["17s"]);
    expect(output).toContain("Last attempt 4m ago: HTTP 503");
  });

  it.each(["full", "compact"] as const)(
    "colours only the saved down verdict red after a failed attempt (%s)",
    (details) => {
      const state: StateResponse = {
        now: NOW,
        nodes: [
          {
            name: "prague",
            status: "stale",
            reachability: "unknown",
            probes: ["reachability"],
            metrics: [
              {
                metric: "reachability.endpoint.vpn.verdict",
                probe: "reachability",
                status: "stale",
                severity: "critical",
                ageSeconds: 900,
                expectedEverySeconds: 300,
              },
            ],
            reasons: [],
            endpoints: [
              {
                ...observation,
                status: "stale",
                verdict: "down",
                ageSeconds: 900,
                error: "bad_response: HTTP 503",
                regions: observation.regions.map((region) => ({
                  ...region,
                  passed: 0,
                })),
              },
            ],
          },
        ],
      };
      const block = blockOf(frame(state, true, details).split("\n"), "prague");
      const summary = stripped(block[0] ?? "");
      expect(cells(summary)).toEqual(["! prague", "unknown"]);
      const saved = block.find((line) => line.includes("Last usable result"));
      expect(stripped(saved ?? "")).toContain(
        "Last usable result 15m ago: down (stale)",
      );
      expect(spans(saved).filter(([code]) => code === "31")).toEqual([
        ["31", "down"],
      ]);
    },
  );

  it("keeps disk and network problems, without repeating a healthy HTTPS check", () => {
    const state: StateResponse = {
      now: NOW,
      nodes: [
        {
          name: "prague",
          status: "critical",
          reachability: "blocked",
          probes: ["system", "reachability"],
          metrics: [],
          reasons: [
            "system.disk_percent is 97, above the critical threshold of 95",
            "vpn: not reachable from the required regions while the control group answers",
          ],
          endpoints: [
            {
              ...observation,
              verdict: "blocked",
              status: "critical",
              regions: observation.regions.map((region) =>
                region.required ? { ...region, passed: 0 } : region,
              ),
            },
            {
              ...observation,
              name: "site",
              transport: "https",
              destination: "https://status.example.com/",
            },
          ],
        },
      ],
    };
    const compact = frame(state, false, "compact");
    const full = frame(state, false);
    expect(compact).toContain("disk · 97% above critical threshold of 95%");
    expect(compact).toContain(
      "vpn · TCP 203.0.113.13:443 · blocked · RU 0/3, DE 3/3 (control)",
    );
    expect(compact).not.toContain("not reachable from the required regions");
    expect(compact).not.toContain("https://status.example.com/");
    expect(full).toContain("https://status.example.com/");
    expect(full).toContain("ru 0/3 reporting points");
    expect(nodeHeights(state, 100, "compact")).toEqual([
      { nodeName: "prague", height: compact.split("\n").length - 1 },
    ]);
  });

  it("retains a failed retry, an old result, and incomplete coverage even for nominally ok endpoints", () => {
    const state: StateResponse = {
      now: NOW,
      nodes: [
        {
          name: "prague",
          status: "stale",
          reachability: "unknown",
          probes: ["reachability"],
          metrics: [],
          reasons: ["retry: measurement failed: timeout"],
          endpoints: [
            {
              ...observation,
              name: "retry",
              status: "warn",
              error: "timeout",
              attemptRegions: [
                {
                  region: "ru",
                  required: true,
                  method: "tcp",
                  passed: 0,
                  total: 3,
                  reported: 0,
                },
              ],
            },
            {
              ...observation,
              name: "stale",
              status: "stale",
              verdict: "down",
              ageSeconds: 900,
            },
            {
              ...observation,
              name: "coverage",
              regions: [
                {
                  region: "ru",
                  required: true,
                  method: "tcp",
                  passed: 3,
                  total: 3,
                },
                {
                  region: "de",
                  required: false,
                  method: "tcp",
                  passed: 2,
                  total: 3,
                  reported: 2,
                },
                {
                  region: "nl",
                  required: false,
                  method: "tcp",
                  passed: 0,
                  total: 0,
                },
              ],
            },
          ],
        },
      ],
    };
    const compact = frame(state, false, "compact").replace(/\s+/g, " ");
    expect(compact).toContain(
      "Last attempt: timeout · RU: no results (3 selected)",
    );
    expect(compact).toContain("Last usable result: ok");
    expect(compact).not.toContain("Last usable result 21s ago");
    expect(compact).not.toContain("measurement failed: timeout");
    expect(compact).toContain("down (stale 15m)");
    expect(compact).toContain("DE 2/2 (control) (2/3 reported)");
    expect(compact).toContain("NL (control): no provider points");
  });

  it.each([
    { transport: "tcp", method: "tcp", outcome: "connected" },
    { transport: "https", method: "http", outcome: "succeeded" },
  ] as const)(
    "shows $transport successes out of usable results and calls out a rejection",
    ({ transport, method, outcome }) => {
      const state: StateResponse = {
        now: NOW,
        nodes: [
          {
            name: "prague",
            status: "unknown",
            reachability: "unknown",
            probes: ["reachability"],
            metrics: [],
            reasons: [],
            endpoints: [
              {
                ...observation,
                transport,
                destination:
                  transport === "https"
                    ? "https://example.com/"
                    : observation.destination,
                verdict: "unknown",
                status: "unknown",
                regions: [
                  {
                    region: "ru",
                    required: true,
                    method,
                    passed: 4,
                    total: 5,
                    reported: 4,
                    invalid: 1,
                  },
                  ...observation.regions
                    .filter(({ required }) => !required)
                    .map((region) => ({ ...region, method })),
                ],
              },
            ],
          },
        ],
      };
      const compact = frame(state, false, "compact").replace(/\s+/g, " ");
      const full = frame(state, false, "full").replace(/\s+/g, " ");
      expect(compact).toContain(`RU 4/4 ${outcome} (4/5 usable)`);
      expect(full).toContain("ru 4/4 reporting points (4/5 usable)");
      for (const output of [compact, full]) {
        expect(output).toMatch(/de(?: \(control\))? 3\/3/i);
        expect(output).toContain(
          "1 RU result rejected: invalid response from check-host",
        );
        expect(output).not.toMatch(/ru 4\/5/i);
        expect(output).not.toContain("Last attempt");
      }
    },
  );

  it.each(["full", "compact"] as const)(
    "shows separate ages for an unsuccessful attempt and the previous measurement (%s)",
    (details) => {
      const error = "check-host.net returned an invalid TCP result";
      const metric = {
        probe: "reachability",
        expectedEverySeconds: 300,
      };
      const state: StateResponse = {
        now: NOW,
        nodes: [
          {
            name: "prague",
            status: "warn",
            reachability: "unknown",
            probes: ["reachability"],
            metrics: [
              {
                ...metric,
                metric: "reachability.endpoint.vpn.attempt",
                status: "warn",
                severity: "warn",
                ageSeconds: 4 * 60,
              },
              {
                ...metric,
                metric: "reachability.endpoint.vpn.verdict",
                status: "ok",
                severity: "ok",
                ageSeconds: 9 * 60,
              },
            ],
            reasons: [
              `reachability probe failing: bad_response (${error})`,
              `vpn: measurement failed: bad_response: ${error}`,
            ],
            endpoints: [
              {
                ...observation,
                ageSeconds: 9 * 60,
                error: `bad_response: ${error}`,
              },
            ],
          },
        ],
      };
      const output = frame(state, false, details);
      const text = output.replace(/\s+/g, " ");
      expect(text).toContain("! prague unknown");
      expect(text).toContain(`Last attempt 4m ago: ${error}`);
      expect(text).toMatch(/Last usable result 9m ago: ok · ru 3\/3/i);
      expect(text.split(error)).toHaveLength(2);
      expect(output).not.toMatch(/^\s+9m\s*$/m);
    },
  );

  it("keeps a probe-level cause that is absent from the failed attempt", () => {
    const state: StateResponse = {
      now: NOW,
      nodes: [
        {
          name: "prague",
          status: "warn",
          reachability: "unknown",
          probes: ["reachability"],
          metrics: [],
          reasons: [
            "reachability probe failing: internal (check-host.net did not return a request id)",
          ],
          endpoints: [
            {
              ...observation,
              verdict: null,
              regions: [],
              error: "internal",
            },
          ],
        },
      ],
    };
    const output = frame(state, false, "compact").replace(/\s+/g, " ");
    expect(output).toContain("check-host.net did not return a request id");
    expect(output).toContain("Last attempt: internal");
    expect(output).toContain("No usable result yet.");
    expect(output).not.toContain("ago");
  });

  it.each(["full", "compact"] as const)(
    "shows an HTTP failure once even when the probe and endpoint format it differently (%s)",
    (details) => {
      const state: StateResponse = {
        now: NOW,
        nodes: [
          {
            name: "prague",
            status: "warn",
            reachability: "unknown",
            probes: ["reachability"],
            metrics: [],
            reasons: ["reachability probe failing: bad_response (status: 503)"],
            endpoints: [
              {
                ...observation,
                verdict: null,
                regions: [],
                error: "bad_response: HTTP 503",
              },
            ],
          },
        ],
      };
      const output = frame(state, false, details);
      expect(output).toContain("Last attempt: HTTP 503");
      expect(output).not.toContain("status: 503");
    },
  );

  it("keeps rejections attached to the attempt or previous result they came from", () => {
    const region = {
      region: "ru",
      method: "tcp",
      required: true,
      total: 5,
    } as const;
    const state: StateResponse = {
      now: NOW,
      nodes: [
        {
          name: "prague",
          status: "warn",
          reachability: "unknown",
          probes: ["reachability"],
          metrics: [],
          reasons: [],
          endpoints: [
            {
              ...observation,
              verdict: "unknown",
              regions: [{ ...region, passed: 4, reported: 4, invalid: 1 }],
              attemptRegions: [
                { ...region, passed: 0, reported: 0, invalid: 5 },
              ],
              error:
                "bad_response: check-host.net returned an invalid TCP result",
            },
          ],
        },
      ],
    };
    const output = frame(state, false, "compact").replace(/\s+/g, " ");
    expect(output).toContain(
      "5 RU results rejected: invalid response from check-host – Last usable result: unknown · RU 4/4 connected (4/5 usable) – Previous result · 1 RU result rejected: invalid response from check-host",
    );
  });
});

describe("StatusTable with an acknowledgement", () => {
  const known: Acknowledgement = {
    node: "antilochus",
    since: at(2 * 3600),
    status: "warn",
    untilOk: false,
    note: "443 moved to a sidecar",
  };

  const linesWith = (acknowledgement: Acknowledgement): string[] =>
    frame(stateOf(FLEET, FLEET_POINTS, [acknowledgement]), false).split("\n");

  it("says so under the ages and above the reasons, the node still marked", () => {
    const lines = linesWith(known);

    const antilochus = blockOf(lines, "antilochus");
    expect(cells(antilochus[0])[0]).toBe("! antilochus");
    expect(antilochus[2]).toBe("  acknowledged 2h ago: 443 moved to a sidecar");
    expect(antilochus[3]).toBe("    – system.ports reports a problem");
  });

  it("names the sticky kind and the time left, and drops an absent note", () => {
    const lines = linesWith({
      node: "antilochus",
      since: at(2 * 3600),
      until: NOW + 3 * 86_400,
      status: "warn",
      untilOk: true,
    });

    expect(blockOf(lines, "antilochus")[2]).toBe(
      "  acknowledged 2h ago, until ok, 3d left",
    );
  });

  it("gives the time left of the default kind without naming a kind", () => {
    const lines = linesWith({
      node: "antilochus",
      since: at(2 * 3600),
      until: NOW + 3 * 86_400,
      status: "warn",
      untilOk: false,
    });

    expect(blockOf(lines, "antilochus")[2]).toBe(
      "  acknowledged 2h ago, 3d left",
    );
  });

  it("adds one line to the acknowledged node and none to the others", () => {
    const without = frame(stateOf(FLEET, FLEET_POINTS), false).split("\n");
    const lines = linesWith(known);

    expect(lines).toHaveLength(without.length + 1);
    expect(lines.filter((line) => line.includes("acknowledged"))).toHaveLength(
      1,
    );
  });

  it("is the same text in colour, not dimmed like the reasons", () => {
    const coloured = frame(stateOf(FLEET, FLEET_POINTS, [known]), true).split(
      "\n",
    );

    const antilochus = blockOf(coloured, "antilochus");
    expect(antilochus[2]).toBe("  acknowledged 2h ago: 443 moved to a sidecar");
    expect(spans(antilochus[3]).map(([code]) => code)).toEqual(["2"]);
  });

  it("widens a one-shot table to a long note, drawn whole", async () => {
    const note = "n".repeat(200);
    const state = stateOf(FLEET, FLEET_POINTS, [{ ...known, note }]);
    const width = statusTableWidth(state);

    expect(width).toBe("  acknowledged 2h ago: ".length + note.length);
    const drawn = await frameOf(
      <StatusTable state={state} colour={false} />,
      width,
    );
    expect(drawn.split("\n")).toContain(`  acknowledged 2h ago: ${note}`);
  });

  // `watch` draws at the window's width: the line wraps, as reasons do.
  it("wraps a long note inside a narrow window", async () => {
    const note = "a long note ".repeat(10).trim();
    const state = stateOf(FLEET, FLEET_POINTS, [{ ...known, note }]);
    const narrow = (
      await frameOf(<StatusTable state={state} colour={false} />, 40)
    ).split("\n");

    for (const line of narrow) expect(line.length).toBeLessThanOrEqual(40);
    expect(narrow.join(" ").replace(/\s+/g, " ")).toContain(
      `acknowledged 2h ago: ${note}`,
    );
  });
});

describe("StatusTable's TRAFFIC column", () => {
  interface Side {
    value?: number;
    secondsAgo?: number;
  }

  /** achilles's system points with traffic as given; a side absent: none. */
  const withTraffic = (
    received: Side | undefined,
    sent: Side | undefined,
  ): MetricPoint[] => {
    const trafficPoint = (metric: string, side: Side): MetricPoint => ({
      ts: at(side.secondsAgo ?? 30),
      node: "achilles",
      metric,
      ...(side.value === undefined ? {} : { value: side.value }),
    });

    return [
      ...systemPoints("achilles", at(30), { load: 1, mem: 1, disk: 1 }).filter(
        (point) => !point.metric.endsWith("_mbps"),
      ),
      ...(received === undefined
        ? []
        : [trafficPoint("system.received_mbps", received)]),
      ...(sent === undefined ? [] : [trafficPoint("system.sent_mbps", sent)]),
    ];
  };

  /** The TRAFFIC cell's value and age lines, found under its header. */
  const trafficColumn = (
    points: MetricPoint[],
    thresholds: Record<string, unknown> = {},
  ) => {
    const config = {
      thresholds,
      nodes: [{ name: "achilles", host: "203.0.113.10", ssh: "achilles" }],
    };
    const coloured = frame(stateOf(config, points), true).split("\n");
    const plain = coloured.map(stripped);
    const start = (plain[0] ?? "").indexOf("TRAFFIC");
    const cellAt = (line: string | undefined) =>
      (line ?? "").slice(start).split(/\s{2,}/)[0] ?? "";

    return {
      text: cellAt(plain[1]),
      age: cellAt(plain[2]),
      tints: spans(coloured[1]).filter(([, text]) => text.includes("Mbit/s")),
      ageTints: spans(coloured[2]),
    };
  };
  const trafficText = (points: MetricPoint[]) => trafficColumn(points).text;

  it("shows both directions in Mbit/s, a tenth below 10, whole above", () => {
    expect(trafficText(withTraffic({ value: 0.34 }, { value: 0.2 }))).toBe(
      "↓0.3 ↑0.2 Mbit/s",
    );
    expect(trafficText(withTraffic({ value: 9.96 }, { value: 5700 }))).toBe(
      "↓10 ↑5700 Mbit/s",
    );
  });

  it("dashes a node with no traffic, and marks a side with no value", () => {
    expect(trafficText(withTraffic(undefined, undefined))).toBe("-");
    expect(trafficText(withTraffic({ value: 12 }, undefined))).toBe(
      "↓12 ↑? Mbit/s",
    );
    expect(trafficText(withTraffic({ value: 12 }, {}))).toBe("↓12 ↑? Mbit/s");
  });

  it("paints by the worse side, whichever it is", () => {
    const sentAbove = { "system.sent_mbps": { warn: 500, worseWhen: "above" } };

    expect(
      trafficColumn(withTraffic({ value: 20 }, { value: 580 }), sentAbove)
        .tints,
    ).toEqual([["33", "↓20 ↑580 Mbit/s"]]);
    expect(
      trafficColumn(withTraffic({ value: 20 }, { value: 30 }), sentAbove).tints,
    ).toEqual([]);
  });

  // The fuller side's percent of the promised port, tinted by its threshold.
  // Its arrow says which side: here the smaller rate is the fuller port.
  it("adds how full the port is, by the fuller side, naming it", () => {
    const points = [
      ...withTraffic({ value: 450 }, { value: 60 }),
      {
        ts: at(30),
        node: "achilles",
        metric: "system.received_percent",
        value: 45,
      },
      {
        ts: at(30),
        node: "achilles",
        metric: "system.sent_percent",
        value: 85,
      },
    ];
    const warnAt80 = {
      "system.sent_percent": { warn: 80, worseWhen: "above" },
    };

    expect(trafficText(points)).toBe("↓450 ↑60 Mbit/s ↑85%");
    expect(trafficColumn(points, warnAt80).tints).toEqual([
      ["33", "↓450 ↑60 Mbit/s ↑85%"],
    ]);
  });

  it("shows a lone percent, and stales the cell when it is stale", () => {
    const percent = (secondsAgo: number): MetricPoint => ({
      ts: at(secondsAgo),
      node: "achilles",
      metric: "system.received_percent",
      value: 135,
    });
    const fresh = [...withTraffic({ value: 1347 }, { value: 9 }), percent(30)];
    const stale = [...withTraffic({ value: 1347 }, { value: 9 }), percent(300)];

    expect(trafficText(fresh)).toBe("↓1347 ↑9.0 Mbit/s ↓135%");
    expect(trafficColumn(stale).age).toBe("stale 5m");
    expect(trafficColumn(stale).ageTints).toContainEqual(["33", "stale 5m"]);
  });

  it("ages by the older side, stale when either is", () => {
    const olderSent = trafficColumn(
      withTraffic({ value: 20 }, { value: 30, secondsAgo: 90 }),
    );
    const staleSent = trafficColumn(
      withTraffic({ value: 20 }, { value: 30, secondsAgo: 300 }),
    );

    expect(olderSent.age).toBe("1m");
    expect(olderSent.ageTints).toContainEqual(["2", "1m"]);
    expect(staleSent.age).toBe("stale 5m");
    expect(staleSent.ageTints).toContainEqual(["33", "stale 5m"]);
  });
});

describe("StatusTable's PORTS column", () => {
  const portsCell = (meta: Record<string, unknown>, ok = true): string => {
    const points = systemPoints("achilles", at(30), {
      load: 1,
      mem: 1,
      disk: 1,
    }).map((point) =>
      point.metric === "system.ports" ? { ...point, ok, meta } : point,
    );
    const config = {
      nodes: [{ name: "achilles", host: "203.0.113.10", ssh: "achilles" }],
    };
    const lines = frame(stateOf(config, points), false).split("\n");

    return cells(lines[1]).at(-1) ?? "";
  };

  // No `ports` in the config: nothing to compare, the list is for reference.
  it("lists what listens when nothing is wrong", () => {
    expect(
      portsCell({ listening: [443, 2222, 3948], undeclared: [], missing: [] }),
    ).toBe("443, 2222, 3948");
  });

  it("names what is wrong instead of the list, missing first", () => {
    expect(
      portsCell(
        { listening: [2222, 3948], undeclared: [3948], missing: ["443"] },
        false,
      ),
    ).toBe("missing 443");
    expect(
      portsCell(
        { listening: [443, 2222, 3948], undeclared: [2222, 3948], missing: [] },
        false,
      ),
    ).toBe("extra 2222, 3948");
  });

  it("says unreadable when the node could not list its ports", () => {
    expect(
      portsCell({ unreadable: "ss is missing or failed on the node" }, false),
    ).toBe("unreadable");
  });

  it("says none when nothing listens", () => {
    expect(portsCell({ listening: [], undeclared: [], missing: [] })).toBe(
      "none",
    );
  });

  it("says ok for a reading that carries no list", () => {
    expect(portsCell({})).toBe("ok");
  });

  // Twenty ports made the column 153 wide for every node.
  it("shows as many as fit, and how many more, whatever the list", () => {
    const twenty = [
      22, 53, 80, 443, 2222, 3000, 3306, 3948, 5201, 5432, 6379, 8080, 8443,
      9000, 9090, 9100, 10050, 27017, 31556, 51820,
    ];

    const listening = portsCell({
      listening: twenty,
      undeclared: [],
      missing: [],
    });
    const extra = portsCell(
      { listening: twenty, undeclared: twenty.slice(1), missing: [] },
      false,
    );
    const missing = portsCell(
      {
        listening: [],
        undeclared: [],
        missing: ["xray:443", "panel:2222", "9999"],
      },
      false,
    );

    expect(listening).toBe("22, 53, 80, 443 +16");
    expect(extra).toMatch(/^extra 53, .* \+\d+$/);
    const labelled = portsCell(
      {
        listening: [],
        undeclared: [],
        missing: ["remnawave-node:2222", "9999"],
      },
      false,
    );

    expect(missing).toBe("missing xray:443 +2");
    expect(labelled).toBe("missing remnawave-no… +1");
    for (const cell of [listening, extra, missing, labelled]) {
      expect(cell.length).toBeLessThanOrEqual(PORTS_CELL_WIDTH);
    }
  });
});

describe("nodeHeights", () => {
  // Words of every length, an unbreakable run, a note: what ink must wrap.
  const wordy: Acknowledgement = {
    node: "antilochus",
    since: at(2 * 3600),
    status: "warn",
    untilOk: false,
    note: "443 moved to a sidecar while the provider rotates the address pool",
  };
  const points: MetricPoint[] = [
    ...FLEET_POINTS,
    {
      ts: at(30),
      node: "patroclus",
      metric: "system.up",
      ok: false,
      meta: {
        errorKind: "unreachable",
        detail: `kex_exchange_identification: ${"x".repeat(70)} read: Connection reset by peer`,
      },
    },
  ];
  const state = stateOf(FLEET, points, [wordy]);

  // The property `watch` relies on: what it counts is what ink draws.
  it.each([24, 37, 50, 80, 120])(
    "counts the lines ink draws at %i columns",
    async (columns) => {
      const drawn = (
        await frameOf(<StatusTable state={state} colour={false} />, columns)
      ).split("\n");
      const heights = nodeHeights(state, columns);

      expect(heights.map((each) => each.nodeName)).toEqual([
        "german",
        "hector",
        "antilochus",
        "patroclus",
        "achilles",
      ]);
      expect(1 + heights.reduce((sum, each) => sum + each.height, 0)).toBe(
        drawn.length,
      );
      // Each node starts exactly where the heights before it say: a
      // wrapped reason may start a line without a space, so no guessing.
      let line = 1;
      for (const { nodeName, height } of heights) {
        expect(drawn[line]?.replace(/^! /, "").split(" ")[0]).toBe(nodeName);
        line += height;
      }
    },
  );

  it("draws only the nodes asked for, with the whole fleet's widths", () => {
    const all = frame(state, false).split("\n");
    const some = render(
      <StatusTable
        state={state}
        colour={false}
        visible={{ first: 1, count: 2 }}
      />,
    )
      .lastFrame()
      ?.split("\n");

    expect(some?.[0]).toBe(all[0]);
    expect(some?.slice(1)).toEqual([
      ...blockOf(all, "hector"),
      ...blockOf(all, "antilochus"),
    ]);
  });
});
