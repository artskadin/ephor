import { HttpRequestError, type HttpRequester } from "@ephorate/core";
import { ProviderResponseError } from "./provider-response-error";

// A synthetic 2,000-point directory took 222,904 bytes (docs/a4-endpoints.md).
const MAX_RESPONSE_BYTES = 1024 * 1024;

/** From the collector: the only origin that works when a node is down. */
export class DirectHttpRequester implements HttpRequester {
  constructor(private readonly timeoutMs = 15_000) {}

  async getJson<T>(
    url: string,
    signal = AbortSignal.timeout(this.timeoutMs),
  ): Promise<T> {
    let response: Response;

    try {
      response = await fetch(url, {
        headers: { Accept: "application/json" },
        signal,
      });
    } catch (cause) {
      signal.throwIfAborted();
      throw new HttpRequestError(url, undefined, failureMessage(cause), {
        cause,
      });
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      signal.throwIfAborted();
      throw new HttpRequestError(
        url,
        response.status,
        response.status === 429
          ? "rate limit reached"
          : `unexpected status ${response.status}`,
      );
    }

    try {
      const text = await readBody(response, signal);
      signal.throwIfAborted();
      return JSON.parse(text) as T;
    } catch (cause) {
      signal.throwIfAborted();
      if (cause instanceof ProviderResponseError) throw cause;
      throw new HttpRequestError(url, response.status, "body is not JSON", {
        cause,
      });
    }
  }
}

// Fetch delivers decompressed bytes. Content-Length may be absent or
// describe a much smaller compressed body.
async function readBody(
  response: Response,
  signal: AbortSignal,
): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  let bytes = new Uint8Array(0);
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      const next = size + value.byteLength;
      if (next > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new ProviderResponseError(
          `provider response exceeds ${MAX_RESPONSE_BYTES} bytes`,
        );
      }

      // Do not retain an object per chunk or reserve the limit up front.
      if (next > bytes.length) {
        const capacity = Math.min(
          MAX_RESPONSE_BYTES,
          Math.max(next, bytes.length * 2),
        );
        const larger = new Uint8Array(capacity);
        larger.set(bytes);
        bytes = larger;
      }
      bytes.set(value, size);
      size = next;
    }
    return new TextDecoder().decode(bytes.subarray(0, size));
  } finally {
    reader.releaseLock();
  }
}

function failureMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
