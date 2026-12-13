import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { createServer as createSocketServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Acknowledgement, CheckResponse } from "@ephorate/core";
import { afterEach, describe, expect, it } from "vitest";
import { VERSION } from "../version";
import {
  fakeEphorDirectory,
  fakeSshDirectory,
  fakeSshRunning,
} from "./fake-ssh";
import { BINARY, ephor } from "./run-binary";
import {
  closed,
  closedPortUrl,
  collectorOf,
  stateOf,
  TOKEN,
} from "./test-server";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

describe("ephor status", () => {
  it("prints the collector's state as JSON on stdout, and nothing else there", async () => {
    const state = stateOf({ name: "achilles", status: "ok" });
    const collector = await collectorOf(state);
    cleanups.push(collector.close);

    const run = await ephor(["status", "--json"], {
      EPHOR_API_URL: collector.url,
      EPHOR_TOKEN: TOKEN,
    });

    expect(run.code).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual(state);
    expect(run.stderr).toBe("");
  });

  it("sanitizes the status table while preserving the original state in JSON", async () => {
    const name = "router\r\n\u202e\u001b[2Jname";
    const state = stateOf({ name, status: "warn" });
    state.nodes[0]?.metrics.push({
      metric: "system.load_percent",
      probe: "system",
      status: "warn",
      severity: "warn",
      value: Infinity,
      expectedEverySeconds: 60,
    });
    const collector = await collectorOf(state);
    cleanups.push(collector.close);
    const environment = { EPHOR_API_URL: collector.url, EPHOR_TOKEN: TOKEN };

    const table = await ephor(["status", "--plain"], environment);
    expect(table.code, table.stderr).toBe(0);
    expect(table.stdout).toContain("router    [2Jname");
    expect(table.stdout).toContain("?");
    expect(table.stdout).not.toContain("\r");
    expect(table.stdout).not.toContain("\u202e");
    expect(table.stdout).not.toContain("\u001b[2J");

    const json = await ephor(["status", "--json"], environment);
    expect(json.code, json.stderr).toBe(0);
    expect(JSON.parse(json.stdout)).toEqual(JSON.parse(JSON.stringify(state)));
  });

  // stdout stays the data; the person is told on stderr.
  it("warns on stderr when the collector runs another ephor", async () => {
    const state = {
      ...stateOf({ name: "achilles", status: "ok" }),
      version: "0.0.0-older",
    };
    const collector = await collectorOf(state);
    cleanups.push(collector.close);

    const run = await ephor(["status", "--json"], {
      EPHOR_API_URL: collector.url,
      EPHOR_TOKEN: TOKEN,
    });

    expect(run.code).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual(state);
    expect(run.stderr).toContain(
      "warning: the ephor serve here runs ephor 0.0.0-older",
    );
  });

  it("prints the table without --json, plain when stdout is a pipe", async () => {
    const collector = await collectorOf(
      stateOf(
        { name: "achilles", status: "ok" },
        { name: "german", status: "critical" },
      ),
    );
    cleanups.push(collector.close);

    const run = await ephor(["status"], {
      EPHOR_API_URL: collector.url,
      EPHOR_TOKEN: TOKEN,
    });
    const lines = run.stdout.split("\n");

    expect(run.code).toBe(0);
    expect(lines[0]).toMatch(/^NODE\s+REACH\s+LOAD/);
    expect(lines).toContain("    – german is critical");
    expect(run.stdout).not.toContain("\u001b");
    expect(run.stderr).toBe("");
  });

  // The table puts the worst first; JSON is the data as the collector sent it.
  it("sorts the table worst first and leaves the JSON in the collector's order", async () => {
    const state = stateOf(
      { name: "achilles", status: "ok" },
      { name: "german", status: "critical" },
      { name: "antilochus", status: "warn" },
    );
    const collector = await collectorOf(state);
    cleanups.push(collector.close);
    const environment = { EPHOR_API_URL: collector.url, EPHOR_TOKEN: TOKEN };

    const table = await ephor(["status"], environment);
    const json = await ephor(["status", "--json"], environment);

    const names = table.stdout
      .split("\n")
      .filter((line, index) => index > 0 && /^\S/.test(line))
      .map((line) => line.replace(/^! /, "").split(" ")[0]);
    expect(names).toEqual(["german", "antilochus", "achilles"]);
    expect(
      (JSON.parse(json.stdout) as typeof state).nodes.map((node) => node.name),
    ).toEqual(["achilles", "german", "antilochus"]);
  });

  // The code says the command did its job, not how the fleet is: a
  // terminal that reacts to it (Warp paints the block red) would otherwise
  // call every answer on a fleet with one warn a failure.
  it("exits 0 when a node is not ok: the state is the answer, not the code", async () => {
    const collector = await collectorOf(
      stateOf(
        { name: "achilles", status: "ok" },
        { name: "german", status: "critical" },
      ),
    );
    cleanups.push(collector.close);

    const run = await ephor(["status", "--json"], {
      EPHOR_API_URL: collector.url,
      EPHOR_TOKEN: TOKEN,
    });

    expect(run.code).toBe(0);
    expect(JSON.parse(run.stdout).nodes).toHaveLength(2);
  });

  it("exits 2 without a token, and says which token it wants", async () => {
    const run = await ephor(["status", "--json"]);

    expect(run.code).toBe(2);
    expect(run.stdout).toBe("");
    expect(run.stderr).toMatch(/EPHOR_TOKEN is not set/);
  });

  // On the machine `ephor serve` runs on: the token file beside its config.
  it("reads the token from the file beside the config, warning when it is open", async () => {
    const collector = await collectorOf(stateOf());
    cleanups.push(collector.close);
    const directory = mkdtempSync(join(tmpdir(), "ephor-status-"));
    cleanups.push(async () => rmSync(directory, { recursive: true }));
    writeFileSync(join(directory, "token"), `${TOKEN}\n`, { mode: 0o600 });
    const environment = {
      EPHOR_API_URL: collector.url,
      EPHOR_CONFIG: join(directory, "config.yaml"),
    };

    const closed = await ephor(["status", "--json"], environment);
    expect(closed.code).toBe(0);
    expect(closed.stderr).toBe("");

    chmodSync(join(directory, "token"), 0o644);
    const open = await ephor(["status", "--json"], environment);
    expect(open.code).toBe(0);
    expect(open.stderr).toBe(
      `warning: ${join(directory, "token")} is readable by others (mode 644): in a POSIX shell, run:\n` +
        `  chmod -- 600 ${join(directory, "token")}\n`,
    );
  });

  it("exits 2 when the collector is not there, and says where it looked", async () => {
    const url = await closedPortUrl();

    const run = await ephor(["status", "--json"], {
      EPHOR_API_URL: url,
      EPHOR_TOKEN: TOKEN,
    });

    expect(run.code).toBe(2);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain(`cannot reach the collector at ${url}`);
  });

  it("exits 2 when the collector rejects the token", async () => {
    const collector = await collectorOf(stateOf());
    cleanups.push(collector.close);

    const run = await ephor(["status", "--json"], {
      EPHOR_API_URL: collector.url,
      EPHOR_TOKEN: "wrong",
    });

    expect(run.code).toBe(2);
    expect(run.stderr).toMatch(
      /EPHOR_API_URL.*rejected the token in EPHOR_TOKEN/,
    );
    expect(run.stderr).not.toContain("wrong");
  });

  it.each(["status", "check"])(
    "%s exits after an unauthorized response without waiting for its body",
    async (command) => {
      let disconnected = false;
      const requestPaths: string[] = [];
      const token = `${TOKEN}#fixture`;
      const prefix = `/prefix/${encodeURIComponent(token)}`;
      const collector = createServer((request, response) => {
        requestPaths.push(request.url ?? "");
        response.once("close", () => {
          disconnected = true;
        });
        response.writeHead(401);
        response.write("unfinished body");
      });
      await new Promise<void>((resolve) =>
        collector.listen(0, "127.0.0.1", resolve),
      );
      cleanups.push(() => closed(collector));
      const port = (collector.address() as { port: number }).port;

      const run = await new Promise<{
        code: string | number | null | undefined;
        stderr: string;
      }>((resolve) =>
        execFile(
          process.execPath,
          [BINARY, command, "--json"],
          {
            env: {
              EPHOR_API_URL: `http://127.0.0.1:${port}${prefix}`,
              EPHOR_TOKEN: token,
            },
            timeout: 3000,
          },
          (error, _stdout, stderr) => resolve({ code: error?.code, stderr }),
        ),
      );

      expect(run.stderr).toContain("rejected the token in EPHOR_TOKEN");
      expect(run.stderr).not.toContain(encodeURIComponent(token));
      expect(run.code).toBe(2);
      expect(requestPaths).toEqual([
        `${prefix}/api/${command === "status" ? "state" : "check"}`,
      ]);
      await expect.poll(() => disconnected).toBe(true);
    },
  );

  it("makes no request to a plaintext hostname even when a token is set", async () => {
    const collector = await collectorOf(stateOf());
    cleanups.push(collector.close);
    const run = await ephor(["status", "--json"], {
      EPHOR_API_URL: collector.url.replace("127.0.0.1", "localhost"),
      EPHOR_TOKEN: TOKEN,
    });

    expect(run.code).toBe(2);
    expect(run.stderr).toContain("EPHOR_API_URL uses HTTP: use a loopback IP");
    expect(run.stdout + run.stderr).not.toContain(TOKEN);
    expect(collector.requests).toEqual([]);
  });

  it("does not put a loopback API request through Node's environment proxy", async () => {
    const collector = await collectorOf(stateOf());
    cleanups.push(collector.close);
    const proxy = createServer();
    let proxyConnections = 0;
    proxy.on("connection", (socket) => {
      proxyConnections++;
      socket.destroy();
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    cleanups.push(
      () => new Promise<void>((resolve) => proxy.close(() => resolve())),
    );

    const run = await ephor(["status", "--json"], {
      EPHOR_API_URL: collector.url,
      EPHOR_TOKEN: TOKEN,
      HTTP_PROXY: `http://127.0.0.1:${(proxy.address() as { port: number }).port}`,
      NODE_USE_ENV_PROXY: "1",
    });

    expect(run.code).toBe(0);
    expect(run.stdout + run.stderr).not.toContain(TOKEN);
    expect(proxyConnections).toBe(0);
    expect(collector.requests).toMatchObject([
      { url: "/api/state", authorization: `Bearer ${TOKEN}` },
    ]);
  });

  it("does not print a secret pasted into the URL", async () => {
    const run = await ephor(["status"], {
      EPHOR_API_URL: `https://${TOKEN}@bastion.example`,
    });

    expect(run.code).toBe(2);
    expect(run.stderr).toContain("EPHOR_API_URL must not carry credentials");
    expect(run.stdout + run.stderr).not.toContain(TOKEN);
  });

  it("validates an explicit API address on check even without a token", async () => {
    const run = await ephor(["check"], {
      EPHOR_API_URL: "https://bastion.example",
    });

    expect(run.code).toBe(2);
    expect(run.stderr).toContain("EPHOR_API_URL requires EPHOR_TOKEN");
  });
});

describe("ephor", () => {
  it("explains itself on --help, exit 0, for the program and for a command", async () => {
    const program = await ephor(["--help"]);
    const command = await ephor(["status", "--help"]);

    expect(program.code).toBe(0);
    expect(program.stdout).toMatch(/status/);
    expect(program.stdout).toContain("EPHOR_API_URL overrides cli.yaml");
    expect(program.stdout).toContain("set EPHOR_TOKEN for that collector");
    expect(command.code).toBe(0);
    expect(command.stdout).toMatch(/--json/);
  });

  it.each(["-v", "-V", "--version"])(
    "tells its version with %s, exit 0",
    async (flag) => {
      const run = await ephor([flag]);

      expect(run.code).toBe(0);
      expect(run.stdout).toBe(`${VERSION}\n`);
      expect(run.stderr).toBe("");
    },
  );

  // Commander's own refusals exit 1 by default, a code the contract does not
  // use: a refusal is a tool error like any other, 2. With a token in the
  // environment, the refusal can only be Commander's.
  it("exits 2 on a command or option it does not have, saying which", async () => {
    const command = await ephor(["frobnicate"], { EPHOR_TOKEN: TOKEN });
    const option = await ephor(["status", "--nope"], { EPHOR_TOKEN: TOKEN });

    expect(command.code).toBe(2);
    expect(command.stderr).toMatch(/unknown command 'frobnicate'/);
    expect(option.code).toBe(2);
    expect(option.stderr).toMatch(/unknown option '--nope'/);
    expect(command.stdout + option.stdout).toBe("");
  });

  it("exits 2 with the usage when given nothing to do", async () => {
    const run = await ephor([], { EPHOR_TOKEN: TOKEN });

    expect(run.code).toBe(2);
    expect(run.stdout).toBe("");
    expect(run.stderr).toMatch(/Usage: ephor/);
  });
});

describe("ephor with a cli.yaml naming a remote collector", () => {
  const fakeSsh = fakeSshDirectory();

  /** A config directory whose cli.yaml points the client through ssh. */
  function remoteSetup(apiPort: number) {
    const directory = mkdtempSync(join(tmpdir(), "ephor-remote-"));
    cleanups.push(async () => rmSync(directory, { recursive: true }));
    writeFileSync(
      join(directory, "cli.yaml"),
      `remote: bastion\ntoken: ${TOKEN}\napiPort: ${apiPort}\n`,
      { mode: 0o600 },
    );

    return {
      EPHOR_CONFIG: join(directory, "config.yaml"),
      PATH: `${fakeSsh}:/usr/bin:/bin`,
    };
  }

  it("asks the collector through the tunnel, and leaves no ssh behind", async () => {
    const state = stateOf({ name: "achilles", status: "warn" });
    const collector = await collectorOf(state);
    cleanups.push(collector.close);

    const run = await ephor(
      ["status", "--json"],
      remoteSetup(Number(new URL(collector.url).port)),
    );

    expect(run.code).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual(state);
    expect(collector.requests[0]?.authorization).toBe(`Bearer ${TOKEN}`);
    expect(fakeSshRunning(fakeSsh)).toBe(0);
  });

  it("does not repeat a remote check when the API received the POST and closed the pipe", async () => {
    const requests: {
      method: string | undefined;
      token: string | undefined;
    }[] = [];
    const collector = createServer((request) => {
      requests.push({
        method: request.method,
        token: request.headers.authorization,
      });
      request.resume();
      request.once("end", () => request.socket.resetAndDestroy());
    });
    await new Promise<void>((resolve) =>
      collector.listen(0, "127.0.0.1", resolve),
    );
    cleanups.push(() => closed(collector));
    const environment = remoteSetup(
      (collector.address() as { port: number }).port,
    );
    const log = join(dirname(environment.EPHOR_CONFIG), "ssh.jsonl");

    const run = await ephor(["check", "--json"], {
      ...environment,
      FAKE_SSH_LOG: log,
    });

    expect(run.code).toBe(2);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("cannot reach bastion over ssh");
    expect(requests).toEqual([{ method: "POST", token: `Bearer ${TOKEN}` }]);
    const calls = readFileSync(log, "utf8")
      .trimEnd()
      .split("\n")
      .map((line): string[] => JSON.parse(line));
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("-W");
  });

  // The kernel closes the pipe when the CLI cannot run its cleanup.
  it("leaves no ssh behind even when killed with SIGKILL mid-request", async () => {
    // Takes the request and never answers: ephor waits on it.
    const silent = createServer(() => undefined);
    await new Promise<void>((resolve) =>
      silent.listen(0, "127.0.0.1", resolve),
    );
    cleanups.push(async () => {
      silent.closeAllConnections();
      await new Promise<void>((resolve) => silent.close(() => resolve()));
    });
    const port = (silent.address() as { port: number }).port;

    const child = spawn(process.execPath, [BINARY, "status", "--json"], {
      env: remoteSetup(port),
      stdio: "ignore",
    });
    await expect.poll(() => fakeSshRunning(fakeSsh), { timeout: 5000 }).toBe(1);

    child.kill("SIGKILL");
    await expect.poll(() => fakeSshRunning(fakeSsh), { timeout: 5000 }).toBe(0);
  });
});

// Never probe from here for a remote collector: other keys, other route.
describe("ephor check with nothing serving on the remote", () => {
  const fakeSsh = fakeSshDirectory();
  const fakeEphor = fakeEphorDirectory(BINARY);

  /**
   * cli.yaml names a remote whose API port nobody serves; ssh runs the
   * remote's commands here, its config "there". No token there: its own
   * check must not ask a daemon this machine may be running.
   */
  async function setup(options: { withEphor?: boolean } = {}) {
    const here = mkdtempSync(join(tmpdir(), "ephor-here-"));
    const there = mkdtempSync(join(tmpdir(), "ephor-there-"));
    cleanups.push(async () => {
      rmSync(here, { recursive: true });
      rmSync(there, { recursive: true });
    });
    const nobody = Number(new URL(await closedPortUrl()).port);
    writeFileSync(
      join(here, "cli.yaml"),
      `remote: bastion\ntoken: ${TOKEN}\napiPort: ${nobody}\n`,
      { mode: 0o600 },
    );
    // Its node's ssh fails at once: nothing leaves the machine.
    writeFileSync(
      join(there, "config.yaml"),
      [
        "nodes:",
        "  - name: achilles",
        "    host: 203.0.113.10",
        "    ssh: unreachable.test",
        "probes:",
        "  reachability: { enabled: false }",
        "  system: { retries: 0, timeout: 2s }",
        "",
      ].join("\n"),
    );

    return {
      EPHOR_CONFIG: join(here, "config.yaml"),
      FAKE_REMOTE_CONFIG: join(there, "config.yaml"),
      PATH: [
        fakeSsh,
        ...(options.withEphor === false ? [] : [fakeEphor]),
        "/usr/bin",
        "/bin",
      ].join(":"),
    };
  }

  it("runs it there over ssh, saying so, and prints its answer", async () => {
    const run = await ephor(["check", "--json"], await setup());

    expect(run.code).toBe(0);
    expect(run.stderr).toContain(
      "no `ephor serve` on bastion: ran once there over ssh, nothing recorded",
    );
    expect(run.stderr).toContain("bastion: checking every node: every probe");
    const response = JSON.parse(run.stdout) as CheckResponse;
    expect(response).toMatchObject({ complete: true, pending: [] });
    expect(response.nodes.map((node) => node.name)).toEqual(["achilles"]);
    expect(response.nodes[0]?.reasons.join("\n")).toContain(
      "Could not resolve hostname unreachable.test",
    );
  });

  it("does not print even complete stderr lines from an oversized remote check", async () => {
    const env = await setup();
    const directory = mkdtempSync(join(tmpdir(), "ephor-large-check-"));
    cleanups.push(async () =>
      rmSync(directory, { recursive: true, force: true }),
    );
    writeFileSync(
      join(directory, "ephor"),
      `#!/bin/sh
exec "${process.execPath}" -e 'process.stderr.write("fixture-private\\n" + "x".repeat(1048576));'
`,
      { mode: 0o700 },
    );
    const run = await ephor(["check", "--json"], {
      ...env,
      PATH: `${directory}:${env.PATH}`,
    });
    expect(run.code).toBe(2);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("SSH command stderr exceeds 1048576 bytes");
    expect(run.stderr).not.toContain("fixture-private");
  });

  it.runIf(process.platform !== "win32")(
    "stops a remote check ignoring stdin when the CLI is killed",
    async () => {
      const env = await setup();
      const directory = mkdtempSync(join(tmpdir(), "ephor-check-death-"));
      const server = createSocketServer();
      cleanups.push(async () => {
        server.close();
        rmSync(directory, { recursive: true, force: true });
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string")
        throw new Error("expected a loopback port");
      writeFileSync(
        join(directory, "ephor"),
        `#!/bin/sh
exec "${process.execPath}" -e '
  const socket = require("node:net").connect(${address.port}, "127.0.0.1");
  socket.once("close", () => process.exit(0));
  setTimeout(() => process.exit(1), 8000);
'
`,
        { mode: 0o700 },
      );
      const child = spawn(process.execPath, [BINARY, "check", "--json"], {
        env: { ...env, PATH: `${directory}:${env.PATH}` },
        stdio: "ignore",
      });
      try {
        const [socket] = await once(server, "connection", {
          signal: AbortSignal.timeout(3500),
        });
        try {
          child.kill("SIGKILL");
          await expect.poll(() => socket.destroyed).toBe(true);
          await expect.poll(() => fakeSshRunning(fakeSsh)).toBe(0);
        } finally {
          socket.destroy();
        }
      } finally {
        child.kill("SIGKILL");
      }
    },
  );

  it("draws the table here from the answer, past a login banner", async () => {
    const run = await ephor(["check", "achilles", "--probe", "system"], {
      ...(await setup()),
      FAKE_REMOTE_BANNER: "Welcome to bastion! nvm loaded",
    });

    expect(run.code).toBe(0);
    expect(run.stdout).toMatch(/^NODE\s+LOAD/);
    expect(run.stdout).toContain("! achilles");
    expect(run.stdout).not.toContain("Welcome");
  });

  it("prefixes and cleans remote check diagnostics, including a partial last line", async () => {
    const environment = await setup({ withEphor: false });
    const bin = mkdtempSync(join(tmpdir(), "ephor-check-stderr-"));
    cleanups.push(async () => rmSync(bin, { recursive: true, force: true }));
    writeFileSync(
      join(bin, "ephor"),
      '#!/bin/sh\nprintf "%s" "$FAKE_CHECK_STDERR" >&2\nexit 127\n',
      { mode: 0o755 },
    );

    const run = await ephor(["check", "--plain"], {
      ...environment,
      PATH: `${bin}:${environment.PATH}`,
      FAKE_CHECK_STDERR: "remote diagnostic\r\u001b[2K\nfollow\u202eup",
    });

    expect(run.code).toBe(2);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain(
      "bastion: remote diagnostic  [2K\nbastion: follow up\n",
    );
    expect(run.stderr).toContain("ssh (follow up): install ephor there");
    expect(run.stderr.replaceAll("\n", "")).not.toMatch(/[\p{Cc}\p{Cf}]/u);
  });

  // The name reaches the remote shell intact, quote and dash included.
  it("exits 2 with the remote's own words for a node it does not have", async () => {
    const run = await ephor(["check", "--", "-hec'tor"], await setup());

    expect(run.code).toBe(2);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain(`bastion: unknown node "-hec'tor"`);
    expect(run.stderr).toContain("`ephor check` on bastion exited 2");
  });

  it("passes the probes named, or skipped, on to the check there", async () => {
    const named = await ephor(
      ["check", "--probe", "system,reachability", "--json"],
      await setup(),
    );
    const skipped = await ephor(
      ["check", "--skip", "reachability", "--json"],
      await setup(),
    );

    expect(named.code).toBe(0);
    expect(named.stderr).toContain(
      "bastion: checking every node: system, reachability",
    );
    // The answer there says what did not run; it reaches this side intact.
    expect((JSON.parse(named.stdout) as CheckResponse).notRun).toEqual([
      { node: "achilles", probe: "reachability", disabledReason: "config" },
    ]);
    expect(skipped.code).toBe(0);
    expect(skipped.stderr).toContain(
      "bastion: checking every node: every probe but reachability",
    );
  });

  // Measured on a live host: an ephor from before --skip says this.
  it("says to update ephor there when it does not know --skip", async () => {
    const older = mkdtempSync(join(tmpdir(), "ephor-older-remote-"));
    cleanups.push(async () => rmSync(older, { recursive: true }));
    writeFileSync(
      join(older, "ephor"),
      [
        "#!/bin/sh",
        'if [ "$1" = "--version" ]; then echo 0.0.0-old; exit 0; fi',
        "echo \"error: unknown option '--skip'\" >&2",
        "exit 1",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const environment = await setup({ withEphor: false });

    const run = await ephor(["check", "--skip", "reachability"], {
      ...environment,
      PATH: `${older}:${environment.PATH}`,
    });

    expect(run.code).toBe(2);
    expect(run.stderr).toContain("bastion: error: unknown option '--skip'");
    expect(run.stderr).toContain("bastion has ephor 0.0.0-old");
    expect(run.stderr).toContain("ssh -- bastion npm i -g ephorate@");
  });

  // Its JSON parses as a check, but would draw rows with no names.
  it("says to update ephor there when it names nodes the old way", async () => {
    const older = mkdtempSync(join(tmpdir(), "ephor-older-remote-"));
    cleanups.push(async () => rmSync(older, { recursive: true }));
    const oldAnswer = JSON.stringify({
      now: 0,
      nodes: [{ node: "achilles", status: "ok" }],
      startedAt: 0,
      complete: true,
      pending: [],
    });
    writeFileSync(
      join(older, "ephor"),
      [
        "#!/bin/sh",
        'if [ "$1" = "--version" ]; then echo 0.0.0-old; exit 0; fi',
        `echo '${oldAnswer}'`,
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const environment = await setup({ withEphor: false });

    const run = await ephor(["check"], {
      ...environment,
      PATH: `${older}:${environment.PATH}`,
    });

    expect(run.code).toBe(2);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("bastion has ephor 0.0.0-old");
  });

  it("exits 2 saying where PATH goes when ephor is not on it there", async () => {
    const run = await ephor(["check"], await setup({ withEphor: false }));

    expect(run.code).toBe(2);
    expect(run.stderr).toContain(
      "ephor or node is not on bastion's PATH for commands run over ssh",
    );
  });
});

describe("ephor init", () => {
  // Step 0 as the docs will tell it: init, then check says what is missing.
  it("writes the config and the token, then check asks for nodes", async () => {
    const directory = mkdtempSync(join(tmpdir(), "ephor-init-"));
    cleanups.push(async () => rmSync(directory, { recursive: true }));
    const config = join(directory, "config.yaml");

    const first = await ephor(["init", "--config", config]);
    const again = await ephor(["init", "--config", config]);
    const check = await ephor(["check", "--config", config], {
      EPHOR_API_URL: await closedPortUrl(),
    });

    expect(first.code).toBe(0);
    expect(first.stdout).toContain(`created ${config}`);
    expect(again.code).toBe(0);
    expect(again.stdout).toContain(`kept ${config}: already there`);
    expect(check.code).toBe(2);
    expect(check.stderr).toContain(
      "at least one node: list yours under `nodes:`",
    );
  });
});

describe("ephor watch", () => {
  it("exits 2 when stdout is not a terminal, and names status instead", async () => {
    const run = await ephor(["watch"], {
      EPHOR_API_URL: "http://127.0.0.1:1",
      EPHOR_TOKEN: TOKEN,
    });

    expect(run.code).toBe(2);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("ephor status");
  });

  it("exits 2 on a --notify-on it does not know, listing the levels", async () => {
    const run = await ephor(["watch", "--notify-on", "loud"], {
      EPHOR_TOKEN: TOKEN,
    });

    expect(run.code).toBe(2);
    expect(run.stderr).toContain(
      '--notify-on must be one of warn, critical, got "loud"',
    );
  });

  it.each(["0.5", "0", "86401"])(
    "exits 2 on --interval %s, saying what it takes",
    async (interval) => {
      const run = await ephor(["watch", "--interval", interval], {
        EPHOR_TOKEN: TOKEN,
      });

      expect(run.code).toBe(2);
      expect(run.stderr).toContain("--interval must be whole seconds");
    },
  );
});

describe("ephor with a reader that stops early", () => {
  // The pipe holds 64 KB and the first read takes 64 KB more: an answer
  // under 128 KB can be written in full before the reader leaves, and no
  // EPIPE ever happens. 2000 nodes without metrics are ~400 KB.
  it("exits 0 and says nothing when the pipe closes under a big answer", async () => {
    const fleet = Array.from({ length: 2000 }, (_, index) => ({
      name: `node-${index}`,
      status: "ok" as const,
    }));
    const state = stateOf(...fleet);
    expect(JSON.stringify(state, null, 2).length).toBeGreaterThan(256 * 1024);
    const collector = await collectorOf(state);
    cleanups.push(collector.close);

    const child = spawn(process.execPath, [BINARY, "status", "--json"], {
      env: { EPHOR_API_URL: collector.url, EPHOR_TOKEN: TOKEN },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stderr: Buffer[] = [];
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));

    // `head -c 1`: one chunk read, then the reading end is closed.
    child.stdout.once("data", () => child.stdout.destroy());

    const code = await new Promise<number | null>((resolve) =>
      child.on("close", resolve),
    );

    expect(code).toBe(0);
    expect(Buffer.concat(stderr).toString()).toBe("");
  });
});

describe("ephor ack", () => {
  const acknowledgement: Acknowledgement = {
    node: "achilles",
    note: "ports are firewalled",
    since: 1_800_000_000,
    until: 1_800_000_000 + 3 * 86_400,
    status: "warn",
    untilOk: false,
  };

  async function ackWith(
    words: string[],
    behaviour: Parameters<typeof collectorOf>[1],
  ) {
    const collector = await collectorOf(stateOf(), behaviour);
    cleanups.push(collector.close);
    const run = await ephor(["ack", ...words], {
      EPHOR_API_URL: collector.url,
      EPHOR_TOKEN: TOKEN,
    });

    return { run, requests: collector.requests };
  }

  it("sends the note, the end in seconds, and the kind; says what was stored", async () => {
    const { run, requests } = await ackWith(
      ["achilles", "--note", "ports are firewalled", "--for", "3d"],
      { acknowledge: { acknowledgement } },
    );

    expect(run.code).toBe(0);
    expect(run.stdout).toBe(
      "acknowledged achilles (warn) until its status changes, 3d at most: " +
        "ports are firewalled\n",
    );
    expect(run.stderr).toBe("");
    expect(requests.map((request) => request.method)).toEqual(["PUT"]);
    expect(JSON.parse(requests[0]?.body ?? "")).toEqual({
      note: "ports are firewalled",
      duration: 3 * 86_400,
    });
  });

  it("asks for the sticky kind with --until-ok, and says so", async () => {
    const sticky: Acknowledgement = {
      node: "achilles",
      since: 1,
      status: "critical",
      untilOk: true,
    };
    const { run, requests } = await ackWith(["achilles", "--until-ok"], {
      acknowledge: { acknowledgement: sticky },
    });

    expect(run.code).toBe(0);
    expect(run.stdout).toBe(
      "acknowledged achilles (critical) until it is ok\n",
    );
    expect(JSON.parse(requests[0]?.body ?? "")).toEqual({ untilOk: true });
  });

  it("prints an end that is not a whole unit as it is", async () => {
    const { run } = await ackWith(["achilles", "--for", "90m"], {
      acknowledge: {
        acknowledgement: { ...acknowledgement, until: 1_800_000_000 + 5400 },
      },
    });

    expect(run.stdout).toContain(", 1h 30m at most:");
  });

  it("prints the collector's answer with --json", async () => {
    const { run } = await ackWith(["achilles", "--json"], {
      acknowledge: { acknowledgement },
    });

    expect(run.code).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ acknowledgement });
  });

  it("cleans displayed acknowledgement fields while preserving the name in requests and JSON", async () => {
    const node = "edge\nwest";
    const answer = {
      acknowledgement: {
        ...acknowledgement,
        node,
        note: "ports\r\u001b[2K\nreview\u2028later\u202e",
      },
    };
    const stored = await ackWith([node], { acknowledge: answer });
    const cleared = await ackWith([node, "--clear"], { unacknowledge: answer });
    const json = await ackWith([node, "--json"], { acknowledge: answer });

    expect(stored.run.code).toBe(0);
    expect(stored.run.stdout).toBe(
      "acknowledged edge west (warn) until its status changes, 3d at most: ports  [2K review later \n",
    );
    expect(stored.requests[0]?.url).toBe("/api/nodes/edge%0Awest/ack");
    expect(cleared.run.code).toBe(0);
    expect(cleared.run.stdout).toBe(
      "cleared the acknowledgement of edge west (warn): ports  [2K review later \n",
    );
    expect(json.run.code).toBe(0);
    expect(JSON.parse(json.run.stdout)).toEqual(answer);
  });

  it("redacts the token and prints rejected API text on one line", async () => {
    const { run } = await ackWith(["hector"], {
      acknowledge: {
        status: 409,
        error: `denied ${TOKEN}\r\u001b[2K\nremote note\u2028here\u202e`,
      },
    });

    expect(run.code).toBe(2);
    expect(run.stdout).toBe("");
    expect(run.stderr).toMatch(
      /^the collector at [^\n]+ answered 409: denied \[redacted\] {2}\[2K remote note here \n$/,
    );
    expect(run.stderr).not.toContain(TOKEN);
  });

  it("clears one, and says which", async () => {
    const { run, requests } = await ackWith(["achilles", "--clear"], {
      unacknowledge: { acknowledgement },
    });

    expect(run.code).toBe(0);
    expect(run.stdout).toBe(
      "cleared the acknowledgement of achilles (warn): ports are firewalled\n",
    );
    expect(requests.map((request) => request.method)).toEqual(["DELETE"]);
  });

  // The goal of --clear is "none left": already met is not a failure.
  it("exits 0 clearing a node that had none", async () => {
    const { run } = await ackWith(["achilles", "--clear"], {
      unacknowledge: { acknowledgement: null },
    });

    expect(run.code).toBe(0);
    expect(run.stdout).toBe("achilles had no acknowledgement\n");
  });

  it("exits 2 with the collector's words for an unknown node or an ok one", async () => {
    for (const [words, behaviour, error] of [
      [
        ["hector"],
        { acknowledge: { status: 404, error: 'unknown node "hector"' } },
        'unknown node "hector"',
      ],
      [
        ["hector", "--clear"],
        { unacknowledge: { status: 404, error: 'unknown node "hector"' } },
        'unknown node "hector"',
      ],
      [
        ["achilles"],
        {
          acknowledge: {
            status: 409,
            error: "achilles is ok: nothing to acknowledge",
          },
        },
        "achilles is ok: nothing to acknowledge",
      ],
    ] as const) {
      const { run } = await ackWith([...words], behaviour);

      expect(run.code).toBe(2);
      expect(run.stdout).toBe("");
      expect(run.stderr).toContain(error);
    }
  });

  it("refuses a bad flag before asking the collector, naming the flag", async () => {
    for (const [words, message] of [
      [["--for", "3dd"], /--for: Expected 30, 30s/],
      [["--for", "0"], /--for: duration must be between/],
      [["--note", "two\nlines"], /--note: note must be one line/],
      [["--clear", "--until-ok"], /--clear removes the acknowledgement/],
    ] as const) {
      const { run, requests } = await ackWith(["achilles", ...words], {});

      expect(run.code).toBe(2);
      expect(run.stderr).toMatch(message);
      expect(requests).toEqual([]);
    }
  });
});
