import { execFileSync } from "node:child_process";
import {
  type BigIntStats,
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { DEFAULT_API_PORT } from "@ephorate/core";
import { parse, stringify, YAMLParseError } from "yaml";
import { z } from "zod";
import { UsageError } from "./exit-code";
import { looseModeWarning } from "./token";

// Where commands are typed when `ephor serve` runs elsewhere: the ssh
// alias of that machine, and the token its API wants.
const CliFileSchema = z
  .object({
    remote: z.string().min(1),
    token: z.string().min(1),
    /** The API's port there, when its `config.yaml` moved it. */
    apiPort: z.number().int().min(1).max(65535).default(DEFAULT_API_PORT),
  })
  .strict();

type CliFile = z.infer<typeof CliFileSchema>;

interface ExistingCliFile {
  config: CliFile & { warning?: string | undefined };
  text: string;
  stat: BigIntStats;
}

interface CliFileSnapshot {
  path: string;
  target: string;
  existing?: ExistingCliFile;
}

/** Beside `config.yaml`, so one directory holds what ephor keeps here. */
export function cliFilePath(configPath: string): string {
  return join(dirname(configPath), "cli.yaml");
}

/** `undefined` when there is no file: the collector is on this machine. */
export function readCliFile(
  path: string,
  platform?: NodeJS.Platform | undefined,
): (CliFile & { warning?: string | undefined }) | undefined {
  // A local collector does not need a trusted remote-client directory.
  try {
    if (lstatSync(path, { throwIfNoEntry: false }) === undefined)
      return undefined;
  } catch (error) {
    throw new UsageError(`cannot read ${path}: ${String(error)}`);
  }
  return inspectCliFile(path, platform).existing?.config;
}

export function inspectCliFile(
  path: string,
  platform?: NodeJS.Platform,
): CliFileSnapshot {
  try {
    const target = targetPath(path, false);
    const stat = lstatSync(target, { bigint: true, throwIfNoEntry: false });
    if (stat === undefined) return { path, target };
    requireTrustedFile(target, stat);

    const flags =
      process.platform === "win32"
        ? constants.O_RDONLY
        : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
    const descriptor = openSync(target, flags);
    try {
      if (!sameFile(stat, fstatSync(descriptor, { bigint: true })))
        throw changedFile(path);
      const text = readFileSync(descriptor, "utf8");
      if (!sameFile(stat, fstatSync(descriptor, { bigint: true })))
        throw changedFile(path);
      return {
        path,
        target,
        existing: {
          config: {
            ...parseCliFile(path, text),
            warning: looseModeWarning(
              path,
              Number(stat.mode & 0o777n),
              platform,
            ),
          },
          text,
          stat,
        },
      };
    } finally {
      closeSync(descriptor);
    }
  } catch (error) {
    if (error instanceof UsageError) throw error;
    throw new UsageError(`cannot read ${path}: ${String(error)}`);
  }
}

export function saveCliFile(
  previous: CliFileSnapshot,
  config: CliFile,
): "created" | "updated" | "kept" {
  const { path, target, existing } = previous;
  const sameConfig =
    existing !== undefined &&
    existing.config.remote === config.remote &&
    existing.config.apiPort === config.apiPort &&
    existing.config.token === config.token;

  try {
    requireUnchanged(previous);
    if (sameConfig && existing.config.warning === undefined) return "kept";
    if (targetPath(path, true) !== target) throw changedFile(path);

    const staging = mkdtempSync(join(dirname(target), ".ephor-cli-"));
    const staged = join(staging, "cli.yaml");
    try {
      if (process.geteuid !== undefined) chmodSync(staging, 0o700);
      requireNoMacAclGrants(staging);
      const text = sameConfig
        ? existing.text
        : stringify({
            remote: config.remote,
            token: config.token,
            ...(config.apiPort === DEFAULT_API_PORT
              ? {}
              : { apiPort: config.apiPort }),
          });
      const descriptor = openSync(staged, "wx", 0o600);
      try {
        if (process.geteuid !== undefined) fchmodSync(descriptor, 0o600);
        requireNoMacAclGrants(staged);
        writeFileSync(descriptor, text, { flush: true });
      } finally {
        closeSync(descriptor);
      }
      if (existing === undefined) {
        // A competing first install must not replace the connection.
        requireUnchanged(previous);
        linkSync(staged, target);
        return "created";
      }
      replaceCliFile(previous, staged);
      return "updated";
    } finally {
      rmSync(staged, { force: true });
      rmdirSync(staging);
    }
  } catch (error) {
    if (error instanceof UsageError) throw error;
    throw new UsageError(`cannot save ${path}: ${String(error)}`);
  }
}

function replaceCliFile(previous: CliFileSnapshot, staged: string): void {
  const lockPath = join(dirname(previous.target), ".cli.yaml.lock");
  publishCliLock(lockPath, dirname(staged));
  requireTrustedFile(lockPath, lstatSync(lockPath, { bigint: true }));

  // SQLite supplies an OS lock on both POSIX and Windows. No settings
  // are stored in the lock file and exiting releases the transaction.
  const sqlite = process.getBuiltinModule("node:sqlite");
  if (sqlite === undefined)
    throw new UsageError("node:sqlite is required to update cli.yaml safely");
  const lock = new sqlite.DatabaseSync(lockPath);
  try {
    lock.exec("BEGIN IMMEDIATE");
    requireUnchanged(previous);
    renameSync(staged, previous.target);
  } finally {
    lock.close();
  }
}

function publishCliLock(lockPath: string, staging: string): void {
  if (lstatSync(lockPath, { throwIfNoEntry: false }) !== undefined) return;

  const pending = join(staging, basename(lockPath));
  try {
    const descriptor = openSync(pending, "wx", 0o600);
    try {
      if (process.geteuid !== undefined) fchmodSync(descriptor, 0o600);
    } finally {
      closeSync(descriptor);
    }
    requireTrustedFile(pending, lstatSync(pending, { bigint: true }));

    // An interruption before fchmod must not leave an unusable shared lock.
    try {
      linkSync(pending, lockPath);
    } catch (error) {
      if (!isAlreadyExists(error)) throw error;
    }
  } finally {
    rmSync(pending, { force: true });
  }
}

function requireUnchanged(previous: CliFileSnapshot): void {
  const target = targetPath(previous.path, false);
  if (
    target !== previous.target ||
    !sameFile(
      previous.existing?.stat,
      lstatSync(target, { bigint: true, throwIfNoEntry: false }),
    )
  )
    throw changedFile(previous.path);
}

function changedFile(path: string): UsageError {
  return new UsageError(`${path} changed during setup; inspect it and retry`);
}

function sameFile(
  previous: BigIntStats | undefined,
  current: BigIntStats | undefined,
): boolean {
  if (previous === undefined || current === undefined)
    return previous === current;
  return (
    previous.dev === current.dev &&
    previous.ino === current.ino &&
    previous.ctimeNs === current.ctimeNs &&
    previous.mtimeNs === current.mtimeNs &&
    previous.mode === current.mode &&
    previous.size === current.size
  );
}

function targetPath(path: string, create: boolean): string {
  const parent = trustedDirectory(
    resolve(dirname(path)),
    create,
    true,
    new Set(),
  );
  return join(parent, basename(path));
}

function trustedDirectory(
  path: string,
  create: boolean,
  containsCliFile: boolean,
  links: Set<string>,
): string {
  const parent = dirname(path);
  const directory =
    parent === path
      ? path
      : join(trustedDirectory(parent, create, false, links), basename(path));
  let stat = lstatSync(directory, { bigint: true, throwIfNoEntry: false });
  if (create && stat === undefined) {
    try {
      mkdirSync(directory, { mode: 0o700 });
      if (process.geteuid !== undefined) chmodSync(directory, 0o700);
    } catch (error) {
      if (!isAlreadyExists(error)) throw error;
    }
    stat = lstatSync(directory, { bigint: true });
  }
  if (stat === undefined) return directory;
  requireTrustedOwner(directory, stat.uid);
  if (stat.isSymbolicLink()) {
    if (containsCliFile)
      throw new UsageError(
        `${directory} must be a regular directory, not a symbolic link`,
      );
    if (links.has(directory))
      throw new UsageError(`symbolic link cycle at ${directory}`);
    // macOS and Linux can have links such as /var in the parent path.
    links.add(directory);
    try {
      const linkTarget = readlinkSync(directory);
      const segments = linkTarget.split(
        process.platform === "win32" ? /[\\/]/ : "/",
      );
      const firstName = segments.findIndex(
        (part) => part !== "" && part !== "." && part !== "..",
      );
      // Collapsing '..' after an unresolved name can select a different path.
      if (firstName !== -1 && segments.slice(firstName + 1).includes(".."))
        throw new UsageError(
          `${directory} has an ambiguous symbolic link target containing '..'`,
        );
      const resolved = trustedDirectory(
        resolve(dirname(directory), linkTarget),
        false,
        false,
        links,
      );
      if (!lstatSync(resolved, { throwIfNoEntry: false })?.isDirectory())
        throw new UsageError(`${directory} points to a missing directory`);
      return resolved;
    } finally {
      links.delete(directory);
    }
  }
  if (!stat.isDirectory())
    throw new UsageError(`${directory} is not a directory`);
  // A sticky ancestor such as /tmp protects a trusted owner's child.
  const stickyAncestor = !containsCliFile && (stat.mode & 0o1000n) !== 0n;
  if (
    process.geteuid !== undefined &&
    (stat.mode & 0o022n) !== 0n &&
    !stickyAncestor
  )
    throw new UsageError(
      `${directory} is writable by other users: choose a protected config directory`,
    );
  requireNoMacAclGrants(directory);
  return directory;
}

function requireTrustedFile(path: string, stat: BigIntStats): void {
  if (!stat.isFile())
    throw new UsageError(
      `${path} must be a regular file, not a link or other special file`,
    );
  requireTrustedOwner(path, stat.uid);
  if (process.geteuid !== undefined && (stat.mode & 0o022n) !== 0n)
    throw new UsageError(
      `${path} is writable by other users: inspect it before using it, then set mode 600`,
    );
  requireNoMacAclGrants(path);
}

function requireNoMacAclGrants(path: string): void {
  if (process.platform !== "darwin") return;
  // macOS allow entries can grant access despite 0600 or 0700 mode.
  const details = execFileSync("/bin/ls", ["-dleb", path], {
    encoding: "utf8",
    env: { LC_ALL: "C" },
  });
  if (/^\s+\d+:.*\sallow\s/m.test(details))
    throw new UsageError(
      `${path} has macOS ACL allow entries: choose a protected config directory and file`,
    );
}

function isAlreadyExists(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "EEXIST";
}

function requireTrustedOwner(path: string, owner: bigint): void {
  const current = process.geteuid?.();
  if (current !== undefined && owner !== 0n && owner !== BigInt(current))
    throw new UsageError(
      `${path} is owned by another user: choose a protected config directory`,
    );
}

function parseCliFile(path: string, text: string): CliFile {
  let data: unknown;
  try {
    data = parse(text);
  } catch (error) {
    // Where, not what: the parser quotes the line, and it may be the token's.
    const where =
      error instanceof YAMLParseError && error.linePos !== undefined
        ? ` (line ${error.linePos[0].line})`
        : "";
    throw new UsageError(
      `${path} is not YAML${where}: fix or remove it and run this again`,
    );
  }

  const parsed = CliFileSchema.safeParse(data);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "(top)"}: ${issue.message}`)
      .join("; ");
    throw new UsageError(`${path} is invalid: ${issues}`);
  }

  return parsed.data;
}
