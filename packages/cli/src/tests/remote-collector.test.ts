import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../api-client";
import { RemoteCollector } from "../remote-collector";
import { openTunnel } from "../tunnel";
import { fakeSshCommand } from "./fake-ssh";
import {
  gapEntry,
  incidentEntry,
  JOURNAL_NOW,
  journalCard,
  journalDetail,
  journalEvent,
  journalGap,
  journalGapPage,
  journalPage,
  journalTimelineOf,
} from "./journal-data";
import {
  closed,
  closedPortUrl,
  collectorOf,
  stateOf,
  TOKEN,
} from "./test-server";

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.unstubAllEnvs();
});

function remoteOf(url: string, token = TOKEN) {
  const collector = new RemoteCollector({
    remote: "bastion",
    remotePort: Number(new URL(url).port),
    token,
    tokenSource: "/home/me/.config/ephor/cli.yaml",
    open: (options) => openTunnel({ ...options, command: fakeSshCommand }),
  });
  cleanups.unshift(() => collector.close());
  return collector;
}

describe("RemoteCollector", () => {
  it("counts stderr across requests, drops a noisy pipe and never replays a POST", async () => {
    const directory = mkdtempSync(join(tmpdir(), "ephor-tunnel-output-"));
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
    const log = join(directory, "requests");
    const state = stateOf({ name: "fixture", status: "ok" });
    const body = JSON.stringify(state);
    const reply = `HTTP/1.1 200 OK\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
    const script = `
      const { appendFileSync } = require("node:fs");
      process.on("SIGTERM", () => {});
      let input = "";
      process.stdin.on("data", chunk => {
        input += chunk;
        if (!input.includes("\\r\\n\\r\\n")) return;
        const method = input.split(" ")[0];
        input = "";
        appendFileSync(process.argv[1], process.pid + " " + method + "\\n");
        if (method === "POST") {
          process.stderr.write("!");
          setTimeout(() => process.exit(255), 5000);
          return;
        }
        process.stderr.write("fixture-private".padEnd(131072), () => process.stdout.write(${JSON.stringify(reply)}));
      });
    `;
    const remote = new RemoteCollector({
      remote: "fixture",
      remotePort: 31556,
      token: TOKEN,
      tokenSource: "fixture",
      open: (options) =>
        openTunnel({
          ...options,
          command: { file: process.execPath, args: ["-e", script, "--", log] },
        }),
    });
    cleanups.unshift(() => remote.close());
    await expect(remote.state()).resolves.toEqual(state);
    await expect(remote.state()).resolves.toEqual(state);
    const post = remote.check({ node: "fixture" });
    const next = remote.state();
    await expect(post).rejects.toMatchObject({
      failure: "unreachable",
      message: "SSH tunnel stderr exceeds 262144 bytes",
      cause: {
        name: "SshTunnelError",
        cause: { name: "CommandOutputLimitError", stream: "stderr" },
      },
    });
    await expect(next).resolves.toEqual(state);
    const calls = readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .map((line) => line.split(" "));
    expect(calls.map(([, method]) => method)).toEqual([
      "GET",
      "GET",
      "POST",
      "GET",
    ]);
    const processes = calls.map(([pid]) => pid);
    expect(new Set(processes.slice(0, 3)).size).toBe(1);
    expect(processes[3]).not.toBe(processes[0]);
  });

  it.each([200, 503])(
    "retains the SSH limit failure during an HTTP %i body",
    async (status) => {
      const script = `
      process.stdin.once("data", () => {
        process.stdout.write("HTTP/1.1 ${status} result\\r\\nContent-Length: 100\\r\\n\\r\\n{", () => {
          process.stderr.write("fixture-private".padEnd(262145));
        });
      });
    `;
      const remote = new RemoteCollector({
        remote: "fixture",
        remotePort: 31556,
        token: TOKEN,
        tokenSource: "fixture",
        open: (options) =>
          openTunnel({
            ...options,
            command: { file: process.execPath, args: ["-e", script, "--"] },
          }),
      });
      cleanups.unshift(() => remote.close());
      await expect(remote.state()).rejects.toMatchObject({
        failure: "unreachable",
        message: "SSH tunnel stderr exceeds 262144 bytes",
        cause: {
          name: "SshTunnelError",
          cause: { name: "CommandOutputLimitError" },
        },
      });
    },
  );

  it("closes a 205 with an unfinished body rather than draining it on the only SSH pipe", async () => {
    const state = stateOf();
    let responses = 0;
    const server = createServer((_request, response) => {
      if (++responses === 1) {
        response.writeHead(205);
        response.write("unexpected");
      } else response.end(JSON.stringify(state));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    cleanups.push(() => closed(server));
    const remote = remoteOf(
      `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    );
    await expect(remote.state()).rejects.toMatchObject({
      failure: "bad-answer",
    });
    await expect(remote.state()).resolves.toEqual(state);
  });

  it("bounds each tunneled HTTP body, including a chunked error that never ends", async () => {
    const state = stateOf({ name: "fixture", status: "ok" });
    const limit = 32 * 1024 * 1024;
    const block = Buffer.alloc(65536, 32);
    let responses = 0;
    let connections = 0;
    const server = createServer((_request, response) => {
      responses++;
      if (responses === 1 || responses === 5) {
        response.end(JSON.stringify(state));
        return;
      }
      const unfinished = responses === 3;
      const overflow = responses >= 3;
      const prefix = Buffer.from(
        JSON.stringify(unfinished ? { error: "fixture-private" } : state),
      );
      if (responses === 4) response.setHeader("Content-Length", limit + 1);
      response.writeHead(unfinished ? 503 : 200);
      response.write(prefix);
      let left = limit - prefix.length + (overflow ? 1 : 0);
      function write() {
        while (left > 0) {
          const bytes = Math.min(left, block.length);
          left -= bytes;
          if (!response.write(block.subarray(0, bytes))) {
            response.once("drain", write);
            return;
          }
        }
        if (!unfinished) response.end();
      }
      write();
    });
    server.on("connection", () => connections++);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    cleanups.push(() => closed(server));
    const remote = remoteOf(
      `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    );
    await expect(remote.state()).resolves.toEqual(state);
    await expect(remote.state()).resolves.toEqual(state);
    expect(connections).toBe(1);
    for (const request of [() => remote.state(), () => remote.check({})]) {
      await expect(request()).rejects.toMatchObject({
        failure: "bad-answer",
        message: `SSH tunnel response exceeds ${limit} bytes`,
      });
    }
    await expect(remote.state()).resolves.toEqual(state);
    expect(connections).toBe(3);
    expect(responses).toBe(5);
  }, 15000);

  it("reads and marks the journal through the same tunnel as node state", async () => {
    const event = journalEvent(103);
    const incidentList = {
      from: 100,
      to: 200,
      incidents: [journalCard(42, event)],
      nextBeforeId: null,
    };
    const incidentDetail = journalDetail(42, [event]);
    const incidentRead = { readThroughEventId: event.id, unread: false };
    const incidentQueue = { count: 1, ids: [42] };
    const coverageGapPage = journalGapPage({}, [journalGap(41)]);
    const mixed = journalPage({}, [
      incidentEntry(journalCard(42, event)),
      gapEntry(journalGap(41)),
    ]);
    const query = {
      from: JOURNAL_NOW - 86_400,
      to: JOURNAL_NOW,
      period: "24h",
    } as const;
    const timeline = journalTimelineOf(query);
    const collector = await collectorOf(stateOf(), {
      incidentList,
      incidentDetail,
      incidentRead,
      incidentQueue,
      coverageGapPage,
      journalPage: mixed,
      journalTimeline: timeline,
    });
    cleanups.push(collector.close);
    const remote = remoteOf(collector.url);
    await remote.state();
    await expect(remote.unreadIncidents(true)).resolves.toEqual(incidentQueue);
    await expect(remote.incidents({})).resolves.toEqual(incidentList);
    await expect(remote.coverageGaps({})).resolves.toEqual(coverageGapPage);
    await expect(remote.journal({})).resolves.toEqual(mixed);
    await expect(remote.journalTimeline(query)).resolves.toEqual(timeline);
    await expect(remote.incident(42, {})).resolves.toEqual(incidentDetail);
    await expect(remote.markIncidentRead(42, event.id)).resolves.toEqual(
      incidentRead,
    );
  });

  it("names itself by the remote, never as a loopback address", () => {
    expect(remoteOf("http://127.0.0.1:1").apiUrl).toBe("ssh://bastion");
  });

  it("uses one SSH pipe for concurrent reads and later polls", async () => {
    const directory = mkdtempSync(join(tmpdir(), "ephor-ssh-log-"));
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
    const log = join(directory, "ssh.jsonl");
    vi.stubEnv("FAKE_SSH_LOG", log);
    const state = stateOf({ name: "achilles", status: "ok" });
    const collector = await collectorOf(state);
    cleanups.push(collector.close);
    const remote = remoteOf(collector.url);
    await expect(
      Promise.all([remote.state(), remote.state()]),
    ).resolves.toEqual([state, state]);
    await expect(remote.state()).resolves.toEqual(state);
    expect(readFileSync(log, "utf8").trimEnd().split("\n")).toHaveLength(1);
  });

  it("names the remote and the token's file when the token is rejected", async () => {
    const collector = await collectorOf(stateOf());
    cleanups.push(collector.close);

    const failure = await remoteOf(collector.url, "wrong")
      .state()
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ApiError);
    expect((failure as ApiError).message).toBe(
      "the collector on bastion rejected the token in /home/me/.config/ephor/cli.yaml: it must be the one `ephor serve` there runs with",
    );
  });

  it("recognizes an SSH channel explicitly refused by the remote API port", async () => {
    const url = await closedPortUrl();
    await expect(remoteOf(url).state()).rejects.toMatchObject({
      failure: "refused",
      message: `no \`ephor serve\` on bastion: ssh could not connect to port ${new URL(url).port} there`,
    });
  });

  it.each(["before headers", "during the body"] as const)(
    "does not replay a delivered POST if the pipe breaks %s",
    async (when) => {
      const state = stateOf({ name: "achilles", status: "ok" });
      const posts: string[] = [];
      let connections = 0;
      const server = createServer((request, response) => {
        if (request.method === "POST") {
          request.setEncoding("utf8");
          let body = "";
          request.on("data", (chunk: string) => {
            body += chunk;
          });
          request.once("end", () => {
            posts.push(body);
            if (when === "before headers") {
              request.socket.resetAndDestroy();
            } else {
              const partial = '{"now":';
              response.writeHead(200, {
                "content-type": "application/json",
                "content-length": Buffer.byteLength(partial) + 10,
              });
              response.write(partial, () => request.socket.end());
            }
          });
        } else {
          response.end(JSON.stringify(state));
        }
      });
      server.on("connection", () => {
        connections++;
      });
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      cleanups.push(() => closed(server));
      const remote = remoteOf(
        `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      );

      await expect(remote.state()).resolves.toEqual(state);
      const attempt = remote.check({ node: "achilles" });
      await expect(attempt).rejects.toMatchObject({ failure: "unreachable" });
      if (when === "during the body") {
        await expect(attempt).rejects.toThrow(
          "could not read the complete response from the collector on bastion to /api/check",
        );
      }
      await expect(remote.state()).resolves.toEqual(state);
      expect(posts).toEqual(['{"node":"achilles"}']);
      expect(connections).toBe(2);
    },
  );
});
