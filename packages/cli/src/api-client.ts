import { Agent, request as httpRequest } from "node:http";
import { Readable } from "node:stream";
import {
  type Acknowledgement,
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
  isMetricStatus,
  type JournalPage,
  type JournalQuery,
  type JournalTimeline,
  type JournalTimelineQuery,
  type RemovedAcknowledgementResponse,
  type StateResponse,
  TIMELINE_BUCKET_SECONDS,
} from "@ephorate/core";
import { incompatibleCollectorText, versionIn } from "./remote-version";

/** `refused` alone means "is `ephor serve` running there?". */
type ApiFailure =
  | "refused"
  | "unreachable"
  /** The tunnel's ssh is gone; the request never left this machine. */
  | "link-closed"
  | "timeout"
  | "unauthorized"
  | "rejected"
  | "bad-answer"
  /** An ephor collector, answering in a form this client cannot read. */
  | "incompatible";

export class ApiError extends Error {
  constructor(
    readonly failure: ApiFailure,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "ApiError";
  }
}

interface ApiClientOptions {
  apiUrl: string;
  apiUrlSource?: "EPHOR_API_URL" | undefined;
  token: string;
  tokenSource?: string | undefined;
  /** Set when `apiUrl` is a tunnel's local end: the messages name the far end. */
  tunnel?:
    | {
        remote: string;
        remotePort: number;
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

  async state(): Promise<StateResponse> {
    const answer = await this.request("GET", "/api/state");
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
    if (!isCheckResponse(answer)) {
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
  ): Promise<unknown> {
    const { apiUrl, token } = this.options;
    const signal = AbortSignal.timeout(timeoutMs);
    let response: Response;

    try {
      const headers = new Headers({
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      });
      const request = {
        method,
        headers,
        signal,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      };
      const url = new URL(`${apiUrl}${path}`);
      response =
        url.protocol === "http:"
          ? await requestDirectHttp(url, request)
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
          ? `${this.collector()} rejected the token in ${tunnel.tokenSource}: ` +
              "it must be the one `ephor serve` there runs with"
          : `${this.collector()} rejected the token in ${tokenSource ?? "EPHOR_TOKEN or the token file"}: ` +
              "it must be the one `ephor serve` runs with",
      );
    }

    if (!response.ok) {
      throw new ApiError(
        "rejected",
        `${this.collector()} answered ${response.status}` +
          `${redactToken(await errorTextIn(response), token)}`,
      );
    }

    try {
      const answer: unknown = await response.json();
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
    } catch (cause) {
      // The signal covers the body: a tunnel stalling mid-answer is a timeout.
      if (signal.aborted) throw this.nothingCameBack(signal.reason, timeoutMs);

      throw this.badAnswer(path, "is not JSON", cause);
    }
  }

  /** `the collector at <url>`, or on the far end of a tunnel. */
  private collector(): string {
    const { tunnel, apiUrlSource } = this.options;
    return tunnel
      ? `the collector on ${tunnel.remote}`
      : `the collector at ${this.displayApiUrl}${apiUrlSource === undefined ? "" : ` (${apiUrlSource})`}`;
  }

  private nothingCameBack(cause: unknown, timeoutMs: number): ApiError {
    const { tunnel } = this.options;

    if (isTimeout(cause)) {
      return new ApiError(
        "timeout",
        `no answer from ${this.collector()} within ${timeoutMs / 1000} s`,
        { cause },
      );
    }

    // Measured: through a tunnel, nothing listening there reads as a reset
    // here, not a refusal; ssh took the connection, its far end could not.
    if (tunnel && hasSocketCode(cause, "ECONNRESET")) {
      return new ApiError(
        "refused",
        `no \`ephor serve\` on ${tunnel.remote}: ssh connected, but nothing ` +
          `answers on port ${tunnel.remotePort} there`,
        { cause },
      );
    }
    // Closed before the headers: the same, or a serve that stopped mid-way.
    if (tunnel && hasSocketCode(cause, "UND_ERR_SOCKET")) {
      return new ApiError(
        "refused",
        `the collector on ${tunnel.remote} closed the connection before ` +
          `answering: no \`ephor serve\` on port ${tunnel.remotePort} there, ` +
          "or it stopped",
        { cause },
      );
    }

    // ssh listens on the local end while it lives: refused there, it is gone.
    if (tunnel && hasSocketCode(cause, "ECONNREFUSED")) {
      return new ApiError(
        "link-closed",
        `the ssh link to ${tunnel.remote} closed`,
        { cause },
      );
    }

    if (hasSocketCode(cause, "ECONNREFUSED")) {
      return new ApiError(
        "refused",
        `cannot reach ${this.collector()}: ${redactToken(failureText(cause), this.options.token)}. ` +
          "Is `ephor serve` running there?",
        { cause },
      );
    }

    return new ApiError(
      "unreachable",
      `cannot reach ${this.collector()}: ${redactToken(failureText(cause), this.options.token)}.`,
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
): Promise<Response> {
  if (url.username !== "" || url.password !== "")
    throw new Error("the API URL must not carry credentials");
  const { method, signal, body } = options;
  const headers = Object.fromEntries(options.headers);
  headers["accept-encoding"] = "identity";
  if (body !== undefined)
    headers["content-length"] = String(Buffer.byteLength(body));

  return new Promise((resolve, reject) => {
    const request = httpRequest(
      url,
      { method, headers, signal, agent: DIRECT_HTTP_AGENT },
      (incoming) => {
        const status = incoming.statusCode ?? 0;
        if (status < 200 || status > 599) {
          incoming.destroy();
          reject(new Error("invalid HTTP response status"));
          return;
        }
        const noBody = status === 204 || status === 205 || status === 304;
        if (noBody) incoming.resume();
        resolve(
          new Response(noBody ? null : Readable.toWeb(incoming), { status }),
        );
      },
    );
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

/** Check the state envelope and the statuses used in fleet summaries. */
function isStateResponse(value: unknown): value is StateResponse {
  const candidate = value as { now?: unknown; nodes?: unknown } | null;
  return (
    typeof candidate?.now === "number" &&
    Array.isArray(candidate.nodes) &&
    candidate.nodes.every(
      (node: unknown) =>
        typeof node === "object" &&
        node !== null &&
        "status" in node &&
        isMetricStatus(node.status),
    )
  );
}

export function isCheckResponse(value: unknown): value is CheckResponse {
  if (!isStateResponse(value)) return false;

  const candidate = value as Partial<CheckResponse>;

  return (
    typeof candidate.startedAt === "number" &&
    typeof candidate.complete === "boolean" &&
    Array.isArray(candidate.pending)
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

function isAcknowledgement(value: unknown): value is Acknowledgement {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { node?: unknown }).node === "string" &&
    typeof (value as { status?: unknown }).status === "string" &&
    typeof (value as { since?: unknown }).since === "number" &&
    typeof (value as { untilOk?: unknown }).untilOk === "boolean"
  );
}

async function errorTextIn(response: Response): Promise<string> {
  try {
    const body: unknown = await response.json();

    if (
      typeof body === "object" &&
      body !== null &&
      typeof (body as { error?: unknown }).error === "string"
    ) {
      return `: ${(body as { error: string }).error}`;
    }
  } catch {
    // Not JSON: nothing to quote.
  }

  return " with no error text";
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
