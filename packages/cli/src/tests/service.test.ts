import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { endianness, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  apiListenerStatus,
  ownsApiListener,
  unitText,
} from "../commands/service";
import { ephor } from "./run-binary";
import { closed, closedPortUrl, TOKEN } from "./test-server";

describe("the service's unit", () => {
  it("starts this node with this ephor, on this config, and not again on exit 2", () => {
    const text = unitText({
      nodePath: "/home/bruce/.local/node/bin/node",
      scriptPath:
        "/home/bruce/.local/node/lib/node_modules/ephorate/bin/ephor.js",
      configPath: "/home/bruce/.config/ephor/config.yaml",
      logPath: "/home/bruce/.local/state/ephor/serve.log",
    });

    expect(text).toContain(
      "StandardOutput=append:/home/bruce/.local/state/ephor/serve.log\n",
    );
    expect(text).toMatch(/^# Written by `ephor service install`/);
    expect(text).toContain(
      'ExecStart="/home/bruce/.local/node/bin/node" "/home/bruce/.local/node/lib/node_modules/ephorate/bin/ephor.js" serve\n',
    );
    expect(text).toContain(
      'Environment="EPHOR_CONFIG=/home/bruce/.config/ephor/config.yaml"\n',
    );
    expect(text).toContain("Restart=on-failure\n");
    expect(text).toContain("RestartPreventExitStatus=2\n");
    expect(text).toContain("WantedBy=default.target\n");
  });

  // `%` doubled everywhere; `$` only in ExecStart, measured on systemd 252.
  it("keeps a path with a space, a quote, % or $ as it is", () => {
    const text = unitText({
      nodePath: "/opt/my node/bin/node",
      scriptPath: '/opt/$a"b/ephor.js',
      configPath: "/srv/100%/$HOME/config.yaml",
      logPath: "/srv/100%/serve.log",
    });

    expect(text).toContain(
      'ExecStart="/opt/my node/bin/node" "/opt/$$a\\"b/ephor.js" serve',
    );
    expect(text).toContain(
      'Environment="EPHOR_CONFIG=/srv/100%%/$HOME/config.yaml"',
    );
    expect(text).toContain("StandardOutput=append:/srv/100%%/serve.log");
  });
});

describe("the service's API listener", () => {
  it("distinguishes a port with a foreign listener from a free one", async () => {
    const listener = createServer();
    await new Promise<void>((resolve) =>
      listener.listen(0, "127.0.0.1", resolve),
    );
    const port = (listener.address() as AddressInfo).port;
    try {
      await expect(apiListenerStatus(port, "127.0.0.1")).resolves.toBe(
        "occupied",
      );
    } finally {
      await closed(listener);
    }

    await expect(apiListenerStatus(port, "127.0.0.1")).resolves.toBe("free");
  });

  it("requires the listening socket to belong to the service process", () => {
    const processDirectory = mkdtempSync(join(tmpdir(), "ephor-proc-"));
    try {
      mkdirSync(join(processDirectory, "fd"));
      mkdirSync(join(processDirectory, "net"));
      symlinkSync("socket:[12345]", join(processDirectory, "fd", "18"));
      const table = join(processDirectory, "net", "tcp");
      const ipv4Loopback = endianness() === "LE" ? "0100007F" : "7F000001";
      writeFileSync(
        table,
        `0: ${ipv4Loopback}:7D7C 00000000:0000 0A 00000000:00000000 00:00000000 00000000 1000 0 12345 1\n`,
      );

      expect(ownsApiListener(processDirectory, 32124)).toBe(true);
      expect(ownsApiListener(processDirectory, 31556)).toBe(false);

      const ipv6Loopback =
        endianness() === "LE"
          ? "00000000000000000000000001000000"
          : "00000000000000000000000000000001";
      writeFileSync(
        join(processDirectory, "net", "tcp6"),
        `0: ${ipv6Loopback}:7D7C 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000 1000 0 34567 1\n`,
      );
      expect(ownsApiListener(processDirectory, 32124)).toBe(true);
      expect(ownsApiListener(processDirectory, 32124, "::1")).toBe(false);
      expect(ownsApiListener(processDirectory, 32124, "0.0.0.0")).toBe(false);

      // Another process in the namespace is listening on this port.
      writeFileSync(
        table,
        `0: ${ipv4Loopback}:7D7C 00000000:0000 0A 00000000:00000000 00:00000000 00000000 1000 0 23456 1\n`,
      );
      expect(ownsApiListener(processDirectory, 32124)).toBe(false);
    } finally {
      rmSync(processDirectory, { recursive: true, force: true });
    }
  });
});

describe("ephor service", () => {
  it.runIf(process.platform !== "linux")(
    "exits 2 where there is no systemd, saying what to do instead",
    async () => {
      const install = await ephor(["service", "install"]);
      const uninstall = await ephor(["service", "uninstall"]);

      for (const run of [install, uninstall]) {
        expect(run.code).toBe(2);
        expect(run.stderr).toContain("`ephor service` needs systemd");
      }
    },
  );
});

describe.runIf(process.platform !== "win32")("service diagnostics", () => {
  const directories: string[] = [];
  const detail = "command refused\r\u001b[2K\nextra\u2028detail\u202e here";
  const cleanDetail = "command refused  [2K extra detail  here";

  afterEach(() => {
    for (const directory of directories.splice(0))
      rmSync(directory, { recursive: true, force: true });
  });

  async function fixture() {
    // Keep a single PATH entry and a log path without whitespace.
    const temporary = tmpdir();
    const base =
      /\s/.test(temporary) || temporary.includes(delimiter)
        ? "/tmp"
        : temporary;
    const root = mkdtempSync(join(base, "ephor-service-output-"));
    directories.push(root);
    const configPath = join(root, "config with spaces.yaml");
    const unit = join(root, "systemd/user/ephor.service");
    const log = join(root, "ephor/serve.log");
    const port = new URL(await closedPortUrl()).port;
    writeFileSync(configPath, `api:\n  port: ${port}\n`);
    writeFileSync(join(root, "token"), `${TOKEN}\n`, { mode: 0o600 });

    const preload = join(root, "linux.cjs");
    writeFileSync(
      preload,
      'Object.defineProperty(process, "platform", { value: "linux" });\n',
    );
    writeFileSync(
      join(root, "systemctl"),
      `#!/bin/sh
[ "$1" = "--user" ] || exit 99
if [ "$2" = "is-active" ] && [ ! -f "$HOME/restarted" ]; then
  printf 'inactive\\n'
  exit 3
fi
if [ "$2" = "$FIXTURE_FAIL_STEP" ]; then
  printf '%s\\n' "$FIXTURE_DETAIL" >&2
  exit 1
fi
case "$2" in
  show-environment) printf 'XDG_CONFIG_HOME=%s\\nXDG_STATE_HOME=%s\\n' "$HOME" "\${FIXTURE_STATE_HOME:-$HOME}";;
  is-active) printf '%s\\n' "\${FIXTURE_STATE:-failed}";;
  show) printf '%s\\n' "\${FIXTURE_RESTARTS:-0}";;
  restart) : > "$HOME/restarted";;
  daemon-reload|enable) exit 0;;
  *) exit 99;;
esac
`,
      { mode: 0o700 },
    );

    return {
      root,
      log,
      unit,
      configPath,
      environment: {
        HOME: root,
        XDG_CONFIG_HOME: root,
        PATH: root,
        NODE_OPTIONS: `--require=${JSON.stringify(preload)}`,
        FIXTURE_DETAIL: detail,
      },
    };
  }

  it.each([
    ["install", "show-environment", "here: "],
    ["install", "daemon-reload", "systemctl --user daemon-reload failed: "],
    ["install", "enable", "systemctl --user enable ephor.service failed: "],
    ["uninstall", "disable", "failed, nothing removed: "],
  ] as const)(
    "keeps stderr in one diagnostic when %s gets an error from %s",
    async (command, step, label) => {
      const { unit, log, configPath, environment } = await fixture();
      mkdirSync(join(environment.HOME, "ephor"));
      writeFileSync(log, "unrelated previous startup\n");
      if (command === "uninstall") {
        mkdirSync(join(environment.HOME, "systemd/user"), { recursive: true });
        writeFileSync(
          unit,
          unitText({
            nodePath: "/usr/bin/node",
            scriptPath: "/bin/ephor",
            configPath,
            logPath: log,
          }),
        );
      }

      const result = await ephor(
        [
          "service",
          command,
          ...(command === "install" ? ["--config", configPath] : []),
        ],
        { ...environment, FIXTURE_FAIL_STEP: step },
      );

      expect(result.code).toBe(2);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain(`${label}${cleanDetail}\n`);
      expect(result.stderr.trimEnd().split("\n")).toHaveLength(1);
      if (command === "uninstall") expect(existsSync(unit)).toBe(true);
    },
  );

  describe.each([
    [
      "restart",
      `systemctl --user restart ephor.service failed: ${cleanDetail}`,
    ],
    ["verification", "service state is failed"],
  ] as const)("startup failure during %s", (step, reason) => {
    it("shows the last 15 log lines with safe text and leaves the file intact", async () => {
      const { root, log, configPath, environment } = await fixture();
      mkdirSync(join(root, "ephor"));
      const old = Array.from({ length: 16 }, (_, index) => `line ${index}`);
      const text = `${[...old, detail].join("\n")}\n\n\n`;
      writeFileSync(log, text);

      const result = await ephor(
        ["service", "install", "--config", configPath],
        {
          ...environment,
          FIXTURE_FAIL_STEP: step,
        },
      );

      expect(result.code).toBe(2);
      expect(result.stdout).toBe(
        [
          ...old.slice(5).map((line) => `  ${line}`),
          "  command refused  [2K",
          "  extra detail  here",
          "  ",
          "  ",
          "",
        ].join("\n"),
      );
      expect(result.stderr).toBe(
        `ephor.service did not start: ${reason}; the last lines of ${log} are above\n`,
      );
      expect(readFileSync(log)).toEqual(Buffer.from(text));
    });

    it.each(["missing", "empty", "directory"])(
      "preserves the startup failure when the log is %s",
      async (kind) => {
        const { root, log, configPath, environment } = await fixture();
        mkdirSync(join(root, "ephor"));
        if (kind === "directory") mkdirSync(log);
        if (kind === "empty") writeFileSync(log, "");

        const result = await ephor(
          ["service", "install", "--config", configPath],
          {
            ...environment,
            FIXTURE_FAIL_STEP: step,
          },
        );

        expect(result.code).toBe(2);
        expect(result.stdout).toBe("");
        expect(result.stderr).toContain(
          `ephor.service did not start: ${reason}`,
        );
        expect(result.stderr).not.toContain("above");
        if (kind === "directory") {
          expect(result.stderr).toContain(`cannot read ${log}`);
          expect(result.stderr).toContain("EISDIR");
        } else {
          expect(result.stderr).toContain(`${log} is ${kind}`);
        }
      },
    );
  });

  it("counts empty lines in the tail of a nonempty log", async () => {
    const { root, log, configPath, environment } = await fixture();
    mkdirSync(join(root, "ephor"));
    writeFileSync(log, `older entry\n${"\n".repeat(15)}`);

    const result = await ephor(
      ["service", "install", "--config", configPath],
      environment,
    );

    expect(result.code).toBe(2);
    expect(result.stdout).toBe("  \n".repeat(15));
    expect(result.stderr).toContain(`the last lines of ${log} are above`);
  });

  it.each([
    [
      "is-active",
      `systemctl --user is-active ephor.service failed: ${cleanDetail}`,
    ],
    [
      "show",
      `systemctl --user show ephor.service --property NRestarts --value failed: ${cleanDetail}`,
    ],
    ["restarted", "systemd restarted the service during startup"],
    ["malformed", "systemctl returned an invalid NRestarts value"],
  ])(
    "keeps the reason when checking the service fails: %s",
    async (step, reason) => {
      const { root, log, configPath, environment } = await fixture();
      mkdirSync(join(root, "ephor"));
      writeFileSync(log, "startup detail");

      const result = await ephor(
        ["service", "install", "--config", configPath],
        {
          ...environment,
          FIXTURE_STATE: "active",
          FIXTURE_FAIL_STEP: step,
          FIXTURE_RESTARTS: step === "malformed" ? "?" : "1",
        },
      );

      expect(result.code).toBe(2);
      expect(result.stdout).toBe("  startup detail\n");
      expect(result.stderr).toContain(`ephor.service did not start: ${reason}`);
    },
  );

  it("shows a missing config path on one diagnostic line", async () => {
    const { root, environment, unit } = await fixture();
    const result = await ephor(
      ["service", "install", "--config", join(root, "bad\r\u202e config.yaml")],
      environment,
    );

    expect(result.code).toBe(2);
    expect(result.stderr).toBe(
      `no config at ${join(root, "bad   config.yaml")}: run \`ephor init\` here first\n`,
    );
    expect(existsSync(unit)).toBe(false);
  });

  it("cleans the path in a native filesystem failure without printing a stack", async () => {
    const { root, configPath, environment, unit } = await fixture();
    const stateHome = join(root, "bad\u001b[2Kstate");
    writeFileSync(stateHome, "not a directory");

    const result = await ephor(["service", "install", "--config", configPath], {
      ...environment,
      FIXTURE_STATE_HOME: stateHome,
    });

    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(join(root, "bad [2Kstate"));
    expect(result.stderr).not.toContain("\u001b");
    expect(result.stderr.trimEnd().split("\n")).toHaveLength(1);
    expect(readFileSync(stateHome, "utf8")).toBe("not a directory");
    expect(existsSync(unit)).toBe(false);
  });
});
