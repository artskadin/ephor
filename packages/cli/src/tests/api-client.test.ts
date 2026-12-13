import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { CheckRequest } from "@ephorate/core";
import { afterEach, describe, expect, it } from "vitest";
import { ApiClient, ApiError } from "../api-client";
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
  NOW,
  stateOf,
  TOKEN,
} from "./test-server";

const cleanups: (() => Promise<void>)[] = [];

describe("ApiClient journal", () => {
  it("requests the timeline for the exact journal window and filter", async () => {
    const query = {
      from: JOURNAL_NOW - 86_400,
      to: JOURNAL_NOW,
      period: "24h",
      nodeContains: "sLo",
    } as const;
    const data = journalTimelineOf(query);
    const collector = await collectorOf(stateOf(), { journalTimeline: data });
    cleanups.push(collector.close);
    const client = new ApiClient({ apiUrl: collector.url, token: TOKEN });
    await expect(client.journalTimeline(query)).resolves.toEqual(data);
    expect(collector.requests.map(({ url }) => url)).toEqual([
      `/api/journal/timeline?from=${query.from}&to=${query.to}&period=24h&nodeContains=sLo`,
    ]);
  });

  it("rejects a shifted timeline cell rather than showing it at the wrong time", async () => {
    const query = {
      from: JOURNAL_NOW - 86_400,
      to: JOURNAL_NOW,
      period: "24h",
    } as const;
    const data = journalTimelineOf(query, [{ to: query.from + 1801 }]);
    const apiUrl = await serverAnswering(200, JSON.stringify(data));
    const client = new ApiClient({ apiUrl, token: TOKEN });
    await expect(client.journalTimeline(query)).rejects.toMatchObject({
      failure: "bad-answer",
    });
  });

  it("uses the mixed route and treats its cursor as opaque", async () => {
    const gap = gapEntry(journalGap(42));
    const card = incidentEntry(journalCard(42, journalEvent(43), "old-oslo"));
    const answer = journalPage({}, [card, gap], "older_page");
    const collector = await collectorOf(stateOf(), { journalPage: answer });
    cleanups.push(collector.close);
    const client = new ApiClient({ apiUrl: collector.url, token: TOKEN });
    await expect(
      client.journal({ nodeContains: "slo", from: answer.from, to: answer.to }),
    ).resolves.toEqual(answer);
    await expect(client.journal({ cursor: "prior_cursor" })).resolves.toEqual(
      answer,
    );
    expect(collector.requests.map(({ url }) => url)).toEqual([
      `/api/journal?nodeContains=slo&from=${answer.from}&to=${answer.to}`,
      "/api/journal?cursor=prior_cursor",
    ]);
  });

  it.each([
    journalPage({}, [
      gapEntry(journalGap(42)),
      incidentEntry(journalCard(42, journalEvent(43))),
    ]),
    journalPage({}, [gapEntry(journalGap(42)), gapEntry(journalGap(42))]),
    journalPage({}, [], "older_page"),
    journalPage({}, [gapEntry(journalGap(42, (JOURNAL_NOW + 1) * 1000))]),
  ])("rejects an invalid mixed chronology page", async (page) => {
    const apiUrl = await serverAnswering(200, JSON.stringify(page));
    const client = new ApiClient({ apiUrl, token: TOKEN });
    await expect(client.journal({})).rejects.toMatchObject({
      failure: "bad-answer",
    });
  });

  it("requests a coverage gap page without incident fields or writes", async () => {
    const query = {
      from: JOURNAL_NOW - 10,
      to: JOURNAL_NOW + 1,
      beforeId: 40,
      limit: 1,
    };
    const coverageGapPage = journalGapPage(query, [journalGap(30)], 30);
    const collector = await collectorOf(stateOf(), { coverageGapPage });
    cleanups.push(collector.close);
    const client = new ApiClient({ apiUrl: collector.url, token: TOKEN });

    await expect(client.coverageGaps(query)).resolves.toEqual(coverageGapPage);
    expect(collector.requests).toEqual([
      {
        method: "GET",
        url: `/api/coverage-gaps?from=${query.from}&to=${query.to}&beforeId=40&limit=1`,
        authorization: `Bearer ${TOKEN}`,
        body: "",
      },
    ]);
  });

  it.each([
    [
      "non-decreasing IDs",
      journalGapPage({}, [journalGap(10), journalGap(11)]),
    ],
    ["inconsistent cursor", journalGapPage({}, [journalGap(10)], 11)],
    [
      "out-of-window interval",
      journalGapPage({}, [journalGap(10, (JOURNAL_NOW - 2 * 86_400) * 1000)]),
    ],
    [
      "backwards interval",
      journalGapPage({}, [
        { ...journalGap(10), fromMs: JOURNAL_NOW * 1000 + 1 },
      ]),
    ],
    ["gap at the exclusive cursor", journalGapPage({}, [journalGap(40)])],
    ["wrong response window", journalGapPage({ from: JOURNAL_NOW - 60 })],
  ])("refuses a coverage page with %s", async (_name, answer) => {
    const apiUrl = await serverAnswering(200, JSON.stringify(answer));
    const client = new ApiClient({ apiUrl, token: TOKEN });
    await expect(
      client.coverageGaps({
        from: JOURNAL_NOW + 1 - 86_400,
        beforeId: 40,
      }),
    ).rejects.toMatchObject({ failure: "bad-answer" });
  });

  it("sends filters, event cursor and the explicit read boundary", async () => {
    const event = {
      ...journalEvent(103),
      assessment: {
        state: "breached" as const,
        severity: "warn" as const,
        evidence: {
          kind: "network" as const,
          verdict: "partial" as const,
          countries: [
            {
              country: "ru",
              role: "target" as const,
              selected: 5,
              reported: 4,
              passed: 3,
              invalid: 1,
            },
          ],
        },
      },
    };
    const subject = {
      kind: "network" as const,
      nodeName: "old-name",
      endpoint: {
        name: "vpn",
        transport: "tcp" as const,
        destination: "203.0.113.10:443",
      },
      targets: ["ru"],
    };
    const incidentList = {
      from: 100,
      to: 200,
      incidents: [{ ...journalCard(42, event), subject }],
      nextBeforeId: null,
    };
    const detail = journalDetail(42, [event]);
    const incidentDetail = {
      ...detail,
      incident: { ...detail.incident, subject },
    };
    const incidentRead = { readThroughEventId: 103, unread: true };
    const incidentUnread = { count: 2 };
    const incidentQueue = { count: 2, ids: [42, 40] };
    const collector = await collectorOf(stateOf(), {
      incidentList,
      incidentDetail,
      incidentRead,
      incidentUnread,
      incidentQueue,
    });
    cleanups.push(collector.close);
    const client = new ApiClient({ apiUrl: collector.url, token: TOKEN });
    await expect(
      client.incidents({ node: "old-name", from: 100, to: 200, beforeId: 44 }),
    ).resolves.toEqual(incidentList);
    await expect(client.incident(42, { afterEventId: 100 })).resolves.toEqual(
      incidentDetail,
    );
    await expect(client.markIncidentRead(42, 103)).resolves.toEqual(
      incidentRead,
    );
    await expect(client.unreadIncidents(false)).resolves.toEqual(
      incidentUnread,
    );
    await expect(client.unreadIncidents(true)).resolves.toEqual(incidentQueue);
    expect(
      collector.requests.map(({ method, url, body }) => [method, url, body]),
    ).toEqual([
      ["GET", "/api/incidents?node=old-name&from=100&to=200&beforeId=44", ""],
      ["GET", "/api/incidents/42?afterEventId=100", ""],
      ["POST", "/api/incidents/42/read", '{"throughEventId":103}'],
      ["GET", "/api/incidents/unread", ""],
      ["GET", "/api/incidents/unread?queue=1", ""],
    ]);
    expect(
      collector.requests.every(
        ({ authorization }) => authorization === `Bearer ${TOKEN}`,
      ),
    ).toBe(true);
  });

  it("refuses an incomplete journal answer before the terminal sees it", async () => {
    const apiUrl = await serverAnswering(
      200,
      '{"incident":{"id":42},"events":[]}',
    );
    const client = new ApiClient({ apiUrl, token: TOKEN });
    await expect(client.incident(42, {})).rejects.toMatchObject({
      failure: "bad-answer",
    });
  });

  it.each([
    { count: 2 },
    { count: 5, ids: [42, 40] },
    { count: 2, ids: [40, 42] },
    { count: 2, ids: [42, 42] },
  ])("refuses an invalid unread queue: %j", async (answer) => {
    const apiUrl = await serverAnswering(200, JSON.stringify(answer));
    const client = new ApiClient({ apiUrl, token: TOKEN });
    await expect(client.unreadIncidents(true)).rejects.toMatchObject({
      failure: "bad-answer",
    });
  });
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

/** A server answering every request the same way, closed after the test. */
async function serverAnswering(
  status: number,
  body: string,
  contentType = "application/json",
): Promise<string> {
  const server = createServer((_request, response) => {
    response.writeHead(status, { "content-type": contentType });
    response.end(body);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => closed(server));

  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** A server that takes the connection and then does as told, closed after the test. */
async function serverDoing(
  handle: (response: ServerResponse) => void,
): Promise<string> {
  const server = createServer((_request, response) => handle(response));

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => closed(server));

  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function failureOf(client: ApiClient): Promise<ApiError> {
  try {
    await client.state();
  } catch (error) {
    if (error instanceof ApiError) return error;
    throw error;
  }

  throw new Error("the client answered instead of failing");
}

describe("ApiClient.state", () => {
  it("sends the bearer token and hands back the state as the collector sent it", async () => {
    const state = stateOf({ name: "achilles", status: "ok" });
    const collector = await collectorOf(state);
    cleanups.push(collector.close);

    const client = new ApiClient({ apiUrl: collector.url, token: TOKEN });

    await expect(client.state()).resolves.toEqual(state);
    expect(collector.requests.map((request) => request.url)).toEqual([
      "/api/state",
    ]);
    expect(collector.requests[0]?.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("posts a check and hands back the daemon's result", async () => {
    const state = stateOf({ name: "achilles", status: "ok" });
    const check = { ...state, startedAt: NOW - 5, complete: true, pending: [] };
    const collector = await collectorOf(state, { check });
    cleanups.push(collector.close);

    const client = new ApiClient({ apiUrl: collector.url, token: TOKEN });

    await expect(client.check({ node: "achilles" })).resolves.toEqual(check);
    expect(collector.requests).toMatchObject([
      { method: "POST", url: "/api/check", body: '{"node":"achilles"}' },
    ]);
  });

  it.each(["same origin", "another origin"])(
    "does not repeat an authenticated check after a redirect to %s",
    async (destination) => {
      const target = await collectorOf(stateOf());
      cleanups.push(target.close);
      let requests = 0;
      const url = await serverDoing((response) => {
        requests++;
        const path = `/api/state?fixture=${TOKEN}`;
        response.writeHead(307, {
          location:
            destination === "same origin" ? path : `${target.url}${path}`,
        });
        response.end(TOKEN);
      });
      const client = new ApiClient({ apiUrl: url, token: TOKEN });

      const failure = await client.check({}).catch((error: unknown) => error);

      expect(failure).toMatchObject({
        failure: "rejected",
        message: expect.stringContaining("redirects are not followed"),
      });
      expect((failure as ApiError).message).not.toContain(TOKEN);
      expect(requests).toBe(1);
      expect(target.requests).toEqual([]);
    },
  );

  it("passes on the daemon's own words for a node or probe it refuses", async () => {
    const collector = await collectorOf(stateOf(), {
      check: { status: 404, error: 'unknown node "hector"' },
    });
    cleanups.push(collector.close);

    const client = new ApiClient({ apiUrl: collector.url, token: TOKEN });
    const failure = await client
      .check({ node: "hector" })
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ApiError);
    expect((failure as ApiError).failure).toBe("rejected");
    expect((failure as ApiError).message).toContain('unknown node "hector"');
  });

  it("says whose token it needs when the collector rejects it", async () => {
    const collector = await collectorOf(stateOf());
    cleanups.push(collector.close);

    const failure = await failureOf(
      new ApiClient({ apiUrl: collector.url, token: "wrong" }),
    );

    expect(failure.failure).toBe("unauthorized");
    expect(failure.message).toMatch(/rejected the token.*EPHOR_TOKEN/);
  });

  it("quotes the collector's own reason for a refusal", async () => {
    const url = await serverAnswering(
      500,
      JSON.stringify({ error: "internal error" }),
    );

    const failure = await failureOf(
      new ApiClient({ apiUrl: url, token: TOKEN }),
    );

    expect(failure.failure).toBe("rejected");
    expect(failure.message).toMatch(/answered 500: internal error/);
  });

  it("redacts a token echoed by an HTTP error", async () => {
    const url = await serverAnswering(
      500,
      JSON.stringify({ error: `rejected header Bearer ${TOKEN}` }),
    );
    const failure = await failureOf(
      new ApiClient({ apiUrl: url, token: `${TOKEN} ` }),
    );
    expect(failure.message).toMatch(/rejected header Bearer \[redacted\]/);
    expect(failure.message).not.toContain(TOKEN);
  });

  it("says when a refusal came with no reason", async () => {
    const url = await serverAnswering(
      502,
      "<html>bad gateway</html>",
      "text/html",
    );

    const failure = await failureOf(
      new ApiClient({ apiUrl: url, token: TOKEN }),
    );

    expect(failure.message).toMatch(/answered 502 with no error text/);
  });

  // A panel or a proxy on the port the user pointed at answers 200 with a
  // page; a state that is not a state must not reach the renderer.
  it("doubts a 200 that is not a state", async () => {
    const page = await serverAnswering(
      200,
      "<html>a panel</html>",
      "text/html",
    );
    const other = await serverAnswering(200, JSON.stringify({ hello: 1 }));

    for (const url of [page, other]) {
      const failure = await failureOf(
        new ApiClient({ apiUrl: url, token: TOKEN }),
      );

      expect(failure.failure).toBe("bad-answer");
      expect(failure.message).toMatch(/really an ephor collector/);
    }
  });

  it("rejects a status unknown to the client even when other nodes are valid", async () => {
    const state = stateOf({ name: "achilles", status: "ok" });
    const url = await serverAnswering(
      200,
      JSON.stringify({
        ...state,
        nodes: [
          ...state.nodes,
          { ...state.nodes[0], name: "helsinki", status: "degraded" },
        ],
      }),
    );
    const failure = await failureOf(
      new ApiClient({ apiUrl: url, token: TOKEN }),
    );
    expect(failure.failure).toBe("bad-answer");
  });

  it.each([
    ["missing probes", { probes: undefined }],
    ["invalid reason", { reasons: [null] }],
    ["invalid metric", { metrics: [null] }],
    ["invalid endpoint", { endpoints: [{ transport: 123 }] }],
    [
      "fractional endpoint counts",
      {
        endpoints: [
          {
            name: "ingress",
            destination: "192.0.2.10:443",
            transport: "tcp",
            status: "warn",
            verdict: "partial",
            regions: [
              {
                region: "ru",
                required: true,
                method: "tcp",
                total: 2,
                passed: 1,
                reported: 1.5,
              },
            ],
          },
        ],
      },
    ],
    [
      "invalid acknowledgement note",
      {
        acknowledged: {
          node: "achilles",
          status: "warn",
          since: NOW,
          untilOk: false,
          note: {},
        },
      },
    ],
    [
      "non-scalar port label",
      {
        metrics: [
          {
            metric: "system.ports",
            probe: "system",
            status: "ok",
            severity: "ok",
            expectedEverySeconds: 60,
            meta: { listening: [{ toString: null }] },
          },
        ],
      },
    ],
  ])("rejects a node with %s before rendering", async (_issue, fields) => {
    const state = stateOf({ name: "achilles", status: "warn" });
    const url = await serverAnswering(
      200,
      JSON.stringify({
        ...state,
        nodes: [{ ...state.nodes[0], ...fields }],
      }),
    );
    const failure = await failureOf(
      new ApiClient({ apiUrl: url, token: TOKEN }),
    );

    expect(failure.failure).toBe("bad-answer");
    expect(failure.message).toContain("is not a state");
  });

  it.each([
    [
      "more passes than reports",
      "regions",
      { passed: 4, reported: 3, total: 5 },
    ],
    [
      "more reports than selected points",
      "regions",
      { passed: 2, reported: 4, total: 3 },
    ],
    [
      "too many rejected answers",
      "attemptRegions",
      { passed: 1, reported: 2, total: 3, invalid: 2 },
    ],
    [
      "more passes than selected points without reported",
      "regions",
      { passed: 4, total: 3 },
    ],
    [
      "a rejected answer without unreported points",
      "regions",
      { passed: 1, total: 3, invalid: 1 },
    ],
  ])(
    "rejects %s before displaying endpoint evidence",
    async (_issue, field, counts) => {
      const state = stateOf({ name: "achilles", status: "warn" });
      const url = await serverAnswering(
        200,
        JSON.stringify({
          ...state,
          nodes: [
            {
              ...state.nodes[0],
              endpoints: [
                {
                  name: "ingress",
                  destination: "192.0.2.10:443",
                  transport: "tcp",
                  status: "warn",
                  verdict: "partial",
                  regions: [],
                  [field]: [
                    { region: "ru", required: true, method: "tcp", ...counts },
                  ],
                },
              ],
            },
          ],
        }),
      );

      const failure = await failureOf(
        new ApiClient({ apiUrl: url, token: TOKEN }),
      );
      expect(failure.failure).toBe("bad-answer");
      expect(failure.message).toContain("is not a state");
    },
  );

  it("accepts omitted report counts and the boundary for rejected answers", async () => {
    const state = stateOf({ name: "achilles", status: "warn" });
    const answer = {
      ...state,
      nodes: [
        {
          ...state.nodes[0],
          endpoints: [
            {
              name: "ingress",
              destination: "192.0.2.10:443",
              transport: "tcp",
              status: "warn",
              verdict: "partial",
              regions: [
                {
                  region: "ru",
                  required: true,
                  method: "tcp",
                  passed: 3,
                  total: 3,
                },
                {
                  region: "kz",
                  required: true,
                  method: "tcp",
                  passed: 1,
                  reported: 1,
                  total: 3,
                  invalid: 2,
                },
                {
                  region: "de",
                  required: false,
                  method: "tcp",
                  passed: 0,
                  reported: 0,
                  total: 2,
                  invalid: 2,
                },
              ],
            },
          ],
        },
      ],
    };
    const url = await serverAnswering(200, JSON.stringify(answer));
    const client = new ApiClient({ apiUrl: url, token: TOKEN });
    await expect(client.state()).resolves.toEqual(answer);
  });

  it.each([
    ["invalid pending names", { complete: false, pending: [null] }],
    [
      "pending names after completion",
      { complete: true, pending: ["achilles"] },
    ],
    ["no pending names before completion", { complete: false, pending: [] }],
    [
      "malformed skipped checks",
      { complete: true, pending: [], notRun: [null] },
    ],
  ])("rejects a check answer with %s", async (_issue, fields) => {
    const url = await serverAnswering(
      200,
      JSON.stringify({
        ...stateOf(),
        startedAt: NOW,
        ...fields,
      }),
    );
    const client = new ApiClient({ apiUrl: url, token: TOKEN });
    await expect(client.check({})).rejects.toMatchObject({
      failure: "bad-answer",
    });
  });

  it.each([
    ["no remaining task", []],
    ["unknown node", [{ node: "other", probe: "system" }]],
    ["unselected probe", [{ node: "achilles", probe: "reachability" }]],
    ["duplicate pair", Array(2).fill({ node: "achilles", probe: "system" })],
  ])("rejects a pending task list with %s", async (_issue, pairs) => {
    const url = await serverAnswering(
      200,
      JSON.stringify({
        ...stateOf({ name: "achilles", status: "ok" }),
        startedAt: NOW,
        complete: false,
        pending: ["achilles"],
        pendingTasks: { collectorId: "first", sequence: 1, pairs },
      }),
    );
    const client = new ApiClient({ apiUrl: url, token: TOKEN });
    await expect(client.check({ probe: "system" })).rejects.toMatchObject({
      failure: "bad-answer",
    });
  });

  it.each([null, -1, 0, 1.5, "1"])(
    "rejects invalid check progress sequence %s",
    async (sequence) => {
      const url = await serverAnswering(
        200,
        JSON.stringify({
          ...stateOf({ name: "achilles", status: "ok" }),
          checkProgress: {
            collectorId: "first",
            completed: [{ node: "achilles", probe: "system", sequence }],
          },
        }),
      );
      await expect(
        new ApiClient({ apiUrl: url, token: TOKEN }).state(),
      ).rejects.toMatchObject({ failure: "bad-answer" });
    },
  );

  it("accepts an unknown string reason for a skipped check", async () => {
    const answer = {
      ...stateOf(),
      startedAt: NOW,
      complete: true,
      pending: [],
      notRun: [{ node: "achilles", probe: "speed", disabledReason: "budget" }],
    };
    const url = await serverAnswering(200, JSON.stringify(answer));
    const client = new ApiClient({ apiUrl: url, token: TOKEN });

    await expect(client.check({})).resolves.toEqual(answer);
  });

  it("reports invalid JSON when the response body was received in full", async () => {
    const url = await serverAnswering(200, '{"now":');
    const failure = await failureOf(
      new ApiClient({ apiUrl: url, token: TOKEN }),
    );

    expect(failure.failure).toBe("bad-answer");
    expect(failure.message).toContain("is not JSON");
  });

  // Before 2026-10-13 a serve named its nodes `node`; read as is, the
  // table would draw rows with no name.
  it("says to update an older serve when it names nodes the old way", async () => {
    const url = await serverAnswering(
      200,
      JSON.stringify({
        now: 0,
        version: "0.0.0-old",
        nodes: [{ node: "achilles", status: "ok" }],
      }),
    );

    const failure = await failureOf(
      new ApiClient({ apiUrl: url, token: TOKEN }),
    );

    expect(failure.failure).toBe("incompatible");
    expect(failure.message).toContain(
      "runs ephor 0.0.0-old, older than this command",
    );
  });

  it("does not print an echoed token in an incompatible collector's version", async () => {
    const token = "fixture-secret";
    const url = await serverAnswering(
      200,
      JSON.stringify({
        now: 0,
        version: `0.0.0-${token}`,
        nodes: [{ node: "achilles", status: "ok" }],
      }),
    );
    const failure = await failureOf(new ApiClient({ apiUrl: url, token }));
    expect(failure.failure).toBe("incompatible");
    expect(failure.message).not.toContain(token);
  });

  it("fails when a server tries to switch HTTP protocols", async () => {
    const url = await serverDoing((response) => {
      response.writeHead(101, {
        connection: "Upgrade",
        upgrade: "websocket",
      });
      response.end();
    });
    const failure = await failureOf(
      new ApiClient({ apiUrl: url, token: TOKEN }),
    );
    expect(failure.message).toContain("unexpected HTTP protocol upgrade");
  });

  it("names the address and the daemon when nobody answers there", async () => {
    const url = await closedPortUrl();

    const failure = await failureOf(
      new ApiClient({ apiUrl: url, token: TOKEN }),
    );

    expect(failure.failure).toBe("refused");
    expect(failure.message).toContain(`cannot reach the collector at ${url}`);
    expect(failure.message).toMatch(/Is `ephor serve` running there\?/);
    expect(failure.message).toMatch(/ECONNREFUSED/);
  });

  // `localhost` is what people type, and it has two addresses: Node then
  // reports one refusal per address inside an error with no message of its
  // own, which read as empty parentheses until the addresses were unpacked.
  it("still names the refusal when the host has several addresses", async () => {
    const url = (await closedPortUrl()).replace("127.0.0.1", "localhost");

    const failure = await failureOf(
      new ApiClient({ apiUrl: url, token: TOKEN }),
    );

    expect(failure.failure).toBe("refused");
    expect(failure.message).toMatch(/ECONNREFUSED/);
    expect(failure.message).toMatch(/Is `ephor serve` running there\?/);
  });

  // A URL fetch refuses to build is not a collector that is down, and the
  // hint about `ephor serve` would send the person to the wrong machine.
  it("does not blame the daemon for a request that could not be made", async () => {
    const failure = await failureOf(
      new ApiClient({ apiUrl: "http://user:secret@127.0.0.1:1", token: TOKEN }),
    );

    expect(failure.failure).toBe("unreachable");
    expect(failure.message).not.toMatch(/ephor serve/);
  });

  // A route that drops packets never refuses; without the timeout the
  // client would sit there for as long as the kernel's own patience.
  it("gives up on a collector that never answers", async () => {
    const url = await serverDoing(() => {});

    const failure = await failureOf(
      new ApiClient({ apiUrl: url, token: TOKEN, timeoutMs: 100 }),
    );

    expect(failure.failure).toBe("timeout");
    expect(failure.message).toMatch(
      /no answer from the collector at .* within 0\.1 s/,
    );
  });

  // A tunnel that stalls after the headers is the same timeout, not a
  // wrong program on the port: the person must not be sent to check the URL.
  it("calls a stall mid-answer a timeout, not a bad answer", async () => {
    const url = await serverDoing((response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.write('{"now": 1, ');
    });

    const failure = await failureOf(
      new ApiClient({ apiUrl: url, token: TOKEN, timeoutMs: 100 }),
    );

    expect(failure.failure).toBe("timeout");
  });
});

describe("ApiClient.check", () => {
  it("uses the request that was sent even if the caller changes it before the reply", async () => {
    const request: CheckRequest = {};
    let sent = "";
    const apiUrl = await serverDoing((response) => {
      response.req.setEncoding("utf8");
      response.req.on("data", (chunk: string) => {
        sent += chunk;
      });
      response.req.once("end", () => {
        request.skip = ["system"];
        response.writeHead(400, { "content-type": "application/json" });
        response.end(
          JSON.stringify({ error: '(root): Unrecognized key: "skip"' }),
        );
      });
    });

    await expect(
      new ApiClient({ apiUrl, token: TOKEN }).check(request),
    ).rejects.toMatchObject({
      failure: "rejected",
      rejectsCheckSelection: false,
    });
    expect(sent).toBe("{}");
  });
});

describe("ApiClient acknowledgements", () => {
  const stored = {
    node: "achilles",
    since: NOW,
    status: "warn" as const,
    untilOk: false,
  };

  it("puts the request under the node's name, escaped, and hands back what was stored", async () => {
    const collector = await collectorOf(stateOf(), {
      acknowledge: { acknowledgement: stored },
    });
    cleanups.push(collector.close);
    const client = new ApiClient({ apiUrl: collector.url, token: TOKEN });

    await expect(
      client.acknowledge("achilles", { note: "known", duration: 60 }),
    ).resolves.toEqual({ acknowledgement: stored });
    await client.acknowledge("a/b?c", {});

    expect(collector.requests.map((request) => request.method)).toEqual([
      "PUT",
      "PUT",
    ]);
    expect(collector.requests.map((request) => request.url)).toEqual([
      "/api/nodes/achilles/ack",
      "/api/nodes/a%2Fb%3Fc/ack",
    ]);
    expect(JSON.parse(collector.requests[0]?.body ?? "")).toEqual({
      note: "known",
      duration: 60,
    });
  });

  it("deletes, and hands back the one removed or null for none", async () => {
    for (const acknowledgement of [stored, null]) {
      const collector = await collectorOf(stateOf(), {
        unacknowledge: { acknowledgement },
      });
      cleanups.push(collector.close);
      const client = new ApiClient({ apiUrl: collector.url, token: TOKEN });

      await expect(client.unacknowledge("achilles")).resolves.toEqual({
        acknowledgement,
      });
      expect(collector.requests[0]?.method).toBe("DELETE");
    }
  });

  it("passes a refusal on with the collector's words", async () => {
    const collector = await collectorOf(stateOf(), {
      acknowledge: {
        status: 409,
        error: "achilles is ok: nothing to acknowledge",
      },
    });
    cleanups.push(collector.close);
    const client = new ApiClient({ apiUrl: collector.url, token: TOKEN });

    const failure = await client
      .acknowledge("achilles", {})
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ApiError);
    expect((failure as ApiError).failure).toBe("rejected");
    expect((failure as ApiError).message).toMatch(
      /answered 409: achilles is ok: nothing to acknowledge/,
    );
  });

  it("refuses an answer that is not an acknowledgement, null on a put included", async () => {
    const url = await serverAnswering(
      200,
      JSON.stringify({ acknowledgement: null }),
    );
    const client = new ApiClient({ apiUrl: url, token: TOKEN });

    const failure = await client
      .acknowledge("achilles", {})
      .catch((error: unknown) => error);
    expect((failure as ApiError).failure).toBe("bad-answer");

    const other = await serverAnswering(200, JSON.stringify({ now: 1 }));
    const removal = await new ApiClient({ apiUrl: other, token: TOKEN })
      .unacknowledge("achilles")
      .catch((error: unknown) => error);
    expect((removal as ApiError).failure).toBe("bad-answer");
  });
});
