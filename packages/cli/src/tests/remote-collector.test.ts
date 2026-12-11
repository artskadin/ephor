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
