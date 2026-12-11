import { type Agent, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ApiClient, ApiError } from "../api-client";
import { openTunnel, tunnelAcceptsBind } from "../tunnel";
import { fakeSshDirectory, fakeSshRunning } from "./fake-ssh";
import { closed, collectorOf, stateOf, TOKEN } from "./test-server";

const FAKE = fakeSshDirectory();
const SSH = join(FAKE, "ssh");

const sshRunning = () => fakeSshRunning(FAKE);
const agents: Agent[] = [];
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const agent of agents.splice(0)) agent.destroy();
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

function through(
  options: {
    remote?: string;
    remotePort?: number;
    command?: string;
    timeoutMs?: number;
    apiUrl?: string;
  } = {},
): ApiClient {
  const {
    remote = "bastion",
    remotePort = 31556,
    command = SSH,
    timeoutMs,
  } = options;
  const agent = openTunnel({ remote, remotePort, command: { file: command } });
  agents.push(agent);
  return new ApiClient({
    apiUrl: options.apiUrl ?? `http://127.0.0.1:${remotePort}`,
    token: TOKEN,
    tunnel: { remote, agent, tokenSource: "fixture" },
    timeoutMs,
  });
}

describe("openTunnel", () => {
  it("sends Bearer only through its SSH pipes, even with a listener at the HTTP origin", async () => {
    const state = stateOf({ name: "monitored", status: "ok" });
    const target = await collectorOf(state);
    const unrelated = await collectorOf(stateOf());
    cleanups.push(target.close, unrelated.close);
    const client = through({
      remotePort: Number(new URL(target.url).port),
      apiUrl: unrelated.url,
    });

    await expect(client.state()).resolves.toEqual(state);
    expect(target.requests).toMatchObject([
      { authorization: `Bearer ${TOKEN}` },
    ]);
    expect(unrelated.requests).toEqual([]);
    agents[0]?.destroy();
    await expect.poll(sshRunning).toBe(0);
  });

  it("says ssh's own words when it cannot connect", async () => {
    await expect(
      through({ remote: "unreachable.test" }).state(),
    ).rejects.toMatchObject({
      failure: "unreachable",
      message:
        "cannot reach unreachable.test over ssh: ssh: Could not resolve hostname unreachable.test: Name or service not known",
    });
  });

  it("gives up on a silent tunnel and stops ssh", async () => {
    await expect(
      through({ remote: "silent.test", timeoutMs: 300 }).state(),
    ).rejects.toMatchObject({
      failure: "timeout",
      message: "no answer from the collector on silent.test within 0.3 s",
    });
    await expect.poll(sshRunning).toBe(0);
  });

  it("cancels active and queued requests when closed", async () => {
    const client = through({ remote: "silent.test" });
    const requests = Promise.allSettled([
      client.state(),
      client.state(),
      client.state(),
      client.state(),
    ]);
    await expect.poll(sshRunning).toBe(1);
    agents[0]?.destroy();

    expect((await requests).map(({ status }) => status)).toEqual([
      "rejected",
      "rejected",
      "rejected",
      "rejected",
    ]);
    await expect.poll(sshRunning).toBe(0);
  });

  it("expires a queued request while the active one still owns the SSH pipe", async () => {
    const entered = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<void>();
    let received = 0;
    const server = createServer((_request, response) => {
      received++;
      entered.resolve();
      void reply.promise.then(() => response.end(JSON.stringify(stateOf())));
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    cleanups.push(() => closed(server));
    const port = (server.address() as AddressInfo).port;
    const remote = "bastion";
    const agent = openTunnel({
      remote,
      remotePort: port,
      command: { file: SSH },
    });
    agents.push(agent);
    const options = {
      apiUrl: `http://127.0.0.1:${port}`,
      token: TOKEN,
      tunnel: { remote, agent, tokenSource: "fixture" },
    };
    const active = new ApiClient(options).state();
    try {
      await entered.promise;
      const short = new ApiClient({ ...options, timeoutMs: 60 });
      await expect(short.state()).rejects.toMatchObject({ failure: "timeout" });
      expect(received).toBe(1);
    } finally {
      reply.resolve();
      await expect(active).resolves.toEqual(stateOf());
    }
    await expect(new ApiClient(options).state()).resolves.toEqual(stateOf());
    expect(received).toBe(2);
  });

  it("reports ssh dying during opening without calling it a refused API port", async () => {
    await expect(
      through({ remote: "dies.test" }).state(),
    ).rejects.toMatchObject({
      failure: "unreachable",
      message:
        "cannot reach dies.test over ssh: Connection closed before forwarding",
    });
  });

  it("says when there is no ssh at all", async () => {
    const attempt = through({ command: "/nonexistent/ssh" }).state();
    await expect(attempt).rejects.toBeInstanceOf(ApiError);
    await expect(attempt).rejects.toThrow(
      "cannot run ssh to reach bastion: spawn /nonexistent/ssh ENOENT",
    );
  });
});

describe("API bind compatibility with the tunnel", () => {
  it.each(["127.0.0.1", "0.0.0.0"])(
    "accepts IPv4 loopback via %s",
    async (bind) => {
      await expect(tunnelAcceptsBind(bind)).resolves.toBe(true);
    },
  );

  it.each(["::1", "0:0:0:0:0:0:0:1", "127.0.0.2"])(
    "rejects a listener bound only to %s",
    async (bind) => {
      await expect(tunnelAcceptsBind(bind)).resolves.toBe(false);
    },
  );
});
