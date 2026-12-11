import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { VERSION } from "../version";
import { fakeEphorDirectory, fakeSshDirectory } from "./fake-ssh";
import { BINARY, ephor } from "./run-binary";
import { closedPortUrl, collectorOf, stateOf, TOKEN } from "./test-server";

const fakeSsh = fakeSshDirectory();
const fakeEphor = fakeEphorDirectory(BINARY);
symlinkSync(process.execPath, join(fakeEphor, "node"));

// `service install` "there" runs on this machine: on Linux it would put a
// real service in the developer's systemd. This one answers no.
const noSystemd = mkdtempSync(join(tmpdir(), "ephor-no-systemd-"));
writeFileSync(
  join(noSystemd, "systemctl"),
  "#!/bin/sh\necho 'Failed to connect to bus: No medium found' >&2\nexit 1\n",
);
chmodSync(join(noSystemd, "systemctl"), 0o755);
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

function directory(prefix: string): string {
  const path = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

/**
 * Here and "there": two config directories; ssh runs the remote's
 * commands on this machine, with `ephor` on its PATH unless left out.
 * There lists one node, reached without ssh, unless told it lists none.
 */
function setup(options: {
  apiPort: number;
  withEphor?: boolean;
  token?: boolean;
  nodesThere?: boolean;
  configMissing?: boolean;
}) {
  const here = directory("ephor-here-");
  const there = directory("ephor-there-");
  if (!options.configMissing)
    writeFileSync(
      join(there, "config.yaml"),
      `api:\n  port: ${options.apiPort}\n${
        options.nodesThere === false ? "" : HECTOR
      }`,
    );
  if (options.token ?? true) {
    writeFileSync(join(there, "token"), `${TOKEN}\n`, { mode: 0o600 });
  }

  const environment = {
    EPHOR_CONFIG: join(here, "config.yaml"),
    FAKE_REMOTE_CONFIG: join(there, "config.yaml"),
    FAKE_SSH_LOG: join(here, "ssh.jsonl"),
    PATH: [
      noSystemd,
      fakeSsh,
      ...(options.withEphor === false ? [] : [fakeEphor]),
      "/usr/bin",
      "/bin",
    ].join(":"),
  };

  return { here, there, environment };
}

const portOf = (url: string) => Number(new URL(url).port);

const HECTOR =
  "probes:\n  reachability:\n    regions: { targets: [ru] }\nnodes:\n  - name: hector\n    host: 203.0.113.12\n    endpoints: { vpn: { tcp: 443 } }\n";

function withService(
  environment: ReturnType<typeof setup>["environment"],
  options: {
    failure?: string;
    proof?:
      | "verified"
      | "config-conflict"
      | "token-conflict"
      | "listener-unverified";
    beforeInstall?: "listener-unverified" | "listener-occupied";
    failProof?: boolean;
    createToken?: boolean;
    failInit?: boolean;
  } = {},
) {
  const bin = directory("ephor-service-fixture-");
  const installed = join(bin, "installed");
  writeFileSync(
    join(bin, "ephor"),
    [
      "#!/bin/sh",
      ...(options.createToken
        ? [
            'if [ "$1" = init ]; then',
            `  (umask 077; printf '%s\\n' '${TOKEN}' > "$(dirname "$EPHOR_CONFIG")/token") || exit $?`,
            "fi",
          ]
        : []),
      ...(options.failInit
        ? [
            'if [ "$1" = init ]; then',
            `  printf '%s\\n' 'created ${TOKEN}'`,
            `  printf '%s\\n' 'remote init could not finish: ${TOKEN}' >&2`,
            "  exit 1",
            "fi",
          ]
        : []),
      'if [ "$1" = service ]; then',
      options.failure === undefined
        ? `  touch "${installed}" && printf '%s\\n' 'ephor serve runs as a service' 'linger: enabled' '  tail -f -- "/fixture/service log"'; exit $?`
        : `  printf '%s\\n' "${options.failure}" >&2; exit 2`,
      "fi",
      'if [ "$1" = api-access ] && [ "$2" = --running-service ]; then',
      ...(options.failProof
        ? [
            `  echo '{"token":"fixture-secret-in-api-access-error"}' >&2; exit 1`,
          ]
        : []),
      "  shift 2",
      `  proof="${options.proof ?? "verified"}"`,
      ...(options.beforeInstall === undefined
        ? []
        : [
            `  if [ ! -f "${installed}" ]; then proof="${options.beforeInstall}"; fi`,
          ]),
      `  "${process.execPath}" "${BINARY}" api-access "$@" | sed "s/}$/,\\"service\\":\\"$proof\\"}/"`,
      "  exit $?",
      "fi",
      `exec "${process.execPath}" "${BINARY}" "$@"`,
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  return { ...environment, PATH: `${bin}:${environment.PATH}` };
}

function expectOnlyCollectorSsh(here: string): void {
  const commands = readFileSync(join(here, "ssh.jsonl"), "utf8")
    .trimEnd()
    .split("\n")
    .map((line): string[] => JSON.parse(line));
  expect(commands).not.toHaveLength(0);
  for (const args of commands) {
    expect(args.slice(0, args.indexOf("--"))).toContain("ForwardAgent=no");
    expect(args.at(-2)).toBe("bastion");
    expect(args.at(-1)).not.toMatch(
      /access-targets|ssh-keygen|authorized_keys/,
    );
  }
}
async function nobodyServing(): Promise<number> {
  return portOf(await closedPortUrl());
}

describe("ephor init --remote", () => {
  it("rejects an IPv6-only bind before installing the service or updating the client", async () => {
    const port = await nobodyServing();
    const { here, there, environment } = setup({ apiPort: port });
    writeFileSync(
      join(there, "config.yaml"),
      `api:\n  port: ${port}\n  bind: "::1"\n${HECTOR}`,
    );
    const path = join(here, "cli.yaml");
    const previous =
      "remote: bastion\ntoken: previous-fixture-token\napiPort: 31556\n";
    writeFileSync(path, previous, { mode: 0o640 });

    const run = await ephor(["init", "--remote", "bastion"], environment);

    expect(run.code).toBe(2);
    expect(run.stderr).toContain(
      "api.bind must accept connections to 127.0.0.1 for SSH tunneling",
    );
    expect(readFileSync(path, "utf8")).toBe(previous);
    expect(statSync(path).mode & 0o777).toBe(0o640);
    const commands = readFileSync(environment.FAKE_SSH_LOG, "utf8");
    expect(commands).toContain("ephor api-access --running-service");
    expect(commands).not.toContain("ephor service install");
    expect(commands).not.toMatch(/"-[LW]"/);
  });

  it("explains the existing SSH requirement and the scope of remote setup", async () => {
    const run = await ephor(["init", "--help"]);
    expect(run.code).toBe(0);
    expect(run.stdout.replace(/\s+/g, " ")).toContain(
      "requires existing SSH access to the host and grants no node access",
    );
  });

  it("writes cli.yaml with the remote's token, and says nobody serves yet", async () => {
    const nobody = await nobodyServing();
    const { here, environment } = setup({ apiPort: nobody });

    const run = await ephor(["init", "--remote", "bastion"], environment);

    expect(run.code).toBe(0);
    const path = join(here, "cli.yaml");
    expect(parse(readFileSync(path, "utf8"))).toEqual({
      remote: "bastion",
      token: TOKEN,
      apiPort: nobody,
    });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(run.stdout).toContain(
      `created ${path}: local client configured for bastion`,
    );
    expect(run.stdout).toContain("API connection on bastion not verified");
    expect(readFileSync(environment.FAKE_SSH_LOG, "utf8")).not.toMatch(
      /"-[LW]"/,
    );
    // No systemd there is no failure: serve is kept running another way.
    expect(run.stdout).toContain(
      "bastion: automatic startup not configured (no systemd user service)",
    );
    expect(run.stdout).toContain(
      "SSH access to monitored nodes was not changed.",
    );
    expect(run.stdout).not.toContain(TOKEN);
    expectOnlyCollectorSsh(here);
  });

  it.each([
    [
      "local system",
      "nodes:\n  - name: bastion\n    host: 192.0.2.1\n    probes: { system: { source: local } }\n",
    ],
    [
      "SSH fleet",
      "probes:\n  system: {}\nnodes:\n  - name: paris\n    host: 192.0.2.2\n    ssh: paris-monitor\n  - name: berlin\n    host: 192.0.2.3\n    ssh: berlin-monitor\n",
    ],
  ])(
    "sets up %s without provisioning SSH access to any node",
    async (_label, config) => {
      const port = await nobodyServing();
      const { here, there, environment } = setup({
        apiPort: port,
        configMissing: true,
        token: false,
      });
      const localConfig = `api:\n  port: ${port}\n${config}`;
      writeFileSync(join(here, "config.yaml"), localConfig);

      const first = await ephor(["init", "--remote", "bastion"], environment);
      const second = await ephor(["init", "--remote", "bastion"], environment);

      expect(first.code).toBe(0);
      expect(second.code).toBe(0);
      expect(first.stdout + second.stdout).not.toContain("reachability only");
      expect(readFileSync(join(there, "config.yaml"), "utf8")).toBe(
        localConfig,
      );
      expectOnlyCollectorSsh(here);
    },
    10_000,
  );

  it.each(["free", "occupied"] as const)(
    "only installs over an existing service when its new API port is %s",
    async (portState) => {
      const collector =
        portState === "occupied" ? await collectorOf(stateOf()) : undefined;
      if (collector) cleanups.push(collector.close);
      const targetPort = collector
        ? portOf(collector.url)
        : await nobodyServing();
      const { here, environment } = setup({ apiPort: targetPort });
      const path = join(here, "cli.yaml");
      const previous =
        "remote: bastion\ntoken: previous-fixture-token\napiPort: 31556\n";
      writeFileSync(path, previous, { mode: 0o600 });

      const run = await ephor(
        ["init", "--remote", "bastion"],
        withService(environment, {
          beforeInstall:
            portState === "free" ? "listener-unverified" : "listener-occupied",
        }),
      );

      const commands = readFileSync(environment.FAKE_SSH_LOG, "utf8");
      expect(commands).not.toMatch(/"-[LW]"/);
      if (portState === "occupied") {
        expect(run.code).toBe(2);
        expect(run.stderr).toContain(
          `API port ${targetPort} is already occupied`,
        );
        expect(commands).not.toContain("ephor service install");
        expect(readFileSync(path, "utf8")).toBe(previous);
        expect(collector?.requests).toEqual([]);
      } else {
        expect(run.code, run.stderr).toBe(0);
        expect(commands).toContain("ephor service install");
        expect(parse(readFileSync(path, "utf8"))).toMatchObject({
          apiPort: targetPort,
        });
      }
    },
  );

  it("does not print raw API access output when service verification fails", async () => {
    const collector = await collectorOf(stateOf());
    cleanups.push(collector.close);
    const { here, environment } = setup({ apiPort: portOf(collector.url) });

    const run = await ephor(
      ["init", "--remote", "bastion"],
      withService(environment, {
        failProof: true,
      }),
    );

    expect(run.code).toBe(2);
    expect(run.stderr).toContain("could not read API settings on bastion");
    expect(run.stdout + run.stderr).not.toContain(
      "fixture-secret-in-api-access-error",
    );
    expect(collector.requests).toEqual([]);
    expect(existsSync(join(here, "cli.yaml"))).toBe(false);
  });

  it("recognizes missing systemd regardless of the token text", async () => {
    const { here, environment } = setup({ apiPort: await nobodyServing() });
    const run = await ephor(["init", "--remote", "bastion"], {
      ...environment,
      FAKE_REMOTE_TOKEN: "systemd",
    });

    expect(run.code, run.stderr).toBe(0);
    expect(run.stdout).toContain("automatic startup not configured");
    expect(parse(readFileSync(join(here, "cli.yaml"), "utf8"))).toMatchObject({
      token: "systemd",
    });
  });

  it.each([true, false])(
    "keeps credentials out of a failed remote init (token existed: %s)",
    async (hasToken) => {
      const { here, there, environment } = setup({
        apiPort: await nobodyServing(),
        token: hasToken,
      });
      const run = await ephor(
        ["init", "--remote", "bastion"],
        withService(environment, { createToken: !hasToken, failInit: true }),
      );

      expect(run.code).toBe(2);
      expect(run.stdout + run.stderr).not.toContain(TOKEN);
      expect(run.stderr).toBe("`ephor init` on bastion failed (exit code 1)\n");
      expect(readFileSync(join(there, "token"), "utf8")).toBe(`${TOKEN}\n`);
      expect(existsSync(join(here, "cli.yaml"))).toBe(false);
      expect(readFileSync(environment.FAKE_SSH_LOG, "utf8")).not.toContain(
        "ephor service install",
      );
    },
  );

  it.each([true, false])(
    "cleans remote setup output and redacts the token (existed before init: %s)",
    async (hasToken) => {
      const { here, there, environment } = setup({
        apiPort: await nobodyServing(),
        token: hasToken,
      });
      const configPath = join(there, "remote config.yaml");
      renameSync(environment.FAKE_REMOTE_CONFIG, configPath);
      const run = await ephor(["init", "--remote", "bastion"], {
        ...withService(environment, {
          createToken: !hasToken,
          failure: `service failed\u001b[2K\r ${TOKEN}\u2028next`,
        }),
        FAKE_REMOTE_CONFIG: configPath,
        FAKE_REMOTE_BANNER: `created remote file\r\u202e ${TOKEN}\nremote extra line`,
      });

      expect(run.code).toBe(2);
      expect(run.stdout).toContain(
        "bastion: created remote file   [redacted]\n",
      );
      expect(run.stdout).toContain(
        `bastion: kept ${configPath}: already there`,
      );
      expect(run.stdout).toContain("\nbastion: remote extra line\n");
      expect(run.stdout).toContain(
        "\nbastion: service failed [2K  [redacted] next\n",
      );
      expect(run.stderr).toContain(
        "not done yet:\n  - ephor serve does not run as a service on bastion\n",
      );
      expect((run.stdout + run.stderr).replaceAll("\n", "")).not.toMatch(
        /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u,
      );
      expect(run.stdout + run.stderr).not.toContain(TOKEN);
      expect(existsSync(join(here, "cli.yaml"))).toBe(false);
    },
  );

  it.each([
    ["EPHOR_TOKEN", "stale-local-token"],
    ["EPHOR_API_URL", "https://older-collector.example"],
  ] as const)(
    "keeps the existing client when %s overrides it locally",
    async (name, value) => {
      const { here, environment } = setup({ apiPort: await nobodyServing() });
      const path = join(here, "cli.yaml");
      const previous = "remote: bastion\ntoken: previous-fixture-token\n";
      writeFileSync(path, previous, { mode: 0o600 });

      const run = await ephor(["init", "--remote", "bastion"], {
        ...environment,
        [name]: value,
        FAKE_REMOTE_TOKEN: TOKEN,
      });

      expect(run.code).toBe(2);
      expect(run.stderr).toContain(name);
      expect(run.stdout + run.stderr).not.toContain(value);
      expect(readFileSync(path, "utf8")).toBe(previous);
      expect(readFileSync(environment.FAKE_SSH_LOG, "utf8")).not.toMatch(
        /"-[LW]"/,
      );
    },
  );

  it("prepares the client without sending the token; explicit status then uses it", async () => {
    const state = stateOf({ name: "achilles", status: "ok" });
    const collector = await collectorOf(state);
    cleanups.push(collector.close);
    const { environment } = setup({ apiPort: portOf(collector.url) });

    const init = await ephor(
      ["init", "--remote", "bastion"],
      withService(environment),
    );
    expect(init.code).toBe(0);
    expect(init.stdout).toContain(
      "Service output from bastion (sign in over SSH to manage the service there):\n" +
        "If you copy a command from this output, omit the host prefix.\n" +
        "bastion: ephor serve runs as a service\n",
    );
    expect(init.stdout).toContain(
      'bastion:   tail -f -- "/fixture/service log"\n',
    );
    expect(init.stdout).toContain(
      "verified the service's API listener at bastion",
    );
    expect(collector.requests).toEqual([]);
    const status = await ephor(["status", "--json"], environment);
    expect(status.code).toBe(0);
    expect(JSON.parse(status.stdout)).toEqual(state);
  });

  it("leaves a rejected token to explicit status, without printing the token", async () => {
    const collector = await collectorOf(stateOf());
    cleanups.push(collector.close);
    const { there, environment } = setup({
      apiPort: portOf(collector.url),
    });
    const wrongToken = "wrong-fixture-token";
    writeFileSync(join(there, "token"), `${wrongToken}\n`);
    const init = await ephor(
      ["init", "--remote", "bastion"],
      withService(environment),
    );

    expect(init.code).toBe(0);
    expect(collector.requests).toEqual([]);
    const status = await ephor(["status", "--json"], environment);
    expect(status.code).toBe(2);
    expect(status.stderr).toContain(
      "the collector on bastion rejected the token",
    );
    expect(status.stdout + status.stderr).not.toContain(wrongToken);
    expect(collector.requests).toMatchObject([
      {
        method: "GET",
        url: "/api/state",
        authorization: `Bearer ${wrongToken}`,
      },
    ]);
  });

  it("does not send the token to an HTTP listener without a managed service", async () => {
    let requests = 0;
    const api = createHttpServer((_request, response) => {
      requests++;
      response.writeHead(503, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "fixture unavailable" }));
    });
    await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
    cleanups.push(
      () => new Promise<void>((resolve) => api.close(() => resolve())),
    );
    const { here, environment } = setup({
      apiPort: (api.address() as AddressInfo).port,
    });

    const path = join(here, "cli.yaml");
    const previous = "remote: bastion\ntoken: previous-fixture-token\n";
    writeFileSync(path, previous, { mode: 0o600 });
    const run = await ephor(["init", "--remote", "bastion"], environment);

    expect(run.code).toBe(2);
    expect(run.stderr).toContain("already has a listener on bastion");
    expect(readFileSync(path, "utf8")).toBe(previous);
    expect(requests).toBe(0);
  });

  it.each([
    ["ready", undefined],
    ["failed", "ephor.service did not start"],
    ["occupied", "something already listens on 127.0.0.1:32124"],
  ] as const)(
    "reports service setup separately from client setup and API verification: %s",
    async (service, failure) => {
      const collector = await collectorOf(stateOf());
      cleanups.push(collector.close);
      const { here, environment } = setup({ apiPort: portOf(collector.url) });
      const path = join(here, "cli.yaml");
      const previous = "remote: bastion\ntoken: previous-fixture-token\n";
      if (failure !== undefined) writeFileSync(path, previous, { mode: 0o600 });

      const run = await ephor(
        ["init", "--remote", "bastion"],
        withService(environment, failure === undefined ? {} : { failure }),
      );

      expectOnlyCollectorSsh(here);
      if (service === "ready") {
        expect(run.code).toBe(0);
        expect(run.stdout).toContain("bastion: ephor serve runs as a service");
        expect(run.stdout).toContain("bastion: linger: enabled");
        expect(run.stdout).toContain("local client configured for bastion");
        expect(run.stdout).toContain(
          "verified the service's API listener at bastion",
        );
        expect(collector.requests).toHaveLength(0);
      } else {
        expect(run.code).toBe(2);
        expect(run.stdout).toContain(failure);
        expect(run.stdout).not.toContain("local client configured");
        expect(readFileSync(path, "utf8")).toBe(previous);
        expect(collector.requests).toHaveLength(0);
      }
    },
  );

  it.each([
    ["config-conflict", "running service uses a different EPHOR_CONFIG"],
    [
      "token-conflict",
      "running service's token differs from the SSH shell's token",
    ],
    [
      "listener-unverified",
      "could not verify that ephor.service owns the API listener",
    ],
  ] as const)(
    "makes no API request when service verification reports %s",
    async (proof, reason) => {
      const collector = await collectorOf(stateOf());
      cleanups.push(collector.close);
      const { here, environment } = setup({ apiPort: portOf(collector.url) });
      const path = join(here, "cli.yaml");
      const previous = "remote: bastion\ntoken: previous-fixture-token\n";
      writeFileSync(path, previous, { mode: 0o600 });
      const remoteToken = "ssh-shell-fixture-token";

      const run = await ephor(["init", "--remote", "bastion"], {
        ...withService(environment, { proof }),
        FAKE_REMOTE_TOKEN: remoteToken,
      });

      expect(run.code).toBe(2);
      expect(run.stderr).toContain(reason);
      expect(run.stdout + run.stderr).not.toContain(remoteToken);
      expect(run.stdout).not.toContain("the collector on bastion answers");
      expect(readFileSync(path, "utf8")).toBe(previous);
      expect(collector.requests).toHaveLength(0);
      const commands = readFileSync(environment.FAKE_SSH_LOG, "utf8");
      expect(commands).not.toMatch(/"-[LW]"/);
      if (proof === "config-conflict" || proof === "token-conflict")
        expect(commands).not.toContain("ephor service install");
    },
  );

  it.each([
    { scenario: "existing config", copy: false, secret: TOKEN },
    { scenario: "staged copy", copy: true, secret: TOKEN },
    {
      scenario: "existing config with escaped token",
      copy: false,
      secret: "escaped\tfixture-token",
    },
    {
      scenario: "staged copy with escaped token",
      copy: true,
      secret: "escaped\tfixture-token",
    },
    {
      scenario: "staged copy with local override",
      copy: true,
      secret: "fixture-local-api-token",
      localToken: true,
    },
  ])(
    "keeps indented config diagnostics without the token ($scenario)",
    async ({ copy, secret, localToken }) => {
      const { here, there, environment } = setup({
        apiPort: 1,
        configMissing: copy,
      });
      if (!localToken)
        writeFileSync(join(there, "token"), `${secret}\n`, { mode: 0o600 });
      writeFileSync(
        copy ? environment.EPHOR_CONFIG : environment.FAKE_REMOTE_CONFIG,
        `${HECTOR.replace("tcp: 443", "tcp: 0")}${JSON.stringify(secret)}: true\n`,
      );

      const run = await ephor(["init", "--remote", "bastion"], {
        ...environment,
        ...(localToken
          ? { EPHOR_TOKEN: secret, FAKE_REMOTE_TOKEN: TOKEN }
          : {}),
      });

      expect(run.code).toBe(2);
      expect(run.stderr).toContain(
        copy
          ? `cannot copy ${environment.EPHOR_CONFIG} to bastion:`
          : "invalid config on bastion:",
      );
      expect(run.stderr).toContain(
        "\n    node hector: endpoints.vpn.tcp\n      ",
      );
      expect(run.stdout + run.stderr).not.toContain(secret);
      expect(run.stderr).toContain(
        '\n    (root)\n      Unrecognized key: "[redacted]"\n',
      );
      expect(readFileSync(environment.FAKE_SSH_LOG, "utf8")).not.toContain(
        "ephor service install",
      );
      expect(existsSync(environment.FAKE_REMOTE_CONFIG)).toBe(!copy);
      expect(existsSync(join(here, "cli.yaml"))).toBe(false);
    },
  );

  // The API on its default port there: cli.yaml leaves the port out.
  it("leaves the default port out, and reads past a login banner", async () => {
    const collector = await collectorOf(stateOf());
    cleanups.push(collector.close);
    const { here, there, environment } = setup({ apiPort: 1 });
    writeFileSync(join(there, "config.yaml"), HECTOR);

    const run = await ephor(["init", "--remote", "bastion"], {
      ...withService(environment),
      FAKE_REMOTE_BANNER: "Welcome to bastion! nvm loaded",
      FAKE_TUNNEL_UPSTREAM_PORT: String(portOf(collector.url)),
    });

    expect(run.code, run.stderr).toBe(0);
    expect(collector.requests).toHaveLength(0);
    expect(parse(readFileSync(join(here, "cli.yaml"), "utf8"))).toEqual({
      remote: "bastion",
      token: TOKEN,
    });
  });

  it("copies the config here there when the remote config does not exist", async () => {
    const collector = await collectorOf(stateOf());
    cleanups.push(collector.close);
    const { here, there, environment } = setup({
      apiPort: await nobodyServing(),
      configMissing: true,
    });
    const port = 32124;
    const mine = `api:\n  port: ${port}\n${HECTOR.replace("name: hector", "name: mine")}`;
    writeFileSync(join(here, "config.yaml"), mine);

    const run = await ephor(["init", "--remote", "bastion"], {
      ...withService(environment),
      FAKE_TUNNEL_UPSTREAM_PORT: String(portOf(collector.url)),
    });

    expect(run.code).toBe(0);
    expect(run.stdout).toContain(
      `copied ${join(here, "config.yaml")} to bastion:${join(there, "config.yaml")}, 1 node`,
    );
    expect(readFileSync(join(there, "config.yaml"), "utf8")).toBe(mine);
    expect(readFileSync(join(here, "config.yaml"), "utf8")).toBe(mine);
    expect(parse(readFileSync(join(here, "cli.yaml"), "utf8"))).toMatchObject({
      apiPort: port,
    });
    expect(collector.requests).toHaveLength(0);
    expect(run.stdout).toContain(
      "verified the service's API listener at bastion:127.0.0.1:32124",
    );
    expect(run.stdout).not.toContain("bastion:127.0.0.1:31556");

    const again = await ephor(
      ["init", "--remote", "bastion"],
      withService(environment),
    );

    expect(again.stdout).toContain(
      `kept bastion:${join(there, "config.yaml")}: the same as ${join(here, "config.yaml")} here`,
    );
    expect(again.stdout).not.toContain("scp");
  });

  it("diagnoses an existing empty inventory without replacing it", async () => {
    const { here, there, environment } = setup({
      apiPort: 1,
      nodesThere: false,
    });
    const path = join(there, "config.yaml");
    const template = readFileSync(path, "utf8");
    writeFileSync(join(here, "config.yaml"), HECTOR);

    const run = await ephor(["init", "--remote", "bastion"], environment);

    expect(run.code).toBe(2);
    expect(run.stderr).toContain(`no nodes in bastion:${path}`);
    expect(readFileSync(path, "utf8")).toBe(template);
    expectOnlyCollectorSsh(here);
  });

  it("can retry a fresh setup after fixing malformed local YAML", async () => {
    const collector = await collectorOf(stateOf());
    cleanups.push(collector.close);
    const port = portOf(collector.url);
    const { here, there, environment } = setup({
      apiPort: port,
      configMissing: true,
    });
    const localConfig = join(here, "config.yaml");
    const remoteConfig = join(there, "config.yaml");
    writeFileSync(localConfig, "nodes: [\n");

    const first = await ephor(["init", "--remote", "bastion"], environment);
    expect(first.code).toBe(2);
    expect(first.stderr).toContain(`${localConfig} here has invalid YAML`);
    expect(existsSync(remoteConfig)).toBe(false);
    expect(existsSync(join(here, "cli.yaml"))).toBe(false);
    expect(collector.requests).toHaveLength(0);

    const fixedConfig = `api:\n  port: ${port}\n${HECTOR}`;
    writeFileSync(localConfig, fixedConfig);
    const retry = await ephor(
      ["init", "--remote", "bastion"],
      withService(environment),
    );

    expect(retry.code, retry.stderr).toBe(0);
    expect(readFileSync(remoteConfig, "utf8")).toBe(fixedConfig);
    expect(retry.stdout).toContain(
      "verified the service's API listener at bastion",
    );
    expectOnlyCollectorSsh(here);
  });

  it.each([
    ["invalid YAML", "api:\n\tport: 1\nnodes:\n  - name: theirs\n"],
    ["a malformed nodes list", "nodes: { name: theirs }\n"],
  ])("copies nothing over a remote config with %s", async (_issue, broken) => {
    const { here, there, environment } = setup({
      apiPort: await nobodyServing(),
    });
    writeFileSync(join(there, "config.yaml"), broken);
    writeFileSync(
      join(here, "config.yaml"),
      "probes:\n  reachability:\n    regions: { targets: [ru] }\nnodes:\n  - name: mine\n    host: 203.0.113.10\n    endpoints: { vpn: { tcp: 443 } }\n",
    );

    const run = await ephor(["init", "--remote", "bastion"], environment);

    expect(run.code).toBe(2);
    expect(run.stdout).toContain("invalid YAML or a malformed nodes list");
    expect(readFileSync(join(there, "config.yaml"), "utf8")).toBe(broken);
    expect(existsSync(join(here, "cli.yaml"))).toBe(false);
    const commands = readFileSync(environment.FAKE_SSH_LOG, "utf8");
    expect(commands).not.toContain("ephor service install");
    expect(commands).not.toMatch(/"-[LW]"/);
  });

  it("says so when the config here is not YAML", async () => {
    const { here, environment } = setup({ apiPort: await nobodyServing() });
    writeFileSync(join(here, "config.yaml"), "nodes:\n\t- name: mine\n");

    const run = await ephor(["init", "--remote", "bastion"], environment);

    expect(run.stdout).toContain(
      `${join(here, "config.yaml")} here has invalid YAML or a malformed nodes list: nothing copied to bastion`,
    );
  });

  it("keeps both configs when each lists nodes, saying how to replace", async () => {
    const { here, there, environment } = setup({
      apiPort: await nobodyServing(),
      nodesThere: false,
    });
    const theirs = `${readFileSync(join(there, "config.yaml"), "utf8")}probes:\n  reachability:\n    regions: { targets: [ru] }\nnodes:\n  - name: theirs\n    host: 203.0.113.11\n    endpoints: { vpn: { tcp: 443 } }\n`;
    writeFileSync(join(there, "config.yaml"), theirs);
    writeFileSync(
      join(here, "config.yaml"),
      "probes:\n  reachability:\n    regions: { targets: [ru] }\nnodes:\n  - name: mine\n    host: 203.0.113.10\n    endpoints: { vpn: { tcp: 443 } }\n",
    );

    const run = await ephor(["init", "--remote", "bastion"], environment);

    expect(run.code).toBe(0);
    expect(run.stdout).toContain(
      `kept bastion:${join(there, "config.yaml")}: it lists 1 node`,
    );
    expect(run.stdout).toContain("Edit the remote config directly");
    expect(readFileSync(join(there, "config.yaml"), "utf8")).toBe(theirs);
  });

  it.each([
    [
      "no ephor there",
      { withEphor: false },
      "ephor or node is not on bastion's PATH for commands run over ssh (",
    ],
  ])(
    "exits 2 with %s, and writes nothing",
    async (_name, options, ...messages) => {
      const { here, environment } = setup({ apiPort: 1, ...options });

      const run = await ephor(["init", "--remote", "bastion"], environment);

      expect(run.code).toBe(2);
      for (const message of messages) expect(run.stderr).toContain(message);
      expect(() => statSync(join(here, "cli.yaml"))).toThrow();
    },
  );

  it("exits 2 when ssh cannot reach the host", async () => {
    const { environment } = setup({ apiPort: 1 });

    const run = await ephor(
      ["init", "--remote", "unreachable.test"],
      environment,
    );

    expect(run.code).toBe(2);
    expect(run.stderr).toBe(
      "cannot reach unreachable.test over ssh: exit code 255\n",
    );
  });

  it("makes the token there when it has none and nothing serves there", async () => {
    const nobody = portOf(await closedPortUrl());
    const { here, there, environment } = setup({
      apiPort: nobody,
      token: false,
    });

    const run = await ephor(["init", "--remote", "bastion"], environment);

    expect(run.code).toBe(0);
    expect(run.stdout).toContain(`bastion: created ${join(there, "token")}`);
    expect(run.stdout).toContain(
      `bastion: kept ${join(there, "config.yaml")}: already there`,
    );
    expect(run.stdout).not.toContain("next:");
    const token = readFileSync(join(there, "token"), "utf8").trim();
    expect(parse(readFileSync(join(here, "cli.yaml"), "utf8"))).toEqual({
      remote: "bastion",
      token,
      apiPort: nobody,
    });
  });

  // A unit's EPHOR_CONFIG is not in ssh's environment: a second config
  // and token at the default path would part the two silently.
  it("makes nothing when a serve there answers without a token found", async () => {
    const collector = await collectorOf(stateOf());
    cleanups.push(collector.close);
    const { here, there, environment } = setup({
      apiPort: portOf(collector.url),
      token: false,
    });

    const run = await ephor(["init", "--remote", "bastion"], environment);

    expect(run.code).toBe(2);
    expect(run.stderr).toContain(
      `port ${portOf(collector.url)} already has a listener`,
    );
    expect(collector.requests).toHaveLength(0);
    expect(run.stderr).toContain(
      "export the EPHOR_CONFIG variable with that config's path on the first line of ~/.bashrc there",
    );
    expect(() => statSync(join(there, "token"))).toThrow();
    expect(() => statSync(join(here, "cli.yaml"))).toThrow();
  });

  // Run again, it goes on: nothing there or here is made twice.
  it("keeps what is done when run again", async () => {
    const { here, there, environment } = setup({
      apiPort: await nobodyServing(),
    });
    const config = readFileSync(join(there, "config.yaml"), "utf8");

    await ephor(["init", "--remote", "bastion"], environment);
    const second = await ephor(["init", "--remote", "bastion"], environment);

    expect(second.code).toBe(0);
    expect(second.stdout).toContain(
      `bastion: kept ${join(there, "config.yaml")}: already there`,
    );
    expect(second.stdout).toContain(
      `kept ${join(here, "cli.yaml")}: it already points here at bastion`,
    );
    expect(readFileSync(join(there, "config.yaml"), "utf8")).toBe(config);
  });

  it("rewrites a cli.yaml for the same remote with the token there now", async () => {
    const { here, environment } = setup({ apiPort: await nobodyServing() });
    writeFileSync(join(here, "cli.yaml"), "remote: bastion\ntoken: old\n", {
      mode: 0o644,
    });

    const run = await ephor(["init", "--remote", "bastion"], environment);

    expect(run.code).toBe(0);
    expect(run.stdout).toContain(`updated ${join(here, "cli.yaml")}`);
    expect(run.stdout).toContain("now readable by you only");
    expect(parse(readFileSync(join(here, "cli.yaml"), "utf8"))).toMatchObject({
      token: TOKEN,
    });
    expect(statSync(join(here, "cli.yaml")).mode & 0o777).toBe(0o600);
  });

  it
    .runIf(process.platform !== "win32")
    .each(["published", "interrupted", "lock-interrupted"] as const)(
    "stages private client settings before the first byte with umask 000 (%s)",
    async (outcome) => {
      const { here, environment } = setup({ apiPort: await nobodyServing() });
      const path = join(here, "cli.yaml");
      const previous = "remote: bastion\ntoken: previous-fixture-token\n";
      if (outcome !== "published") {
        writeFileSync(path, previous);
        chmodSync(path, 0o644);
      }

      const preload = join(here, "inspect-publication.cjs");
      const evidence = join(here, "stage.json");
      const lockEvidence = join(here, "lock-mode");
      const lockPath = join(here, ".cli.yaml.lock");
      writeFileSync(
        preload,
        `
const fs = require("node:fs");
const { basename, dirname, join, relative } = require("node:path");
const { syncBuiltinESMExports } = require("node:module");
const clientDirectory = fs.realpathSync(${JSON.stringify(here)});
const { openSync, writeFileSync, renameSync } = fs;
let staged;
let descriptor;
process.umask(0);
fs.openSync = (path, ...args) => {
  const interruptLock = ${outcome === "lock-interrupted"} &&
    typeof path === "string" && basename(path) === ".cli.yaml.lock" && args[0] === "wx";
  const previousMask = interruptLock ? process.umask(0o700) : undefined;
  const fd = openSync(path, ...args);
  if (interruptLock) {
    process.umask(previousMask);
    writeFileSync(${JSON.stringify(lockEvidence)}, String(fs.fstatSync(fd).mode & 0o777));
    process.kill(process.pid, "SIGKILL");
  }
  if (typeof path === "string" && basename(path) === "cli.yaml" &&
      relative(clientDirectory, dirname(path)).startsWith(".ephor-cli-") && args[0] === "wx") {
    staged = path;
    descriptor = fd;
  }
  return fd;
};
fs.writeFileSync = (destination, ...args) => {
  if (typeof destination === "number" && destination === descriptor) {
    const stat = fs.fstatSync(descriptor);
    writeFileSync(${JSON.stringify(evidence)}, JSON.stringify({
      fileMode: stat.mode & 0o777,
      directoryMode: fs.statSync(dirname(staged)).mode & 0o777,
      size: stat.size,
    }));
  }
  return writeFileSync(destination, ...args);
};
fs.renameSync = (source, destination) => {
  if (${outcome === "interrupted"} && source === staged && destination === join(clientDirectory, "cli.yaml"))
    process.kill(process.pid, "SIGKILL");
  return renameSync(source, destination);
};
syncBuiltinESMExports();
`,
      );

      const run = await ephor(["init", "--remote", "bastion"], {
        ...environment,
        NODE_OPTIONS: `--require=${JSON.stringify(preload)}`,
      });

      expect(JSON.parse(readFileSync(evidence, "utf8"))).toEqual({
        fileMode: 0o600,
        directoryMode: 0o700,
        size: 0,
      });
      if (outcome !== "published") {
        expect(run.code).toBe(-1);
        expect(readFileSync(path, "utf8")).toBe(previous);
        expect(statSync(path).mode & 0o777).toBe(0o644);
        const publishedLock = existsSync(lockPath);
        if (outcome === "lock-interrupted")
          expect(readFileSync(lockEvidence, "utf8")).toBe("0");
        const retry = await ephor(["init", "--remote", "bastion"], environment);
        expect(retry.code, retry.stderr).toBe(0);
        expect(publishedLock).toBe(outcome === "interrupted");
        expect(statSync(lockPath).mode & 0o777).toBe(0o600);
        expect(parse(readFileSync(path, "utf8"))).toMatchObject({
          token: TOKEN,
        });
        expect(statSync(path).mode & 0o777).toBe(0o600);
      } else {
        expect(run.code, run.stderr).toBe(0);
        expect(parse(readFileSync(path, "utf8"))).toMatchObject({
          token: TOKEN,
        });
        expect(statSync(path).mode & 0o777).toBe(0o600);
      }
    },
    10_000,
  );

  it.each([false, true])(
    "keeps the local client unchanged with an empty inventory and occupied port (existing: %s)",
    async (hasClient) => {
      const listener = await collectorOf(stateOf());
      cleanups.push(listener.close);
      const { here, environment } = setup({
        apiPort: portOf(listener.url),
        nodesThere: false,
      });
      const path = join(here, "cli.yaml");
      const previous = "remote: bastion\ntoken: previous-fixture-token\n";
      if (hasClient) writeFileSync(path, previous, { mode: 0o640 });

      const run = await ephor(["init", "--remote", "bastion"], environment);

      expect(run.code).toBe(2);
      expect(run.stderr).toContain("no nodes in bastion");
      expect(run.stdout).not.toContain("local client configured");
      expect(existsSync(path)).toBe(hasClient);
      if (hasClient) {
        expect(readFileSync(path, "utf8")).toBe(previous);
        expect(statSync(path).mode & 0o777).toBe(0o640);
      }
      const commands = readFileSync(environment.FAKE_SSH_LOG, "utf8");
      expect(commands).not.toContain("ephor service install");
      expect(commands).not.toMatch(/"-[LW]"/);
      expect(listener.requests).toEqual([]);
    },
  );

  it("says to remove a cli.yaml it cannot read", async () => {
    const { here, environment } = setup({ apiPort: 1 });
    writeFileSync(join(here, "cli.yaml"), "remote: [\n", { mode: 0o600 });

    const run = await ephor(["init", "--remote", "bastion"], environment);

    expect(run.code).toBe(2);
    expect(run.stderr).toContain("is not YAML");
    expect(run.stderr).toContain("remove it and run this again");
  });

  // serve refuses a config without nodes: nothing more to set up there.
  it("exits 2 saying to list the nodes there when none is listed anywhere", async () => {
    const { here, there, environment } = setup({
      apiPort: await nobodyServing(),
      nodesThere: false,
    });

    const run = await ephor(["init", "--remote", "bastion"], environment);

    expect(run.code).toBe(2);
    expect(run.stderr).toContain(
      `not done yet:\n  - no nodes in bastion:${join(there, "config.yaml")}: list yours there`,
    );
    expect(run.stderr).toContain(
      "retry `ephor init --remote` with the same arguments",
    );
    expect(existsSync(join(here, "cli.yaml"))).toBe(false);
  });

  // Commander puts "(Did you mean …?)" after its error: not the last line.
  it("says to update an ephor there that has no service command", async () => {
    const { environment } = setup({ apiPort: await nobodyServing() });
    const older = directory("ephor-older-");
    writeFileSync(
      join(older, "ephor"),
      [
        "#!/bin/sh",
        'if [ "$1" = service ]; then',
        "  printf \"error: unknown command 'service'\\n(Did you mean serve?)\\n\" >&2",
        "  exit 1",
        "fi",
        `exec "${process.execPath}" "${BINARY}" "$@"`,
        "",
      ].join("\n"),
    );
    chmodSync(join(older, "ephor"), 0o755);

    const run = await ephor(["init", "--remote", "bastion"], {
      ...environment,
      PATH: `${older}:${environment.PATH}`,
    });

    // `--version` there is this build's: the same number, another build.
    expect(run.code).toBe(2);
    expect(run.stdout).toContain(
      `bastion has ephor ${VERSION} as this computer does, yet a different build`,
    );
    expect(run.stderr).toContain(
      "  - ephor here and on bastion do not fit: the update above",
    );
  });

  it("says both versions and the command to update with, when they differ", async () => {
    const { environment } = setup({ apiPort: await nobodyServing() });
    const older = directory("ephor-older-");
    writeFileSync(
      join(older, "ephor"),
      [
        "#!/bin/sh",
        'if [ "$1" = --version ]; then echo 0.0.0-older; exit 0; fi',
        'if [ "$1" = api-access ]; then',
        `  "${process.execPath}" "${BINARY}" "$@" | sed 's/"version":"[^"]*"/"version":"0.0.0-older"/'`,
        "  exit 0",
        "fi",
        'if [ "$1" = service ]; then',
        "  printf \"error: unknown command 'service'\\n(Did you mean serve?)\\n\" >&2",
        "  exit 1",
        "fi",
        `exec "${process.execPath}" "${BINARY}" "$@"`,
        "",
      ].join("\n"),
    );
    chmodSync(join(older, "ephor"), 0o755);

    const run = await ephor(["init", "--remote", "bastion"], {
      ...environment,
      PATH: `${older}:${environment.PATH}`,
    });

    expect(run.code).toBe(2);
    expect(run.stdout).toContain(
      `bastion has ephor 0.0.0-older, this computer ephor ${VERSION}. Update it on bastion, then run this again:\n  ssh -- bastion npm i -g ephorate@${VERSION}\n`,
    );
  });

  it("warns, and goes on, when ephor there is another version", async () => {
    const { environment } = setup({ apiPort: await nobodyServing() });
    const other = directory("ephor-other-");
    writeFileSync(
      join(other, "ephor"),
      [
        "#!/bin/sh",
        'if [ "$1" = api-access ]; then',
        `  "${process.execPath}" "${BINARY}" "$@" | sed 's/"version":"[^"]*"/"version":"0.0.0-older"/'`,
        "  exit 0",
        "fi",
        `exec "${process.execPath}" "${BINARY}" "$@"`,
        "",
      ].join("\n"),
    );
    chmodSync(join(other, "ephor"), 0o755);

    const run = await ephor(["init", "--remote", "bastion"], {
      ...environment,
      PATH: `${other}:${environment.PATH}`,
    });

    expect(run.code).toBe(0);
    expect(run.stdout).toContain(
      `warning: bastion has ephor 0.0.0-older, this computer ephor ${VERSION}. It works, but keep them the same; update it on bastion:\n  ssh -- bastion npm i -g ephorate@${VERSION}`,
    );
  });

  it("refuses to repoint a cli.yaml already there", async () => {
    const { here, environment } = setup({ apiPort: 1 });
    writeFileSync(join(here, "cli.yaml"), "remote: old\ntoken: x\n", {
      mode: 0o600,
    });

    const run = await ephor(["init", "--remote", "bastion"], environment);

    expect(run.code).toBe(2);
    expect(run.stderr).toContain(
      "already names old: remove it to point at bastion",
    );
  });
});

describe("ephor api-access", () => {
  it("prints the token, API port and config this machine's serve uses", async () => {
    const there = directory("ephor-there-");
    writeFileSync(join(there, "config.yaml"), "api:\n  port: 41556\n");
    writeFileSync(join(there, "token"), `${TOKEN}\n`, { mode: 0o600 });

    const run = await ephor(["api-access"], {
      EPHOR_CONFIG: join(there, "config.yaml"),
    });

    expect(run.code).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({
      token: TOKEN,
      apiPort: 41556,
      configPath: join(there, "config.yaml"),
      nodes: 0,
      configHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      version: VERSION,
    });
  });

  it("says there is no token yet, with the port and config it would use", async () => {
    const run = await ephor([
      "api-access",
      "--config",
      "/nonexistent/config.yaml",
    ]);

    expect(run.code).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({
      token: null,
      apiPort: 31556,
      configPath: "/nonexistent/config.yaml",
      nodes: 0,
      configHash: null,
      version: VERSION,
    });
  });
});
