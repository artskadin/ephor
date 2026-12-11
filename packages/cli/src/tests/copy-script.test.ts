import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { copyScript } from "../commands/init-remote";
import { fakeEphorDirectory } from "./fake-ssh";
import { BINARY } from "./run-binary";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true });
  }
});

/** The script as the remote runs it: the real `sh`, the config on stdin. */
function copy(
  path: string,
  sent: string,
  declared = Buffer.byteLength(sent),
  concurrentConfig?: string,
) {
  const fakeEphor = fakeEphorDirectory(BINARY);
  directories.push(fakeEphor);
  symlinkSync(process.execPath, join(fakeEphor, "node"));
  if (concurrentConfig !== undefined)
    writeFileSync(
      join(fakeEphor, "ephor"),
      `#!/bin/sh\n"${process.execPath}" "${BINARY}" "$@" && printf '%s' "$CONCURRENT_CONFIG" > "$COPY_TARGET"\n`,
    );
  return spawnSync("sh", ["-c", copyScript(path, declared)], {
    input: sent,
    encoding: "utf8",
    env: {
      PATH: `${fakeEphor}:/usr/bin:/bin`,
      XDG_CONFIG_HOME: fakeEphor,
      COPY_TARGET: path,
      CONCURRENT_CONFIG: concurrentConfig ?? "",
    },
  });
}

const CONFIG = `# ü
probes:
  system: {}
nodes:
  - name: mine
    host: 203.0.113.10
    probes: { system: { source: local } }
`;

function directory(): string {
  const path = mkdtempSync(join(tmpdir(), "ephor-copy-"));
  directories.push(path);
  return path;
}

describe("the config's copy there", () => {
  it("creates the remote config with the complete validated upload", () => {
    const path = join(directory(), "config.yaml");

    const result = copy(path, CONFIG);

    expect(result.status).toBe(0);
    expect(readFileSync(path, "utf8")).toBe(CONFIG);
    expect(lstatSync(path).mode & 0o777).toBe(0o600);
    expect(readdirSync(dirname(path))).toEqual(["config.yaml"]);
  });

  // A link cut mid-way ends `cat` with exit 0: the count is what tells.
  it("keeps the config as it was when the copy arrives cut short", () => {
    const path = join(directory(), "config.yaml");
    const whole = "nodes:\n  - name: a\n  - name: b\n";

    const result = copy(path, whole.slice(0, 20), Buffer.byteLength(whole));

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("the copy arrived cut short");
    expect(existsSync(path)).toBe(false);
    expect(readdirSync(dirname(path))).toEqual([]);
  });

  it("keeps the previous config if the complete upload does not validate", () => {
    const home = directory();
    const path = join(home, "config.yaml");
    writeFileSync(path, "# template\n");

    const result = copy(path, "nodes: []\n");

    expect(result.status).toBe(2);
    expect(result.stderr).toContain("at least one node");
    expect(readFileSync(path, "utf8")).toBe("# template\n");
    expect(readdirSync(home)).toEqual(["config.yaml"]);
  });

  it("does not clobber a config created during validation, just before publication", () => {
    const home = directory();
    const path = join(home, "config.yaml");
    const populated = CONFIG.replace("name: mine", "name: theirs");
    const result = copy(path, CONFIG, Buffer.byteLength(CONFIG), populated);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(
      "the remote config already exists and was kept",
    );
    expect(readFileSync(path, "utf8")).toBe(populated);
    expect(readdirSync(home)).toEqual(["config.yaml"]);
  });

  it.each([true, false])(
    "leaves an existing symlink untouched (target exists: %s)",
    (exists) => {
      const real = directory();
      const target = join(real, "dotfiles config.yaml");
      const path = join(directory(), "config.yaml");
      if (exists) writeFileSync(target, "# template\n");
      symlinkSync(target, path);

      const result = copy(path, CONFIG);

      expect(result.status).not.toBe(0);
      expect(lstatSync(path).isSymbolicLink()).toBe(true);
      if (exists) expect(readFileSync(target, "utf8")).toBe("# template\n");
      else expect(existsSync(target)).toBe(false);
    },
  );
});
