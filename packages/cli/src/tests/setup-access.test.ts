import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { runSetupAccess } from "../commands/setup-access";
import { ephor } from "./run-binary";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true });
  }
});

function directory(): string {
  const path = mkdtempSync(join(tmpdir(), "ephor-access-"));
  directories.push(path);
  return path;
}

describe("ephor access-targets", () => {
  it("lists the enabled nodes reached over ssh, with their alias", async () => {
    const config = join(directory(), "config.yaml");
    writeFileSync(
      config,
      [
        "probes:",
        "  system:",
        "nodes:",
        "  - name: achilles",
        "    host: 203.0.113.10",
        "    ssh: achilles",
        "  - name: hector",
        "    host: 203.0.113.11",
        "    ssh: { user: bruce, port: 3948 }",
        "  - name: priam",
        "    host: 203.0.113.12",
        "  - name: paris",
        "    host: 203.0.113.13",
        "    ssh: paris",
        "    enabled: false",
        "  - name: local",
        "    host: 203.0.113.14",
        "    probes: { system: { source: local } }",
        "  - name: no-system",
        "    host: 203.0.113.15",
        "    ssh: no-system",
        "    probes: { system: { enabled: false } }",
        "",
      ].join("\n"),
    );

    const run = await ephor(["access-targets", "--config", config]);

    expect(run.code).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({
      nodes: [{ node: "achilles", alias: "achilles" }, { node: "hector" }],
    });
  });

  it("exits 2 with the config's own words when it does not parse", async () => {
    const config = join(directory(), "config.yaml");
    writeFileSync(config, "nodes: [{ name: achilles }]\n");

    const run = await ephor(["access-targets", "--config", config]);

    expect(run.code).toBe(2);
    expect(run.stderr).toContain("host");
    expect(run.stderr).not.toContain("    at ");
  });
});

describe("ephor setup-access", () => {
  it("exits 2 without a cli.yaml, saying what names a collector", async () => {
    const config = join(directory(), "config.yaml");

    const run = await ephor(["setup-access", "--config", config]);

    expect(run.code).toBe(2);
    expect(run.stderr).toContain("`ephor init --remote <host>` names one");
  });

  it.each([
    [[], "name the nodes to set up or use --all"],
    [["--all", "paris"], "not both"],
    [["paris"], "requires an interactive terminal"],
  ] as const)(
    "refuses %j before SSH in a non-interactive process",
    async (args, reason) => {
      const root = directory();
      const config = join(root, "config.yaml");
      const log = join(root, "ssh-called");
      writeFileSync(
        join(root, "cli.yaml"),
        "remote: bastion\ntoken: synthetic\n",
        { mode: 0o600 },
      );
      writeFileSync(
        join(root, "ssh"),
        `#!/bin/sh\nprintf x > "${log}"\nexit 1\n`,
        { mode: 0o755 },
      );

      const run = await ephor(["setup-access", "--config", config, ...args], {
        PATH: root,
      });

      expect(run.code).toBe(2);
      expect(run.stderr).toContain(reason);
      expect(() => readFileSync(log)).toThrow();
    },
  );
});

const fakeSsh = fileURLToPath(
  new URL("./fixtures/setup-access-ssh.mjs", import.meta.url),
);

function accessFixture(
  writtenAliases: string[] = [],
  nodes = [
    { node: "paris", alias: "paris-monitor" },
    { node: "berlin", alias: "berlin-monitor" },
  ],
) {
  const root = directory();
  const fixture = {
    nodes,
    authorizations: {} as Record<string, "added" | "present">,
    keyError: "",
    resolveStderr: "",
    failedLogin: "",
    verificationExit: 0,
    verificationOutput: undefined as string | undefined,
    destinations: {
      bastion: "hostname 192.0.2.1\nuser collector\nport 22",
      "paris-monitor": "hostname 192.0.2.2\nuser monitor\nport 2222",
      "berlin-monitor": "hostname 192.0.2.3\nuser reader\nport 22",
      shared: "hostname 192.0.2.4\nuser monitor\nport 2222",
    },
  };
  const save = () =>
    writeFileSync(join(root, "fixture.json"), JSON.stringify(fixture));
  save();
  const ssh = join(root, "ssh");
  writeFileSync(
    ssh,
    `#!/bin/sh\nexec "${process.execPath}" "${fakeSsh}" "${root}" "$@"\n`,
    { mode: 0o755 },
  );
  const configPath = join(root, "config.yaml");
  if (writtenAliases.length > 0)
    writeFileSync(
      configPath,
      `probes:\n  system: {}\nnodes:\n${writtenAliases.map((alias, index) => `  - name: ${fixture.nodes[index]?.node}\n    host: 192.0.2.${index + 2}\n    ssh: ${alias}\n`).join("")}`,
    );
  const output: string[] = [];
  const calls = (): { step: string; args: string[]; target: string }[] =>
    readFileSync(join(root, "ssh.jsonl"), "utf8")
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line));
  return {
    fixture,
    save,
    output,
    calls,
    options: {
      remote: "bastion",
      ssh,
      configPath,
      nodes: ["paris"],
      all: false,
      print: (line: string) => output.push(line),
    },
  };
}

describe("reviewing SSH access before any write", () => {
  it.each([
    { stdout: 1048576, stderr: 262144, error: undefined },
    { stdout: 1048577, stderr: 0, error: "stdout exceeds 1048576 bytes" },
    { stdout: 128, stderr: 262145, error: "stderr exceeds 262144 bytes" },
  ])(
    "checks ssh -G before requesting inventory (stdout: $stdout, stderr: $stderr)",
    async ({ stdout, stderr, error }) => {
      const { fixture, save, options, calls, output } = accessFixture([], []);
      // The fixture adds one LF to stdout. Stderr has no newline.
      fixture.destinations.bastion =
        `${fixture.destinations.bastion}\nfixture-private`.padEnd(
          stdout - 1,
          "x",
        );
      if (stderr) fixture.resolveStderr = "fixture-private".padEnd(stderr, "x");
      save();
      const attempt = runSetupAccess(
        { ...options, nodes: [], all: true },
        () => ({
          ask: async () => {
            throw new Error("unexpected prompt");
          },
          close() {},
        }),
      );
      await expect(attempt).rejects.toMatchObject({
        name: "UsageError",
        message: error
          ? `bastion: ssh -G ${error}`
          : "no node on bastion needs SSH access: nothing to set up",
      });
      expect(calls().map(({ step }) => step)).toEqual(
        error ? ["resolve"] : ["resolve", "inventory"],
      );
      expect(output).toEqual([]);
    },
  );

  it("stops before the second inventory read if ssh -G overflows after review", async () => {
    const { fixture, save, options, calls } = accessFixture(["paris-monitor"]);
    await expect(
      runSetupAccess(options, () => ({
        ask: async () => {
          fixture.resolveStderr = "x".repeat(262145);
          save();
          return "grant";
        },
        close() {},
      })),
    ).rejects.toThrow("bastion: ssh -G stderr exceeds 262144 bytes");
    expect(calls().map(({ step, target }) => [step, target])).toEqual([
      ["resolve", "bastion"],
      ["inventory", "bastion"],
      ["resolve", "paris-monitor"],
      ["resolve", "bastion"],
    ]);
  });

  it("cleans an SSH failure while preparing the collector's key", async () => {
    const { fixture, save, options, calls } = accessFixture(["paris-monitor"]);
    fixture.keyError = "remote failure\r\u001b[2K\u2028retry";
    save();

    await expect(
      runSetupAccess(options, () => ({
        ask: async () => "grant",
        close() {},
      })),
    ).rejects.toThrow(
      "cannot prepare SSH access on bastion: remote failure  [2K retry",
    );

    expect(calls().at(-1)?.step).toBe("key");
  });

  it("reports the missing collector Include before authorizing any node", async () => {
    const { fixture, save, options, calls } = accessFixture(["paris-monitor"]);
    fixture.keyError =
      "add 'Include ephor/*.conf' before other directives in /home/collector/.ssh/config on the collector, then retry";
    save();

    await expect(
      runSetupAccess(options, () => ({
        ask: async () => "grant",
        close() {},
      })),
    ).rejects.toThrow(fixture.keyError);

    expect(calls().at(-1)?.step).toBe("key");
    expect(calls().some(({ step }) => step === "authorize")).toBe(false);
  });

  it("reviews both nodes with a shared alias but authorizes and verifies it once", async () => {
    const nodes = ["ingress-a", "ingress-b"];
    const { options, calls, output } = accessFixture(
      ["shared", "shared"],
      nodes.map((node) => ({ node, alias: "shared" })),
    );

    await runSetupAccess({ ...options, nodes }, () => ({
      ask: async () => {
        expect(output).toContain(
          "  ingress-a: shared → monitor@192.0.2.4:2222",
        );
        expect(output).toContain(
          "  ingress-b: shared → monitor@192.0.2.4:2222",
        );
        expect(
          calls().every(
            ({ step }) => step === "resolve" || step === "inventory",
          ),
        ).toBe(true);
        return "grant";
      },
      close() {},
    }));

    const writes = calls().filter(({ step }) =>
      ["key", "authorize", "verify"].includes(step),
    );
    expect(writes.map(({ step, target }) => [step, target])).toEqual([
      ["key", "bastion"],
      ["authorize", "shared"],
      ["verify", "bastion"],
    ]);
    const verification = writes
      .at(-1)
      ?.args.at(-1)
      ?.split("\n")
      .find(
        (line) =>
          line.startsWith("for alias in ") && line.includes('verify "$alias"'),
      );
    expect(verification?.match(/\bshared\b/g)).toEqual(["shared"]);
    expect(output.slice(-2)).toEqual([
      "ingress-a: collector key added; bastion SSH login verified",
      "ingress-b: collector key added; bastion SSH login verified",
    ]);
  });

  it("reports access left on a node when the collector cannot log in", async () => {
    const { fixture, save, options, output } = accessFixture([
      "paris-monitor",
      "berlin-monitor",
    ]);
    fixture.authorizations["paris-monitor"] = "present";
    fixture.failedLogin = "berlin-monitor";
    save();

    await expect(
      runSetupAccess({ ...options, nodes: ["paris", "berlin"] }, () => ({
        ask: async () => "grant",
        close() {},
      })),
    ).rejects.toThrow("1 of 2 nodes not set up");

    expect(output).toContain(
      "paris: collector key already present; bastion SSH login verified",
    );
    expect(output).toContain(
      "berlin: collector key added; the node refused bastion's key: Permission denied (publickey).",
    );
    expect(output).toContain(
      "Check ~/.ssh/authorized_keys as the listed SSH users: reader@192.0.2.3:22.",
    );
    expect(output).toContain("  ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample");
    expect(
      output.some((line) => line.startsWith("Collector key: SHA256:")),
    ).toBe(true);
  });

  it("keeps the authorization result when the collector connection drops during verification", async () => {
    const { fixture, save, options, output } = accessFixture([
      "paris-monitor",
      "berlin-monitor",
    ]);
    fixture.verificationExit = 255;
    fixture.verificationOutput =
      "ephor-verify paris-monitor 0\nephor-verify berlin-monitor 0";
    save();

    await expect(
      runSetupAccess({ ...options, nodes: ["paris", "berlin"] }, () => ({
        ask: async () => "grant",
        close() {},
      })),
    ).rejects.toThrow("1 of 2 nodes not set up");

    expect(output).toContain(
      "paris: collector key added; bastion SSH login verified",
    );
    expect(output).toContain(
      "berlin: collector key added; lost the SSH link to bastion before verification completed",
    );
    expect(output).toContain(
      "Check ~/.ssh/authorized_keys as the listed SSH users: reader@192.0.2.3:22.",
    );
    expect(output).toContain(
      "To revoke the collector's access, remove only the entry for this public key:",
    );
  });

  it("uses the chosen local alias and keeps all node operations behind approval", async () => {
    const { options, calls, output } = accessFixture();
    const prompts: string[] = [];
    await runSetupAccess(options, () => ({
      ask: async (question) => {
        prompts.push(question);
        expect(
          calls().every(
            ({ step }) => step === "resolve" || step === "inventory",
          ),
        ).toBe(true);
        return prompts.length === 1 ? "paris-monitor" : "grant";
      },
      close() {},
    }));

    expect(prompts).toEqual([
      "paris: enter its local SSH alias: ",
      "Type grant to approve these destinations: ",
    ]);
    expect(output).toContain("Collector: bastion → collector@192.0.2.1:22");
    expect(output).toContain("  paris: paris-monitor → monitor@192.0.2.2:2222");
    const authorized = calls().filter(({ step }) => step === "authorize");
    expect(authorized.map(({ target }) => target)).toEqual(["paris-monitor"]);
    expect(authorized[0]?.args).toEqual(
      expect.arrayContaining([
        "HostName=192.0.2.2",
        "User=monitor",
        "-p",
        "2222",
        "StrictHostKeyChecking=yes",
        "ForwardAgent=no",
        "ProxyCommand=none",
      ]),
    );
    const collectorCalls = calls().filter(
      ({ target, step }) => target === "bastion" && step !== "resolve",
    );
    for (const { args } of collectorCalls) {
      expect(args).toEqual(
        expect.arrayContaining([
          "HostName=192.0.2.1",
          "ProxyJump=none",
          "ProxyCommand=none",
        ]),
      );
    }
  });

  it("rejects a proxied collector before reading the inventory", async () => {
    const { fixture, save, options, calls } = accessFixture();
    fixture.destinations.bastion += "\nproxyjump gateway";
    save();

    await expect(
      runSetupAccess(options, () => ({
        ask: async () => {
          throw new Error("unexpected prompt");
        },
        close() {},
      })),
    ).rejects.toThrow("bastion uses an SSH proxy");

    expect(calls().map(({ step, target }) => [step, target])).toEqual([
      ["resolve", "bastion"],
    ]);
  });

  it.each([
    ["local alias mismatch", ["unexpected"], "grant", "does not match"],
    ["confirmation cancelled", ["paris-monitor"], "yes", "cancelled"],
    [
      "SSH destination changed",
      ["paris-monitor"],
      "grant",
      "destination changed",
    ],
    [
      "remote inventory changed",
      ["paris-monitor"],
      "grant",
      "inventory changed",
    ],
    [
      "local inventory changed",
      ["paris-monitor"],
      "grant",
      "local inventory changed",
    ],
  ] as const)(
    "disallows writes when %s",
    async (change, aliases, response, message) => {
      const { options, fixture, save, calls } = accessFixture([...aliases]);
      await expect(
        runSetupAccess(options, () => ({
          ask: async () => {
            if (change === "SSH destination changed")
              fixture.destinations["paris-monitor"] =
                "hostname 192.0.2.5\nuser monitor\nport 2222";
            if (change === "remote inventory changed")
              fixture.nodes[0] = { node: "paris", alias: "unexpected" };
            if (change === "local inventory changed")
              writeFileSync(
                options.configPath,
                readFileSync(options.configPath, "utf8").replace(
                  "ssh: paris-monitor",
                  "ssh: unexpected",
                ),
              );
            save();
            return response;
          },
          close() {},
        })),
      ).rejects.toThrow(message);
      expect(
        calls().every(({ step }) => step === "resolve" || step === "inventory"),
      ).toBe(true);
    },
  );

  it.each([true, false])(
    "reviews both selected nodes (all: %s)",
    async (all) => {
      const { options, calls } = accessFixture([
        "paris-monitor",
        "berlin-monitor",
      ]);
      const prompts: string[] = [];
      await runSetupAccess(
        { ...options, all, nodes: all ? [] : ["paris", "berlin"] },
        () => ({
          ask: async (question) => {
            prompts.push(question);
            return "grant";
          },
          close() {},
        }),
      );
      expect(prompts).toHaveLength(1);
      expect(
        calls()
          .filter(({ step }) => step === "authorize")
          .map(({ target }) => target),
      ).toEqual(["paris-monitor", "berlin-monitor"]);
    },
  );
});
