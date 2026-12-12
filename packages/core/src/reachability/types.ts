export type ReachabilityMethod = "tcp" | "http";

export interface Vantage {
  id: string;
  countryCode: string;
  city?: string | undefined;
  network: "datacenter" | "residental" | "mobile";
}

export interface ProbeReading {
  vantage: Vantage;
  method: ReachabilityMethod;
  ok: boolean;
  /** No usable observation for the selected point. */
  observed?: false;
  invalidReason?:
    | "expected_array"
    | "empty_array"
    | "invalid_entry"
    | "invalid_flag"
    | "missing_time_or_error"
    | "time_not_number"
    | "invalid_time"
    | "invalid_error";
  rtt?: number | undefined;
  error?: string | undefined;
}

export type ReachabilityTarget =
  | { method: "tcp"; host: string; port: number }
  | { method: "http"; url: string };

/** Injected: where a request originates is not the provider's business. */
export interface HttpRequester {
  getJson<T>(url: string, signal?: AbortSignal): Promise<T>;
}

export class HttpRequestError extends Error {
  constructor(
    readonly url: string,
    readonly status: number | undefined,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "HttpRequestError";
  }
}

/** Shared by discovery and all endpoints in one attempt on one node. */
export interface ReachabilityDeadline {
  readonly signal: AbortSignal;
  remainingMs(): number;
  throwIfExpired(): void;
}

export interface ReachabilityRequest {
  target: ReachabilityTarget;
  vantages: readonly Vantage[];
  /** How this particular run reaches the outside world. */
  requester: HttpRequester;
  deadline?: ReachabilityDeadline;
  /** Latest completed poll, including unreported points, if a later poll stalls. */
  onPartial?: (readings: ProbeReading[]) => void;
}

/** check-host today; readings from several providers merge in `summarize`. */
export interface ReachabilityProvider {
  readonly id: string;

  listVantages(
    requester: HttpRequester,
    deadline?: ReachabilityDeadline,
  ): Promise<Vantage[]>;
  probe(request: ReachabilityRequest): Promise<ProbeReading[]>;
}
