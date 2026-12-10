import { isIP } from "node:net";
import type { Ssh } from "@ephorate/core";

const SSH_NAME = /^[a-z0-9_.+][a-z0-9_.+-]*$/i;
const SSH_USER = /^[a-z0-9_.+][a-z0-9_.+-]*(?:@[a-z0-9_.+][a-z0-9_.+-]*)*$/i;
const HOST_AND_PORT =
  /^(\[[^\]]+\]|[a-z0-9_.+][a-z0-9_.+-]*)(?::([a-z0-9-]*))?$/i;
const SSH_URI_PREFIX = "ssh://";

function isSshHost(host: string): boolean {
  const address =
    host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  return SSH_NAME.test(host) || isIP(address) === 6;
}

function destinationParts(destination: string) {
  const isUri = destination.startsWith(SSH_URI_PREFIX);
  const authority = isUri
    ? destination.slice(SSH_URI_PREFIX.length).replace(/\/$/, "")
    : destination;
  const separator = authority.lastIndexOf("@");
  return {
    isUri,
    endpoint: authority.slice(separator + 1),
    user: separator === -1 ? undefined : authority.slice(0, separator),
  };
}

function parseHostAndPort(endpoint: string) {
  const [, host, port] = HOST_AND_PORT.exec(endpoint) ?? [];
  if (host === undefined || !isSshHost(host) || port?.startsWith("-"))
    return undefined;
  // OpenSSH resolves service names using the collector's service database.
  if (port && /^\d+$/.test(port) && (Number(port) < 1 || Number(port) > 65535))
    return undefined;
  return { host, port: port || undefined };
}

interface JumpHop {
  host: string;
  destination: string;
  port: string | undefined;
}

export function parseJumpHop(hop: string): JumpHop {
  const { isUri, endpoint, user } = destinationParts(hop);
  const address = parseHostAndPort(endpoint);
  if (
    address === undefined ||
    (user !== undefined &&
      (!SSH_USER.test(user) || (isUri && user.includes("@"))))
  ) {
    throw new Error(
      "invalid SSH jump host: use [user@]host[:port], with brackets around IPv6",
    );
  }
  const { host, port } = address;
  const hostname = host.startsWith("[") ? host.slice(1, -1) : host;
  return {
    host: hostname,
    destination: user === undefined ? hostname : `${user}@${hostname}`,
    port,
  };
}

function isDirectLogin(user: string): boolean {
  return user.split("\\").every((part) => SSH_USER.test(part));
}

function isUriLogin(user: string): boolean {
  if (user.includes("@")) return false;
  try {
    return isDirectLogin(decodeURIComponent(user));
  } catch {
    return false;
  }
}

function validateDestination(destination: string): void {
  const { isUri, endpoint, user } = destinationParts(destination);
  const isValidHost = isUri
    ? parseHostAndPort(endpoint) !== undefined
    : isSshHost(endpoint);
  const isValidUser =
    user === undefined || (isUri ? isUriLogin(user) : isDirectLogin(user));
  if (!isValidHost || !isValidUser)
    throw new Error(
      "invalid SSH destination: use an alias, host, user@host or ssh:// URL",
    );
}

// The alias, or the pieces the config spelled out; `ssh -G` takes the same
// list. A key is passed either way: written, it is meant. ssh expands `~`
// in `-i` itself, and says so on stderr when the file is not there.
export function sshTargetArgs(sshConfig: Ssh, host: string): string[] {
  // No agent keys: an agent offering several first runs into the node's
  // MaxAuthTries (6 by default). `IdentityFile` lines in ssh_config still
  // count, and the `-J` hop authenticates on its own, without this key.
  const key = sshConfig.key
    ? ["-i", sshConfig.key, "-o", "IdentitiesOnly=yes"]
    : [];
  if (sshConfig.alias !== undefined) {
    validateDestination(sshConfig.alias);
    return [...key, "--", sshConfig.alias];
  }

  const destination =
    sshConfig.user === undefined ? host : `${sshConfig.user}@${host}`;
  if (sshConfig.user !== undefined && !isDirectLogin(sshConfig.user))
    throw new Error(
      "invalid SSH user: use a login such as monitor or monitor@example.test",
    );
  validateDestination(destination);
  const args: string[] = [...key];

  if (sshConfig.port !== undefined) {
    args.push("-p", String(sshConfig.port));
  }
  if (sshConfig.jump !== undefined) {
    // OpenSSH builds a shell command for ProxyJump, even with separate argv.
    if (sshConfig.jump.toLowerCase() !== "none") {
      for (const hop of sshConfig.jump.split(",")) parseJumpHop(hop);
    }
    args.push("-J", sshConfig.jump);
  }
  return [...args, "--", destination];
}

export function buildSshArgs(
  targetArgs: readonly string[],
  connectTimeoutSec: number,
): string[] {
  return [
    "-o",
    "BatchMode=yes",
    "-o",
    "ForwardAgent=no",
    "-o",
    `ConnectTimeout=${connectTimeoutSec}`,
    "-o",
    "LogLevel=ERROR",
    ...targetArgs,
    "bash -s",
  ];
}
