import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  authorizationIn,
  authorizeScript,
  destinationIn,
  hostKeysIn,
  installScript,
  KEY_SCRIPT,
  NO_HOST_KEY_EXIT,
  type NodeAccess,
  publicKeyIn,
  verifiedIn,
} from "../access-scripts";

/**
 * The scripts run as they would there, by the real `sh`, in a home of
 * their own: nothing touches this machine's ~/.ssh.
 */
const homes: string[] = [];

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true });
});

function home(): string {
  const path = mkdtempSync(join(tmpdir(), "ephor-home-"));
  homes.push(path);
  return path;
}

function run(script: string, environment: Record<string, string>) {
  return spawnSync("sh", ["-c", script], {
    encoding: "utf8",
    env: { PATH: "/usr/bin:/bin", ...environment },
  });
}

const KEY = { type: "ssh-ed25519", body: "AAAAC3NzaC1lZDI1NTE5AAAAIExample" };

const access: NodeAccess = {
  alias: "achilles",
  destination: { hostname: "203.0.113.10", port: 3948, user: "bruce" },
  hostKeys: ["ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHost"],
};

function hostsFile(hosts: string): string {
  return `hosts-${createHash("sha256").update(hosts).digest("hex")}.known_hosts`;
}

const HOSTS = "[203.0.113.10]:3948 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHost\n";
const INCLUDE = "Include ephor/*.conf\n";

const HOST_BLOCK = [
  "# Written by `ephor setup-access`; rewritten on each run.",
  "Host achilles",
  "  HostName 203.0.113.10",
  "  Port 3948",
  "  User bruce",
  "  IdentityFile ~/.ssh/ephor/id_ed25519",
  "  IdentitiesOnly yes",
  `  UserKnownHostsFile ~/.ssh/ephor/${hostsFile(HOSTS)}`,
  "  UpdateHostKeys no",
  "  CheckHostIP no",
  "",
].join("\n");

describe("the collector's key", () => {
  it("is made once, private to its owner, and its public half printed", () => {
    const HOME = home();

    const first = run(KEY_SCRIPT, { HOME });
    const second = run(KEY_SCRIPT, { HOME });

    expect(first.status).toBe(0);
    const key = publicKeyIn(first.stdout);
    expect(key?.type).toBe("ssh-ed25519");
    expect(publicKeyIn(second.stdout)).toEqual(key);
    expect(statSync(join(HOME, ".ssh")).mode & 0o777).toBe(0o700);
    expect(statSync(join(HOME, ".ssh/ephor/id_ed25519")).mode & 0o777).toBe(
      0o600,
    );
    const config = join(HOME, ".ssh/config");
    expect(readFileSync(config, "utf8")).toBe(INCLUDE);
    expect(statSync(config).mode & 0o777).toBe(0o600);
  });

  it("does not replace a config the operator saves just before publication", () => {
    const HOME = home();
    const bin = join(HOME, "bin");
    mkdirSync(bin);
    const operatorConfig = "Host operator-added\n  User operator\n";
    writeFileSync(
      join(bin, "ln"),
      `#!/bin/sh
set -e
printf '%s' "$OPERATOR_CONFIG" > "$HOME/.ssh/config"
exec /bin/ln "$@"
`,
      { mode: 0o755 },
    );

    const result = run(KEY_SCRIPT, {
      HOME,
      PATH: `${bin}:/usr/bin:/bin`,
      OPERATOR_CONFIG: operatorConfig,
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("without replacing it");
    expect(readFileSync(join(HOME, ".ssh/config"), "utf8")).toBe(
      operatorConfig,
    );
    expect(existsSync(join(HOME, ".ssh/ephor/id_ed25519"))).toBe(false);
  });

  it.each(["Host mine\n  User me\n", `Host mine\n${INCLUDE}`])(
    "requires the Include before other directives (%j)",
    (original) => {
      const HOME = home();
      mkdirSync(join(HOME, ".ssh"), { mode: 0o700 });
      const config = join(HOME, ".ssh/config");
      writeFileSync(config, original);

      const result = run(KEY_SCRIPT, { HOME });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain("add 'Include ephor/*.conf'");
      expect(readFileSync(config, "utf8")).toBe(original);
      expect(existsSync(join(HOME, ".ssh/ephor/id_ed25519"))).toBe(false);
    },
  );

  it("is read past a login banner", () => {
    expect(
      publicKeyIn(`Welcome!\nssh-ed25519 ${KEY.body} ephor@bastion\n`),
    ).toEqual(KEY);
  });
});

describe("letting the collector in on a node", () => {
  function node(): { HOME: string; hostKeys: string } {
    const HOME = home();
    const hostKeys = join(HOME, "etc");
    mkdirSync(hostKeys);
    writeFileSync(
      join(hostKeys, "ssh_host_ed25519_key.pub"),
      "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHost root@node\n",
    );
    return { HOME, hostKeys: join(hostKeys, "ssh_host_*_key.pub") };
  }

  it("adds the key once, with its options, and prints the host keys", () => {
    const { HOME, hostKeys } = node();
    const script = authorizeScript(KEY, "ephor@bastion", hostKeys);

    const first = run(script, { HOME });
    const second = run(script, { HOME });

    expect(first.status).toBe(0);
    expect(authorizationIn(first.stdout)).toBe("added");
    expect(second.status).toBe(0);
    expect(authorizationIn(second.stdout)).toBe("present");
    const file = join(HOME, ".ssh/authorized_keys");
    expect(readFileSync(file, "utf8")).toBe(
      `no-port-forwarding,no-agent-forwarding,no-X11-forwarding,no-pty ssh-ed25519 ${KEY.body} ephor@bastion\n`,
    );
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(hostKeysIn(first.stdout)).toEqual([
      "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHost",
    ]);
  });

  it("keeps a pre-existing optioned key verbatim, but a comment mentioning the key does not count", () => {
    const { HOME, hostKeys } = node();
    mkdirSync(join(HOME, ".ssh"), { mode: 0o700 });
    const file = join(HOME, ".ssh/authorized_keys");
    const unrelated = `ssh-ed25519 AAAAmine references ${KEY.body}\n`;
    writeFileSync(file, unrelated);
    const script = authorizeScript(KEY, "ephor@bastion", hostKeys);
    const result = run(script, { HOME });
    expect(authorizationIn(result.stdout)).toBe("added");
    expect(readFileSync(file, "utf8")).toContain(unrelated);

    const restricted = `command="echo \\"a b\\"",no-pty ${KEY.type} ${KEY.body} installed earlier`;
    writeFileSync(file, restricted);
    const repeated = run(script, { HOME });
    expect(repeated.status).toBe(0);
    expect(authorizationIn(repeated.stdout)).toBe("present");
    expect(readFileSync(file, "utf8")).toBe(restricted);
  });

  it("recognizes an existing key on a CRLF line without changing the file", () => {
    const { HOME, hostKeys } = node();
    mkdirSync(join(HOME, ".ssh"), { mode: 0o700 });
    const file = join(HOME, ".ssh/authorized_keys");
    const existing = `${KEY.type} ${KEY.body}\r\n`;
    writeFileSync(file, existing);

    const result = run(authorizeScript(KEY, "ephor@bastion", hostKeys), {
      HOME,
    });

    expect(result.status).toBe(0);
    expect(authorizationIn(result.stdout)).toBe("present");
    expect(readFileSync(file, "utf8")).toBe(existing);
  });

  it("adds it again when the copy there is commented out", () => {
    const { HOME, hostKeys } = node();
    mkdirSync(join(HOME, ".ssh"), { mode: 0o700 });
    writeFileSync(
      join(HOME, ".ssh/authorized_keys"),
      `# ssh-ed25519 ${KEY.body} ephor@bastion\n`,
    );

    run(authorizeScript(KEY, "ephor@bastion", hostKeys), { HOME });

    expect(
      readFileSync(join(HOME, ".ssh/authorized_keys"), "utf8").split("\n"),
    ).toHaveLength(3);
  });

  it("lets nothing in without a host key to trust the node by", () => {
    const HOME = home();

    const result = run(
      authorizeScript(KEY, "ephor@bastion", join(HOME, "none/*.pub")),
      { HOME },
    );

    expect(result.status).toBe(NO_HOST_KEY_EXIT);
    expect(existsSync(join(HOME, ".ssh/authorized_keys"))).toBe(false);
  });

  it("keeps the keys there, a last one without its newline included", () => {
    const { HOME, hostKeys } = node();
    mkdirSync(join(HOME, ".ssh"), { mode: 0o700 });
    writeFileSync(join(HOME, ".ssh/authorized_keys"), "ssh-ed25519 AAAAmine");

    run(authorizeScript(KEY, "ephor@bastion", hostKeys), { HOME });

    const lines = readFileSync(join(HOME, ".ssh/authorized_keys"), "utf8")
      .trimEnd()
      .split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe("ssh-ed25519 AAAAmine");
    expect(lines[1]).toContain(KEY.body);
  });
});

describe("the collector's ssh files", () => {
  function collectorHome(config = INCLUDE): string {
    const HOME = home();
    mkdirSync(join(HOME, ".ssh/ephor"), { recursive: true, mode: 0o700 });
    writeFileSync(join(HOME, ".ssh/config"), config);
    return HOME;
  }

  /** `ssh` that answers as the test says: no test runs a real login. */
  function stubSsh(succeeds: boolean): string {
    const directory = home();
    writeFileSync(
      join(directory, "ssh"),
      succeeds
        ? "#!/bin/sh\nexit 0\n"
        : '#!/bin/sh\necho "ssh: connect to host 203.0.113.10 port 3948: Operation timed out" >&2\nexit 255\n',
    );
    chmodSync(join(directory, "ssh"), 0o755);
    return directory;
  }

  function installed(HOME: string, succeeds = true) {
    return run(installScript([access]), {
      HOME,
      PATH: `${stubSsh(succeeds)}:/usr/bin:/bin`,
    });
  }

  it("puts the node's Host block and host keys in place once it logs in", () => {
    const HOME = collectorHome();

    const result = installed(HOME);

    expect(result.status).toBe(0);
    expect(readFileSync(join(HOME, ".ssh/ephor/achilles.conf"), "utf8")).toBe(
      HOST_BLOCK,
    );
    expect(
      readFileSync(join(HOME, ".ssh/ephor", hostsFile(HOSTS)), "utf8"),
    ).toBe(HOSTS);
    expect(verifiedIn(result.stdout)).toEqual([
      { alias: "achilles", code: 0, said: "" },
    ]);
  });

  // In the first Include, a block that does not work would hide one that did.
  it("keeps what a node had when the login with the new files fails", () => {
    const HOME = collectorHome();
    writeFileSync(join(HOME, ".ssh/ephor/achilles.conf"), "Host achilles\n");

    const result = installed(HOME, false);

    expect(verifiedIn(result.stdout)).toEqual([
      {
        alias: "achilles",
        code: 255,
        said: "ssh: connect to host 203.0.113.10 port 3948: Operation timed out",
      },
    ]);
    expect(readFileSync(join(HOME, ".ssh/ephor/achilles.conf"), "utf8")).toBe(
      "Host achilles\n",
    );
    expect(existsSync(join(HOME, ".ssh/ephor/achilles.conf.new"))).toBe(false);
  });

  it("reports failed publication even if the SSH login succeeded", () => {
    const HOME = collectorHome();
    const bin = stubSsh(true);
    writeFileSync(
      join(bin, "mv"),
      '#!/bin/sh\ncase "$3" in */hosts-*.known_hosts) exit 1 ;; esac\nexec /bin/mv "$@"\n',
      { mode: 0o755 },
    );

    const result = run(installScript([access]), {
      HOME,
      PATH: `${bin}:/usr/bin:/bin`,
    });

    expect(verifiedIn(result.stdout)).toEqual([
      {
        alias: "achilles",
        code: 1,
        said: "login succeeded, but publishing the SSH files failed",
      },
    ]);
  });

  it("keeps the previous profile and its host keys when the profile move fails", () => {
    const HOME = collectorHome();
    const directory = join(HOME, ".ssh/ephor");
    const previousProfile = HOST_BLOCK.replace(
      "203.0.113.10",
      "203.0.113.9",
    ).replace(hostsFile(HOSTS), "achilles.known_hosts");
    const previousHosts = "[203.0.113.9]:3948 ssh-ed25519 AAAAPrevious\n";
    writeFileSync(join(directory, "achilles.conf"), previousProfile);
    writeFileSync(join(directory, "achilles.known_hosts"), previousHosts);
    const bin = stubSsh(true);
    writeFileSync(
      join(bin, "mv"),
      '#!/bin/sh\ncase "$3" in */achilles.conf) exit 1 ;; esac\nexec /bin/mv "$@"\n',
      { mode: 0o755 },
    );

    const result = run(installScript([access]), {
      HOME,
      PATH: `${bin}:/usr/bin:/bin`,
    });

    expect(verifiedIn(result.stdout)).toEqual([
      {
        alias: "achilles",
        code: 1,
        said: "login succeeded, but publishing the SSH files failed",
      },
    ]);
    expect(readFileSync(join(directory, "achilles.conf"), "utf8")).toBe(
      previousProfile,
    );
    expect(readFileSync(join(directory, "achilles.known_hosts"), "utf8")).toBe(
      previousHosts,
    );
    expect(readFileSync(join(directory, hostsFile(HOSTS)), "utf8")).toBe(HOSTS);
  });

  it.each(["known_hosts", "conf"])(
    "does not publish either SSH file when the %s destination is a directory",
    (extension) => {
      const HOME = collectorHome();
      const directory = join(HOME, ".ssh/ephor");
      const hosts = hostsFile(HOSTS);
      const profile = "achilles.conf";
      const [blocked, sibling] =
        extension === "conf" ? [profile, hosts] : [hosts, profile];
      mkdirSync(join(directory, blocked), { recursive: true });

      const result = installed(HOME);

      expect(verifiedIn(result.stdout)).toEqual([
        {
          alias: "achilles",
          code: 1,
          said: "login succeeded, but an SSH file destination is not a regular file",
        },
      ]);
      expect(lstatSync(join(directory, blocked)).isDirectory()).toBe(true);
      expect(existsSync(join(directory, sibling))).toBe(false);
    },
  );

  it("stops publishing if the operator removed the Include after key preparation", () => {
    const HOME = collectorHome();
    expect(run(KEY_SCRIPT, { HOME }).status).toBe(0);
    const config = join(HOME, ".ssh/config");
    const operatorConfig = "Host operator-added\n  User operator\n";
    writeFileSync(config, operatorConfig);

    const result = installed(HOME);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("add 'Include ephor/*.conf'");
    expect(readFileSync(config, "utf8")).toBe(operatorConfig);
    expect(existsSync(join(HOME, ".ssh/ephor/achilles.conf"))).toBe(false);
  });

  it("reports failed publication if the operator removes the Include during the login", () => {
    const HOME = collectorHome();
    const bin = stubSsh(true);
    const config = join(HOME, ".ssh/config");
    const operatorConfig = "Host operator-added\n  User operator\n";
    writeFileSync(join(HOME, "edited-config"), operatorConfig);
    writeFileSync(
      join(bin, "ssh"),
      '#!/bin/sh\nexec /bin/mv "$HOME/edited-config" "$HOME/.ssh/config"\n',
    );

    const result = run(installScript([access]), {
      HOME,
      PATH: `${bin}:/usr/bin:/bin`,
    });

    expect(verifiedIn(result.stdout)).toEqual([
      {
        alias: "achilles",
        code: 1,
        said: `login succeeded, but the SSH config is not ready: add 'Include ephor/*.conf' before other directives in ${config} on the collector, then retry`,
      },
    ]);
    expect(readFileSync(config, "utf8")).toBe(operatorConfig);
    expect(existsSync(join(HOME, ".ssh/ephor/achilles.conf"))).toBe(false);
  });

  it("rejects a competing setup before it can publish a profile", () => {
    const HOME = collectorHome();
    const bin = stubSsh(true);
    writeFileSync(
      join(bin, "mv"),
      `#!/bin/sh
set -e
if [ "$3" = "$HOME/.ssh/ephor/achilles.conf" ]; then
  status=0
  /bin/sh -c "$PARALLEL_INSTALL" > /dev/null 2> "$HOME/parallel.err" || status=$?
  printf '%s' "$status" > "$HOME/parallel.status"
  [ ! -e "$3" ]
fi
exec /bin/mv "$@"
`,
      { mode: 0o755 },
    );
    const script = installScript([access]);

    const result = run(script, {
      HOME,
      PATH: `${bin}:/usr/bin:/bin`,
      PARALLEL_INSTALL: installScript([
        {
          ...access,
          destination: { ...access.destination, hostname: "203.0.113.99" },
        },
      ]),
    });

    expect(result.status).toBe(0);
    expect(readFileSync(join(HOME, "parallel.status"), "utf8")).toBe("1");
    expect(readFileSync(join(HOME, "parallel.err"), "utf8")).toContain(
      "cannot lock",
    );
    expect(readFileSync(join(HOME, ".ssh/config"), "utf8")).toBe(INCLUDE);
    expect(readFileSync(join(HOME, ".ssh/ephor/achilles.conf"), "utf8")).toBe(
      HOST_BLOCK,
    );
  });

  it("can resume setup when a lock file exists but no process holds it", () => {
    const HOME = collectorHome();
    writeFileSync(join(HOME, ".ssh/ephor/.setup.lock"), "");

    const result = installed(HOME);

    expect(result.status).toBe(0);
    expect(verifiedIn(result.stdout)).toEqual([
      { alias: "achilles", code: 0, said: "" },
    ]);
  });

  it("accepts an existing Include through a symlink without changing its target", () => {
    const HOME = home();
    mkdirSync(join(HOME, ".ssh"), { mode: 0o700 });
    const original = `# My settings\n\n${INCLUDE}Host mine\n`;
    writeFileSync(join(HOME, "dotfiles-ssh"), original);
    symlinkSync(join(HOME, "dotfiles-ssh"), join(HOME, ".ssh/config"));

    expect(run(KEY_SCRIPT, { HOME }).status).toBe(0);
    expect(installed(HOME).status).toBe(0);

    expect(lstatSync(join(HOME, ".ssh/config")).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(HOME, "dotfiles-ssh"), "utf8")).toBe(original);
  });

  it("stops before anything when ~/.ssh/config cannot be read", () => {
    const HOME = collectorHome("Host mine\n");
    chmodSync(join(HOME, ".ssh/config"), 0o000);
    const result = installed(HOME);
    chmodSync(join(HOME, ".ssh/config"), 0o600);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("cannot read");
    expect(readFileSync(join(HOME, ".ssh/config"), "utf8")).toBe("Host mine\n");
    expect(existsSync(join(HOME, ".ssh/ephor/achilles.conf"))).toBe(false);
  });

  it("writes known hosts as ssh looks them up, bare on port 22", () => {
    const HOME = collectorHome();
    const onPort22 = { ...access.destination, port: 22 };

    run(installScript([{ ...access, destination: onPort22 }]), {
      HOME,
      PATH: `${stubSsh(true)}:/usr/bin:/bin`,
    });

    const hosts = "203.0.113.10 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHost\n";
    expect(
      readFileSync(join(HOME, ".ssh/ephor", hostsFile(hosts)), "utf8"),
    ).toBe(hosts);
  });

  // Checked by the real ssh: it reads the block through the Include.
  it("is what ssh resolves the alias to", () => {
    const HOME = collectorHome(`${INCLUDE}Host *\n  CheckHostIP yes\n`);
    installed(HOME);

    const resolved = execFileSync(
      "ssh",
      ["-G", "-F", join(HOME, ".ssh/config"), "achilles"],
      { encoding: "utf8", env: { HOME, PATH: "/usr/bin:/bin" } },
    );

    expect(destinationIn(resolved)).toEqual({
      ...access.destination,
      route: undefined,
    });
    expect(resolved).toContain("identityfile ~/.ssh/ephor/id_ed25519\n");
    expect(resolved).toContain(`/${hostsFile(HOSTS)}\n`);
    expect(resolved).toContain("\ncheckhostip no\n");
  });
});

describe("reading publication results", () => {
  it.each([" 0", " invalid", "\tinvalid"])(
    "rejects a second marker for the same alias (%j)",
    (second) => {
      expect(
        verifiedIn(
          `ephor-verify paris 0\nephor-verify paris${second}\nephor-verify berlin 0\n`,
        ),
      ).toEqual([{ alias: "berlin", code: 0, said: "" }]);
    },
  );
});

describe("reading ssh -G", () => {
  it("takes the address the real ssh would use", () => {
    const resolved = execFileSync(
      "ssh",
      ["-G", "-F", "/dev/null", "-p", "2222", "-l", "bruce", "203.0.113.10"],
      { encoding: "utf8" },
    );

    expect(destinationIn(resolved)).toEqual({
      hostname: "203.0.113.10",
      port: 2222,
      user: "bruce",
      route: undefined,
    });
  });
});
