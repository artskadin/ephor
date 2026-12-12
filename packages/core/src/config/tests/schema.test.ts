import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ConfigError, parseConfig } from "../load";
import { buildConfigSchema } from "../schema";
import { TEST_PROBES, withUsualProbes } from "./fixtures/probes";

const schema = buildConfigSchema(TEST_PROBES);

/** For a test about something else: `probes:` as `ephor init` writes it. */
function usual(data: unknown): unknown {
  const isObject =
    typeof data === "object" && data !== null && !Array.isArray(data);
  return isObject ? withUsualProbes(data as Record<string, unknown>) : data;
}

const parseUsual = (
  data: unknown,
  descriptors: Parameters<typeof parseConfig>[1],
  path?: string,
) => parseConfig(usual(data), descriptors, path);

function issuesOf(data: unknown): string[] {
  const result = schema.safeParse(usual(data));

  if (result.success) throw new Error("expected the config to be rejected");

  return result.error.issues.map(
    (issue) => `${issue.path.join(".")}: ${issue.message}`,
  );
}

describe("buildConfigSchema", () => {
  it("accepts a config that lists nothing but nodes", () => {
    const config = parseUsual(
      { nodes: [{ name: "solo", host: "203.0.113.10" }] },
      TEST_PROBES,
    );

    expect(config.nodes).toHaveLength(1);
    expect(config.storage.retention).toBe(7_776_000);
    expect(config.storage.pruneAt).toBe("04:00");
    // No path is invented here: a relative one would follow the working
    // directory. The collector picks an absolute one.
    expect(config.storage.path).toBeUndefined();
  });

  it("gives every registered probe a section, mentioned or not", () => {
    const config = parseUsual(
      { nodes: [{ name: "solo", host: "203.0.113.10" }] },
      TEST_PROBES,
    );

    expect(Object.keys(config.probes).sort()).toEqual([
      "reachability",
      "speed",
      "system",
    ]);
    // A section not written is there too, off, with its settings' defaults:
    // a node that names the probe by itself gets them.
    expect(config.probes.speed).toMatchObject({ enabled: false });
    expect(config.probes.reachability).toEqual({
      enabled: true,
      quorum: 0.5,
    });
  });

  it("treats an emptied probes section the same as a missing one", () => {
    const node = {
      name: "solo",
      host: "203.0.113.10",
      probes: { reachability: {} },
    };
    const blanked = parseConfig({ probes: null, nodes: [node] }, TEST_PROBES);
    const omitted = parseConfig({ nodes: [node] }, TEST_PROBES);

    expect(blanked).toEqual(omitted);
    expect(blanked.probes.reachability?.enabled).toBe(false);
  });

  it.each(["probeDefaults", "storage"])(
    "treats an emptied %s section the same as a missing one",
    (section) => {
      const blanked = parseUsual(
        { [section]: null, nodes: [{ name: "solo", host: "203.0.113.10" }] },
        TEST_PROBES,
      );

      const omitted = parseUsual(
        { nodes: [{ name: "solo", host: "203.0.113.10" }] },
        TEST_PROBES,
      );

      expect(blanked).toEqual(omitted);
    },
  );

  it("treats emptied sections inside a node the same as missing ones", () => {
    const config = parseUsual(
      {
        nodes: [
          {
            name: "solo",
            host: "203.0.113.10",
            tags: null,
            ports: null,
            probes: null,
          },
        ],
      },
      TEST_PROBES,
    );

    expect(config.nodes[0]).toMatchObject({ tags: [], ports: [], probes: {} });
  });

  it("refuses a probe whose settings collide with the shared keys", () => {
    const [base] = TEST_PROBES;

    if (!base) throw new Error("expected a probe fixture");

    const clashing = [
      {
        ...base,
        name: "speedy",
        settings: { timeout: z.number(), urls: z.array(z.string()) },
      },
    ];

    expect(() => buildConfigSchema(clashing)).toThrow(
      /"speedy" declares settings that collide.*timeout/s,
    );
  });

  it("expands an ssh alias written as a plain string", () => {
    const config = parseUsual(
      { nodes: [{ name: "solo", host: "203.0.113.10", ssh: "my-vpn" }] },
      TEST_PROBES,
    );

    expect(config.nodes[0]?.ssh).toEqual({ alias: "my-vpn" });
  });

  const withSsh = (ssh: unknown) => ({
    nodes: [{ name: "solo", host: "203.0.113.10", ssh }],
  });

  // Dropped in silence until 2026-10-06: ssh took them from ~/.ssh/config.
  it("refuses user, port or jump beside an alias, naming them", () => {
    expect(issuesOf(withSsh({ alias: "my-vpn", port: 2222 }))).toEqual([
      "nodes.0.ssh: with `alias`, port come from ~/.ssh/config: drop alias, or drop port",
    ]);
    expect(
      issuesOf(withSsh({ alias: "my-vpn", user: "root", jump: "bastion" })),
    ).toEqual([
      "nodes.0.ssh: with `alias`, user, jump come from ~/.ssh/config: drop alias, or drop user, jump",
    ]);
    // Written as the default is still written: it would be ignored too.
    expect(issuesOf(withSsh({ alias: "my-vpn", port: 22 }))).toHaveLength(1);
    // Every issue of the field at once, not one per run.
    expect(issuesOf(withSsh({ alias: "my-vpn", user: "" }))).toEqual([
      "nodes.0.ssh.user: Too small: expected string to have >=1 characters",
      "nodes.0.ssh: with `alias`, user come from ~/.ssh/config: drop alias, or drop user",
    ]);
  });

  it("takes a key beside an alias, and every field without one", () => {
    expect(
      parseUsual(withSsh({ alias: "my-vpn", key: "~/.ssh/k" }), TEST_PROBES)
        .nodes[0]?.ssh,
    ).toEqual({ alias: "my-vpn", key: "~/.ssh/k" });
    expect(
      parseUsual(
        withSsh({ user: "root", port: 2222, jump: "bastion", key: "~/.ssh/k" }),
        TEST_PROBES,
      ).nodes[0]?.ssh,
    ).toEqual({ user: "root", port: 2222, jump: "bastion", key: "~/.ssh/k" });
  });

  // A blanked section is an absent one, as everywhere in the config.
  it("reads a blank ssh: as no ssh", () => {
    expect(parseUsual(withSsh(null), TEST_PROBES).nodes[0]?.ssh).toBe(
      undefined,
    );
  });

  it("says what is wrong with an ssh that is neither form", () => {
    expect(issuesOf(withSsh(""))).toEqual([
      "nodes.0.ssh.alias: Too small: expected string to have >=1 characters",
    ]);
    expect(issuesOf(withSsh(42))).toEqual([
      "nodes.0.ssh: Invalid input: expected object, received number",
    ]);
  });

  it("expands a bare port number into a public tcp port", () => {
    const config = parseUsual(
      { nodes: [{ name: "solo", host: "203.0.113.10", ports: [443] }] },
      TEST_PROBES,
    );

    expect(config.nodes[0]?.ports).toEqual([
      { port: 443, proto: "tcp", expose: "public" },
    ]);
  });

  it("keeps probe-specific settings and applies their defaults", () => {
    const config = parseUsual(
      {
        probes: { reachability: { regions: { targets: ["ru"] } } },
        nodes: [{ name: "solo", host: "203.0.113.10" }],
      },
      TEST_PROBES,
    );

    expect(config.probes.reachability).toEqual({
      enabled: true,
      quorum: 0.5,
      regions: { targets: ["ru"], control: [] },
    });
  });

  it("names the probes that do exist when one is misspelled", () => {
    const issues = issuesOf({
      probes: { reachabilty: { interval: 60 } },
      nodes: [{ name: "solo", host: "203.0.113.10" }],
    });

    expect(issues).toEqual([
      'probes.reachabilty: Unknown probe "reachabilty". ' +
        "Available: system, reachability, speed",
    ]);
  });

  it("rejects an unknown probe inside a node too", () => {
    const issues = issuesOf({
      nodes: [{ name: "solo", host: "203.0.113.10", probes: { sistem: {} } }],
    });

    expect(issues[0]).toContain('Unknown probe "sistem"');
  });

  it("rejects a misspelled option inside a probe section", () => {
    const issues = issuesOf({
      probes: { system: { interwal: "15m" } },
      nodes: [{ name: "solo", host: "203.0.113.10" }],
    });

    expect(issues[0]).toContain("probes.system");
  });

  it("refuses concurrency on a node, where it would be meaningless", () => {
    const issues = issuesOf({
      nodes: [
        {
          name: "solo",
          host: "203.0.113.10",
          probes: { system: { concurrency: 4 } },
        },
      ],
    });

    expect(issues[0]).toContain("concurrency");
  });

  it("validates probe-specific values against the probe's own rules", () => {
    const issues = issuesOf({
      probes: { reachability: { quorum: 1.5 } },
      nodes: [{ name: "solo", host: "203.0.113.10" }],
    });

    expect(issues[0]).toContain("probes.reachability.quorum");
  });

  it("explains that interval belongs to a probe, not to the shared section", () => {
    const issues = issuesOf({
      probeDefaults: { interval: "1m" },
      nodes: [{ name: "solo", host: "203.0.113.10" }],
    });

    expect(issues).toEqual([
      "probeDefaults.interval: interval is set per probe, " +
        "e.g. probes.system.interval",
    ]);
  });

  it("rejects a misspelled key in the shared section", () => {
    const issues = issuesOf({
      probeDefaults: { retires: 3 },
      nodes: [{ name: "solo", host: "203.0.113.10" }],
    });

    expect(issues[0]).toContain("retires");
  });

  it("rejects duplicate node names", () => {
    const issues = issuesOf({
      nodes: [
        { name: "twin", host: "203.0.113.10" },
        { name: "twin", host: "203.0.113.11" },
      ],
    });

    expect(issues).toEqual(["nodes: node names must be unique"]);
  });

  it("requires at least one node", () => {
    expect(issuesOf({ nodes: [] })[0]).toContain("at least one node");
  });

  it("reports the path of every invalid field, not just the first", () => {
    const issues = issuesOf({
      nodes: [{ name: "bad name!", host: "203.0.113.10", tags: [""] }],
    });

    expect(issues).toHaveLength(2);
  });

  it("parses durations written with a unit suffix", () => {
    const config = parseUsual(
      {
        probes: { system: { interval: "15m", timeout: "30s" } },
        nodes: [{ name: "solo", host: "203.0.113.10" }],
        storage: { retention: "7d" },
      },
      TEST_PROBES,
    );

    expect(config.probes.system?.interval).toBe(900);
    expect(config.probes.system?.timeout).toBe(30);
    expect(config.storage.retention).toBe(604_800);
  });

  it.each(["0s", "9007199254740991d", 9_007_199_254_740])(
    "rejects a probe interval that cannot be a positive safe millisecond duration: %s",
    (interval) => {
      const issues = issuesOf({
        probes: { system: { interval } },
        nodes: [
          {
            name: "solo",
            host: "203.0.113.10",
            probes: { system: { interval } },
          },
        ],
      });
      expect(issues.join("\n")).toContain("probes.system.interval");
      expect(issues.join("\n")).toContain("nodes.0.probes.system.interval");
    },
  );

  it.each([
    0,
    "0",
    "0s",
    "0m",
    "0h",
    "0d",
    `${"9".repeat(310)}s`,
    "9007199254741s",
  ])(
    "rejects a timeout outside the positive safe millisecond range at every level: %s",
    (timeout) => {
      const issues = issuesOf({
        probeDefaults: { timeout },
        probes: { reachability: { timeout } },
        nodes: [
          {
            name: "solo",
            host: "192.0.2.1",
            probes: { reachability: { timeout } },
          },
        ],
      }).join("\n");
      expect(issues).toContain("probeDefaults.timeout:");
      expect(issues).toContain("\nprobes.reachability.timeout:");
      expect(issues).toContain("nodes.0.probes.reachability.timeout:");
    },
  );

  it("throws a ConfigError that points at the offending field", () => {
    expect(() => parseUsual({ nodes: [] }, TEST_PROBES, "/etc/x.yaml")).toThrow(
      ConfigError,
    );
  });
});

describe("thresholds", () => {
  const withThresholds = (thresholds: unknown): Record<string, unknown> => ({
    thresholds,
    nodes: [{ name: "solo", host: "203.0.113.10" }],
  });

  it("defaults to none at all", () => {
    const config = parseUsual(
      { nodes: [{ name: "solo", host: "203.0.113.10" }] },
      TEST_PROBES,
    );

    expect(config.thresholds).toEqual({});
    expect(config.nodes[0]?.thresholds).toEqual({});
  });

  it("survives the section being blanked out while editing", () => {
    const config = parseUsual(withThresholds(null), TEST_PROBES);

    expect(config.thresholds).toEqual({});
  });

  it("reads a rising pair as worse above", () => {
    const config = parseUsual(
      withThresholds({ "system.disk_percent": { warn: 85, critical: 95 } }),
      TEST_PROBES,
    );

    expect(config.thresholds["system.disk_percent"]).toEqual({
      warn: 85,
      critical: 95,
      worseWhen: "above",
    });
  });

  // The case the pair form exists for: a falling metric needs no extra key.
  it("reads a falling pair as worse below", () => {
    const config = parseUsual(
      withThresholds({ "speed.download_mbps": { warn: 50, critical: 20 } }),
      TEST_PROBES,
    );

    expect(config.thresholds["speed.download_mbps"]).toEqual({
      warn: 50,
      critical: 20,
      worseWhen: "below",
    });
  });

  it("accepts a lone bound when the direction is spelled out", () => {
    const config = parseUsual(
      withThresholds({
        "speed.download_mbps": { warn: 50, worseWhen: "below" },
      }),
      TEST_PROBES,
    );

    expect(config.thresholds["speed.download_mbps"]).toEqual({
      warn: 50,
      worseWhen: "below",
    });
  });

  it("accepts a lone critical", () => {
    const config = parseUsual(
      withThresholds({
        "system.disk_percent": { critical: 95, worseWhen: "above" },
      }),
      TEST_PROBES,
    );

    expect(config.thresholds["system.disk_percent"]).toEqual({
      critical: 95,
      worseWhen: "above",
    });
  });

  // Guessing here is how a monitor reports a 1.5 Gbit/s server as slow.
  it("refuses a lone bound with no direction", () => {
    expect(
      issuesOf(withThresholds({ "speed.download_mbps": { warn: 50 } })),
    ).toEqual([
      "thresholds.speed.download_mbps: a single bound does not say which " +
        "side is bad; add worseWhen: above or worseWhen: below",
    ]);
  });

  it("refuses a threshold that sets no bound", () => {
    expect(issuesOf(withThresholds({ "system.disk_percent": {} }))).toEqual([
      "thresholds.system.disk_percent: a threshold needs warn, critical, or both",
    ]);
  });

  it("refuses warn and critical that are the same number", () => {
    expect(
      issuesOf(
        withThresholds({ "system.disk_percent": { warn: 90, critical: 90 } }),
      ),
    ).toEqual([
      "thresholds.system.disk_percent: warn and critical must differ; both are 90",
    ]);
  });

  it("refuses a direction the two bounds contradict", () => {
    expect(
      issuesOf(
        withThresholds({
          "system.disk_percent": { warn: 85, critical: 95, worseWhen: "below" },
        }),
      ),
    ).toEqual([
      "thresholds.system.disk_percent.worseWhen: warn 85 and critical 95 mean " +
        "the metric is worse above, but worseWhen says below",
    ]);
  });

  it("refuses a misspelled key rather than ignoring it", () => {
    expect(
      issuesOf(
        withThresholds({ "system.disk_percent": { warn: 85, crit: 95 } }),
      ),
    ).toEqual(['thresholds.system.disk_percent: Unrecognized key: "crit"']);
  });

  it("accepts thresholds written on a node", () => {
    const config = parseUsual(
      {
        nodes: [
          {
            name: "solo",
            host: "203.0.113.10",
            thresholds: { "system.disk_percent": { warn: 60, critical: 70 } },
          },
        ],
      },
      TEST_PROBES,
    );

    expect(config.nodes[0]?.thresholds["system.disk_percent"]).toEqual({
      warn: 60,
      critical: 70,
      worseWhen: "above",
    });
  });
});

describe("threshold metric ids", () => {
  it("refuses a metric that belongs to no known probe", () => {
    expect(
      issuesOf({
        thresholds: { "sistem.disk_percent": { warn: 85, critical: 95 } },
        nodes: [{ name: "solo", host: "203.0.113.10" }],
      }),
    ).toEqual([
      'thresholds.sistem.disk_percent: Metric "sistem.disk_percent" belongs ' +
        "to no known probe. A metric id starts with its probe: system, " +
        "reachability, speed",
    ]);
  });

  it("refuses one written on a node too", () => {
    expect(
      issuesOf({
        nodes: [
          {
            name: "solo",
            host: "203.0.113.10",
            thresholds: { "nosuch.metric": { warn: 1, worseWhen: "above" } },
          },
        ],
      }),
    ).toEqual([
      'nodes.0.thresholds.nosuch.metric: Metric "nosuch.metric" belongs to ' +
        "no known probe. A metric id starts with its probe: system, " +
        "reachability, speed",
    ]);
  });

  // A typo would never be compared, and the disk would read as watched.
  it("refuses a metric its probe does not write, naming those it does", () => {
    expect(
      issuesOf({
        thresholds: { "system.disk_percnet": { warn: 85, critical: 95 } },
        nodes: [{ name: "solo", host: "203.0.113.10" }],
      }),
    ).toEqual([
      'thresholds.system.disk_percnet: Unknown metric "system.disk_percnet". ' +
        "system writes: system.load_percent, system.mem_percent, " +
        "system.disk_percent, system.ports, system.received_mbps, " +
        "system.sent_mbps, system.received_percent, system.sent_percent",
    ]);
  });

  it("refuses one on a node, naming the node", () => {
    const load = () =>
      parseUsual(
        {
          nodes: [
            {
              name: "solo",
              host: "203.0.113.10",
              thresholds: {
                "speed.dowload_mbps": { warn: 1, worseWhen: "below" },
              },
            },
          ],
        },
        TEST_PROBES,
      );

    expect(load).toThrow(ConfigError);
    expect(load).toThrow(
      /node solo: thresholds\.speed\.dowload_mbps\n\s+Unknown metric/,
    );
  });

  // Taking `bandwidth` off the last node that had one must not stop serve.
  it("accepts a metric no node writes now", () => {
    const config = parseUsual(
      {
        thresholds: { "system.received_percent": { warn: 80, critical: 100 } },
        nodes: [{ name: "solo", host: "203.0.113.10" }],
      },
      TEST_PROBES,
    );

    expect(config.thresholds["system.received_percent"]).toBeDefined();
  });

  it("knows a region's readings by the regions in the config", () => {
    const withRegions = (metric: string) => ({
      probes: { reachability: { regions: { targets: ["ru"] } } },
      thresholds: { [metric]: { warn: 1, worseWhen: "below" } },
      nodes: [{ name: "solo", host: "203.0.113.10" }],
    });

    expect(
      parseUsual(withRegions("reachability.ru.tcp"), TEST_PROBES).thresholds,
    ).toHaveProperty(["reachability.ru.tcp"]);
    expect(issuesOf(withRegions("reachability.eu.tcp"))).toEqual([
      'thresholds.reachability.eu.tcp: Unknown metric "reachability.eu.tcp". ' +
        "reachability writes: reachability.verdict, " +
        "reachability.ru.tcp, reachability.ru.http",
    ]);
  });

  // The probe does write `.up`: "system writes: …" without it would lie.
  it("refuses a probe's .up, saying why", () => {
    expect(
      issuesOf({
        thresholds: { "system.up": { warn: 1, worseWhen: "below" } },
        nodes: [{ name: "solo", host: "203.0.113.10" }],
      }),
    ).toEqual([
      'thresholds.system.up: "system.up" is true or false: a threshold has ' +
        "no number to compare. It warns by itself when the probe fails",
    ]);
  });

  it("says so for a probe that writes nothing to compare", () => {
    const silent = {
      ...TEST_PROBES[0],
      name: "silent",
      listMetrics: () => [],
      listAllMetrics: () => [],
    } as (typeof TEST_PROBES)[number];
    const result = buildConfigSchema([...TEST_PROBES, silent]).safeParse(
      usual({
        thresholds: { "silent.level": { warn: 1, worseWhen: "above" } },
        nodes: [{ name: "solo", host: "203.0.113.10" }],
      }),
    );

    expect(result.error?.issues.map((issue) => issue.message)).toEqual([
      'Unknown metric "silent.level". silent writes: nothing to compare',
    ]);
  });

  // Threshold keys appear in both the config path and the diagnostic.
  it("prints a key's control characters escaped, not raw", () => {
    const load = () =>
      parseUsual(
        {
          thresholds: {
            "reachability.r\u001b[31mu.tcp": { warn: 1, worseWhen: "below" },
            "reachability.x\ny.tcp": { warn: 1, worseWhen: "below" },
          },
          nodes: [{ name: "solo", host: "203.0.113.10" }],
        },
        TEST_PROBES,
      );

    expect(load).toThrow(ConfigError);
    try {
      load();
    } catch (error) {
      const message = (error as Error).message;
      expect(message).toContain("reachability.r\\u001b[31mu.tcp");
      expect(message).toContain("reachability.x\\u000ay.tcp");
      const controls = [...message].filter(
        (character) => character < " " && character !== "\n",
      );
      expect(controls).toEqual([]);
    }
  });

  it('accepts null as "no threshold for this metric"', () => {
    const config = parseUsual(
      {
        thresholds: { "system.disk_percent": { warn: 85, critical: 95 } },
        nodes: [
          {
            name: "archive",
            host: "203.0.113.10",
            thresholds: { "system.disk_percent": null },
          },
        ],
      },
      TEST_PROBES,
    );

    expect(config.nodes[0]?.thresholds["system.disk_percent"]).toBeNull();
  });
});

describe("bandwidth", () => {
  const withBandwidth = (bandwidth: unknown) => ({
    nodes: [{ name: "solo", host: "203.0.113.10", bandwidth }],
  });
  const bandwidthOf = (bandwidth: unknown) =>
    schema.parse(usual(withBandwidth(bandwidth))).nodes[0]?.bandwidth;

  it("reads one speed for both directions, to Mbit/s", () => {
    expect(bandwidthOf("1Gbit")).toEqual({ received: 1000, sent: 1000 });
    expect(bandwidthOf("500Mbit")).toEqual({ received: 500, sent: 500 });
    expect(bandwidthOf("1.5gbit")).toEqual({ received: 1500, sent: 1500 });
  });

  it("reads each direction in the long form", () => {
    expect(bandwidthOf({ received: "1Gbit", sent: "300Mbit" })).toEqual({
      received: 1000,
      sent: 300,
    });
  });

  it("is absent when not written, or blanked", () => {
    expect(bandwidthOf(undefined)).toBeUndefined();
    expect(bandwidthOf(null)).toBeUndefined();
  });

  // Bytes or bits per second: a wrong guess would be eight times off.
  it("refuses a unit it does not know, zero, and half a long form", () => {
    // Once, where it was written: not on two sides the user never wrote.
    expect(issuesOf(withBandwidth("1Gbps"))).toEqual([
      "nodes.0.bandwidth: a speed like 500Mbit or 1Gbit",
    ]);
    expect(issuesOf(withBandwidth("1GB"))).toEqual([
      "nodes.0.bandwidth: a speed like 500Mbit or 1Gbit",
    ]);
    expect(issuesOf(withBandwidth("0Mbit"))).toEqual([
      "nodes.0.bandwidth: a speed above zero",
    ]);
    expect(
      issuesOf(withBandwidth({ received: "1Gbps", sent: "1Gbit" })),
    ).toEqual(["nodes.0.bandwidth.received: a speed like 500Mbit or 1Gbit"]);
    expect(issuesOf(withBandwidth({ received: "1Gbit" }))).toEqual([
      "nodes.0.bandwidth.sent: missing: a speed like 500Mbit or 1Gbit",
    ]);
    expect(issuesOf(withBandwidth(true))).toEqual([
      "nodes.0.bandwidth: a speed like 500Mbit or 1Gbit",
    ]);
    // Meant as a gigabit, a bare 1 would have read as one megabit.
    expect(issuesOf(withBandwidth(1))).toEqual([
      "nodes.0.bandwidth: a speed like 500Mbit or 1Gbit",
    ]);
    expect(issuesOf(withBandwidth({ received: "1Gbit" })).length).toBe(1);
    expect(
      issuesOf(withBandwidth({ received: "1Gbit", sent: "1Gbit", up: "1Gbit" }))
        .length,
    ).toBe(1);
  });
});

describe("the config error a person reads", () => {
  const messageOf = (data: unknown): string => {
    try {
      parseUsual(data, TEST_PROBES, "config.yaml");
    } catch (error) {
      if (error instanceof ConfigError) return error.message;
      throw error;
    }
    throw new Error("expected the config to be refused");
  };

  it("names the node a problem is in, and where in it", () => {
    const message = messageOf({
      nodes: [
        { name: "achilles", host: "203.0.113.10" },
        { name: "odysseus", host: "203.0.113.11", bandwidth: "1Gbps" },
      ],
    });

    expect(message).toContain(
      "  node odysseus: bandwidth\n    a speed like 500Mbit or 1Gbit",
    );
    expect(message).not.toContain("nodes.1");
  });

  it("counts from one for a node with no name, and leaves other paths", () => {
    const message = messageOf({
      storage: { retention: "forever" },
      nodes: [{ name: "achilles", host: "203.0.113.10" }, { host: "x" }],
    });

    expect(message).toContain("  node #2: name\n");
    expect(message).toContain("  storage.retention\n");
  });

  it("names a node with nothing after it for a problem with the whole node", () => {
    expect(
      messageOf({ nodes: [{ name: "achilles", host: "x", colour: "red" }] }),
    ).toContain("  node achilles\n");
  });

  // A refused name is the file's own text: a newline would forge a line of
  // the report, an escape would recolour the terminal.
  it("prints no name the schema refuses", () => {
    const message = messageOf({
      nodes: [{ name: "evil\n  storage.path\u001b[31m", host: "x" }],
    });

    expect(message).toContain("  node #1: name\n");
    expect(message).not.toContain("evil");
    expect(message).not.toContain("\u001b");
  });

  it("tells two nodes of one name apart by their number", () => {
    const message = messageOf({
      nodes: [
        { name: "a", host: "203.0.113.10" },
        { name: "a", host: "203.0.113.11", bandwidth: "x" },
      ],
    });

    expect(message).toContain("  node a (#2): bandwidth\n");
  });
});

describe("which probes run", () => {
  const solo = { name: "solo", host: "203.0.113.10" };

  const messageOf = (data: unknown): string => {
    try {
      parseConfig(data, TEST_PROBES, "config.yaml");
    } catch (error) {
      if (error instanceof ConfigError) return error.message;
    }
    throw new Error("expected a ConfigError");
  };

  // One line would start every probe, `speed` and its traffic among them.
  it("refuses a switch for every probe in probeDefaults", () => {
    expect(
      issuesOf({ probeDefaults: { enabled: true }, nodes: [solo] }),
    ).toEqual([
      "probeDefaults.enabled: remove this line: a probe runs where its " +
        "section is written, e.g. probes.system:",
    ]);
  });

  // It would start, and show an empty table, saying nothing.
  it("refuses a config where no probe runs, showing how, line by line", () => {
    const message = messageOf({ nodes: [solo] });

    expect(message).toBe(
      [
        "Configuration is invalid (config.yaml):",
        "",
        "  probes",
        "    No probe runs on any node.",
        "",
        "    A probe runs where its section is written: under `probes:` on every",
        "    node, under a node's own `probes:` on that node. For example:",
        "",
        "      probes:",
        "        system:        # a test probe",
        "        reachability:  # a test probe",
        "        speed:         # a test probe",
      ].join("\n"),
    );
  });

  it("names a probe that is on but has no way in anywhere", () => {
    expect(messageOf({ probes: { system: {} }, nodes: [solo] })).toContain(
      "\n    system is on, but no node has `ssh:` or `probes.system.source: local` for it.\n\n",
    );
  });

  it("is satisfied by one node switching on one probe", () => {
    expect(() =>
      parseConfig(
        {
          nodes: [
            solo,
            { ...solo, name: "other", probes: { reachability: null } },
          ],
        },
        TEST_PROBES,
      ),
    ).not.toThrow();
  });

  // Every node switched off is a choice made in the file, not an omission.
  it("leaves a config with every node switched off alone", () => {
    expect(() =>
      parseConfig({ nodes: [{ ...solo, enabled: false }] }, TEST_PROBES),
    ).not.toThrow();
  });

  it("counts local system sources even on disabled nodes and probes", () => {
    const system = { source: "local" };
    const message = messageOf({
      nodes: [
        { ...solo, probes: { system } },
        { ...solo, name: "retired", enabled: false, probes: { system } },
        {
          ...solo,
          name: "quiet",
          probes: { system: { ...system, enabled: false } },
        },
      ],
    });
    expect(message).toContain("only one node");
    expect(message).toContain("solo, retired, quiet");
  });

  it.each(["monitor", { user: "monitor", port: 2222 }, {}])(
    "rejects a local system source alongside ssh %j",
    (ssh) => {
      const message = messageOf({
        nodes: [{ ...solo, ssh, probes: { system: { source: "local" } } }],
      });
      expect(message).toContain("node solo: probes.system.source");
      expect(message).toContain("either `source: local` or `ssh:`");
    },
  );

  it.each([
    { probeDefaults: { source: "local" } },
    { probes: { system: { source: "local" } } },
    { probes: { reachability: { source: "local" } } },
    { nodes: [{ ...solo, probes: { reachability: { source: "local" } } }] },
    { nodes: [{ ...solo, probes: { speed: { source: "local" } } }] },
    { nodes: [{ ...solo, probes: { system: { source: "ssh" } } }] },
  ])("restricts source to local system metrics on one node: %j", (data) => {
    expect(messageOf({ nodes: [{ ...solo, ssh: "solo" }], ...data })).toContain(
      "source",
    );
  });

  it("only advises adding source when the old system probe was enabled", () => {
    const legacy = { ...solo, local: true };
    for (const data of [
      { probes: { system: null }, nodes: [legacy] },
      { nodes: [{ ...legacy, probes: { system: { interval: 30 } } }] },
    ]) {
      const message = messageOf(data);
      expect(message).toContain("node solo: local");
      expect(message).toContain(
        "`source: local` under this node's probes.system",
      );
      expect(message).toContain("keep enabled, interval, timeout and retries");
    }
    for (const data of [
      { probes: { reachability: {} }, nodes: [legacy] },
      { probes: { system: { enabled: false } }, nodes: [legacy] },
      {
        probes: { system: {} },
        nodes: [{ ...legacy, probes: { system: { enabled: false } } }],
      },
    ]) {
      const message = messageOf(data);
      expect(message).toContain("remove `local: true`");
      expect(message).not.toContain("source: local");
    }
    const message = messageOf({
      nodes: [{ ...solo, local: false, ssh: "solo" }],
      probes: { system: {} },
    });
    expect(message).toContain("node solo: local");
    expect(message).toContain("remove the obsolete `local` key");
    expect(message).not.toContain("source: local");
  });

  it("does not direct both a retired and a running node to the local machine", () => {
    const message = messageOf({
      probes: { system: null },
      nodes: [
        { ...solo, local: true },
        { ...solo, name: "retired", enabled: false, local: true },
      ],
    });
    expect(message).toContain("node retired: local\n    remove `local: true`");
    expect(message.match(/`source: local`/g)).toHaveLength(1);
  });
});
