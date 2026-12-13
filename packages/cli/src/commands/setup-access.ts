import { createHash } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { createRegistry } from "@ephorate/collector";
import { type Config, loadConfig } from "@ephorate/core";
import { z } from "zod";
import {
  ALIAS,
  authorizationIn,
  authorizeScript,
  destinationIn,
  hostKeysIn,
  installScript,
  KEY_SCRIPT,
  NO_HOST_KEY_EXIT,
  type NodeAccess,
  type PublicKey,
  publicKeyIn,
  type Verified,
  verifiedIn,
} from "../access-scripts";
import { UsageError } from "../exit-code";
import {
  notOnPathMessage,
  quoteForShell,
  runOverSsh,
  runSshProcess,
  type SshDestination,
} from "../remote-command";
import { terminalText } from "../render/journal-text";
import { lastLine } from "../tunnel";
import { nodeCountIn } from "./api-access";

interface SetupAccessOptions {
  /** The ssh host `serve` runs on, from cli.yaml. */
  remote: string;
  configPath: string;
  nodes: readonly string[];
  all: boolean;
  print: (line: string) => void;
  ssh?: string | undefined;
}

interface ReviewPrompt {
  signal?: AbortSignal;
  ask(question: string): Promise<string>;
  close(): void;
}

interface ReviewedTarget {
  node: string;
  alias: string;
  destination: SshDestination;
}

const TargetsSchema = z
  .object({
    nodes: z.array(
      z
        .object({
          node: z.string().regex(/^[a-z0-9][a-z0-9_-]*$/i),
          alias: z.string().optional(),
        })
        .strict(),
    ),
  })
  .strict();

// A login script waiting for input would hold a step forever.
const STEP_TIMEOUT_MS = 30_000;

const KEY_STATUS = {
  added: "collector key added",
  present: "collector key already present",
  unchanged: "key not changed",
  unknown: "key change unconfirmed",
};

type Authorization = { key: keyof typeof KEY_STATUS } & (
  | { access: NodeAccess }
  | { error: string }
);

interface Installation {
  results: Verified[];
  failure?: string;
}

type Target = z.infer<typeof TargetsSchema>["nodes"][number];

export async function runSetupAccess(
  options: SetupAccessOptions,
  openPrompt: () => ReviewPrompt = terminalPrompt,
): Promise<void> {
  if (options.nodes.length === 0 && !options.all)
    throw new UsageError("name the nodes to set up or use --all");
  if (options.nodes.length > 0 && options.all)
    throw new UsageError("name the nodes to set up or use --all, not both");

  const prompt = openPrompt();
  let collector: SshDestination;
  let reviewed: ReviewedTarget[];
  try {
    collector = await resolveDirectDestination(options.remote, options.ssh);
    reviewed = await reviewTargets(options, collector, prompt);
  } finally {
    prompt.close();
  }
  const { total, failed } = await giveAccess(options, collector, reviewed);
  if (failed > 0)
    throw new UsageError(`${failed} of ${total} nodes not set up`);
}

async function reviewTargets(
  options: SetupAccessOptions,
  collector: SshDestination,
  prompt: ReviewPrompt,
): Promise<ReviewedTarget[]> {
  const { remote, configPath, nodes, print, ssh } = options;
  const localNodes = await localInventory(configPath);
  const targets = chosen(
    await askForTargets(options, collector),
    nodes,
    remote,
  );
  if (targets.length === 0)
    throw new UsageError(
      `no node on ${terminalText(remote)} needs SSH access: nothing to set up`,
    );
  print(`Collector: ${terminalText(remote)} → ${destinationText(collector)}`);
  const reviewed: ReviewedTarget[] = [];
  const destinations = new Map<string, SshDestination>();
  for (const { node, alias } of targets) {
    if (alias === undefined || !ALIAS.test(alias)) {
      throw new UsageError(
        `${node}: this helper needs a plain SSH alias in the collector config. ` +
          "For other SSH forms, configure access from the collector manually.",
      );
    }
    const configuredAlias = inventoryAlias(localNodes, node);
    const localAlias =
      configuredAlias === undefined
        ? (await prompt.ask(`${node}: enter its local SSH alias: `)).trim()
        : configuredAlias;
    if (localAlias !== alias) {
      throw new UsageError(
        `${node}: the collector's SSH alias does not match the locally selected alias. No access changed.`,
      );
    }
    const destination =
      destinations.get(localAlias) ??
      (await resolveDirectDestination(localAlias, ssh));
    destinations.set(localAlias, destination);
    print(`  ${node}: ${localAlias} → ${destinationText(destination)}`);
    reviewed.push({ node, alias: localAlias, destination });
  }

  print(
    "The collector's key will allow commands as the SSH users listed above.",
  );
  print("Port, agent and X11 forwarding and PTY are disabled for new keys.");
  if (
    (await prompt.ask("Type grant to approve these destinations: ")).trim() !==
    "grant"
  )
    throw new UsageError("setup-access cancelled: no access changed");

  const currentCollector = await resolveDirectDestination(remote, ssh);
  if (!sameDestination(currentCollector, collector))
    throw new UsageError(
      "collector SSH destination changed after review: no access changed",
    );
  const currentTargets = chosen(
    await askForTargets(options, collector),
    nodes,
    remote,
  );
  if (
    currentTargets.length !== targets.length ||
    reviewed.some(
      ({ node, alias }) =>
        !currentTargets.some(
          (target) => target.node === node && target.alias === alias,
        ),
    )
  )
    throw new UsageError(
      "collector inventory changed after review: no access changed",
    );
  const currentLocalNodes = await localInventory(configPath);
  for (const { node } of reviewed) {
    if (
      inventoryAlias(currentLocalNodes, node) !==
      inventoryAlias(localNodes, node)
    )
      throw new UsageError(
        `${node}: local inventory changed after review: no access changed`,
      );
  }
  for (const [alias, destination] of destinations) {
    if (
      !sameDestination(await resolveDirectDestination(alias, ssh), destination)
    )
      throw new UsageError(
        `${alias}: local SSH destination changed after review: no access changed`,
      );
  }
  prompt.signal?.throwIfAborted();
  return reviewed;
}

async function localInventory(path: string): Promise<Config["nodes"]> {
  if (nodeCountIn(path) === 0) return [];
  return (await loadConfig(path, createRegistry().descriptors())).nodes;
}

function inventoryAlias(
  nodes: Config["nodes"],
  name: string,
): string | null | undefined {
  const local = nodes.find((node) => node.name === name);
  if (local === undefined) return undefined;
  return local.enabled ? (local.ssh?.alias ?? null) : null;
}

function sameDestination(
  actual: SshDestination,
  approved: SshDestination,
): boolean {
  return (
    actual.hostname === approved.hostname &&
    actual.port === approved.port &&
    actual.user === approved.user
  );
}

function destinationText(destination: SshDestination): string {
  const { hostname, user, port } = destination;
  return `${user}@${hostname.includes(":") ? `[${hostname}]` : hostname}:${port}`;
}

function terminalPrompt(): ReviewPrompt {
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    throw new UsageError(
      "setup-access requires an interactive terminal to review destinations. " +
        "For unattended setup, configure SSH from the collector manually.",
    );
  const terminal = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  const lifetime = new AbortController();
  terminal.once("close", () =>
    lifetime.abort(new UsageError("setup-access cancelled: no access changed")),
  );
  terminal.once("SIGINT", () => terminal.close());
  return {
    signal: lifetime.signal,
    ask: async (question) => {
      lifetime.signal.throwIfAborted();
      try {
        return await terminal.question(question, { signal: lifetime.signal });
      } catch (error) {
        lifetime.signal.throwIfAborted();
        throw error;
      }
    },
    close: () => terminal.close(),
  };
}

/**
 * Gives the collector on `remote` its own ssh access to its nodes, through
 * the access this machine has: its key in each node's authorized_keys,
 * each node's host keys and Host block beside it. Prints a line a node,
 * in the config's order; a node not set up is counted, not thrown.
 */
async function giveAccess(
  options: SetupAccessOptions,
  collector: SshDestination,
  targets: readonly ReviewedTarget[],
): Promise<{ total: number; failed: number }> {
  const { remote, print } = options;
  const key = await collectorKey(options, collector);
  const fingerprint = createHash("sha256")
    .update(Buffer.from(key.body, "base64"))
    .digest("base64")
    .replace(/=+$/, "");
  print(`Collector key: SHA256:${fingerprint}`);
  print(
    `giving ${terminalText(remote)} access to ${targets.map((target) => target.node).join(", ")}`,
  );

  const authorizations = new Map<string, Authorization>();
  const reached: NodeAccess[] = [];
  const targetsByAlias = new Map(
    targets.map((target) => [target.alias, target]),
  );

  for (const target of targetsByAlias.values()) {
    const outcome = await authorizeFromHere(
      target,
      key,
      collector.hostname,
      options.ssh,
    );
    authorizations.set(target.alias, outcome);
    if ("access" in outcome) reached.push(outcome.access);
  }

  const installation: Installation =
    reached.length === 0
      ? { results: [] }
      : await install(options, collector, reached);
  let failed = 0;
  const reviewKeys = new Set<string>();
  for (const { node, alias, destination } of targets) {
    const outcome = authorizations.get(alias);
    if (outcome === undefined)
      throw new Error(`missing authorization result for ${alias}`);
    const result = installation.results.find((entry) => entry.alias === alias);
    const error =
      "error" in outcome
        ? outcome.error
        : result === undefined
          ? (installation.failure ?? `${remote} did not report a login`)
          : loginFailure(remote, outcome.access, result);
    print(
      `${node}: ${KEY_STATUS[outcome.key]}; ${terminalText(error ?? `${remote} SSH login verified`)}`,
    );
    if (error === undefined) continue;
    failed++;
    if (outcome.key !== "unchanged")
      reviewKeys.add(destinationText(destination));
  }
  if (reviewKeys.size > 0) {
    print(
      `Check ~/.ssh/authorized_keys as the listed SSH users: ${[...reviewKeys].join(", ")}.`,
    );
    print(
      "To revoke the collector's access, remove only the entry for this public key:",
    );
    print(`  ${key.type} ${key.body}`);
  }
  return { total: targets.length, failed };
}

async function askForTargets(
  options: SetupAccessOptions,
  destination: SshDestination,
): Promise<Target[]> {
  const { remote, ssh } = options;
  const command = "ephor access-targets";
  const result = await runOverSsh({
    remote,
    destination,
    ssh,
    command,
    timeoutMs: STEP_TIMEOUT_MS,
  });
  const said = lastLine(result.stderr) ?? `exit code ${result.code}`;

  if (result.timedOut) throw new UsageError(noAnswer(`\`${command}\``, remote));
  if (result.code === 255) {
    throw new UsageError(
      `cannot reach ${terminalText(remote)} over ssh: ${terminalText(said)}`,
    );
  }
  if (result.code === 127) throw new UsageError(notOnPathMessage(remote, said));
  // The whole of stderr: commander's "(Did you mean …?)" comes last.
  if (result.stderr.includes("unknown command 'access-targets'")) {
    throw new UsageError(
      `update Ephor on ${terminalText(remote)}: it does not support access-targets`,
    );
  }
  if (result.code !== 0)
    throw new UsageError(`on ${terminalText(remote)}: ${terminalText(said)}`);

  try {
    const { nodes } = TargetsSchema.parse(
      JSON.parse(lastLine(result.stdout) ?? ""),
    );
    if (new Set(nodes.map(({ node }) => node)).size === nodes.length)
      return nodes;
  } catch {
    throw new UsageError(
      `the collector on ${terminalText(remote)} returned an invalid access inventory`,
    );
  }
  throw new UsageError("the collector returned duplicate node names");
}

function chosen(
  targets: Target[],
  names: readonly string[],
  remote: string,
): Target[] {
  if (names.length === 0) return targets;

  const unknown = names.filter(
    (name) => !targets.some((target) => target.node === name),
  );
  if (unknown.length > 0) {
    throw new UsageError(
      `not a node needing SSH in the config on ${terminalText(remote)}: ${unknown.map(terminalText).join(", ")}`,
    );
  }
  return targets.filter((target) => names.includes(target.node));
}

async function collectorKey(
  options: SetupAccessOptions,
  destination: SshDestination,
): Promise<PublicKey> {
  const { remote, ssh } = options;
  const result = await runOverSsh({
    remote,
    destination,
    ssh,
    command: `sh -c ${quoteForShell(KEY_SCRIPT)}`,
    timeoutMs: STEP_TIMEOUT_MS,
  });
  const key = result.code === 0 ? publicKeyIn(result.stdout) : undefined;

  if (result.timedOut) {
    throw new UsageError(noAnswer("the key script", remote));
  }
  if (key === undefined) {
    throw new UsageError(
      `cannot prepare SSH access on ${terminalText(remote)}: ${terminalText(
        lastLine(result.stderr) ?? `exit code ${result.code}`,
      )}`,
    );
  }
  return key;
}

/** This machine's way to the node: its address there, its key let in. */
async function authorizeFromHere(
  { alias, destination }: ReviewedTarget,
  key: PublicKey,
  collectorName: string,
  ssh: string | undefined,
): Promise<Authorization> {
  const result = await runOverSsh({
    remote: alias,
    destination,
    ssh,
    command: `sh -c ${quoteForShell(authorizeScript(key, `ephor@${collectorName}`))}`,
    timeoutMs: STEP_TIMEOUT_MS,
  });
  const said = lastLine(result.stderr) ?? `exit code ${result.code}`;
  const keyState = authorizationIn(result.stdout) ?? "unknown";

  if (result.timedOut)
    return { key: keyState, error: noAnswer("the key script", alias) };
  if (result.code === 255)
    return {
      key: keyState,
      error: `SSH authorization did not complete from here: ${said}`,
    };
  if (result.code === NO_HOST_KEY_EXIT) {
    return {
      key: "unchanged",
      error: "no readable host key in /etc/ssh to trust it by",
    };
  }
  if (result.code !== 0)
    return { key: keyState, error: `could not finish authorization: ${said}` };
  if (keyState === "unknown")
    return {
      key: keyState,
      error: "the node did not report whether the key was authorized",
    };

  const hostKeys = hostKeysIn(result.stdout);
  if (hostKeys.length === 0)
    return { key: keyState, error: "no host key came back to trust it by" };

  return { key: keyState, access: { alias, destination, hostKeys } };
}

async function install(
  { remote, ssh }: SetupAccessOptions,
  destination: SshDestination,
  reached: readonly NodeAccess[],
): Promise<Installation> {
  const result = await runOverSsh({
    remote,
    destination,
    ssh,
    command: `sh -c ${quoteForShell(installScript(reached))}`,
  });
  if (result.outputLimit) return { results: [], failure: result.stderr };
  const results = verifiedIn(result.stdout);
  if (result.code === 0) return { results };
  const failure =
    result.code === 255
      ? `lost the SSH link to ${remote} before verification completed`
      : `SSH setup on ${remote} failed: ${lastLine(result.stderr) ?? `exit code ${result.code}`}`;
  return { results, failure };
}

// ssh's words are English whatever the locale: OpenSSH has no gettext.
function loginFailure(
  remote: string,
  access: NodeAccess,
  result: Verified,
): string | undefined {
  if (result.code === 0) return undefined;

  const { hostname, port } = access.destination;
  if (/timed out/i.test(result.said)) {
    return (
      `${remote} cannot reach ${hostname}:${port}: does a firewall on the ` +
      `node let ${remote} in? (${result.said})`
    );
  }
  if (result.said.includes("Permission denied")) {
    return `the node refused ${remote}'s key: ${result.said}`;
  }
  return `${remote} SSH setup failed: ${result.said}`;
}

function noAnswer(what: string, host: string): string {
  return (
    `no answer from ${what} on ${terminalText(host)} within ${STEP_TIMEOUT_MS / 1000} s: ` +
    "does a login script there wait for input?"
  );
}

async function resolveDirectDestination(
  alias: string,
  ssh = "ssh",
): Promise<SshDestination> {
  const result = await runSshProcess(
    ["-G", "-o", "ForwardAgent=no", "--", alias],
    { ssh, timeoutMs: STEP_TIMEOUT_MS },
  );
  if (result.outputLimit)
    throw new UsageError(
      `${terminalText(alias)}: ssh -G ${result.outputLimit.message}`,
    );
  const destination =
    result.code === 0 ? destinationIn(result.stdout) : undefined;
  if (!destination)
    throw new UsageError(
      `${terminalText(alias)}: ssh -G did not return a valid destination`,
    );
  if (destination.route !== undefined)
    throw new UsageError(
      `${terminalText(alias)} uses an SSH proxy. setup-access needs direct SSH routes; configure collector-to-node access manually.`,
    );
  return destination;
}
