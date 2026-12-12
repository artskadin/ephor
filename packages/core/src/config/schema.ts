import { z } from "zod";
import type { ProbeDescriptor } from "../types/probe-contract";
import { Duration } from "./duration";

const FIELDS_AN_ALIAS_OVERRIDES = ["user", "port", "jump"] as const;

// `ssh: achilles` for an alias in ~/.ssh/config, the object form otherwise.
const SshTargetSchema = z
  .object({
    alias: z.string().min(1).optional(),
    user: z.string().min(1).optional(),
    // No default: written or not must show after parsing, and without
    // `-p` ssh uses its own (22, or ~/.ssh/config's).
    port: z.number().int().min(1).max(65535).optional(),
    key: z.string().min(1).optional(),
    jump: z.string().min(1).optional(),
  })
  .strict()
  .superRefine((ssh, context) => {
    if (ssh.alias === undefined) return;

    // ssh takes these from ~/.ssh/config for an alias: they were dropped.
    const written = FIELDS_AN_ALIAS_OVERRIDES.filter(
      (field) => ssh[field] !== undefined,
    );
    if (written.length > 0) {
      context.addIssue({
        code: "custom",
        message:
          `with \`alias\`, ${written.join(", ")} come from ~/.ssh/config: ` +
          `drop alias, or drop ${written.join(", ")}`,
      });
    }
  });

const SshSchema = z.preprocess(
  (value) => (typeof value === "string" ? { alias: value } : value),
  SshTargetSchema,
);

export type Ssh = z.infer<typeof SshTargetSchema>;

// `443` for the common case, the object form for a label or a private port.
const ExposeSchema = z.enum(["public", "local", "bastion"]);

const PortTargetSchema = z
  .object({
    port: z.number().int().min(1).max(65535),
    proto: z.enum(["tcp", "udp"]).default("tcp"),
    label: z.string().min(1).optional(),
    expose: ExposeSchema.default("public"),
  })
  .strict();

const PortSchema = z.union([
  z
    .number()
    .int()
    .min(1)
    .max(65535)
    .transform((port) => PortTargetSchema.parse({ port })),
  PortTargetSchema,
]);

export type Port = z.infer<typeof PortTargetSchema>;

const SPEED_FORM = /^(\d+(?:\.\d+)?)\s*(Mbit|Gbit)$/i;

// To Mbit/s. Always with a unit: a bare `1` meant as a gigabit would read
// as 1 Mbit/s, and 450 Mbit/s of traffic as 45 000% of the port.
const SpeedSchema = z
  .string({
    error: (issue) =>
      issue.input === undefined
        ? "missing: a speed like 500Mbit or 1Gbit"
        : "a speed like 500Mbit or 1Gbit",
  })
  .regex(SPEED_FORM, "a speed like 500Mbit or 1Gbit")
  .transform((text) => {
    const [, amount = "0", unit = ""] = SPEED_FORM.exec(text) ?? [];
    return Number(amount) * (unit.toLowerCase() === "gbit" ? 1000 : 1);
  })
  .pipe(z.number().positive("a speed above zero"));

const BandwidthTargetSchema = z
  .object({ received: SpeedSchema, sent: SpeedSchema })
  .strict();

// The hoster's promise for the node's port. `1Gbit` for both directions,
// the long form when the tariff differs. A wrong short form is reported
// once, on `bandwidth`: not on `received` and `sent`, never written.
const BandwidthSchema = z.preprocess((value, context) => {
  const isLongForm =
    typeof value === "object" && value !== null && !Array.isArray(value);
  if (isLongForm || value === undefined) return value;

  const speed = SpeedSchema.safeParse(value);
  if (!speed.success) {
    for (const issue of speed.error.issues) {
      context.addIssue({
        code: "custom",
        message: issue.message,
        input: value,
      });
    }
    return z.NEVER;
  }
  return { received: value, sent: value };
}, BandwidthTargetSchema);

/** In Mbit/s, each direction of the node's port. */
export type Bandwidth = z.infer<typeof BandwidthTargetSchema>;

// The first due time can add one interval and a tick to a valid Date.
const MAX_PROBE_INTERVAL_SECONDS = Math.floor(
  (Number.MAX_SAFE_INTEGER - 8_640_000_000_000_000 - 1000) / 1000,
);

const ProbeTimeoutSchema = Duration.pipe(
  z
    .int()
    .positive()
    .max(Math.floor(Number.MAX_SAFE_INTEGER / 1000)),
);

// The same keys at both levels. `concurrency` is global-only: it caps a
// resource shared by every node.
const baseProbeShape = {
  enabled: z.boolean().optional(),
  interval: Duration.pipe(
    z.int().positive().max(MAX_PROBE_INTERVAL_SECONDS),
  ).optional(),
  timeout: ProbeTimeoutSchema.optional(),
  retries: z.number().int().min(0).optional(),
} satisfies z.ZodRawShape;

// `speed:` left blank is a written section: it switches the probe on.
const NodeProbeConfigSchema = z.preprocess(
  (value) => value ?? {},
  z
    .object({
      ...baseProbeShape,
      source: z.literal("local").optional(),
    })
    .strict(),
);

const GlobalProbeConfigSchema = z
  .object({
    ...baseProbeShape,
    concurrency: z.number().int().min(1).optional(),
  })
  .strict();

/** The keys every probe understands; anything else belongs to one probe. */
const BASE_PROBE_KEYS: readonly string[] = Object.keys({
  ...baseProbeShape,
  concurrency: true,
});

type GlobalProbeConfig = z.infer<typeof GlobalProbeConfigSchema>;

// No `interval` here: one number cannot mean both "read /proc" and
// "download for ten seconds". No `enabled`: one line would switch on every
// probe, `speed` and its traffic too, and the file would not say which.
const ProbeDefaultsSchema = z
  .object({
    enabled: z
      .undefined({
        error:
          "remove this line: a probe runs where its section is written, " +
          "e.g. probes.system:",
      })
      .optional(),
    timeout: ProbeTimeoutSchema.optional(),
    retries: z.number().int().min(0).optional(),
    interval: z
      .undefined({
        error: "interval is set per probe, e.g. probes.system.interval",
      })
      .optional(),
  })
  .strict();

const StorageSchema = z
  .object({
    driver: z.enum(["sqlite"]).default("sqlite"),
    // No default: a relative path follows the working directory, which in a
    // container bypasses the data volume. The collector picks an absolute one.
    path: z.string().min(1).optional(),
    retention: Duration.default(7_776_000), // 90 days
    pruneAt: z
      .string()
      .regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Expected HH:MM")
      .default("04:00"),
  })
  .strict();

// Below the ephemeral range of macOS and Linux, unassigned at IANA.
export const DEFAULT_API_PORT = 31556;

// The token is not here on purpose: a config file gets copied, pasted into
// bug reports and committed. It lives in `EPHOR_TOKEN` or the token file.
const ApiSchema = z
  .object({
    enabled: z.boolean().default(true),
    // Configurable only for containers, where 127.0.0.1 is unreachable from
    // the host's port mapping.
    bind: z.string().min(1).default("127.0.0.1"),
    // Unassigned at IANA and below the ephemeral ranges (Linux 32768–60999,
    // macOS 49152–65535): an outgoing connection took 53556 as a source port.
    port: z.number().int().min(1).max(65535).default(DEFAULT_API_PORT),
  })
  .strict();

export type ApiSettings = z.infer<typeof ApiSchema>;

// Keyed by metric id, in the metric's own unit, optional everywhere: a
// metric without a threshold is shown and never coloured.
const WorseWhenSchema = z.enum(["above", "below"]);
type WorseWhen = z.infer<typeof WorseWhenSchema>;

const ThresholdSchema = z
  .object({
    warn: z.number().optional(),
    critical: z.number().optional(),
    /** Which side of the number is the bad one. */
    worseWhen: WorseWhenSchema.optional(),
  })
  .strict()
  .superRefine((threshold, context) => {
    const { warn, critical, worseWhen } = threshold;

    if (warn === undefined && critical === undefined) {
      context.addIssue({
        code: "custom",
        message: "a threshold needs warn, critical, or both",
      });
      return;
    }

    if (warn !== undefined && critical !== undefined) {
      if (warn === critical) {
        context.addIssue({
          code: "custom",
          message: `warn and critical must differ; both are ${warn}`,
        });
        return;
      }

      // Two bounds say the direction: 85 → 95 climbs, 50 → 20 falls.
      const implied = critical > warn ? "above" : "below";
      if (worseWhen !== undefined && worseWhen !== implied) {
        context.addIssue({
          code: "custom",
          message:
            `warn ${warn} and critical ${critical} mean the metric is worse ` +
            `${implied}, but worseWhen says ${worseWhen}`,
          path: ["worseWhen"],
        });
      }
      return;
    }

    // One bound cannot imply a direction: 50 Mbit/s is bad below, 50% of a
    // disk is bad above.
    if (worseWhen === undefined) {
      context.addIssue({
        code: "custom",
        message:
          "a single bound does not say which side is bad; add " +
          "worseWhen: above or worseWhen: below",
      });
    }
  })
  .transform((threshold) => {
    const { warn, critical } = threshold;

    const worseWhen: WorseWhen =
      warn !== undefined && critical !== undefined
        ? critical > warn
          ? "above"
          : "below"
        : // Present by the rule above; the fallback satisfies the type.
          (threshold.worseWhen ?? "above");

    const resolved: { warn?: number; critical?: number; worseWhen: WorseWhen } =
      { worseWhen };

    if (warn !== undefined) resolved.warn = warn;
    if (critical !== undefined) resolved.critical = critical;

    return resolved;
  });

export type Threshold = z.infer<typeof ThresholdSchema>;

// `null` on a node drops an inherited threshold; an invented `warn: 200`
// would hide a real problem instead.
const ThresholdsSchema = optionalSection(
  z.record(z.string().min(1), ThresholdSchema.nullable()).default({}),
);

export const NODE_NAME_FORM = /^[a-z0-9][a-z0-9_-]*$/i;

function containsControlCharacter(value: string): boolean {
  return [...value].some((character) => {
    const code = character.charCodeAt(0);
    return code < 0x20 || (code >= 0x7f && code <= 0x9f);
  });
}

const EndpointPortSchema = z.number().int().min(1).max(65535);
const HttpsEndpointSchema = z.string().refine((value) => {
  if (
    !/^https:\/\/[^/]/i.test(value) ||
    /[\s\\#]/.test(value) ||
    containsControlCharacter(value)
  ) {
    return false;
  }
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      url.username === "" &&
      url.password === "" &&
      url.port !== "0"
    );
  } catch {
    return false;
  }
}, "use an absolute HTTPS URL without credentials or a fragment");

function isEndpointHost(host: string): boolean {
  if (/[\s/\\?#@%]/.test(host) || containsControlCharacter(host)) return false;
  const authority =
    host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  try {
    const url = new URL(`http://${authority}`);
    return (
      url.port === "" && (!authority.startsWith("[") || authority.endsWith("]"))
    );
  } catch {
    return false;
  }
}

const EndpointSchema = z.union([
  z.object({ tcp: EndpointPortSchema }).strict(),
  z.object({ https: HttpsEndpointSchema }).strict(),
  z.object({ udp: EndpointPortSchema }).strict(),
]);

const ENDPOINT_EXAMPLE =
  "add `endpoints: { vpn: { tcp: 443 } }` (use the actual public entry port)";

const EndpointsSchema = z
  .record(
    z
      .string()
      .regex(NODE_NAME_FORM, "endpoint names use letters, digits, - and _"),
    EndpointSchema,
  )
  .refine((endpoints) => Object.keys(endpoints).length > 0, ENDPOINT_EXAMPLE);

export type Endpoints = z.infer<typeof EndpointsSchema>;

const nodeShape = {
  name: z.string().regex(NODE_NAME_FORM, "letters, digits, - and _"),
  host: z.string().min(1),
  endpoints: EndpointsSchema.optional(),
  tags: optionalSection(z.array(z.string().min(1)).default([])),
  enabled: z.boolean().default(true),
  ssh: optionalSection(SshSchema.optional()),
  ports: optionalSection(z.array(PortSchema).default([])),
  bandwidth: optionalSection(BandwidthSchema.optional()),
  probes: optionalSection(
    z.record(z.string(), NodeProbeConfigSchema).default({}),
  ),
  thresholds: ThresholdsSchema,
} satisfies z.ZodRawShape;

const NodeSchema = z.object(nodeShape).strict();
export type Node = z.infer<typeof NodeSchema>;

/** Not baked in: registering a probe is what makes its section valid. */
export function buildConfigSchema(descriptors: readonly ProbeDescriptor[]) {
  const globalByName = new Map(
    descriptors.map((descriptor) => [
      descriptor.name,
      buildGlobalProbeSchema(descriptor),
    ]),
  );

  const knownNames = [...globalByName.keys()];

  const GlobalProbesSchema = optionalSection(
    z
      .record(z.string(), z.unknown())
      .default({})
      .transform((raw, context): Record<string, GlobalProbeConfig> => {
        for (const name of Object.keys(raw)) {
          if (globalByName.has(name)) continue;
          context.addIssue(unknownProbeIssue(name, knownNames));
        }

        const parsed: Record<string, GlobalProbeConfig> = {};

        // Every registered probe gets an entry, so its settings' defaults
        // apply to a node that switches it on by itself.
        for (const [name, schema] of globalByName) {
          const result = schema.safeParse(raw[name] ?? {});

          if (!result.success) {
            for (const issue of result.error.issues) {
              context.addIssue({ ...issue, path: [name, ...issue.path] });
            }
            continue;
          }

          // The schema extends the shared shape, so the data is a superset.
          const section = result.data as GlobalProbeConfig;
          parsed[name] = {
            ...section,
            // Written, even blank, is on: nothing runs that the file omits.
            enabled: section.enabled ?? Object.hasOwn(raw, name),
          };
        }

        return parsed;
      }),
  );

  const NodeWithKnownProbesSchema = NodeSchema.extend({
    // Only for the migration error, which also needs the global system switch.
    local: z.unknown().optional(),
  })
    .strict()
    .superRefine((node, context) => {
      for (const [name, section] of Object.entries(node.probes)) {
        if (section.source !== undefined && name !== "system") {
          context.addIssue({
            code: "custom",
            message:
              "`source: local` is only valid under a node's probes.system",
            path: ["probes", name, "source"],
          });
        }
        if (globalByName.has(name)) continue;
        context.addIssue({
          ...unknownProbeIssue(name, knownNames),
          path: ["probes"],
        });
      }

      checkThresholdProbes(node.thresholds, knownNames, context, [
        "thresholds",
      ]);
    });

  return z
    .object({
      probeDefaults: optionalSection(ProbeDefaultsSchema.prefault({})),
      probes: GlobalProbesSchema,
      thresholds: ThresholdsSchema,
      // Absent or left blank under the template's comments: the same
      // message as an empty list, not "expected array, received null".
      nodes: z.preprocess(
        (value) => value ?? [],
        z
          .array(NodeWithKnownProbesSchema)
          .min(1, "at least one node: list yours under `nodes:`"),
      ),
      storage: optionalSection(StorageSchema.prefault({})),
      api: optionalSection(ApiSchema.prefault({})),
    })
    .strict()
    .transform((config, context) => {
      const nodes = config.nodes.map(({ local, ...node }, index) => {
        if (local !== undefined) {
          context.addIssue({
            code: "custom",
            path: ["nodes", index, "local"],
            message: localMigrationMessage(
              local,
              node,
              isEnabledInConfig(config, node, "system"),
            ),
          });
        }
        return node;
      });
      return { ...config, nodes };
    })
    .superRefine((config, context) => {
      const localNodes = config.nodes.filter(
        (node) => node.probes.system?.source === "local",
      );
      if (localNodes.length > 1) {
        context.addIssue({
          code: "custom",
          path: ["nodes"],
          message: `only one node may use probes.system.source: local, including disabled nodes; found: ${localNodes.map((node) => node.name).join(", ")}`,
        });
      }
      checkSomethingRuns(config, descriptors, context);
      for (const { name, requiredSettings } of descriptors) {
        if (
          requiredSettings === undefined ||
          !config.nodes.some(
            (node) => node.enabled && isEnabledInConfig(config, node, name),
          )
        )
          continue;
        const settings = probeSpecificSettings(config.probes[name]);
        for (const [key, message] of Object.entries(requiredSettings)) {
          if (settings[key] === undefined) {
            context.addIssue({
              code: "custom",
              path: ["probes", name, key],
              message,
            });
          }
        }
      }
      checkThresholdProbes(config.thresholds, knownNames, context, [
        "thresholds",
      ]);

      const metricCatalog = (nodes: readonly Node[]) =>
        new Map(
          descriptors.map((descriptor) => [
            descriptor.name,
            descriptor.listAllMetrics(
              probeSpecificSettings(config.probes[descriptor.name]),
              nodes,
            ),
          ]),
        );
      if (Object.keys(config.thresholds).length > 0) {
        checkThresholdMetrics(
          config.thresholds,
          metricCatalog(config.nodes),
          context,
          ["thresholds"],
        );
      }
      config.nodes.forEach((node, index) => {
        if (node.probes.system?.source === "local" && node.ssh !== undefined) {
          context.addIssue({
            code: "custom",
            path: ["nodes", index, "probes", "system", "source"],
            message:
              "choose either `source: local` or `ssh:` on this node, not both",
          });
        }
        if (
          node.enabled &&
          descriptors.some(
            ({ name, requiresEndpoints }) =>
              requiresEndpoints && isEnabledInConfig(config, node, name),
          ) &&
          node.endpoints === undefined
        ) {
          context.addIssue({
            code: "custom",
            message: `reachability needs a public endpoint: ${ENDPOINT_EXAMPLE}`,
            path: ["nodes", index, "endpoints"],
          });
        }
        if (
          Object.values(node.endpoints ?? {}).some(
            (endpoint) => !("https" in endpoint),
          ) &&
          !isEndpointHost(node.host)
        ) {
          context.addIssue({
            code: "custom",
            message:
              "TCP and UDP endpoints need a public host name or IP address without a URL or credentials",
            path: ["nodes", index, "host"],
          });
        }
        if (Object.keys(node.thresholds).length > 0) {
          checkThresholdMetrics(
            node.thresholds,
            metricCatalog([node]),
            context,
            ["nodes", index, "thresholds"],
          );
        }
      });
    })
    .refine(
      (config) =>
        new Set(config.nodes.map((node) => node.name)).size ===
        config.nodes.length,
      { message: "node names must be unique", path: ["nodes"] },
    );
}

function localMigrationMessage(
  local: unknown,
  node: Node,
  systemEnabled: boolean,
): string {
  if (local !== true || node.probes.system?.source === "local")
    return "remove the obsolete `local` key";
  if (!node.enabled)
    return "remove `local: true`; this node is disabled. Check its system source before enabling it";
  if (!systemEnabled)
    return "remove `local: true`; system is off here, so do not add a probes.system section";
  return (
    "replace `local: true` with `source: local` under this node's probes.system " +
    "only for the machine running the collector (one node at most); " +
    "keep enabled, interval, timeout and retries, and remove ssh if present"
  );
}

/**
 * A probe runs where its section is written, under `probes:` or a node's
 * own, unless a narrower `enabled: false` stops it. Nothing runs by
 * default, so an upgrade of ephor never switches a probe on.
 */
export function isEnabledInConfig(
  config: {
    probes: Readonly<Record<string, { enabled?: boolean | undefined }>>;
  },
  node: Node,
  probeName: string,
): boolean {
  const nodeSection = node.probes[probeName];
  if (nodeSection !== undefined) return nodeSection.enabled ?? true;

  return config.probes[probeName]?.enabled ?? false;
}

export function executorFor(
  node: Node,
  descriptor: ProbeDescriptor,
): "local" | Ssh | undefined {
  if (!descriptor.requiresExecutor) return undefined;
  if (descriptor.name === "system" && node.probes.system?.source === "local")
    return "local";
  return node.ssh;
}

// A config that measures nothing would start, and show an empty table.
function checkSomethingRuns(
  config: {
    probes: Readonly<Record<string, { enabled?: boolean | undefined }>>;
    nodes: readonly Node[];
  },
  descriptors: readonly ProbeDescriptor[],
  context: z.RefinementCtx,
): void {
  const nodes = config.nodes.filter((node) => node.enabled);
  if (nodes.length === 0) return;

  const isOnSomewhere = (descriptor: ProbeDescriptor) =>
    nodes.some((node) => isEnabledInConfig(config, node, descriptor.name));
  const runsSomewhere = descriptors.some((descriptor) =>
    nodes.some(
      (node) =>
        isEnabledInConfig(config, node, descriptor.name) &&
        (!descriptor.requiresExecutor ||
          executorFor(node, descriptor) !== undefined),
    ),
  );
  if (runsSomewhere) return;

  const width = Math.max(...descriptors.map(({ name }) => name.length)) + 1;
  const lines = [
    "No probe runs on any node.",
    ...descriptors
      .filter(isOnSomewhere)
      .map(
        ({ name }) =>
          `${name} is on, but no node has \`ssh:\`${name === "system" ? " or `probes.system.source: local`" : ""} for it.`,
      ),
    "",
    "A probe runs where its section is written: under `probes:` on every",
    "node, under a node's own `probes:` on that node. For example:",
    "",
    "  probes:",
    ...descriptors.map(
      ({ name, summary }) => `    ${`${name}:`.padEnd(width)}  # ${summary}`,
    ),
  ];

  context.addIssue({
    code: "custom",
    message: lines.join("\n"),
    path: ["probes"],
    // Every line is ours, none from the file: printed as lines, not escaped.
    params: { isMultiline: true },
  });
}

// The probe part first: a metric of an unknown probe has no list to be in.
function checkThresholdProbes(
  thresholds: Readonly<Record<string, unknown>>,
  knownNames: readonly string[],
  context: z.RefinementCtx,
  basePath: PropertyKey[],
): void {
  for (const metric of Object.keys(thresholds)) {
    const probe = metric.split(".")[0];
    if (probe !== undefined && knownNames.includes(probe)) continue;

    context.addIssue({
      code: "custom",
      message:
        `Metric "${metric}" belongs to no known probe. A metric id starts ` +
        `with its probe: ${knownNames.join(", ")}`,
      path: [...basePath, metric],
    });
  }
}

// `system.disk_percnet` would never be compared, and the disk would read
// as watched.
function checkThresholdMetrics(
  thresholds: Readonly<Record<string, unknown>>,
  metricsByProbe: ReadonlyMap<string, readonly string[]>,
  context: z.RefinementCtx,
  basePath: PropertyKey[],
): void {
  for (const metric of Object.keys(thresholds)) {
    const probeName = metric.split(".")[0] ?? "";
    const metrics = metricsByProbe.get(probeName);
    if (metrics === undefined || metrics.includes(metric)) continue;

    const message =
      metric === `${probeName}.up`
        ? `"${metric}" is true or false: a threshold has no number to ` +
          "compare. It warns by itself when the probe fails"
        : `Unknown metric "${metric}". ${probeName} writes: ` +
          (metrics.length > 0 ? metrics.join(", ") : "nothing to compare");
    context.addIssue({ code: "custom", message, path: [...basePath, metric] });
  }
}

export type Config = z.infer<ReturnType<typeof buildConfigSchema>>;

/** A probe's own keys from its section (reachability's `regions`). */
export function probeSpecificSettings(
  section: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, unknown>> {
  if (!section) return {};

  const settings: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(section)) {
    if (BASE_PROBE_KEYS.includes(key)) continue;
    settings[key] = value;
  }

  return settings;
}

// A probe setting named like a shared key would be stripped as a shared key
// and quietly do nothing; refused at build time instead.
function buildGlobalProbeSchema(descriptor: ProbeDescriptor) {
  const collisions = Object.keys(descriptor.settings ?? {}).filter((key) =>
    BASE_PROBE_KEYS.includes(key),
  );

  if (collisions.length > 0) {
    throw new Error(
      `Probe "${descriptor.name}" declares settings that collide with the ` +
        `shared probe keys: ${collisions.join(", ")}. Rename them.`,
    );
  }

  return GlobalProbeConfigSchema.extend(descriptor.settings ?? {}).strict();
}

// A blanked YAML section is `null`, which neither `.default()` nor
// `.prefault()` covers.
function optionalSection<T extends z.ZodType>(schema: T) {
  return z.preprocess((value) => value ?? undefined, schema);
}

function unknownProbeIssue(
  name: string,
  knownNames: readonly string[],
): { code: "custom"; message: string; path: PropertyKey[] } {
  return {
    code: "custom",
    message: `Unknown probe "${name}". Available: ${knownNames.join(", ")}`,
    path: [name],
  };
}
