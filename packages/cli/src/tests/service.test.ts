import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { endianness, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  apiListenerStatus,
  ownsApiListener,
  unitText,
} from "../commands/service";
import { ephor } from "./run-binary";
import { closed } from "./test-server";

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
