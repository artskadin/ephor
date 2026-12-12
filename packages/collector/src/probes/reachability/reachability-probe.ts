import {
  type DecisiveCount,
  endpointMetric,
  endpointRegionMetric,
  endpointTransport,
  HttpRequestError,
  type HttpRequester,
  type MetricPoint,
  type Probe,
  type ProbeContext,
  type ProbeDescriptor,
  type ProbeError,
  type ProbeOutcome,
  type ProbeReading,
  REGION_SETTINGS_EXAMPLE,
  type ReachabilityProvider,
  type ReachabilityRegions,
  type ReachabilityRequest,
  type ReachabilityResult,
  type ResolvedEndpoint,
  reachabilityRegionScope,
  regionCountries,
  resolveEndpoints,
  summarize,
} from "@ephorate/core";
import { AttemptDeadline } from "../../reachability/attempt-deadline";
import { ProviderResponseError } from "../../reachability/provider-response-error";
import {
  type ReachabilitySettings,
  ReachabilitySettingsSchema,
  reachabilitySettingsShape,
} from "../../reachability/settings";

export const reachabilityProbeDescriptor: ProbeDescriptor = {
  name: "reachability",
  requiresExecutor: false,
  requiresEndpoints: true,
  requiredSettings: {
    regions: `reachability needs at least one target country: ${REGION_SETTINGS_EXAMPLE}`,
  },
  summary: "answers from outside, by region; nothing on the node",
  defaults: {
    interval: 300,
    timeout: 60,
    retries: 1,
    // A backstop, not a throttle: measured ~3 in flight for 200 nodes.
    concurrency: 50,
  },
  settings: reachabilitySettingsShape,
  listMetrics: (node, settings) => {
    const { regions } = ReachabilitySettingsSchema.parse(settings);
    return buildMetricIds(
      resolveEndpoints(node.host, node.endpoints),
      regionCountries(regions),
    );
  },
  listAllMetrics: (settings, nodes) => {
    const { regions } = ReachabilitySettingsSchema.parse(settings);
    const endpoints = nodes.flatMap((node) =>
      resolveEndpoints(node.host, node.endpoints),
    );
    return [
      ...new Set(buildMetricIds(endpoints, regionCountries(regions))),
    ].filter((metric) => !metric.endsWith(".attempt"));
  },
};

function buildMetricIds(
  endpoints: readonly ResolvedEndpoint[],
  regionNames: readonly string[],
): string[] {
  return endpoints.flatMap(({ name, target }) => {
    const method = target.method;
    return method === "udp"
      ? []
      : [
          endpointMetric(name, "verdict"),
          endpointMetric(name, "attempt"),
          ...regionNames.map((region) =>
            endpointRegionMetric(name, region, method),
          ),
        ];
  });
}

type EndpointRun = { endpoint: ResolvedEndpoint } & (
  | { kind: "measured"; result: ReachabilityResult }
  | { kind: "failed"; error: ProbeError; coverage?: DecisiveCount[] }
  | { kind: "unsupported" }
);

interface ReachabilityProbeOptions {
  createProvider: (
    settings: ReachabilitySettings & { regions: ReachabilityRegions },
  ) => ReachabilityProvider;
  /** Where the requests originate: a separate concern from who answers them. */
  requesterFor: (context: ProbeContext) => HttpRequester;
}

export class ReachabilityProbe implements Probe<EndpointRun[]> {
  readonly descriptor = reachabilityProbeDescriptor;

  /** Reused: the provider caches the vantage point list. */
  private provider?: ReachabilityProvider | undefined;

  constructor(private readonly options: ReachabilityProbeOptions) {}

  async run(context: ProbeContext): Promise<ProbeOutcome<EndpointRun[]>> {
    const startedAt = Date.now();
    const endpoints = resolveEndpoints(context.host, context.endpoints);
    const deadline = new AttemptDeadline(context.timeoutMs);
    const fail = (
      error: ProbeError,
      runs?: EndpointRun[],
    ): ProbeOutcome<EndpointRun[]> => ({
      ok: false,
      error,
      durationMs: Date.now() - startedAt,
      failedData:
        runs ??
        endpoints
          .filter(({ target }) => target.method !== "udp")
          .map((endpoint) => ({ endpoint, kind: "failed", error })),
    });

    try {
      if (endpoints.length === 0) {
        return fail({ kind: "not_configured", what: "endpoints" });
      }

      if (endpoints.every(({ target }) => target.method === "udp")) {
        return {
          ok: true,
          data: endpoints.map((endpoint) => ({
            endpoint,
            kind: "unsupported",
          })),
          durationMs: Date.now() - startedAt,
        };
      }

      // Parsed again to type the settings without core knowing them.
      const settings = ReachabilitySettingsSchema.parse(context.settings);

      const { regions } = settings;
      if (regions === undefined) {
        return fail({
          kind: "not_configured",
          what: "probes.reachability.regions",
        });
      }

      this.provider ??= this.options.createProvider({ ...settings, regions });

      const provider = this.provider;
      const requester = this.options.requesterFor(context);
      const vantages = await deadline.run(() =>
        provider.listVantages(requester, deadline),
      );

      const runs: EndpointRun[] = [];
      for (const endpoint of endpoints) {
        const { target } = endpoint;
        if (target.method === "udp") {
          runs.push({ endpoint, kind: "unsupported" });
          continue;
        }

        try {
          const readings =
            vantages.length === 0
              ? []
              : await readEndpoint(provider, deadline, {
                  target,
                  vantages,
                  requester,
                });
          const result = summarize({
            readings,
            regions,
            method: target.method,
          });
          const coverage = result.regions.map(({ decisive }) => decisive);
          const incomplete = coverage.filter(
            ({ invalid }) => invalid !== undefined,
          );
          if (incomplete.length > 0) {
            context.logger?.warn("reachability measurement incomplete", {
              endpoint: endpoint.name,
              method: target.method,
              countries: incomplete.map(
                ({ region, reported, total, invalid }) => ({
                  country: region,
                  selected: total,
                  usable: reported ?? total,
                  invalid,
                  rejected: readings
                    .filter(
                      ({ vantage, invalidReason }) =>
                        vantage.countryCode === region &&
                        invalidReason !== undefined,
                    )
                    .map(({ vantage, invalidReason }) => ({
                      point: /^[a-z0-9][a-z0-9.-]{0,252}$/i.test(vantage.id)
                        ? vantage.id
                        : "(invalid point id)",
                      reason: invalidReason,
                    })),
                }),
              ),
            });
          }
          if (
            coverage.every(({ total, reported }) => (reported ?? total) === 0)
          ) {
            runs.push({
              endpoint,
              kind: "failed",
              coverage,
              error: deadline.signal.aborted
                ? { kind: "timeout" }
                : {
                    kind: "bad_response",
                    detail:
                      incomplete.length > 0
                        ? `check-host.net returned an invalid ${endpointTransport(endpoint).toUpperCase()} result`
                        : vantages.length === 0
                          ? "the provider has no points in the configured countries"
                          : "no selected point reported a result",
                  },
            });
            continue;
          }
          runs.push({
            endpoint,
            kind: "measured",
            result,
          });
        } catch (cause) {
          runs.push({
            endpoint,
            kind: "failed",
            error: toProbeError(cause),
          });
        }
      }

      // A failed endpoint must not discard a sibling's valid measurements.
      if (!runs.some((run) => run.kind === "measured")) {
        if (deadline.signal.aborted) return fail({ kind: "timeout" }, runs);
        const failure = runs.find((run) => run.kind === "failed");
        if (failure !== undefined) {
          return fail(failure.error, runs);
        }
      }
      return { ok: true, data: runs, durationMs: Date.now() - startedAt };
    } catch (cause) {
      return fail(toProbeError(cause));
    } finally {
      deadline.dispose();
    }
  }

  toMetrics(runs: EndpointRun[], context: ProbeContext): MetricPoint[] {
    const base = { ts: context.startedAt, node: context.nodeName };
    const points: MetricPoint[] = [];
    const regionScope = reachabilityRegionScope(context.settings);

    for (const run of runs) {
      const { endpoint } = run;
      const { name, destination, target } = endpoint;
      if (run.kind === "unsupported" || target.method === "udp") continue;
      const identity = {
        destination,
        transport: endpointTransport(endpoint),
        regionScope,
      };
      points.push({
        ...base,
        metric: endpointMetric(name, "attempt"),
        ok: run.kind === "measured",
        meta:
          run.kind === "failed"
            ? {
                ...identity,
                error: measurementError(run.error),
                ...(run.coverage === undefined
                  ? {}
                  : { regions: run.coverage }),
              }
            : identity,
      });
      if (run.kind !== "measured") continue;

      const { verdict } = run.result;
      points.push({
        ...base,
        metric: endpointMetric(name, "verdict"),
        value: VERDICT_CODES[verdict],
        ok: verdict === "ok",
        meta: {
          ...identity,
          verdict,
          regions: run.result.regions.map((region) => region.decisive),
          reportingPoints: Object.fromEntries(
            run.result.regions.map(({ decisive, reportingPoints }) => [
              decisive.region,
              reportingPoints,
            ]),
          ),
        },
      });
      for (const { decisive, rtt, network } of run.result.regions) {
        const { region, passed, total } = decisive;
        const reported = decisive.reported ?? total;
        if (reported === 0) continue;
        points.push({
          ...base,
          metric: endpointRegionMetric(name, region, target.method),
          value: passed / reported,
          ok: passed > 0,
          meta: {
            ...identity,
            passed,
            total,
            reported,
            rtt,
            network,
          },
        });
      }
    }

    return points;
  }
}

async function readEndpoint(
  provider: ReachabilityProvider,
  deadline: AttemptDeadline,
  request: ReachabilityRequest,
): Promise<ProbeReading[]> {
  let partial: ProbeReading[] | undefined;
  try {
    return await deadline.run(() =>
      provider.probe({
        ...request,
        deadline,
        onPartial: (readings) => {
          if (!deadline.signal.aborted && deadline.remainingMs() > 0)
            partial = readings;
        },
      }),
    );
  } catch (cause) {
    // A conflicting response invalidates earlier evidence, unlike a timeout.
    if (deadline.signal.aborted && cause === deadline.signal.reason && partial)
      return partial;
    throw cause;
  }
}

// "The service said no" is retried differently from a network failure.
function toProbeError(cause: unknown): ProbeError {
  if (cause instanceof Error && cause.name === "TimeoutError")
    return { kind: "timeout" };
  if (cause instanceof ProviderResponseError) {
    return { kind: "bad_response", detail: cause.message };
  }

  if (!(cause instanceof HttpRequestError)) {
    return { kind: "internal", cause };
  }

  if (cause.status === undefined) {
    return { kind: "unreachable", detail: cause.message };
  }

  return { kind: "bad_response", status: cause.status };
}

function measurementError(error: ProbeError): string {
  if ("detail" in error && error.detail)
    return `${error.kind}: ${error.detail}`;
  if (error.kind === "bad_response" && error.status !== undefined) {
    return `bad_response: HTTP ${error.status}`;
  }
  if (error.kind === "not_configured")
    return `not_configured: missing ${error.what}`;
  return error.kind;
}

/** Ordered by severity, for charts. */
const VERDICT_CODES = {
  ok: 0,
  partial: 1,
  blocked: 2,
  down: 3,
  unknown: 4,
} as const;
