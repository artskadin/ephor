import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { DEFAULT_API_PORT } from "@ephorate/core";
import { stringify } from "yaml";
import { z } from "zod";
import { ApiError } from "../api-client";
import { cliFilePath, readCliFile } from "../cli-file";
import { UsageError } from "../exit-code";
import { RemoteCollector } from "../remote-collector";
import {
  BASHRC_FIRST_LINE,
  notOnPathMessage,
  quoteForShell,
  runOverSsh,
} from "../remote-command";
import {
  olderEphorMessage,
  versionIn,
  versionWarning,
} from "../remote-version";
import { terminalText } from "../render/journal-text";
import { lastLine, openTunnel } from "../tunnel";
import { contentHashOf, nodeCountIn } from "./api-access";

interface InitRemoteOptions {
  /** The ssh alias, or `user@host`, of the machine running `ephor serve`. */
  remote: string;
  /** The config path here: `cli.yaml` goes beside it. */
  configPath: string;
  /** Said when set: it wins over the `cli.yaml` written here. */
  environmentToken: string | undefined;
  print: (line: string) => void;
  /** `ssh`; a test puts its own in place. */
  ssh?: string | undefined;
}

const AccessSchema = z
  .object({
    token: z.string().min(1).nullable(),
    apiPort: z.number().int().min(1).max(65535),
    configPath: z.string().min(1),
    nodes: z.number().int().min(0).nullable(),
    configHash: z.string().nullable(),
    version: z.string().min(1),
  })
  .strict();
type RemoteAccess = z.infer<typeof AccessSchema>;

// A login script waiting for input would hold a step forever.
const STEP_TIMEOUT_MS = 30_000;
const SERVICE_TIMEOUT_MS = 60_000;

/**
 * Sets up the collector on `remote` and points the commands typed here
 * at it, a line a step. Run again, it keeps what is done: `ephor init`
 * there keeps its files, and `cli.yaml` here is rewritten only if changed.
 */
export async function runInitRemote(options: InitRemoteOptions): Promise<void> {
  const { remote, configPath, print } = options;
  const cliPath = cliFilePath(configPath);

  const existing = readExisting(cliPath);
  if (existing !== undefined && existing.remote !== remote) {
    throw new UsageError(
      `${cliPath} already names ${existing.remote}: remove it to point at ${remote}`,
    );
  }

  let access = await askForAccess(options);
  const versionThere = versionIn(access.version);
  const versions =
    versionThere === undefined
      ? undefined
      : versionWarning(remote, versionThere);
  if (versions !== undefined) print(versions);
  if (access.token === null && (await isServedThere(options, access.apiPort))) {
    throw new UsageError(
      `${remote} has no token beside ${access.configPath}, yet an \`ephor ` +
        `serve\` answers on its port ${access.apiPort}: it runs with another ` +
        `config (a unit's EPHOR_CONFIG?). On ${remote}, export ` +
        `EPHOR_CONFIG=<its path> ${BASHRC_FIRST_LINE}; then run this again`,
    );
  }

  const copied = await copyConfigIfMissing(options, access);

  // Its own lines say what it made and what it kept; its advice is for
  // someone typing there.
  const prepared = await runThere(options, "ephor init");
  for (const line of prepared.split("\n")) {
    if (line.startsWith("created ") || line.startsWith("kept ")) {
      print(`${remote}: ${line}`);
    }
  }
  if (copied || access.token === null || access.configHash === null)
    access = await askForAccess(options);
  const token = access.token;
  if (token === null) {
    throw new UsageError(
      `\`ephor init\` on ${remote} left no token beside ${access.configPath}`,
    );
  }

  print("SSH access to monitored nodes was not changed.");
  const unfinished: string[] = [];
  if (access.nodes === 0 || access.nodes === null) {
    unfinished.push(
      access.nodes === 0
        ? `no nodes in ${remote}:${access.configPath}: list yours there ` +
            `(ssh ${remote}, edit it)`
        : `${remote}:${access.configPath} has invalid YAML or a malformed nodes list: fix it there`,
    );
  } else {
    if (!copied)
      await runThere(
        options,
        `ephor config explain --config ${quoteForShell(access.configPath)} > /dev/null`,
        true,
      );
    const service = await installService(options, access);
    if (service !== undefined) throw unfinishedSetup(remote, [service]);
  }

  if (
    existing !== undefined &&
    existing.token === token &&
    existing.apiPort === access.apiPort
  ) {
    print(`kept ${cliPath}: it already points here at ${remote}`);
  } else {
    mkdirSync(dirname(cliPath), { recursive: true, mode: 0o700 });
    writeFileSync(
      cliPath,
      stringify({
        remote,
        token,
        ...(access.apiPort === DEFAULT_API_PORT
          ? {}
          : { apiPort: access.apiPort }),
      }),
    );
    print(
      `${existing === undefined ? "created" : "updated"} ${cliPath}: ` +
        `local client configured for ${remote}`,
    );
  }
  // `mode` on a write applies only when the file is created.
  chmodSync(cliPath, 0o600);
  if (existing?.warning !== undefined) {
    print(`${cliPath}: now readable by you only, as the token in it must be`);
  }
  if (options.environmentToken) {
    print("note: EPHOR_TOKEN is set in this shell and wins over cli.yaml");
  }

  if (unfinished.length > 0) throw unfinishedSetup(remote, unfinished);
  print(await collectorAnswer(options, { ...access, token }));
}

function unfinishedSetup(remote: string, problems: string[]): UsageError {
  return new UsageError(
    [
      "not done yet:",
      ...problems.map((item) => `  - ${item}`),
      `the lines above say why; then run \`ephor init --remote ${remote}\` again`,
    ].join("\n"),
  );
}

/**
 * `serve` there as a service, restarted so it reads a config just copied.
 * No systemd there (a container, another init) is no failure: the user
 * keeps it running their way. `undefined` when nothing is left undone.
 */
async function installService(
  options: InitRemoteOptions,
  access: RemoteAccess,
): Promise<string | undefined> {
  const { remote, print } = options;
  const result = await runOverSsh({
    remote,
    command: `ephor service install --config ${quoteForShell(access.configPath)}`,
    // Its own wait for serve is 15 s, after systemctl's steps.
    timeoutMs: SERVICE_TIMEOUT_MS,
    ssh: options.ssh,
  });
  for (const line of result.stdout.trimEnd().split("\n")) {
    if (line.trim() !== "") print(`${remote}: ${line}`);
  }
  if (result.code === 0) return undefined;

  const said = lastLine(result.stderr) ?? `exit code ${result.code}`;
  if (
    said.includes("needs systemd") ||
    said.includes("no systemd user manager")
  ) {
    print(
      `${remote}: automatic startup not configured (no systemd user service). ` +
        "Start or keep `ephor serve` running there with your process manager.",
    );
    return undefined;
  }
  // The whole of stderr: commander's "(Did you mean …?)" comes last.
  if (result.stderr.includes("unknown command 'service'")) {
    print(
      await olderEphorMessage(remote, options.ssh, versionIn(access.version)),
    );
    return `ephor here and on ${remote} do not fit: the update above`;
  }
  if (result.timedOut) {
    return `no answer from \`ephor service install\` on ${remote} within ${SERVICE_TIMEOUT_MS / 1000} s`;
  }
  if (result.code === 255) {
    return `lost the ssh link to ${remote} during \`ephor service install\``;
  }
  print(`${remote}: ${said}`);
  return `ephor serve does not run as a service on ${remote}`;
}

/**
 * The nodes go where serve runs. Only bootstrap a missing remote config;
 * an existing template may be in the middle of an operator's edit.
 */
async function copyConfigIfMissing(
  options: InitRemoteOptions,
  access: RemoteAccess,
): Promise<boolean> {
  const { remote, configPath, print } = options;
  const here = nodeCountIn(configPath);
  const there = `${remote}:${access.configPath}`;
  const remoteConfigIsMissing =
    access.nodes === 0 && access.configHash === null;

  if (here === null) {
    const problem = `${configPath} here has invalid YAML or a malformed nodes list`;
    if (remoteConfigIsMissing) {
      throw new UsageError(
        `${problem}: fix it and rerun \`ephor init --remote ${remote}\``,
      );
    }
    print(`${problem}: nothing copied to ${remote}`);
    return false;
  }
  if (here === 0) return false;

  const replaceHint =
    "Edit the remote config directly if you want to replace its inventory.";
  if (access.nodes === null) {
    print(
      `kept ${there}: invalid YAML or a malformed nodes list; fix it there. ${replaceHint}`,
    );
    return false;
  }
  if (!remoteConfigIsMissing) {
    print(
      access.configHash === contentHashOf(configPath)
        ? `kept ${there}: the same as ${configPath} here`
        : `kept ${there}: it lists ${nodesText(access.nodes)}, ${configPath} ` +
            `here lists ${nodesText(here)}; serve there reads its own. ${replaceHint}`,
    );
    return false;
  }

  const text = readFileSync(configPath);
  const result = await runOverSsh({
    remote,
    command: `sh -c ${quoteForShell(copyScript(access.configPath, text.length))}`,
    input: text.toString("utf8"),
    timeoutMs: STEP_TIMEOUT_MS,
    ssh: options.ssh,
  });
  if (result.code !== 0 || result.timedOut) {
    throw new UsageError(
      `cannot copy ${configPath} to ${there}${configDiagnostics(result.stderr, result.code)}`,
    );
  }
  print(
    `copied ${configPath} to ${there}, ${nodesText(here)}. Its \`ssh:\` entries now resolve on ` +
      `${remote}; a serve already running there reads it once restarted`,
  );
  return true;
}

function configDiagnostics(stderr: string, code: number): string {
  const lines = stderr.trimEnd();
  return lines === ""
    ? `: exit code ${code}`
    : `:\n${lines
        .split("\n")
        .map((line) => `  ${terminalText(line)}`)
        .join("\n")}`;
}

/**
 * A cut SSH stream can end cat successfully. Validate a complete upload
 * before linking it into place; link fails if another writer got there first.
 */
export function copyScript(path: string, bytes: number): string {
  return [
    "set -e",
    `file=${quoteForShell(path)}`,
    "umask 077",
    'parent=$(dirname "$file")',
    'mkdir -p -- "$parent"',
    'staging=$(mktemp -d "$parent/.ephor-copy.XXXXXXXX")',
    `trap 'rm -f "$staging/config.yaml"; rmdir "$staging"' 0`,
    "trap 'exit 1' HUP INT TERM",
    'cat > "$staging/config.yaml"',
    `if [ "$(wc -c < "$staging/config.yaml" | tr -d ' ')" -ne ${bytes} ]; then`,
    '  echo "the copy arrived cut short: $file kept as it was" >&2',
    "  exit 1",
    "fi",
    'ephor config explain --config "$staging/config.yaml" > /dev/null',
    `node -e 'try {
      require("node:fs").linkSync(process.argv[1], process.argv[2]);
    } catch (error) {
      console.error(error.code === "EEXIST"
        ? "the remote config already exists and was kept"
        : error.message);
      process.exitCode = 1;
    }' -- "$staging/config.yaml" "$file"`,
  ].join("\n");
}

function nodesText(count: number): string {
  return count === 1 ? "1 node" : `${count} nodes`;
}

async function askForAccess(options: InitRemoteOptions): Promise<RemoteAccess> {
  const command = "ephor api-access";
  const stdout = await runThere(options, command);

  try {
    // The last line: a login script there may print before ephor does.
    return AccessSchema.parse(JSON.parse(lastLine(stdout) ?? ""));
  } catch {
    throw new UsageError(await olderEphorMessage(options.remote, options.ssh));
  }
}

/** `command` on the remote: its stdout, or why it could not run there. */
async function runThere(
  options: InitRemoteOptions,
  command: string,
  showConfigIssues = false,
): Promise<string> {
  const { remote } = options;
  const result = await runOverSsh({
    remote,
    command,
    timeoutMs: STEP_TIMEOUT_MS,
    ssh: options.ssh,
  });
  if (result.code === 0) return result.stdout;

  const said = lastLine(result.stderr) ?? `exit code ${result.code}`;

  if (result.timedOut) {
    throw new UsageError(
      `no answer from \`${command}\` on ${remote} within ` +
        `${STEP_TIMEOUT_MS / 1000} s: does a login script there wait for input?`,
    );
  }
  if (result.code === 255) {
    throw new UsageError(`cannot reach ${remote} over ssh: ${said}`);
  }
  if (result.code === 127) {
    throw new UsageError(notOnPathMessage(remote, said));
  }
  if (result.stderr.includes(`unknown command '${command.split(" ")[1]}'`)) {
    throw new UsageError(await olderEphorMessage(remote, options.ssh));
  }
  if (showConfigIssues)
    throw new UsageError(
      `invalid config on ${remote}${configDiagnostics(result.stderr, result.code)}`,
    );
  throw new UsageError(`on ${remote}: ${said}`);
}

/** One line on whether the collector there answers; never a failure. */
async function collectorAnswer(
  options: InitRemoteOptions,
  access: { apiPort: number; token: string },
): Promise<string> {
  const collector = collectorThere(options, access);

  try {
    const state = await collector.state();
    return `the collector on ${options.remote} answers: ${nodesText(state.nodes.length)}`;
  } catch (error) {
    if (
      error instanceof ApiError &&
      (error.failure === "unauthorized" || error.failure === "rejected")
    )
      return error.message;
    if (error instanceof ApiError && error.failure === "refused") {
      return `no \`ephor serve\` on ${options.remote} answers yet: \`ephor serve\` there, or \`ephor service install\` where systemd is`;
    }
    if (error instanceof ApiError && error.failure === "incompatible") {
      return `the collector on ${options.remote} answers, but this ephor cannot read it: ${error.message}`;
    }
    return `the collector on ${options.remote} did not answer yet: ${
      error instanceof Error ? error.message : String(error)
    }`;
  } finally {
    collector.close();
  }
}

// Measured: an ephor serve answers a wrong token 401. A serve there that
// this machine's rules cannot find runs on another config.
async function isServedThere(
  options: InitRemoteOptions,
  apiPort: number,
): Promise<boolean> {
  const collector = collectorThere(options, { apiPort, token: "none" });
  try {
    await collector.state();
    return true;
  } catch (error) {
    return error instanceof ApiError && error.failure === "unauthorized";
  } finally {
    collector.close();
  }
}

function collectorThere(
  options: InitRemoteOptions,
  access: { apiPort: number; token: string },
): RemoteCollector {
  return new RemoteCollector({
    remote: options.remote,
    remotePort: access.apiPort,
    token: access.token,
    tokenSource: cliFilePath(options.configPath),
    open: (tunnel) => openTunnel({ ...tunnel, command: options.ssh }),
  });
}

/** A file that will not parse is in the way, not a reason to stop blind. */
function readExisting(cliPath: string): ReturnType<typeof readCliFile> {
  try {
    return readCliFile(cliPath);
  } catch (error) {
    throw new UsageError(
      `${error instanceof Error ? error.message : String(error)}: remove it ` +
        "and run this again",
    );
  }
}
