import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { gzipSync } from "node:zlib";
import { HttpRequestError } from "@ephorate/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DirectHttpRequester } from "../direct-http-requester";
import { ProviderResponseError } from "../provider-response-error";

const limit = 1024 * 1024;
const requester = new DirectHttpRequester();
const servers: ReturnType<typeof createServer>[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

async function serveBody(
  send: (response: ServerResponse) => void,
): Promise<string> {
  const server = createServer((_request, response) => send(response));
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("expected a loopback port");
  return `http://127.0.0.1:${address.port}/check-result/fixture`;
}

function payload(bytes: number): Buffer {
  const prefix = Buffer.from(
    '\ufeff{"city":"Москва","note":"fixture-private"}',
  );
  return Buffer.concat([prefix, Buffer.alloc(bytes - prefix.length, 32)]);
}

describe("direct HTTP response size", () => {
  it("accepts exactly one MiB, including a BOM", async () => {
    const url = await serveBody((response) => response.end(payload(limit)));
    await expect(requester.getJson(url)).resolves.toEqual({
      city: "Москва",
      note: "fixture-private",
    });
  });

  it("decodes a UTF-8 character split between stream chunks", async () => {
    const body = Buffer.from('{"city":"Москва"}');
    const split = body.indexOf("Москва") + 1;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(body.subarray(0, split));
        controller.enqueue(body.subarray(split));
        controller.close();
      },
    });
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(stream));
    try {
      await expect(
        requester.getJson("https://fixture.invalid/"),
      ).resolves.toEqual({
        city: "Москва",
      });
    } finally {
      fetch.mockRestore();
    }
  });

  it.each(["fixed", "chunked", "gzip"])(
    "rejects a valid JSON body one decoded byte over the limit (%s)",
    async (encoding) => {
      const body = payload(limit + 1);
      const url = await serveBody((response) => {
        if (encoding === "gzip") {
          response.setHeader("Content-Encoding", "gzip");
          response.end(gzipSync(body));
        } else if (encoding === "chunked") {
          response.write(body.subarray(0, limit));
          response.end(body.subarray(limit));
        } else {
          response.end(body);
        }
      });

      const failure = await requester
        .getJson(url)
        .catch((cause: unknown) => cause);
      expect(failure).toBeInstanceOf(ProviderResponseError);
      expect((failure as Error).message).toContain("exceeds 1048576 bytes");
      expect(String(failure)).not.toMatch(/fixture-private|check-result/);
    },
  );

  it("cancels the stream on overflow without waiting for EOF or trying to parse the prefix", async () => {
    const closed = Promise.withResolvers<void>();
    const url = await serveBody((response) => {
      response.once("close", closed.resolve);
      response.write('{"note":"');
      response.write(Buffer.alloc(limit, 97));
    });

    await expect(
      requester.getJson(url, AbortSignal.timeout(2000)),
    ).rejects.toBeInstanceOf(ProviderResponseError);
    await closed.promise;
  });

  it("keeps a non-success status even when its body is oversized", async () => {
    const url = await serveBody((response) => {
      response.writeHead(429);
      response.end(payload(limit + 1));
    });

    await expect(requester.getJson(url)).rejects.toMatchObject({
      name: "HttpRequestError",
      status: 429,
      message: "rate limit reached",
    });
  });

  it("rejects malformed JSON below the limit", async () => {
    const url = await serveBody((response) => response.end('{"unfinished":'));
    await expect(requester.getJson(url)).rejects.toBeInstanceOf(
      HttpRequestError,
    );
  });
});
