import {
  chmodSync,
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
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  cliFilePath,
  inspectCliFile,
  readCliFile,
  saveCliFile,
} from "../cli-file";
import { collectorSourceFrom } from "../client-config";
import { UsageError } from "../exit-code";

let directory: string;
let configPath: string;
let path: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "ephor-cli-file-"));
  configPath = join(directory, "config.yaml");
  path = cliFilePath(configPath);
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

function write(text: string, mode = 0o600): void {
  writeFileSync(path, text);
  chmodSync(path, mode);
}

describe("readCliFile", () => {
  it("lives beside the config, and is not there by default", () => {
    expect(path).toBe(join(directory, "cli.yaml"));
    expect(readCliFile(path)).toBeUndefined();
  });

  it("reads the remote and the token, with the API's default port", () => {
    write("remote: bastion\ntoken: secret\n");

    expect(readCliFile(path)).toEqual({
      remote: "bastion",
      token: "secret",
      apiPort: 31556,
      warning: undefined,
    });
  });

  it.each([
    ["token: secret\n", /remote: Invalid input/],
    ["remote: bastion\n", /token: Invalid input/],
    ["remote: bastion\ntoken: secret\nport: 1\n", /Unrecognized key: "port"/],
    ["remote: bastion\ntoken: secret\napiPort: 0\n", /apiPort: Too small/],
    ["remote: [bastion\n", /is not YAML/],
  ])("refuses %j, naming the file", (text, message) => {
    write(text);

    expect(() => readCliFile(path)).toThrow(UsageError);
    expect(() => readCliFile(path)).toThrow(message);
    expect(() => readCliFile(path)).toThrow(path);
  });

  // It holds the token: the same rule as the token file.
  it("warns when others can read it", () => {
    write("remote: bastion\ntoken: secret\n", 0o644);

    expect(readCliFile(path)?.warning).toBe(
      `${path} is readable by others (mode 644): in a POSIX shell, run:\n  chmod -- 600 ${path}`,
    );
  });

  it.runIf(process.platform !== "win32")(
    "refuses a file writable by others",
    () => {
      write("remote: bastion\ntoken: synthetic\n", 0o664);
      expect(() => collectorSourceFrom({}, configPath)).toThrow(
        /writable by other users/,
      );
    },
  );

  it.runIf(process.platform === "darwin")(
    "rejects macOS ACL grants independently of a private mode",
    () => {
      write("remote: bastion\ntoken: synthetic\n", 0o600);
      execFileSync("/bin/chmod", ["+a", "everyone allow read", path]);

      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(() => readCliFile(path)).toThrow(/macOS ACL allow entries/);
    },
  );

  it.runIf(process.platform !== "win32")(
    "refuses an intermediate symlink whose target would be changed by collapsing '..'",
    () => {
      const left = join(directory, "left");
      const right = join(directory, "right");
      for (const [parent, token] of [
        [left, "lexical"],
        [right, "physical"],
      ] as const) {
        const client = join(parent, "client", "settings");
        mkdirSync(client, { recursive: true, mode: 0o700 });
        writeFileSync(
          join(client, "cli.yaml"),
          `remote: bastion\ntoken: ${token}\n`,
          { mode: 0o600 },
        );
      }
      mkdirSync(join(right, "nested"));
      symlinkSync("../right/nested", join(left, "hop"));
      const alias = join(directory, "alias");
      symlinkSync("left/hop/../client", alias);
      const cli = join(alias, "settings", "cli.yaml");

      expect(readFileSync(cli, "utf8")).toContain("token: physical");
      expect(() => readCliFile(cli)).toThrow(/ambiguous symbolic link target/);
    },
  );

  it.runIf(process.platform !== "win32")(
    "refuses an unsafe ancestor even if the client directory is private",
    () => {
      const shared = join(directory, "shared");
      const privateDirectory = join(shared, "client");
      mkdirSync(privateDirectory, { recursive: true, mode: 0o700 });
      chmodSync(shared, 0o777);
      const cli = join(privateDirectory, "cli.yaml");
      writeFileSync(cli, "remote: bastion\ntoken: synthetic\n", {
        mode: 0o600,
      });

      expect(() => readCliFile(cli)).toThrow(
        `${shared} is writable by other users`,
      );
    },
  );

  it.runIf(process.platform !== "win32")(
    "refuses a symlink to a valid client file",
    () => {
      const original = join(directory, "other.yaml");
      writeFileSync(original, "remote: bastion\ntoken: fixture\n", {
        mode: 0o600,
      });
      symlinkSync(original, path);

      expect(() => readCliFile(path)).toThrow(/must be a regular file/);
    },
  );

  it.runIf(process.platform !== "win32")(
    "refuses a symlink in place of the containing directory",
    () => {
      const real = join(directory, "other");
      const alias = join(directory, "client");
      mkdirSync(real, { mode: 0o700 });
      writeFileSync(
        join(real, "cli.yaml"),
        "remote: bastion\ntoken: synthetic\n",
        { mode: 0o600 },
      );
      symlinkSync(real, alias);

      expect(() => readCliFile(join(alias, "cli.yaml"))).toThrow(
        /must be a regular directory/,
      );
    },
  );

  it.runIf(process.platform !== "win32")(
    "keeps the local collector fallback when there is no remote client file",
    () => {
      chmodSync(directory, 0o777);
      expect(
        collectorSourceFrom({ EPHOR_TOKEN: "synthetic" }, configPath).kind,
      ).toBe("here");
      expect(() => inspectCliFile(path)).toThrow(/writable by other users/);
    },
  );
});

describe("saveCliFile", () => {
  const config = { remote: "bastion", token: "fixture", apiPort: 31556 };

  it("creates a complete file and keeps it on an ordinary repeat", () => {
    expect(saveCliFile(inspectCliFile(path), config)).toBe("created");
    const first = statSync(path);
    expect(readCliFile(path)).toMatchObject(config);

    expect(saveCliFile(inspectCliFile(path), config)).toBe("kept");
    expect(statSync(path).ino).toBe(first.ino);
  });

  it.runIf(process.platform !== "win32")(
    "replaces a readable legacy file without rewriting its text",
    () => {
      const text = "# My SSH settings\nremote: bastion\ntoken: fixture\n";
      write(text, 0o644);
      const previous = statSync(path);

      expect(saveCliFile(inspectCliFile(path), config)).toBe("updated");
      expect(readFileSync(path, "utf8")).toBe(text);
      expect(statSync(path).ino).not.toBe(previous.ino);
      expect(statSync(path).mode & 0o777).toBe(0o600);
    },
  );

  it("keeps a connection published by a competing first install", () => {
    const older = inspectCliFile(path);
    const other = { ...config, remote: "other" };
    expect(saveCliFile(inspectCliFile(path), other)).toBe("created");

    expect(() => saveCliFile(older, config)).toThrow(/changed during setup/);
    expect(readCliFile(path)).toMatchObject(other);
  });

  it("keeps an existing connection edited during setup", () => {
    saveCliFile(inspectCliFile(path), config);
    const older = inspectCliFile(path);
    const edited = { ...config, apiPort: 32124 };
    saveCliFile(inspectCliFile(path), edited);

    expect(() =>
      saveCliFile(older, { ...config, token: "synthetic-new" }),
    ).toThrow(/changed during setup/);
    expect(readCliFile(path)).toMatchObject(edited);
  });
});

describe("collectorSourceFrom", () => {
  it("is here without a cli.yaml", () => {
    expect(
      collectorSourceFrom({ EPHOR_TOKEN: "secret" }, configPath).kind,
    ).toBe("here");
  });

  it("is the remote cli.yaml names, with its token", () => {
    write("remote: bastion\ntoken: from-file\napiPort: 41556\n");

    expect(collectorSourceFrom({}, configPath)).toEqual({
      kind: "remote",
      remote: "bastion",
      remotePort: 41556,
      token: "from-file",
      tokenSource: path,
      warning: undefined,
    });
  });

  it("takes EPHOR_TOKEN over the file's token, and says so on rejection", () => {
    write("remote: bastion\ntoken: from-file\n");

    expect(
      collectorSourceFrom({ EPHOR_TOKEN: "from-env" }, configPath),
    ).toMatchObject({ token: "from-env", tokenSource: "EPHOR_TOKEN" });
  });

  // Scripts and tests name the collector outright.
  it("is the address EPHOR_API_URL names, whatever cli.yaml says", () => {
    write("remote: bastion\ntoken: from-file\n");

    expect(
      collectorSourceFrom(
        { EPHOR_API_URL: "http://127.0.0.1:41556", EPHOR_TOKEN: "secret" },
        configPath,
      ),
    ).toMatchObject({
      kind: "here",
      config: { apiUrl: "http://127.0.0.1:41556" },
    });
  });
});

describe("readCliFile on broken YAML", () => {
  // The parser quotes the line it choked on, and it may be the token's.
  it("says where, not what", () => {
    const directory = mkdtempSync(join(tmpdir(), "ephor-cli-yaml-"));
    const path = join(directory, "cli.yaml");
    writeFileSync(path, 'remote: bastion\ntoken: "s3cret-unclosed\n', {
      mode: 0o600,
    });

    try {
      expect(() => readCliFile(path)).toThrow(`${path} is not YAML (line `);
      expect(() => readCliFile(path)).not.toThrow(/s3cret/);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

import { execFileSync } from "node:child_process";
