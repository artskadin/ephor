import { cliFilePath, readCliFile } from "./cli-file";
import { resolveConfigPath } from "./config-path";
import { UsageError } from "./exit-code";
import { findToken, tokenPath } from "./token";

export const DEFAULT_API_URL = "http://127.0.0.1:31556";

interface ClientConfig {
  apiUrl: string;
  apiUrlSource?: "EPHOR_API_URL" | undefined;
  token: string;
  tokenSource: string;
  /** For stderr, once: the token file is readable by others. */
  tokenWarning?: string | undefined;
}

/** Where the collector is: on this machine, or behind an ssh tunnel. */
type CollectorSource =
  | { kind: "here"; config: ClientConfig }
  | {
      kind: "remote";
      remote: string;
      remotePort: number;
      token: string;
      /** Named when the token is rejected. */
      tokenSource: string;
      warning?: string | undefined;
    };

/**
 * `EPHOR_API_URL` names one directly; else `cli.yaml` beside the config
 * names a remote one; else it is here. `EPHOR_TOKEN` wins over any file.
 */
export function collectorSourceFrom(
  environment: NodeJS.ProcessEnv,
  configPath: string = resolveConfigPath({ environment }),
): CollectorSource {
  if (!environment.EPHOR_API_URL) {
    const path = cliFilePath(configPath);
    const cli = readCliFile(path);

    if (cli !== undefined) {
      const fromEnvironment = environment.EPHOR_TOKEN;
      return {
        kind: "remote",
        remote: cli.remote,
        remotePort: cli.apiPort,
        token: fromEnvironment || cli.token,
        tokenSource: fromEnvironment ? "EPHOR_TOKEN" : path,
        warning: cli.warning,
      };
    }
  }

  return { kind: "here", config: clientConfigFrom(environment, configPath) };
}

export class ClientConfigError extends UsageError {
  constructor(message: string) {
    super(message);
    this.name = "ClientConfigError";
  }
}

/**
 * A direct address from `EPHOR_API_URL` or the local default. Only a
 * loopback address can use the token file beside the config.
 */
export function clientConfigFrom(
  environment: NodeJS.ProcessEnv,
  configPath: string = resolveConfigPath({ environment }),
): ClientConfig {
  // An `export EPHOR_API_URL=` left in a profile reads as not set.
  const configured = environment.EPHOR_API_URL || undefined;
  const url = parseUrl(configured ?? DEFAULT_API_URL);

  if (url === undefined) {
    throw new ClientConfigError("EPHOR_API_URL is not a URL");
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ClientConfigError(
      "EPHOR_API_URL must start with http:// or https://",
    );
  }

  if (url.username !== "" || url.password !== "") {
    throw new ClientConfigError(
      "EPHOR_API_URL must not carry credentials; the token goes in EPHOR_TOKEN",
    );
  }

  // Paths are appended to the address.
  if (url.href.includes("?") || url.href.includes("#")) {
    throw new ClientConfigError(
      "EPHOR_API_URL must be an address without a query or fragment",
    );
  }

  const loopback = isLoopbackHostname(url.hostname);
  if (url.protocol === "http:" && !loopback) {
    throw new ClientConfigError(
      "EPHOR_API_URL uses HTTP: use a loopback IP such as 127.0.0.1 or [::1], " +
        "HTTPS for an external address, or the SSH connection in cli.yaml",
    );
  }
  if (!loopback && !environment.EPHOR_TOKEN?.trim()) {
    throw new ClientConfigError(
      "an external EPHOR_API_URL requires EPHOR_TOKEN for that collector; " +
        "the local token file and cli.yaml are not used",
    );
  }

  const found = findToken({ environment, configPath });
  const path = tokenPath(configPath);
  if (found === undefined) {
    throw new ClientConfigError(
      `no API token: EPHOR_TOKEN is not set and ${path} does not exist. ` +
        "If `ephor serve` runs here with another config, set EPHOR_CONFIG " +
        "to it; else export the token it runs with as EPHOR_TOKEN.",
    );
  }

  return {
    apiUrl: url.href.replace(/\/+$/, ""),
    ...(configured === undefined ? {} : { apiUrlSource: "EPHOR_API_URL" }),
    token: found.token,
    tokenSource: environment.EPHOR_TOKEN ? "EPHOR_TOKEN" : path,
    tokenWarning: found.warning,
  };
}

// URL.hostname canonicalizes IPv4 and IPv6, including mapped IPv4.
export function isLoopbackHostname(hostname: string): boolean {
  return (
    /^127(?:\.\d{1,3}){3}$/.test(hostname) ||
    hostname === "[::1]" ||
    /^\[::ffff:7f[\da-f]{2}:[\da-f]{1,4}\]$/.test(hostname)
  );
}

function parseUrl(candidate: string): URL | undefined {
  try {
    return new URL(candidate);
  } catch {
    return undefined;
  }
}
