import { checkWithoutDaemon, createRegistry } from "@ephorate/collector";
import {
  CHECK_MAX_WAIT_SECONDS,
  type CheckRequest,
  type CheckResponse,
  ConfigError,
  describeProbeSelection,
  type Logger,
  loadConfig,
  type NodeState,
  probeNamesInRequest,
  requestedProbeNames,
  type StateResponse,
  selectProbeNames,
} from "@ephorate/core";
import { ApiError, namesNodesTheOldWay } from "../api-client";
import { isLoopbackHostname } from "../client-config";
import { UsageError } from "../exit-code";
import { notOnPathMessage, quoteForShell, runOverSsh } from "../remote-command";
import {
  type CollectorAddress,
  collectorVersionWarning,
  incompatibleCollectorText,
  olderEphorMessage,
  versionIn,
} from "../remote-version";
import { terminalText } from "../render/journal-text";
import { notRunText } from "../render/not-run-text";
import { stateText } from "../render/state-text";
import { isCheckResponse } from "../state-response";
import { lastLine } from "../tunnel";

/** What `ApiClient` offers; an interface so a test can stand one in. */
export interface CollectorClient extends CollectorAddress {
  apiUrl: string;
  check(request: CheckRequest): Promise<CheckResponse>;
  state(signal?: AbortSignal): Promise<StateResponse>;
}

interface CheckOptions {
  configPath: string;
  request: CheckRequest;
  /** Set when a token is configured: the daemon is asked first. */
  client: CollectorClient | undefined;
  json: boolean;
  colour: boolean;
  logger: Logger;
  /** Stdout is the data channel; everything for a person goes to stderr. */
  print: (line: string) => void;
  note: (line: string) => void;
}

const POLL_INTERVAL_MS = 2000;

/**
 * Through the daemon when there is one, else the probes once in this
 * process, over a database in memory. Returning is the whole answer.
 */
export async function runCheck(options: CheckOptions): Promise<void> {
  const { request } = options;

  const response = options.client
    ? await checkThroughDaemon(options.client, options)
    : await checkHere(options);
  const warning = collectorVersionWarning(
    options.client ?? {},
    response.version,
  );
  if (warning !== undefined) options.note(warning);

  options.print(
    await stateText(
      // JSON keeps the API's shape, every node; the table shows what was
      // asked for, the rest "has not reported yet".
      options.json ? response : onlyTheNodeAsked(response, request),
      options,
    ),
  );

  if (!options.json) {
    const checkedNodeCount =
      request.node === undefined ? response.nodes.length : 1;
    const notRunLine = notRunText(response.notRun, checkedNodeCount);
    if (notRunLine !== undefined) options.print(notRunLine);
  }
}

// A refused connection is the one failure that means "no daemon": then
// once where it would run, same keys, same route. Over ssh for a remote
// one: probing from here would swap both. Any other address: an error.
// `client` apart from `options`: narrowing does not cross a call.
async function checkThroughDaemon(
  client: CollectorClient,
  options: CheckOptions,
): Promise<CheckResponse> {
  let response: CheckResponse;

  try {
    response = await client.check(options.request);
  } catch (error) {
    if (error instanceof ApiError && error.rejectsCheckSelection) {
      throw new UsageError(await olderServeMessage(client, error.message));
    }
    if (!(error instanceof ApiError && error.failure === "refused")) {
      throw error;
    }

    if (client.remote !== undefined) {
      options.note(
        `no \`ephor serve\` on ${terminalText(client.remote)}: ran once there over ssh, nothing recorded`,
      );
      return checkOverSsh(client.remote, options);
    }

    if (!isLoopbackHostname(new URL(client.apiUrl).hostname)) throw error;

    options.note(
      `no \`ephor serve\` at ${client.displayApiUrl ?? client.apiUrl}: ran once here, nothing recorded`,
    );

    return checkHere(options);
  }

  return response.complete ? response : awaitPending(client, response, options);
}

async function olderServeMessage(
  client: CollectorClient,
  serveError: string,
): Promise<string> {
  // Such a serve also names its nodes the old way: its state then fails,
  // and that failure already says which side to update.
  const howToUpdate = await client.state().then(
    (state) => incompatibleCollectorText(client, versionIn(state.version)),
    (error: unknown) =>
      error instanceof ApiError && error.failure === "incompatible"
        ? error.message
        : incompatibleCollectorText(client, undefined),
  );

  return (
    `${serveError}\nThat \`ephor serve\` takes one --probe and no --skip: ` +
    `give one probe, or update it.\n${howToUpdate}`
  );
}

/**
 * The daemon gave up waiting at its cap, not the run: `/api/state` is
 * polled, never a second POST (that would force again). Timestamps
 * cannot distinguish a previous dispatch or two runs in one second.
 */
async function awaitPending(
  client: CollectorClient,
  response: CheckResponse,
  options: CheckOptions,
): Promise<CheckResponse> {
  const { request, note } = options;
  const deadline = performance.now() + CHECK_MAX_WAIT_SECONDS * 1000;
  const baseline = new Map(
    response.nodes.map((node) => [node.name, node] as const),
  );
  let pending = response.pending;
  let pendingTasks = response.pendingTasks;
  let state: StateResponse = response;
  let lastNoted = "";

  while (pending.length > 0) {
    const line = `still running on ${pending.length}: ${pending.map(terminalText).join(", ")}`;
    if (line !== lastNoted) note(line);
    lastNoted = line;

    const remaining = deadline - performance.now();
    if (remaining <= 0) break;
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(remaining, POLL_INTERVAL_MS)),
    );
    const latest = await pollBefore(client, deadline);
    if (!latest || performance.now() >= deadline) break;
    state = latest;

    if (pendingTasks) {
      const progress = state.checkProgress;
      if (progress?.collectorId !== pendingTasks.collectorId) {
        throw new UsageError(
          "the collector changed or lost check progress; cannot confirm completion",
        );
      }
      const { sequence } = pendingTasks;
      const completed = new Map(
        progress.completed.map((task) => [
          JSON.stringify([task.node, task.probe]),
          task,
        ]),
      );
      const pairs = pendingTasks.pairs.filter(({ node, probe }) => {
        const task = completed.get(JSON.stringify([node, probe]));
        if (
          task?.unrecordedThrough !== undefined &&
          task.unrecordedThrough >= sequence
        ) {
          throw new UsageError(
            "the collector could not record a check result; cannot confirm completion",
          );
        }
        return !task || task.sequence < sequence;
      });
      pendingTasks = { ...pendingTasks, pairs };
      pending = [...new Set(pairs.map(({ node }) => node))];
      continue;
    }

    // Older collectors report only node names.
    pending = pending.filter((name) => {
      const latestNode = state.nodes.find((node) => node.name === name);
      const baselineNode = baseline.get(name);

      return !(
        latestNode &&
        baselineNode &&
        hasReportedSince(latestNode, baselineNode, request)
      );
    });
  }

  if (pending.length > 0) {
    note(
      `giving up after ${CHECK_MAX_WAIT_SECONDS} s: what follows is incomplete`,
    );
  }
  return {
    ...state,
    startedAt: response.startedAt,
    complete: pending.length === 0,
    pending,
    ...(pendingTasks && pending.length > 0 && { pendingTasks }),
    notRun: response.notRun,
  };
}

async function pollBefore(
  client: CollectorClient,
  deadline: number,
): Promise<StateResponse | undefined> {
  const remaining = deadline - performance.now();
  if (remaining <= 0) return undefined;
  const cancellation = new AbortController();
  const expired = Promise.withResolvers<undefined>();
  const timer = setTimeout(() => {
    expired.resolve(undefined);
    cancellation.abort();
  }, Math.ceil(remaining));
  try {
    return await Promise.race([
      client.state(cancellation.signal),
      expired.promise,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** A probe not enabled on the node cannot report, so it does not count. */
function hasReportedSince(
  latestNode: NodeState,
  baselineNode: NodeState,
  request: CheckRequest,
): boolean {
  const probes = selectProbeNames(request, baselineNode.probes);
  return (
    probes.length > 0 &&
    probes.every((probeName) => {
      const metric = `${probeName}.up`;
      const previous = baselineNode.metrics.find(
        (view) => view.metric === metric,
      )?.ts;
      const current = latestNode.metrics.find(
        (view) => view.metric === metric,
      )?.ts;

      return (
        current !== undefined && (previous === undefined || current > previous)
      );
    })
  );
}

async function checkHere(options: CheckOptions): Promise<CheckResponse> {
  const { configPath, request } = options;
  const registry = createRegistry();

  const config = await loadConfig(configPath, registry.descriptors()).catch(
    (error: unknown) => {
      throw error instanceof ConfigError
        ? new UsageError(error.message)
        : error;
    },
  );

  // A fleet takes seconds; silence that long reads as a hang. Not for a
  // node or probe the check is about to refuse: that error says it all.
  const nodeNames = config.nodes.map((node) => node.name);
  if (
    (request.node === undefined || nodeNames.includes(request.node)) &&
    probeNamesInRequest(request).every((name) =>
      registry.names().includes(name),
    ) &&
    selectProbeNames(request, registry.names()).length > 0
  ) {
    options.note(
      `checking ${request.node ?? "every node"}: ${describeProbeSelection(request)}`,
    );
  }

  const outcome = await checkWithoutDaemon({
    config,
    registry,
    logger: options.logger,
    request,
  });

  switch (outcome.kind) {
    case "unknown-node":
      throw new UsageError(
        `unknown node "${outcome.node}". Nodes in ${configPath}: ${nodeNames.join(", ")}`,
      );
    case "invalid":
      throw new UsageError(outcome.reason);
    case "ran":
      return outcome.response;
    default: {
      const unhandled: never = outcome;
      throw new Error(`unhandled check outcome ${JSON.stringify(unhandled)}`);
    }
  }
}

/**
 * `ephor check --json` on the collector's machine, with its config and its
 * keys. Only display diagnostics after both streams pass their limits.
 */
async function checkOverSsh(
  remote: string,
  options: CheckOptions,
): Promise<CheckResponse> {
  const { node, skip } = options.request;
  const namedProbeNames = requestedProbeNames(options.request);
  const command = [
    "ephor check --json",
    ...(namedProbeNames.length === 0
      ? []
      : ["--probe", quoteForShell(namedProbeNames.join(","))]),
    ...(skip === undefined ? [] : ["--skip", quoteForShell(skip.join(","))]),
    // `--`: a node name starting with a dash is not an option there.
    ...(node === undefined ? [] : ["--", quoteForShell(node)]),
  ].join(" ");

  const result = await runOverSsh({
    remote,
    command,
    fleetResponse: true,
  });
  if (result.outputLimit) throw new UsageError(result.stderr);
  for (const line of result.stderr.split("\n")) {
    if (line) options.note(`${terminalText(remote)}: ${terminalText(line)}`);
  }

  if (result.code === 0) {
    const answer = jsonIn(result.stdout);
    if (
      isCheckResponse(answer, options.request) &&
      !namesNodesTheOldWay(answer)
    )
      return answer;

    throw new UsageError(await olderEphorMessage(remote));
  }

  const lastStderrLine = lastLine(result.stderr) ?? `exit code ${result.code}`;

  // ssh's own failure, or the command there killed by a signal; its words
  // went by above.
  if (result.code === 255) {
    throw new UsageError(
      `ssh to ${terminalText(remote)} ended with 255: it lost the link, or \`ephor check\` ` +
        "there was killed",
    );
  }
  if (result.code === 127) {
    throw new UsageError(notOnPathMessage(remote, lastStderrLine));
  }
  // Measured, an ephor there before --skip and comma lists: "unknown option
  // '--skip'", and `unknown probe "system,reachability"`.
  if (OLDER_EPHOR_THERE.test(result.stderr)) {
    throw new UsageError(await olderEphorMessage(remote));
  }
  // Its own words went by above, prefixed.
  throw new UsageError(
    `\`ephor check\` on ${terminalText(remote)} exited ${result.code}`,
  );
}

const OLDER_EPHOR_THERE = /unknown option '--skip'|unknown probe "[^"]*,/;

// A login script there may print before ephor does; the JSON starts a line.
function jsonIn(stdout: string): unknown {
  const start = stdout.search(/^\{$/m);
  if (start === -1) return undefined;

  try {
    return JSON.parse(stdout.slice(start));
  } catch {
    return undefined;
  }
}

function onlyTheNodeAsked(
  response: CheckResponse,
  request: CheckRequest,
): CheckResponse {
  if (request.node === undefined) return response;

  return {
    ...response,
    nodes: response.nodes.filter((node) => node.name === request.node),
  };
}
