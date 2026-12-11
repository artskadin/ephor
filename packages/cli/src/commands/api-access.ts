import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { DEFAULT_API_PORT } from "@ephorate/core";
import { parse } from "yaml";
import { z } from "zod";
import { findToken } from "../token";
import { accepts } from "../tunnel";
import { VERSION } from "../version";

export const ServiceApiStatusSchema = z.enum([
  "verified",
  "bind-incompatible",
  "config-conflict",
  "token-conflict",
  "listener-occupied",
  "listener-unverified",
  "service-unverified",
]);
export type ServiceApiStatus = z.infer<typeof ServiceApiStatusSchema>;

interface ApiAccessOptions {
  configPath: string;
  environment: Readonly<Record<string, string | undefined>>;
  print: (line: string) => void;
  checkListener?: boolean | undefined;
  verifyService?:
    | ((
        configPath: string,
        port: number,
        token: string | null,
      ) => Promise<ServiceApiStatus>)
    | undefined;
}

/**
 * What `init --remote` on another machine needs from this one: the API's
 * token (null when there is none yet) and port, the config they came
 * from and how many nodes it lists, and this ephor's version, by this
 * machine's own rules. Run over ssh, never typed.
 */
export async function runApiAccess(options: ApiAccessOptions): Promise<void> {
  const { configPath, environment } = options;
  const token = findToken({ environment, configPath })?.token ?? null;
  const apiPort = apiPortIn(configPath);
  const configHash = contentHashOf(configPath);
  const service = await options.verifyService?.(configPath, apiPort, token);
  // TCP alone does not identify who would receive the client's token.
  const apiOccupied =
    service === undefined &&
    configHash !== null &&
    (token === null || options.checkListener) &&
    Number.isInteger(apiPort) &&
    apiPort >= 1 &&
    apiPort <= 65535
      ? await accepts(apiPort)
      : false;

  options.print(
    JSON.stringify({
      token,
      apiPort,
      configPath,
      nodes: nodeCountIn(configPath),
      configHash,
      version: VERSION,
      ...(apiOccupied ? { apiOccupied } : {}),
      ...(service === undefined ? {} : { service }),
    }),
  );
}

// From the YAML as written, not the full schema: a config that does not
// validate yet still says where its API listens.
export function apiPortIn(configPath: string): number {
  const port = (writtenConfig(configPath) as { api?: { port?: unknown } })?.api
    ?.port;
  return typeof port === "number" ? port : DEFAULT_API_PORT;
}

export function apiBindIn(configPath: string): string {
  const bind = (writtenConfig(configPath) as { api?: { bind?: unknown } })?.api
    ?.bind;
  return typeof bind === "string" ? bind : "127.0.0.1";
}

/**
 * The template lists none. A malformed inventory is not an empty one.
 */
export function nodeCountIn(configPath: string): number | null {
  if (!existsSync(configPath)) return 0;
  let data: unknown;
  try {
    data = parse(readFileSync(configPath, "utf8"));
  } catch {
    return null;
  }
  if (data === null) return 0;
  if (typeof data !== "object" || Array.isArray(data)) return null;
  const { nodes } = data as { nodes?: unknown };
  if (nodes === undefined || nodes === null) return 0;
  return Array.isArray(nodes) ? nodes.length : null;
}

/** sha256 of the bytes, to tell two copies apart; `null` with no file. */
export function contentHashOf(configPath: string): string | null {
  try {
    return createHash("sha256").update(readFileSync(configPath)).digest("hex");
  } catch {
    return null;
  }
}

function writtenConfig(configPath: string): unknown {
  try {
    return parse(readFileSync(configPath, "utf8"));
  } catch {
    return undefined;
  }
}
