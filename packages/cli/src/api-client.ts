import { Agent, request as httpRequest } from "node:http";
import { Readable } from "node:stream";
import { CommandOutputLimitError } from "@ephorate/collector/process";
import {
  type AcknowledgementResponse,
  type AcknowledgeRequest,
  CHECK_MAX_WAIT_SECONDS,
  type CheckRequest,
  type CheckResponse,
  type CoverageGapListQuery,
  type CoverageGapListResponse,
  type IncidentDetailResponse,
  type IncidentEventsQuery,
  type IncidentListQuery,
  type IncidentListResponse,
  type IncidentReadState,
  type IncidentUnreadResponse,
  type JournalPage,
  type JournalQuery,
  type JournalTimeline,
  type JournalTimelineQuery,
  type RemovedAcknowledgementResponse,
  type StateResponse,
  TIMELINE_BUCKET_SECONDS,
} from "@ephorate/core";
import { incompatibleCollectorText, versionIn } from "./remote-version";
import { terminalText } from "./render/journal-text";
import { FLEET_RESPONSE_BYTES } from "./ssh-limits";
import {
  isAcknowledgement,
  isCheckResponse,
  isStateResponse,
} from "./state-response";
import { type openTunnel, SshTunnelError } from "./tunnel";

/** `refused` alone means "is `ephor serve` running there?". */
type ApiFailure =
  | "refused"
  | "unreachable"
  | "timeout"
  | "unauthorized"
  | "rejected"
  | "bad-answer"
  /** An ephor collector, answering in a form this client cannot read. */
  | "incompatible";

export class ApiError extends Error {
  readonly rejectsCheckSelection: boolean;

  constructor(
    readonly failure: ApiFailure,
    message: string,
    options?: { cause?: unknown; rejectsCheckSelection?: boolean },
  ) {
    super(message, options);
    this.name = "ApiError";
    this.rejectsCheckSelection = options?.rejectsCheckSelection ?? false;
  }
}

interface ApiClientOptions {
  apiUrl: string;
  apiUrlSource?: "EPHOR_API_URL" | undefined;
  token: string;
  tokenSource?: string | undefined;
  /** The HTTP origin supplies headers; the agent owns the SSH pipe. */
  tunnel?:
    | {
        remote: string;
        agent: ReturnType<typeof openTunnel>;
        /** Where the token came from, for a rejected one. */
        tokenSource: string;
      }
    | undefined;
  /** `/api/state` answers in a millisecond; seconds mean a bad route. */
  timeoutMs?: number | undefined;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DIRECT_HTTP_AGENT = new Agent({ keepAlive: true });

/** Above `CHECK_MAX_WAIT_SECONDS`: the daemon answers first, or never. */
const CHECK_TIMEOUT_MS = (CHECK_MAX_WAIT_SECONDS + 10) * 1000;

/** Every failure is an `ApiError` naming the collector and what to do. */
export class ApiClient {
  readonly apiUrl: string;
  readonly displayApiUrl: string;

  constructor(private readonly options: ApiClientOptions) {
    this.apiUrl = options.apiUrl;
    // The path can carry secrets, including URL-encoded credentials.
    const origin = URL.parse(options.apiUrl)?.origin;
    this.displayApiUrl =
      origin === undefined || origin === "null"
        ? "(invalid API URL)"
        : redactToken(origin, options.token);
  }

  async state(signal?: AbortSignal): Promise<StateResponse> {
    const answer = await this.request(
      "GET",
      "/api/state",
      undefined,
      undefined,
      signal,
    );
    if (namesNodesTheOldWay(answer)) throw this.incompatibleCollector(answer);

    if (!isStateResponse(answer)) {
      throw this.badAnswer("/api/state", "is not a state");
    }

    return answer;
  }

  async incidents(query: IncidentListQuery): Promise<IncidentListResponse> {
    const { JournalListSchema } = await import("./journal-response");
    const route = "/api/incidents";
    const answer = await this.request("GET", withQuery(route, query));
    if (!JournalListSchema.safeParse(answer).success) {
      throw this.badAnswer(route, "is not an incident list");
    }
    return answer as IncidentListResponse;
  }

  async journal(query: JournalQuery): Promise<JournalPage> {
    const { JournalPageSchema } = await import("./journal-response");
    const route = "/api/journal";
    const answer = await this.request("GET", withQuery(route, query));
    const parsed = JournalPageSchema.safeParse(answer);
    if (
      !parsed.success ||
      ("cursor" in query
        ? query.cursor === parsed.data.nextCursor
        : (query.from !== undefined && query.from !== parsed.data.from) ||
          (query.to !== undefined && query.to !== parsed.data.to) ||
          parsed.data.entries.some(
            ({ kind }) => query.kind !== undefined && kind !== query.kind,
          ))
    ) {
      throw this.badAnswer(route, "is not a journal page");
    }
    return parsed.data as JournalPage;
  }

  async journalTimeline(query: JournalTimelineQuery): Promise<JournalTimeline> {
    const { JournalTimelineSchema } = await import("./journal-response");
    const route = "/api/journal/timeline";
    const answer = await this.request("GET", withQuery(route, query));
    const parsed = JournalTimelineSchema.safeParse(answer);
    const { from, to, period } = query;
    const width = TIMELINE_BUCKET_SECONDS[period];
    if (
      !parsed.success ||
      parsed.data.from !== from ||
      parsed.data.to !== to ||
      parsed.data.buckets.length !== Math.ceil((to - from) / width) ||
      parsed.data.buckets.some(
        (bucket, index) =>
          bucket.from !== from + index * width ||
          bucket.to !== Math.min(to, bucket.from + width) ||
          bucket.fullSlots > bucket.measuredSlots ||
          bucket.measuredSlots > bucket.expectedSlots,
      )
    ) {
      throw this.badAnswer(route, "is not a timeline for the journal window");
    }
    return parsed.data;
  }

  async coverageGaps(
    query: CoverageGapListQuery,
  ): Promise<CoverageGapListResponse> {
    const { CoverageGapPageSchema } = await import("./journal-response");
    const route = "/api/coverage-gaps";
    const answer = await this.request("GET", withQuery(route, query));
    const parsed = CoverageGapPageSchema.safeParse(answer);
    if (
      !parsed.success ||
      (query.from !== undefined && query.from !== parsed.data.from) ||
      (query.to !== undefined && query.to !== parsed.data.to) ||
      parsed.data.gaps.some(
        ({ id }) => query.beforeId !== undefined && id >= query.beforeId,
      )
    ) {
      throw this.badAnswer(route, "is not a coverage gap page");
    }
    return parsed.data;
  }

  async unreadIncidents(withQueue: boolean): Promise<IncidentUnreadResponse> {
    const { JournalUnreadSchema } = await import("./journal-response");
    const route = "/api/incidents/unread";
    const answer = await this.request(
      "GET",
      withQueue ? `${route}?queue=1` : route,
    );
    const parsed = JournalUnreadSchema.safeParse(answer);
    if (!parsed.success || withQueue !== (parsed.data.ids !== undefined)) {
      throw this.badAnswer(route, "is not an unread incident summary");
    }
    return parsed.data;
  }

  async incident(
    id: number,
    query: IncidentEventsQuery,
  ): Promise<IncidentDetailResponse> {
    const { JournalDetailSchema } = await import("./journal-response");
    const route = `/api/incidents/${id}`;
    const answer = await this.request("GET", withQuery(route, query));
    if (!JournalDetailSchema.safeParse(answer).success) {
      throw this.badAnswer(route, "is not an incident with events");
    }
    return answer as IncidentDetailResponse;
  }

  async markIncidentRead(
    id: number,
    throughEventId: number,
  ): Promise<IncidentReadState> {
    const { JournalReadStateSchema } = await import("./journal-response");
    const route = `/api/incidents/${id}/read`;
    const answer = await this.request("POST", route, { throughEventId });
    if (!JournalReadStateSchema.safeParse(answer).success) {
      throw this.badAnswer(route, "is not a read cursor");
    }
    return answer as IncidentReadState;
  }

  /** Blocks while the daemon waits for the run, up to its 240 s cap. */
  async check(request: CheckRequest): Promise<CheckResponse> {
    const answer = await this.request(
      "POST",
      "/api/check",
      request,
      Math.max(CHECK_TIMEOUT_MS, this.options.timeoutMs ?? 0),
    );

    if (namesNodesTheOldWay(answer)) throw this.incompatibleCollector(answer);
    if (!isCheckResponse(answer, request)) {
      throw this.badAnswer("/api/check", "is not a check result");
    }

    return answer;
  }

  async acknowledge(
    node: string,
    request: AcknowledgeRequest,
  ): Promise<AcknowledgementResponse> {
    const path = acknowledgementPath(node);
    const acknowledgement = acknowledgementIn(
      await this.request("PUT", path, request),
    );

    if (!isAcknowledgement(acknowledgement)) {
      throw this.badAnswer(path, "is not an acknowledgement");
    }

    return { acknowledgement };
  }

  async unacknowledge(node: string): Promise<RemovedAcknowledgementResponse> {
    const path = acknowledgementPath(node);
    const acknowledgement = acknowledgementIn(
      await this.request("DELETE", path),
    );

    if (acknowledgement !== null && !isAcknowledgement(acknowledgement)) {
      throw this.badAnswer(path, "is not an acknowledgement");
    }

    return { acknowledgement };
  }

  private async request(
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    body?: unknown,
    timeoutMs = this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    cancellation?: AbortSignal,
  ): Promise<unknown> {
    const { apiUrl, token, tunnel } = this.options;
    const deadline = AbortSignal.timeout(timeoutMs);
    const signals = [deadline];
    if (tunnel) signals.push(tunnel.agent.signal);
    if (cancellation) signals.push(cancellation);
    const signal = AbortSignal.any(signals);
    let bodyText: string | undefined;
    let response: Response;

    try {
      const headers = new Headers({
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      });
      bodyText = body === undefined ? undefined : JSON.stringify(body);
      const request = {
        method,
        headers,
        signal,
        ...(bodyText === undefined ? {} : { body: bodyText }),
      };
      const url = new URL(`${apiUrl}${path}`);
      response =
        tunnel !== undefined || url.protocol === "http:"
          ? await requestDirectHttp(url, request, tunnel?.agent)
          : await fetch(url, { ...request, redirect: "manual" });
    } catch (cause) {
      throw this.nothingCameBack(
        signal.aborted ? signal.reason : cause,
        timeoutMs,
      );
    }

    const isRedirect = response.status >= 300 && response.status < 400;
    if (isRedirect || response.status === 401) {
      await response.body?.cancel().catch(() => undefined);
    }

    if (isRedirect) {
      throw new ApiError(
        "rejected",
        `${this.collector()} answered ${response.status}: redirects are not followed. Configure the API's final address directly.`,
      );
    }

    if (response.status === 401) {
      const { tunnel, tokenSource } = this.options;
      throw new ApiError(
        "unauthorized",
        tunnel
          ? `${this.collector()} rejected the token in ${terminalText(tunnel.tokenSource)}: ` +
              "it must be the one `ephor serve` there runs with"
          : `${this.collector()} rejected the token in ${terminalText(tokenSource ?? "EPHOR_TOKEN or the token file")}: ` +
              "it must be the one `ephor serve` runs with",
      );
    }

    if (!response.ok) {
      const detail = await errorTextIn(response);
      const rejectsCheckSelection =
        method === "POST" &&
        path === "/api/check" &&
        response.status === 400 &&
        isLegacyCheckRejection(bodyText, detail);
      const redacted =
        detail === undefined ? undefined : redactToken(detail, token);
      const suffix =
        redacted === undefined
          ? " with no error text"
          : `: ${terminalText(redacted)}`;
      throw new ApiError(
        "rejected",
        `${this.collector()} answered ${response.status}${suffix}`,
        { rejectsCheckSelection },
      );
    }

    let responseText: string;
    try {
      responseText = await response.text();
    } catch (cause) {
      // The signal covers the body: a tunnel stalling mid-answer is a timeout.
      if (signal.aborted) throw this.nothingCameBack(signal.reason, timeoutMs);
      if (cause instanceof ApiError) throw cause;

      throw new ApiError(
        "unreachable",
        `could not read the complete response from ${this.collector()} to ${path}`,
        { cause },
      );
    }

    let answer: unknown;
    try {
      answer = JSON.parse(responseText);
    } catch (cause) {
      throw this.badAnswer(path, "is not JSON", cause);
    }

    // Versions reach diagnostics even when the response shape is outdated.
    if (
      typeof answer === "object" &&
      answer !== null &&
      "version" in answer &&
      typeof answer.version === "string" &&
      redactToken(answer.version, token) !== answer.version
    ) {
      delete (answer as { version?: unknown }).version;
    }
    return answer;
  }

  /** `the collector at <url>`, or on the far end of a tunnel. */
  private collector(): string {
    const { tunnel, apiUrlSource } = this.options;
    return tunnel
      ? `the collector on ${terminalText(tunnel.remote)}`
      : `the collector at ${this.displayApiUrl}${apiUrlSource === undefined ? "" : ` (${apiUrlSource})`}`;
  }

  private nothingCameBack(cause: unknown, timeoutMs: number): ApiError {
    if (isTimeout(cause)) {
      return new ApiError(
        "timeout",
        `no answer from ${this.collector()} within ${timeoutMs / 1000} s`,
        { cause },
      );
    }

    if (cause instanceof SshTunnelError) {
      return new ApiError(
        cause.failure,
        terminalText(redactToken(cause.message, this.options.token)),
        { cause },
      );
    }

    if (
      this.options.tunnel === undefined &&
      hasSocketCode(cause, "ECONNREFUSED")
    ) {
      return new ApiError(
        "refused",
        `cannot reach ${this.collector()}: ${terminalText(redactToken(failureText(cause), this.options.token))}. ` +
          "Is `ephor serve` running there?",
        { cause },
      );
    }

    return new ApiError(
      "unreachable",
      `cannot reach ${this.collector()}: ${terminalText(redactToken(failureText(cause), this.options.token))}.`,
      { cause },
    );
  }

  private incompatibleCollector(answer: unknown): ApiError {
    const version = versionIn((answer as { version?: unknown }).version);
    const collector = {
      remote: this.options.tunnel?.remote,
      apiUrl: this.apiUrl,
      displayApiUrl: this.displayApiUrl,
    };
    return new ApiError(
      "incompatible",
      incompatibleCollectorText(collector, version),
    );
  }

  private badAnswer(path: string, what: string, cause?: unknown): ApiError {
    return new ApiError(
      "bad-answer",
      `the answer from ${this.collector()} to ${path} ${what}: is that ` +
        "really an ephor collector?",
      cause === undefined ? undefined : { cause },
    );
  }
}

export function redactToken(message: string, token: string): string {
  const secret = token.trim();
  return secret === "" ? message : message.replaceAll(secret, "[redacted]");
}

// HTTP is local or the local end of SSH. Its plaintext must never reach
// Node's environment proxy, which can replace the global HTTP agent.
function requestDirectHttp(
  url: URL,
  options: {
    method: string;
    headers: Headers;
    signal: AbortSignal;
    body?: string;
  },
  agent = DIRECT_HTTP_AGENT,
): Promise<Response> {
  if (url.username !== "" || url.password !== "")
    throw new Error("the API URL must not carry credentials");
  const { method, signal, body } = options;
  const headers = Object.fromEntries(options.headers);
  headers["accept-encoding"] = "identity";
  if (body !== undefined)
    headers["content-length"] = String(Buffer.byteLength(body));

  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    // Agent queues can outlive a closed socket; settle even before a
    // queued request receives a connection.
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    const request = httpRequest(
      url,
      { method, headers, signal, agent },
      (incoming) => {
        const status = incoming.statusCode ?? 0;
        if (status < 200 || status > 599) {
          incoming.destroy();
          reject(new Error("invalid HTTP response status"));
          return;
        }
        const noBody = status === 204 || status === 205 || status === 304;
        if (noBody) {
          // A malformed 205 can carry a never-ending chunked body.
          if (agent !== DIRECT_HTTP_AGENT) incoming.destroy();
          else incoming.resume();
          resolve(new Response(null, { status }));
          return;
        }
        if (agent !== DIRECT_HTTP_AGENT) {
          // Check before HTTP releases this socket for the next request.
          let size = 0;
          incoming.on("data", (chunk: Buffer) => {
            size += chunk.byteLength;
            if (size > FLEET_RESPONSE_BYTES) {
              incoming.destroy(
                new ApiError(
                  "bad-answer",
                  `SSH tunnel response exceeds ${FLEET_RESPONSE_BYTES} bytes`,
                ),
              );
            }
          });
          // After headers, the response would only see ECONNRESET.
          request.once("error", (cause) => {
            if (
              cause instanceof SshTunnelError &&
              cause.cause instanceof CommandOutputLimitError
            ) {
              incoming.destroy(
                new ApiError("unreachable", cause.message, { cause }),
              );
            }
          });
        }
        resolve(new Response(Readable.toWeb(incoming), { status }));
      },
    );
    request.once("close", () => signal.removeEventListener("abort", abort));
    request.once("error", reject);
    request.once("upgrade", (_incoming, socket) => {
      socket.destroy();
      reject(new Error("unexpected HTTP protocol upgrade"));
    });
    request.end(body);
  });
}

// Until 2026-10-13 a node's name came as `node`, now `name`: an older
// serve's answer would draw a table of nameless nodes.
export function namesNodesTheOldWay(answer: unknown): boolean {
  const nodes = (answer as { nodes?: unknown } | null)?.nodes;

  return (
    Array.isArray(nodes) &&
    nodes.some(
      (node) =>
        typeof node === "object" &&
        node !== null &&
        "node" in node &&
        !("name" in node),
    )
  );
}

// A name is the operator's text: `a/b` or `?` must not reshape the route.
function acknowledgementPath(node: string): string {
  return `/api/nodes/${encodeURIComponent(node)}/ack`;
}

function withQuery(
  path: string,
  query: IncidentListQuery | IncidentEventsQuery,
): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) params.set(key, String(value));
  }
  return params.size === 0 ? path : `${path}?${params}`;
}

function acknowledgementIn(answer: unknown): unknown {
  return typeof answer === "object" && answer !== null
    ? (answer as { acknowledgement?: unknown }).acknowledgement
    : undefined;
}

async function errorTextIn(response: Response): Promise<string | undefined> {
  try {
    const body: unknown = await response.json();

    if (
      typeof body === "object" &&
      body !== null &&
      typeof (body as { error?: unknown }).error === "string"
    ) {
      return (body as { error: string }).error;
    }
  } catch (error) {
    if (error instanceof ApiError) throw error;
    // Not JSON: nothing to quote.
  }

  return undefined;
}

// Older collectors take one `probe` and reject `probes` and `skip`.
function isLegacyCheckRejection(
  bodyText: string | undefined,
  detail: string | undefined,
): boolean {
  const field = /^\(root\): Unrecognized key: "(probes|skip)"$/.exec(
    detail ?? "",
  )?.[1];
  if (field === undefined || bodyText === undefined) return false;

  const sent: unknown = JSON.parse(bodyText);
  return (
    typeof sent === "object" && sent !== null && Object.hasOwn(sent, field)
  );
}

function isTimeout(error: unknown): boolean {
  return error instanceof Error && error.name === "TimeoutError";
}

// Node's "fetch failed" says nothing; its cause says "connect ECONNREFUSED",
// or holds one error per address in an `AggregateError` for `localhost`.
function socketErrors(error: unknown): Error[] {
  if (!(error instanceof Error)) return [];

  const inner = error.cause instanceof Error ? error.cause : error;

  if (inner instanceof AggregateError) {
    return inner.errors.filter(
      (candidate): candidate is Error => candidate instanceof Error,
    );
  }

  return [inner];
}

function hasSocketCode(error: unknown, code: string): boolean {
  return socketErrors(error).some(
    (socketError) => "code" in socketError && socketError.code === code,
  );
}

function failureText(error: unknown): string {
  const messages = socketErrors(error)
    .map((socketError) => socketError.message)
    .filter((message) => message !== "");

  if (messages.length > 0) return messages.join("; ");

  return error instanceof Error ? error.message : String(error);
}
