import { isDeepStrictEqual } from "node:util";
import {
  type HttpRequester,
  hostWithPort,
  type ProbeReading,
  type ReachabilityProvider,
  type ReachabilityRegions,
  type ReachabilityRequest,
  type ReachabilityTarget,
  regionCountries,
  type Vantage,
} from "@ephorate/core";
import { sleep } from "../scheduling/clock";
import { ProviderResponseError } from "./provider-response-error";

const API_BASE = "https://check-host.net";
// An empty list must not hide recovered points for a full refresh period.
const EMPTY_VANTAGE_TTL_MS = 5 * 60_000;

interface CheckHostProviderOptions {
  regions: ReachabilityRegions;
  vantageTtlMs: number;
  pollIntervalMs?: number;
  /** After it, whatever arrived is returned. */
  pollTimeoutMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export class CheckHostProvider implements ReachabilityProvider {
  readonly id = "check-host.net";

  private cachedVantages?: Vantage[];
  private cachedAt = 0;

  private readonly pollIntervalMs: number;
  private readonly pollTimeoutMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly options: CheckHostProviderOptions) {
    this.pollIntervalMs = options.pollIntervalMs ?? 3000;
    this.pollTimeoutMs = options.pollTimeoutMs ?? 30_000;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? sleep;
  }

  /** Cached: the list changes over days, checks run every few minutes. */
  async listVantages(requester: HttpRequester): Promise<Vantage[]> {
    const cacheTtlMs =
      this.cachedVantages?.length === 0
        ? Math.min(this.options.vantageTtlMs, EMPTY_VANTAGE_TTL_MS)
        : this.options.vantageTtlMs;
    if (
      this.cachedVantages !== undefined &&
      this.now() - this.cachedAt < cacheTtlMs
    ) {
      return this.cachedVantages;
    }

    const response = await requester.getJson<unknown>(
      `${API_BASE}/nodes/hosts`,
    );

    this.cachedVantages = this.selectVantages(response);
    this.cachedAt = this.now();

    return this.cachedVantages;
  }

  async probe({
    target,
    vantages,
    requester,
  }: ReachabilityRequest): Promise<ProbeReading[]> {
    const method = target.method;
    if (vantages.length === 0) return [];
    const hostParam =
      target.method === "tcp"
        ? hostWithPort(target.host, target.port)
        : target.url;
    const nodeParams = vantages.map(
      (vantage) => `node=${encodeURIComponent(vantage.id)}`,
    );

    const start = await requester.getJson<unknown>(
      `${API_BASE}/check-${method}?host=${encodeURIComponent(hostParam)}&${nodeParams.join("&")}`,
    );
    const { requestId, accepted } = parseStart(start);
    // An omitted list gives no exclusions. An empty list drops every point.
    const expected = new Set(
      vantages
        .map(({ id }) => id)
        .filter((id) => accepted === undefined || accepted.has(id)),
    );
    const raw = await this.pollResults(requester, requestId, expected);

    return vantages.map((vantage) =>
      toReading(vantage, method, raw.get(vantage.id)),
    );
  }

  /** Whatever arrived by the deadline; partial readings carry a verdict. */
  private async pollResults(
    requester: HttpRequester,
    requestId: string,
    expected: ReadonlySet<string>,
  ): Promise<Map<string, unknown>> {
    const deadline = this.now() + this.pollTimeoutMs;
    const url = `${API_BASE}/check-result/${encodeURIComponent(requestId)}`;
    // Counted as well as timed: an injected clock and sleep that do not
    // advance together would otherwise spin forever.
    const maxPolls = Math.ceil(
      this.pollTimeoutMs / Math.max(this.pollIntervalMs, 1),
    );
    let polls = 0;
    const results = new Map<string, unknown>();

    while (
      results.size < expected.size &&
      this.now() < deadline &&
      polls < maxPolls
    ) {
      polls++;
      await this.sleep(this.pollIntervalMs);

      const response = await requester.getJson<unknown>(url);
      if (!isSuccessfulResponse(response))
        throw new ProviderResponseError(
          "check-host.net returned an invalid result response",
        );

      for (const id of expected) {
        if (!Object.hasOwn(response, id)) continue;
        const result = response[id];
        if (result === null || result === undefined) continue;

        // Polls describe the same job. Neither conflicting answer can
        // establish an outage or a recovery.
        if (!results.has(id)) results.set(id, result);
        else if (!isDeepStrictEqual(results.get(id), result)) {
          throw new ProviderResponseError(
            "check-host.net returned conflicting results for the same point",
          );
        }
      }
    }

    return results;
  }

  private selectVantages(response: unknown): Vantage[] {
    const invalid = () =>
      new ProviderResponseError(
        "check-host.net returned an invalid point list",
      );
    if (!isSuccessfulResponse(response) || !isRecord(response.nodes))
      throw invalid();
    const countries = new Set(regionCountries(this.options.regions));
    // A single job uses the eligible points this provider lists.
    return Object.entries(response.nodes).flatMap(([id, info]) => {
      if (!isPointId(id) || !isRecord(info) || !Array.isArray(info.location))
        throw invalid();
      const [code, country, city] = info.location as unknown[];
      if (
        typeof code !== "string" ||
        !/^[a-z]{2}$/i.test(code) ||
        typeof country !== "string" ||
        typeof city !== "string"
      )
        throw invalid();
      const countryCode = code.toLowerCase();
      return countries.has(countryCode)
        ? [{ id, countryCode, city, network: "datacenter" }]
        : [];
    });
  }
}

function isPointId(id: string): boolean {
  return id !== "ok" && id !== "error" && /^[a-z0-9][a-z0-9.-]*$/i.test(id);
}

function isSuccessfulResponse(
  value: unknown,
): value is Record<string, unknown> {
  return (
    isRecord(value) &&
    !Object.hasOwn(value, "error") &&
    (!Object.hasOwn(value, "ok") || value.ok === 1)
  );
}

function parseStart(start: unknown): {
  requestId: string;
  accepted: ReadonlySet<string> | undefined;
} {
  const invalid = () =>
    new ProviderResponseError(
      "check-host.net returned an invalid check start response",
    );
  if (isRecord(start) && start.error === "too many requests")
    throw new ProviderResponseError(
      "check-host.net refused the check: too many requests",
    );
  if (!isSuccessfulResponse(start)) throw invalid();

  const { request_id: requestId, nodes } = start;
  // URL parsers normalise dot segments even when percent-encoded.
  if (
    typeof requestId !== "string" ||
    !requestId.isWellFormed() ||
    requestId.trim() === "" ||
    requestId === "." ||
    requestId === ".."
  )
    throw invalid();

  if (nodes === undefined) return { requestId, accepted: undefined };
  if (!isRecord(nodes)) throw invalid();
  const accepted = new Set<string>();
  for (const [id, info] of Object.entries(nodes)) {
    if (!isPointId(id) || !(Array.isArray(info) || isRecord(info)))
      throw invalid();
    accepted.add(id);
  }
  return { requestId, accepted };
}

function toReading(
  vantage: Vantage,
  method: ReachabilityTarget["method"],
  raw: unknown,
): ProbeReading {
  if (raw === null || raw === undefined) {
    return {
      vantage,
      method,
      ok: false,
      observed: false,
      error: "no response",
    };
  }

  switch (method) {
    case "http":
      return parseHttp(vantage, raw);
    case "tcp":
      return parseTcp(vantage, raw);
  }
}

/** `[[1, 0.13, "OK", "200", "ip"]]`; the first field is the success flag. */
function parseHttp(vantage: Vantage, raw: unknown): ProbeReading {
  const entry = Array.isArray(raw) ? raw[0] : null;

  if (Array.isArray(entry)) {
    const [flag, time, error] = entry as unknown[];
    if (
      flag === 1 &&
      typeof time === "number" &&
      Number.isFinite(time) &&
      time >= 0
    ) {
      return { vantage, method: "http", ok: true, rtt: time };
    }
    if (flag === 0 && typeof error === "string" && error.trim() !== "") {
      return { vantage, method: "http", ok: false, error };
    }
  }
  throw new ProviderResponseError(
    "check-host.net returned an invalid HTTPS result",
  );
}

/** `[{"time": 0.03}]` on success, `[{"error": "..."}]` on failure. */
function parseTcp(vantage: Vantage, raw: unknown): ProbeReading {
  const rejected = (
    invalidReason: NonNullable<ProbeReading["invalidReason"]>,
  ): ProbeReading => ({
    vantage,
    method: "tcp",
    ok: false,
    observed: false,
    invalidReason,
  });
  if (!Array.isArray(raw)) return rejected("expected_array");
  if (raw.length === 0) return rejected("empty_array");
  const entry: unknown = raw[0];
  if (!isRecord(entry)) return rejected("invalid_entry");
  if ("error" in entry) {
    if (typeof entry.error !== "string" || entry.error.trim() === "")
      return rejected("invalid_error");
    return { vantage, method: "tcp", ok: false, error: entry.error };
  }
  if (!("time" in entry)) return rejected("missing_time_or_error");
  if (typeof entry.time !== "number") return rejected("time_not_number");
  if (!Number.isFinite(entry.time) || entry.time < 0)
    return rejected("invalid_time");
  return { vantage, method: "tcp", ok: true, rtt: entry.time };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
