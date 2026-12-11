// With -W, pipes stdin/stdout to a fixture on loopback. Otherwise runs
// the fake remote command here; no fixture makes a real SSH connection.
import { appendFileSync } from "node:fs";
import { connect } from "node:net";

// The first argument is the wrapper's directory: a mark to find us by.
const args = process.argv.slice(3);
const forwarding = args.includes("-W");
const forward = args[args.indexOf("-W") + 1] ?? "";
const remotePort = forward.split(":").at(-1);
const host = args.at(forwarding ? -1 : -2);
const command = args.at(-1) ?? "";
if (process.env.FAKE_SSH_LOG) {
  appendFileSync(process.env.FAKE_SSH_LOG, `${JSON.stringify(args)}\n`);
  if (
    host !== "unreachable.test" &&
    (host !== "bastion" ||
      (!forwarding &&
        !["ephor api-access", "ephor init", "ephor --version"].includes(
          command,
        ) &&
        !command.startsWith("ephor init --config ") &&
        !command.startsWith("ephor api-access --config ") &&
        !command.startsWith("ephor api-access --running-service --config ") &&
        !command.startsWith("ephor api-access --check-listener --config ") &&
        !command.startsWith("ephor config explain ") &&
        !command.startsWith("ephor service install") &&
        !command.startsWith("sh -c 'set -e\nfile=")))
  ) {
    process.stderr.write("unexpected SSH command in collector setup fixture\n");
    process.exit(1);
  }
}

if (host === "unreachable.test") {
  process.stderr.write(
    "ssh: Could not resolve hostname unreachable.test: Name or service not known\n",
  );
  process.exit(255);
}

// No -W: a command for the remote, run on this machine. The "remote"
// keeps its config where FAKE_REMOTE_CONFIG says, as a bastion's own.
if (!forwarding) {
  const { spawnSync } = await import("node:child_process");
  // A login script that talks: some ~/.bashrc echo before any command.
  if (process.env.FAKE_REMOTE_BANNER) {
    process.stdout.write(`${process.env.FAKE_REMOTE_BANNER}\n`);
  }
  const result = spawnSync("/bin/sh", ["-c", command], {
    stdio: "inherit",
    env: {
      ...process.env,
      ...(process.env.FAKE_REMOTE_CONFIG
        ? { EPHOR_CONFIG: process.env.FAKE_REMOTE_CONFIG }
        : {}),
      ...(process.env.FAKE_REMOTE_TOKEN
        ? { EPHOR_TOKEN: process.env.FAKE_REMOTE_TOKEN }
        : {}),
    },
  });
  process.exit(result.status ?? 255);
}

if (!/^127\.0\.0\.1:\d+$/.test(forward)) {
  process.stderr.write("unexpected SSH forwarding address\n");
  process.exit(1);
}
if (host === "dies.test") {
  process.stderr.write("Connection closed before forwarding\n");
  process.exit(255);
}
if (host === "silent.test") {
  process.stdin.resume();
} else {
  const upstream = connect(
    Number(process.env.FAKE_TUNNEL_UPSTREAM_PORT ?? remotePort),
    "127.0.0.1",
  );
  let connected = false;
  upstream.once("connect", () => {
    connected = true;
  });
  upstream.on("error", (error) => {
    process.exitCode = 255;
    if (!connected && error.code === "ECONNREFUSED") {
      process.stderr.write(
        "channel 0: open failed: connect failed: Connection refused\nstdio forwarding failed\n",
      );
    } else {
      process.stderr.write("Connection closed during forwarding\n");
    }
  });
  upstream.once("close", () => {
    process.stdin.pause();
    process.stdout.end();
  });
  process.stdout.once("error", () => upstream.destroy());
  process.stdin.pipe(upstream).pipe(process.stdout, { end: false });
}
