import { randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { Agent, type ClientRequestArgs } from "node:http";
import { connect, createServer, type Socket } from "node:net";
import { Duplex, duplexPair } from "node:stream";
import {
  CommandOutputLimitError,
  ProcessOutput,
  runProcess,
} from "@ephorate/collector/process";
import { SSH_STDERR_BYTES } from "./ssh-limits";

export const TUNNEL_LOOPBACK = "127.0.0.1";
export const INCOMPATIBLE_API_BIND = `api.bind must accept connections to ${TUNNEL_LOOPBACK} for SSH tunneling; use api.bind: ${TUNNEL_LOOPBACK}`;

interface TunnelOptions {
  /** The ssh alias, or `user@host`, of the machine `ephor serve` runs on. */
  remote: string;
  /** The API's port there, on its loopback. */
  remotePort: number;
  /** `ssh`; a test puts its own in place. */
  command?: { file: string; args?: readonly string[] } | undefined;
}

export class SshTunnelError extends Error {
  constructor(
    readonly failure: "refused" | "unreachable",
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "SshTunnelError";
  }
}

/** HTTP uses the child's pipes; there is no local endpoint to claim. */
export function openTunnel(options: TunnelOptions): SshAgent {
  return new SshAgent(options);
}

class SshAgent extends Agent {
  private readonly lifetime = new AbortController();
  readonly signal = this.lifetime.signal;

  constructor(private readonly tunnel: TunnelOptions) {
    super({ keepAlive: true, maxSockets: 1 });
  }

  override createConnection(
    _options: ClientRequestArgs,
    callback?: (error: Error | null, stream: Duplex) => void,
  ): Duplex | undefined {
    if (this.signal.aborted) {
      callback?.(
        new SshTunnelError(
          "unreachable",
          `the ssh link to ${this.tunnel.remote} closed`,
        ),
        new Duplex(),
      );
      return undefined;
    }
    return openSshStream(this.tunnel);
  }

  override destroy(): void {
    this.lifetime.abort(
      new SshTunnelError(
        "unreachable",
        `the ssh link to ${this.tunnel.remote} closed`,
      ),
    );
    super.destroy();
  }
}

function openSshStream(options: TunnelOptions): Duplex {
  const { remote, remotePort } = options;
  const [stream, pipe] = duplexPair();
  const diagnostics = new ProcessOutput("stderr", SSH_STDERR_BYTES);
  let receivedData = false;
  const finished = runProcess(
    options.command?.file ?? "ssh",
    [
      ...(options.command?.args ?? []),
      "-o",
      "BatchMode=yes",
      "-o",
      "ForwardAgent=no",
      "-o",
      "ExitOnForwardFailure=yes",
      "-o",
      "ConnectTimeout=10",
      "-o",
      "LogLevel=ERROR",
      "-o",
      "ControlPath=none",
      // Older OpenSSH builds do not have a backgrounding config keyword.
      "-o",
      "IgnoreUnknown=ForkAfterAuthentication",
      "-o",
      "ForkAfterAuthentication=no",
      "-o",
      "ClearAllForwardings=yes",
      "-o",
      "PermitLocalCommand=no",
      "-o",
      "ServerAliveInterval=5",
      "-o",
      "ServerAliveCountMax=2",
      "-T",
      "-W",
      `${TUNNEL_LOOPBACK}:${remotePort}`,
      "--",
      remote,
    ],
    undefined,
    (child, stop) => {
      stream.once("close", () => {
        stop(new Error("SSH pipe closed"));
      });
      diagnostics.capture(child, stop);
      child.stdout.once("data", () => {
        receivedData = true;
      });
      child.stdout.pipe(pipe, { end: false });
      pipe.pipe(child.stdin);
    },
  );

  stream.allowHalfOpen = false;
  // HTTP's agent calls these on pooled connections. SSH owns keepalive
  // and the API's AbortSignal owns the request deadline.
  Object.assign(stream, {
    setKeepAlive: () => stream,
    setTimeout: () => stream,
    ref: () => stream,
    unref: () => stream,
  });
  // The agent can temporarily detach its error handler during reuse.
  stream.on("error", () => {});
  stream.once("close", () => {
    pipe.destroy();
  });
  void finished.then(
    (code) => {
      if (stream.destroyed) return;
      if (code === 0) {
        pipe.end();
        return;
      }
      const stderr = diagnostics.text();
      const refused =
        !receivedData &&
        code === 255 &&
        /(?:^|\n)channel \d+: open failed: connect failed: Connection refused\r?\nstdio forwarding failed\s*$/.test(
          stderr,
        );
      stream.destroy(
        refused
          ? new SshTunnelError(
              "refused",
              `no \`ephor serve\` on ${remote}: ssh could not connect to port ${remotePort} there`,
            )
          : new SshTunnelError(
              "unreachable",
              `cannot reach ${remote} over ssh: ${lastLine(stderr) ?? `ssh exited with ${code < 0 ? "a signal" : code}`}`,
            ),
      );
    },
    (error: Error) => {
      if (stream.destroyed) return;
      stream.destroy(
        new SshTunnelError(
          "unreachable",
          error instanceof CommandOutputLimitError
            ? `SSH tunnel ${error.message}`
            : `cannot run ssh to reach ${remote}: ${error.message}`,
          { cause: error },
        ),
      );
    },
  );
  return stream;
}

export function accepts(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(port, TUNNEL_LOOPBACK);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

export async function tunnelAcceptsBind(bind: string): Promise<boolean> {
  if (bind === TUNNEL_LOOPBACK) return true;
  const primary = await probeApiBind(bind);
  if (primary === "reachable") return true;
  if (bind !== "localhost" || primary !== "bound") return false;

  // Fastify tries the additional localhost addresses only after the
  // primary bind succeeds.
  const addresses = await lookup(bind, { all: true }).catch(() => []);
  for (const { address } of addresses) {
    if ((await probeApiBind(address)) === "reachable") return true;
  }
  return false;
}

async function probeApiBind(
  bind: string,
): Promise<"failed" | "bound" | "reachable"> {
  const proof = randomUUID();
  const peers = new Set<Socket>();
  const server = createServer((socket) => {
    peers.add(socket);
    socket.once("close", () => peers.delete(socket));
    socket.once("error", () => socket.destroy());
    socket.end(proof);
  });
  try {
    // Probe reachability without touching the service's current or new port.
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, bind, resolve);
    });
    const address = server.address();
    if (address === null || typeof address === "string") return "failed";
    return (await readsBindProof(address.port, proof)) ? "reachable" : "bound";
  } catch {
    return "failed";
  } finally {
    if (server.listening) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        for (const socket of peers) socket.destroy();
      });
    }
  }
}

function readsBindProof(port: number, proof: string): Promise<boolean> {
  return new Promise((resolve) => {
    // An IPv6-only socket can share its port with another IPv4 listener.
    const socket = connect({
      host: TUNNEL_LOOPBACK,
      port,
      signal: AbortSignal.timeout(1000),
    });
    const finish = (reachable: boolean) => {
      socket.destroy();
      resolve(reachable);
    };
    let received = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      received += chunk;
      if (received === proof) finish(true);
      else if (!proof.startsWith(received)) finish(false);
    });
    socket.once("end", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

// The last: ssh's verdict comes after a banner or a host-key warning.
export function lastLine(text: string): string | undefined {
  const line = text.trim().split("\n").at(-1);
  return line === undefined || line === "" ? undefined : line;
}
