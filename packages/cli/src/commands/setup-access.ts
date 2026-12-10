import { execFile } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { createRegistry } from "@ephorate/collector";
import { type Config, loadConfig } from "@ephorate/core";
import { z } from "zod";
import {
  ALIAS,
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

const OK = "ok";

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
  return local.enabled && !local.local ? (local.ssh?.alias ?? null) : null;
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
  print(
    `giving ${remote} access to ${targets.map((target) => target.node).join(", ")}`,
  );

  const outcomes = new Map<string, string>();
  const reached: NodeAccess[] = [];
  const targetsByAlias = new Map(
    targets.map((target) => [target.alias, target]),
  );

  for (const target of targetsByAlias.values()) {
    const access = await reachFromHere(
      target,
      key,
      collector.hostname,
      options.ssh,
    );
    if (typeof access === "string") outcomes.set(target.alias, access);
    else reached.push(access);
  }

  const verified =
    reached.length === 0 ? [] : await install(options, collector, reached);
  for (const access of reached) {
    const result = verified.find((entry) => entry.alias === access.alias);
    outcomes.set(access.alias, loginFailure(remote, access, result) ?? OK);
  }

  for (const { node, alias } of targets)
    print(`${node}: ${outcomes.get(alias)}`);

  const failed = targets.filter(
    ({ alias }) => outcomes.get(alias) !== OK,
  ).length;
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
    throw new UsageError(`cannot reach ${remote} over ssh: ${said}`);
  }
  if (result.code === 127) throw new UsageError(notOnPathMessage(remote, said));
  // The whole of stderr: commander's "(Did you mean …?)" comes last.
  if (result.stderr.includes("unknown command 'access-targets'")) {
    throw new UsageError(
      `update Ephor on ${terminalText(remote)}: it does not support access-targets`,
    );
  }
  if (result.code !== 0) throw new UsageError(`on ${remote}: ${said}`);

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
      `cannot make or read ephor's ssh key on ${remote}: ${
        lastLine(result.stderr) ?? `exit code ${result.code}`
      }`,
    );
  }
  return key;
}

/** This machine's way to the node: its address there, its key let in. */
async function reachFromHere(
  { alias, destination }: ReviewedTarget,
  key: PublicKey,
  collectorName: string,
  ssh: string | undefined,
): Promise<NodeAccess | string> {
  const result = await runOverSsh({
    remote: alias,
    destination,
    ssh,
    command: `sh -c ${quoteForShell(authorizeScript(key, `ephor@${collectorName}`))}`,
    timeoutMs: STEP_TIMEOUT_MS,
  });
  const said = lastLine(result.stderr) ?? `exit code ${result.code}`;

  if (result.timedOut) return noAnswer("the key script", alias);
  if (result.code === 255) return `cannot reach it over ssh from here: ${said}`;
  if (result.code === NO_HOST_KEY_EXIT) {
    return "no readable host key in /etc/ssh to trust it by: nothing changed";
  }
  if (result.code !== 0) return `could not let the collector's key in: ${said}`;

  const hostKeys = hostKeysIn(result.stdout);
  if (hostKeys.length === 0) return "no host key came back to trust it by";

  return { alias, destination, hostKeys };
}

async function install(
  { remote, ssh }: SetupAccessOptions,
  destination: SshDestination,
  reached: readonly NodeAccess[],
): Promise<Verified[]> {
  const result = await runOverSsh({
    remote,
    destination,
    ssh,
    command: `sh -c ${quoteForShell(installScript(reached))}`,
  });
  if (result.code === 255) {
    throw new UsageError(
      `lost the ssh link to ${remote} while it logged in to the nodes: ` +
        "run this again",
    );
  }
  if (result.code !== 0) {
    throw new UsageError(
      `cannot write ssh's files on ${remote}: ${
        lastLine(result.stderr) ?? `exit code ${result.code}`
      }`,
    );
  }
  return verifiedIn(result.stdout);
}

// ssh's words are English whatever the locale: OpenSSH has no gettext.
function loginFailure(
  remote: string,
  access: NodeAccess,
  result: Verified | undefined,
): string | undefined {
  if (result === undefined) return `${remote} did not report a login`;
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
  return `${remote} cannot log in: ${result.said}`;
}

function noAnswer(what: string, host: string): string {
  return (
    `no answer from ${what} on ${host} within ${STEP_TIMEOUT_MS / 1000} s: ` +
    "does a login script there wait for input?"
  );
}

async function resolveDirectDestination(
  alias: string,
  ssh = "ssh",
): Promise<SshDestination> {
  const config = await new Promise<string>((resolve) => {
    execFile(
      ssh,
      ["-G", "--", alias],
      { timeout: STEP_TIMEOUT_MS },
      (error, stdout) => resolve(error === null ? stdout : ""),
    );
  });
  const destination = destinationIn(config);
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
