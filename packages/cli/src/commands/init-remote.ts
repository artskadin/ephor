import { readFileSync } from "node:fs";
import { escapeConfigDiagnosticText } from "@ephorate/core";
import { z } from "zod";
import { redactToken } from "../api-client";
import { cliFilePath, inspectCliFile, saveCliFile } from "../cli-file";
import { UsageError } from "../exit-code";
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
import { INCOMPATIBLE_API_BIND, lastLine, TUNNEL_LOOPBACK } from "../tunnel";
import {
  contentHashOf,
  nodeCountIn,
  ServiceApiStatusSchema,
} from "./api-access";

interface InitRemoteOptions {
  /** The ssh alias, or `user@host`, of the machine running `ephor serve`. */
  remote: string;
  /** The config path here: `cli.yaml` goes beside it. */
  configPath: string;
  /** Local overrides take precedence over cli.yaml in normal commands. */
  environmentToken: string | undefined;
  environmentApiUrl?: string | undefined;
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
    apiOccupied: z.boolean().optional(),
    service: ServiceApiStatusSchema.optional(),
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
  const remoteText = terminalText(remote);
  const cliPathText = terminalText(cliPath);

  const previous = inspectCliFile(cliPath);
  const existing = previous.existing?.config;
  if (existing !== undefined && existing.remote !== remote) {
    throw new UsageError(
      `${cliPathText} already names ${terminalText(existing.remote)}: remove it to point at ${remoteText}`,
    );
  }

  const initialAccess = await askForAccess(options);
  const versionThere = versionIn(initialAccess.version);
  const versions =
    versionThere === undefined
      ? undefined
      : versionWarning(remote, versionThere);
  if (versions !== undefined) print(versions);
  const copied = await copyConfigIfMissing(options, initialAccess);
  if (!copied && initialAccess.token === null && initialAccess.apiOccupied) {
    throw new UsageError(
      `${remoteText} has no API token beside ${terminalText(initialAccess.configPath)}, and port ` +
        `${initialAccess.apiPort} already has a listener. Check what runs there. ` +
        `If it is \`ephor serve\` with another config, on ${remoteText} export ` +
        `the EPHOR_CONFIG variable with that config's path ${BASHRC_FIRST_LINE}; then run this again`,
    );
  }

  const prepared = await runThere(
    options,
    `ephor init --config ${quoteForShell(initialAccess.configPath)}`,
  );
  const access = await askForAccess(options, {
    configPath: initialAccess.configPath,
  });
  const token = access.token;
  if (token === null) {
    throw new UsageError(
      `\`ephor init\` on ${remoteText} left no token beside ${terminalText(access.configPath)}`,
    );
  }

  // Read the new token before showing output that might contain it.
  const tokensLongestFirst = [
    ...new Set([initialAccess.token ?? "", token]),
  ].sort((left, right) => right.length - left.length);
  for (const line of prepared.split("\n")) {
    if (line.startsWith("created ") || line.startsWith("kept ")) {
      const redacted = tokensLongestFirst.reduce(redactToken, line);
      print(`${remoteText}: ${terminalText(redacted)}`);
    }
  }

  if (options.environmentApiUrl) {
    throw unfinishedSetup([
      "unset the local EPHOR_API_URL: it overrides the connection in cli.yaml",
    ]);
  }
  if (options.environmentToken && options.environmentToken !== token) {
    throw unfinishedSetup([
      "the local EPHOR_TOKEN overrides cli.yaml and differs from the remote token; unset it and retry",
    ]);
  }

  print("SSH access to monitored nodes was not changed.");
  if (access.nodes === 0 || access.nodes === null) {
    const configLocation = `${remoteText}:${terminalText(access.configPath)}`;
    throw unfinishedSetup([
      access.nodes === 0
        ? `no nodes in ${configLocation}: list yours there after logging in over SSH`
        : `${configLocation} has invalid YAML or a malformed nodes list: fix it there`,
    ]);
  }
  if (!copied)
    await runThere(
      options,
      `ephor config explain --config ${quoteForShell(access.configPath)} > /dev/null`,
      tokensLongestFirst,
    );
  const serviceBefore = await askForAccess(options, {
    configPath: access.configPath,
    verifyService: true,
  });
  if (
    serviceBefore.service === "bind-incompatible" ||
    serviceBefore.service === "config-conflict" ||
    serviceBefore.service === "token-conflict" ||
    serviceBefore.service === "listener-occupied" ||
    serviceBefore.service === undefined
  )
    requireVerifiedService(access, serviceBefore);
  requireSameSettings(access, serviceBefore);
  const service = await installService(options, access);
  if (service.kind === "failed") throw unfinishedSetup([service.reason]);
  let collectorStatus: string;
  if (service.kind === "installed") {
    const verified = await askForAccess(options, {
      configPath: access.configPath,
      verifyService: true,
    });
    requireVerifiedService(access, verified);
    for (const line of service.lines) print(line);
    collectorStatus = `verified the service's API listener at ${remoteText}:${TUNNEL_LOOPBACK}:${access.apiPort}. Run \`ephor status\` to check API login over SSH.`;
  } else {
    const manualAccess = await askForAccess(options, {
      configPath: access.configPath,
      checkListener: true,
    });
    requireSameSettings(access, manualAccess);
    if (
      manualAccess.apiOccupied &&
      (existing === undefined ||
        existing.apiPort !== access.apiPort ||
        existing.token !== token)
    ) {
      throw unfinishedSetup([
        `port ${access.apiPort} already has a listener on ${remoteText}; cannot verify it without a managed service`,
      ]);
    }
    collectorStatus = `API connection on ${remoteText} not verified: start or check \`ephor serve\` there`;
  }

  const saved = saveCliFile(previous, {
    remote,
    token,
    apiPort: access.apiPort,
  });
  if (saved === "kept") {
    print(`kept ${cliPathText}: it already points here at ${remoteText}`);
  } else {
    print(`${saved} ${cliPathText}: local client configured for ${remoteText}`);
  }
  if (existing?.warning !== undefined) {
    print(
      `${cliPathText}: now readable by you only, as the token in it must be`,
    );
  }
  if (options.environmentToken) {
    print("note: EPHOR_TOKEN is set in this shell and wins over cli.yaml");
  }

  print(collectorStatus);
}

function requireVerifiedService(
  access: RemoteAccess,
  verified: RemoteAccess,
): void {
  const problems = {
    "bind-incompatible": INCOMPATIBLE_API_BIND,
    "config-conflict": "the running service uses a different EPHOR_CONFIG",
    "token-conflict":
      "the running service's token differs from the SSH shell's token; check the service's EPHOR_TOKEN and the token file",
    "listener-occupied": `API port ${verified.apiPort} is already occupied by another or unverified listener; free it before restarting ephor.service`,
    "listener-unverified": `could not verify that ephor.service owns the API listener on port ${verified.apiPort}`,
    "service-unverified": "could not verify the running ephor.service process",
  };
  if (verified.service !== "verified") {
    throw unfinishedSetup([problems[verified.service ?? "service-unverified"]]);
  }
  requireSameSettings(access, verified);
}

function requireSameSettings(before: RemoteAccess, after: RemoteAccess): void {
  if (
    before.configPath !== after.configPath ||
    before.configHash !== after.configHash ||
    before.apiPort !== after.apiPort ||
    before.token !== after.token
  ) {
    throw unfinishedSetup([
      "the collector's config, API port or token changed during service setup",
    ]);
  }
}

function unfinishedSetup(problems: string[]): UsageError {
  return new UsageError(
    [
      "not done yet:",
      ...problems.map((item) => `  - ${item}`),
      "the lines above say why; then retry `ephor init --remote` with the same arguments",
    ].join("\n"),
  );
}

type ServiceInstall =
  | { kind: "installed"; lines: string[] }
  | { kind: "unmanaged" }
  | { kind: "failed"; reason: string };

async function installService(
  options: InitRemoteOptions,
  access: RemoteAccess,
): Promise<ServiceInstall> {
  const { remote, print } = options;
  const remoteText = terminalText(remote);
  const result = await runOverSsh({
    remote,
    command: `ephor service install --config ${quoteForShell(access.configPath)}`,
    // Its own wait for serve is 15 s, after systemctl's steps.
    timeoutMs: SERVICE_TIMEOUT_MS,
    ssh: options.ssh,
  });
  if (result.outputLimit) return { kind: "failed", reason: result.stderr };
  const lines = result.stdout
    .trimEnd()
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map(
      (line) =>
        `${remoteText}: ${terminalText(redactToken(line, access.token ?? ""))}`,
    );
  if (lines.length > 0) {
    lines.unshift(
      `Service output from ${remoteText} (sign in over SSH to manage the service there):`,
      "If you copy a command from this output, omit the host prefix.",
    );
  }
  if (result.code === 0) return { kind: "installed", lines };
  for (const line of lines) print(line);

  const said = lastLine(result.stderr) ?? `exit code ${result.code}`;
  if (
    said.includes("needs systemd") ||
    said.includes("no systemd user manager")
  ) {
    print(
      `${remoteText}: automatic startup not configured (no systemd user service). ` +
        "Start or keep `ephor serve` running there with your process manager.",
    );
    return { kind: "unmanaged" };
  }
  // The whole of stderr: commander's "(Did you mean …?)" comes last.
  if (result.stderr.includes("unknown command 'service'")) {
    print(
      await olderEphorMessage(remote, options.ssh, versionIn(access.version)),
    );
    return {
      kind: "failed",
      reason: `ephor here and on ${remoteText} do not fit: the update above`,
    };
  }
  if (result.timedOut) {
    return {
      kind: "failed",
      reason: `no answer from \`ephor service install\` on ${remoteText} within ${SERVICE_TIMEOUT_MS / 1000} s`,
    };
  }
  if (result.code === 255) {
    return {
      kind: "failed",
      reason: `lost the ssh link to ${remoteText} during \`ephor service install\``,
    };
  }
  print(
    `${remoteText}: ${terminalText(redactToken(said, access.token ?? ""))}`,
  );
  return {
    kind: "failed",
    reason: `ephor serve does not run as a service on ${remoteText}`,
  };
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
  const remoteText = terminalText(remote);
  const configPathText = terminalText(configPath);
  const there = `${remoteText}:${terminalText(access.configPath)}`;
  const remoteConfigIsMissing =
    access.nodes === 0 && access.configHash === null;

  if (here === null) {
    const problem = `${configPathText} here has invalid YAML or a malformed nodes list`;
    if (remoteConfigIsMissing) {
      throw new UsageError(`${problem}: fix it and retry remote init`);
    }
    print(`${problem}: nothing copied to ${remoteText}`);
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
        ? `kept ${there}: the same as ${configPathText} here`
        : `kept ${there}: it lists ${nodesText(access.nodes)}, ${configPathText} ` +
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
  if (result.outputLimit) throw new UsageError(result.stderr);
  if (result.code !== 0 || result.timedOut) {
    const redactedStderr = redactConfigDiagnostics(
      result.stderr,
      access.token,
      options.environmentToken,
    );
    throw new UsageError(
      `cannot copy ${configPathText} to ${there}${configDiagnostics(redactedStderr, result.code)}`,
    );
  }
  print(
    `copied ${configPathText} to ${there}, ${nodesText(here)}. Its \`ssh:\` entries now resolve on ` +
      `${remoteText}; a serve already running there reads it once restarted`,
  );
  return true;
}

function redactConfigDiagnostics(
  stderr: string,
  ...tokens: (string | null | undefined)[]
): string {
  const spellings = tokens.flatMap((token) => {
    const secret = token?.trim();
    return secret ? [secret, escapeConfigDiagnosticText(secret)] : [];
  });
  return [...new Set(spellings)]
    .sort((left, right) => right.length - left.length)
    .reduce(redactToken, stderr);
}

function configDiagnostics(redactedStderr: string, code: number): string {
  const lines = redactedStderr.trimEnd();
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

async function askForAccess(
  options: InitRemoteOptions,
  request?: {
    configPath: string;
    verifyService?: boolean;
    checkListener?: boolean;
  },
): Promise<RemoteAccess> {
  const command =
    request === undefined
      ? "ephor api-access"
      : `ephor api-access${request.verifyService ? " --running-service" : ""}${request.checkListener ? " --check-listener" : ""} --config ${quoteForShell(request.configPath)}`;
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
  configTokens?: readonly string[],
): Promise<string> {
  const { remote } = options;
  const remoteText = terminalText(remote);
  const result = await runOverSsh({
    remote,
    command,
    timeoutMs: STEP_TIMEOUT_MS,
    ssh: options.ssh,
  });
  if (result.code === 0 && !result.timedOut) return result.stdout;
  if (result.outputLimit) throw new UsageError(result.stderr);

  const isApiAccess = command.startsWith("ephor api-access");
  const exit = `exit code ${result.code}`;
  // `init` may have written a token we have not read yet.
  const redactedConfigStderr =
    configTokens === undefined
      ? undefined
      : redactConfigDiagnostics(result.stderr, ...configTokens);
  const said = terminalText(lastLine(redactedConfigStderr ?? "") ?? exit);

  if (result.timedOut) {
    throw new UsageError(
      `no answer from \`${terminalText(command)}\` on ${remoteText} within ` +
        `${STEP_TIMEOUT_MS / 1000} s: does a login script there wait for input?`,
    );
  }
  if (result.code === 255) {
    throw new UsageError(`cannot reach ${remoteText} over ssh: ${said}`);
  }
  if (result.code === 127) {
    throw new UsageError(notOnPathMessage(remote, said));
  }
  if (
    result.stderr.includes(`unknown command '${command.split(" ")[1]}'`) ||
    (isApiAccess &&
      result.stderr.includes("unknown option '--running-service'"))
  ) {
    throw new UsageError(await olderEphorMessage(remote, options.ssh));
  }
  if (redactedConfigStderr !== undefined)
    throw new UsageError(
      `invalid config on ${remoteText}${configDiagnostics(redactedConfigStderr, result.code)}`,
    );
  if (isApiAccess) {
    throw new UsageError(
      `could not read API settings on ${remoteText} (${exit})`,
    );
  }
  throw new UsageError(`\`ephor init\` on ${remoteText} failed (${exit})`);
}
