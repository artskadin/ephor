import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ephor } from "./run-binary";
import { closedPortUrl } from "./test-server";

const CONFIG = `
probeDefaults:
  timeout: 19s
  retries: 2
probes:
  system: { interval: 61s }
  reachability:
    regions: { targets: [ru, kz], control: [de] }
nodes:
  - name: gateway
    host: 203.0.113.10
    probes:
      system: { source: local, interval: 90s, retries: 0 }
    endpoints:
      vpn: { tcp: 443 }
      site: { https: "https://vpn.example.com/private-path?signature=private-signature" }
      wireguard: { udp: 51820 }
  - name: ssh-node
    host: 203.0.113.11
    ssh: { user: fixture-admin, key: /fixture/private-key }
    probes:
      reachability: { enabled: false }
  - name: unprovisioned
    host: 203.0.113.12
    endpoints:
      vpn: { tcp: 443 }
  - name: retired
    host: 203.0.113.13
    enabled: false
`;

describe("ephor config explain", () => {
  let directory: string;
  let configPath: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "ephor-explain-"));
    configPath = join(directory, "fixture.yml");
    writeFileSync(configPath, CONFIG);
  });

  afterEach(() => rmSync(directory, { recursive: true }));

  it("shows the effective plan without a collector or revealing secrets", async () => {
    const apiUrl = await closedPortUrl();
    const result = await ephor(["config", "explain", "--config", configPath], {
      EPHOR_API_URL: apiUrl,
      EPHOR_TOKEN: "fixture-secret",
      EPHOR_CONFIG: join(directory, "wrong.yaml"),
    });
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain(`Config: ${configPath}`);
    expect(result.stdout).toContain(
      "system: every 90s · local Linux metrics on the machine running the collector · timeout 19s · retries 0",
    );
    expect(result.stdout).toContain(
      "system: every 61s · SSH via the node's host from the collector · timeout 19s · retries 2",
    );
    expect(result.stdout).toContain("targets: ru, kz · control: de");
    expect(result.stdout).toContain("vpn: tcp 203.0.113.10:443");
    expect(result.stdout).toContain(
      "site: https://vpn.example.com (origin only)",
    );
    expect(result.stdout).toContain(
      "wireguard: udp 203.0.113.10:51820 (not measured)",
    );
    expect(result.stdout).toContain(
      "system: no SSH or local source configured",
    );
    expect(result.stdout).toContain("reachability: off in the config");
    expect(result.stdout).toContain("retired (disabled in config)");
    for (const secret of [
      "private-path",
      "private-signature",
      "fixture-admin",
      "private-key",
      "fixture-secret",
    ])
      expect(result.stdout).not.toContain(secret);
  });

  it("can explain just a disabled node using EPHOR_CONFIG", async () => {
    const result = await ephor(["config", "explain", "retired"], {
      EPHOR_CONFIG: configPath,
    });
    expect(result.code).toBe(0);
    expect(result.stdout.trimEnd().split("\n")).toEqual([
      `Config: ${configPath}`,
      "",
      "retired (disabled in config)",
    ]);
  });

  it("refuses an unknown node without outputting a plan", async () => {
    const result = await ephor([
      "config",
      "explain",
      "missing",
      "--config",
      configPath,
    ]);
    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain('unknown node "missing"');
  });

  it("rejects a YAML config the collector would reject", async () => {
    writeFileSync(configPath, CONFIG.replace("tcp: 443", "tcp: 70000"));
    const result = await ephor(["config", "explain", "--config", configPath]);
    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("endpoints.vpn");
  });

  it.each([["config", "explain"], ["serve"], ["check"]])(
    "refuses the old node switch in %s without rewriting the inventory",
    async (...args) => {
      const legacy = CONFIG.replace(
        "    probes:\n      system: { source: local,",
        "    local: true\n    probes:\n      system: {",
      );
      writeFileSync(configPath, legacy);
      const result = await ephor([...args, "--config", configPath]);
      expect(result.code).toBe(2);
      expect(result.stderr).toContain("node gateway: local");
      expect(result.stderr).toContain("`source: local`");
      expect(result.stdout).toBe("");
      expect(readFileSync(configPath, "utf8")).toBe(legacy);
    },
  );

  it.each([
    { command: "config explain", args: ["config", "explain"] },
    { command: "serve", args: ["serve"] },
  ])(
    "reports $command YAML syntax errors without printing the input or a stack",
    async ({ args }) => {
      const line = CONFIG.split("\n").findIndex((text) =>
        text.trimStart().startsWith("site:"),
      );
      const broken = CONFIG.split("\n");
      broken[line] =
        "      site: {https: 'https://cdn.example/a?sig=TEST_SECRET' missing: }";
      writeFileSync(configPath, broken.join("\n"));

      const result = await ephor([...args, "--config", configPath]);
      expect(result.code).toBe(2);
      expect(result.stdout).toBe("");
      expect(result.stderr.trimEnd()).toMatch(
        new RegExp(
          `^Invalid YAML syntax \\(.*\\) at line ${line + 1}, column [1-9]\\d*$`,
        ),
      );
      expect(result.stderr).toContain(configPath);
      expect(result.stderr).not.toContain("TEST_SECRET");
      expect(result.stderr).not.toContain("cdn.example");
    },
  );

  it.each([
    { command: "config explain", args: ["config", "explain"], code: 0 },
    { command: "serve", args: ["serve"], code: 2 },
  ])(
    "shows an unresolved YAML tag warning from $command without quoting the value",
    async ({ args, code }) => {
      const lines = CONFIG.split("\n");
      const line = lines.findIndex((text) =>
        text.trimStart().startsWith("ssh:"),
      );
      lines[line] = "    ssh: !env TEST_SECRET_HOST";
      writeFileSync(configPath, lines.join("\n"));

      const result = await ephor([...args, "--config", configPath]);
      expect(result.code).toBe(code);
      expect(result.stderr.split("\n")).toContain(
        `warning: YAML TAG_RESOLVE_FAILED (${configPath}) at line ${line + 1}, column 10`,
      );
      expect(result.stdout + result.stderr).not.toContain("TEST_SECRET_HOST");
      if (code === 0)
        expect(result.stdout).toContain(
          "SSH via the configured alias from the collector",
        );
      else expect(result.stderr).toContain("no API token");
    },
  );
});
