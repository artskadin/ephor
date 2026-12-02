import { timingSafeEqual } from "node:crypto";
import {
  type AcknowledgementResponse,
  AcknowledgeRequestSchema,
  type ApiSettings,
  CheckRequestSchema,
  CoverageGapListQuerySchema,
  describeIssues,
  type ErrorResponse,
  IncidentEventsQuerySchema,
  IncidentListQuerySchema,
  IncidentParamsSchema,
  IncidentReadSchema,
  IncidentUnreadQuerySchema,
  JournalQuerySchema,
  JournalTimelineQuerySchema,
  type Logger,
  MetricsQuerySchema,
  type RemovedAcknowledgementResponse,
} from "@ephorate/core";
import Fastify, { type FastifyInstance, type FastifyReply } from "fastify";
import {
  type ApiDeps,
  deleteAcknowledgement,
  getCoverageGaps,
  getHealth,
  getIncident,
  getIncidents,
  getJournal,
  getJournalTimeline,
  getMetrics,
  getNode,
  getState,
  InvalidQueryError,
  postCheck,
  putAcknowledgement,
} from "./handlers";

// The only file that knows Fastify exists.

interface ApiServerOptions {
  deps: ApiDeps;
  settings: ApiSettings;
  token: string;
  logger: Logger;
  isReady?: (() => boolean) | undefined;
  /** The ephor serving: in every answer a client compares its own with. */
  version: string;
}

export class MissingTokenError extends Error {
  constructor() {
    super(
      "EPHOR_TOKEN is not set. The API serves the state of every node, and " +
        "on a host shared with anything else — a panel, another operator — " +
        '"listening on 127.0.0.1" means "readable by everyone with a shell ' +
        'here". Generate one with `openssl rand -hex 32` and export it, or ' +
        "set api.enabled: false to run the collector without an API.",
    );
    this.name = "MissingTokenError";
  }
}

export function createApiServer(options: ApiServerOptions): FastifyInstance {
  if (options.token === "") throw new MissingTokenError();

  // Two loggers would interleave two formats on one stream.
  const app = Fastify({ logger: false });

  app.addHook("onRequest", async (request, reply) => {
    if (matchesToken(request.headers.authorization, options.token)) {
      if (options.isReady?.() === false) {
        await sendError(reply, 503, "collector is starting");
      }
      return;
    }

    options.logger.warn("rejected an unauthenticated API request", {
      method: request.method,
      url: request.url,
      // Never the header: a wrong token is still a secret.
      from: request.ip,
    });

    await sendError(reply, 401, "unauthorized");
  });

  const { version } = options;
  app.get("/api/health", () => ({ ...getHealth(options.deps), version }));
  app.get("/api/state", async () => ({
    ...(await getState(options.deps)),
    version,
  }));

  app.get("/api/journal", async (request, reply) => {
    const query = JournalQuerySchema.safeParse(request.query);
    if (!query.success)
      return sendError(reply, 400, describeIssues(query.error));
    reply.header("Cache-Control", "no-store");
    return getJournal(options.deps, query.data);
  });

  app.get("/api/journal/timeline", async (request, reply) => {
    const query = JournalTimelineQuerySchema.safeParse(request.query);
    if (!query.success)
      return sendError(reply, 400, describeIssues(query.error));
    reply.header("Cache-Control", "no-store");
    return getJournalTimeline(options.deps, query.data);
  });

  app.get("/api/incidents", async (request, reply) => {
    const query = IncidentListQuerySchema.safeParse(request.query);
    if (!query.success)
      return sendError(reply, 400, describeIssues(query.error));
    reply.header("Cache-Control", "no-store");
    return getIncidents(options.deps, query.data);
  });

  app.get("/api/coverage-gaps", async (request, reply) => {
    const query = CoverageGapListQuerySchema.safeParse(request.query);
    if (!query.success)
      return sendError(reply, 400, describeIssues(query.error));
    const page = await getCoverageGaps(options.deps, query.data);
    reply.header("Cache-Control", "no-store");
    return page;
  });

  app.get("/api/incidents/unread", async (request, reply) => {
    const query = IncidentUnreadQuerySchema.safeParse(request.query);
    if (!query.success)
      return sendError(reply, 400, describeIssues(query.error));
    reply.header("Cache-Control", "no-store");
    return options.deps.storage.unreadIncidents(query.data.queue === "1");
  });

  app.get("/api/incidents/:id", async (request, reply) => {
    const params = IncidentParamsSchema.safeParse(request.params);
    if (!params.success)
      return sendError(reply, 400, describeIssues(params.error));
    const query = IncidentEventsQuerySchema.safeParse(request.query);
    if (!query.success)
      return sendError(reply, 400, describeIssues(query.error));

    const { id } = params.data;
    const found = await getIncident(options.deps, id, query.data);
    if (found === undefined)
      return sendError(reply, 404, `unknown incident "${id}"`);
    reply.header("Cache-Control", "no-store");
    return found;
  });

  app.post("/api/incidents/:id/read", async (request, reply) => {
    const params = IncidentParamsSchema.safeParse(request.params);
    if (!params.success)
      return sendError(reply, 400, describeIssues(params.error));
    const body = IncidentReadSchema.safeParse(request.body);
    if (!body.success) return sendError(reply, 400, describeIssues(body.error));

    const { id } = params.data;
    const { throughEventId } = body.data;
    const result = await options.deps.storage.markIncidentRead(
      id,
      throughEventId,
    );
    switch (result.kind) {
      case "saved":
        return result.state;
      case "unknown_incident":
        return sendError(reply, 404, `unknown incident "${id}"`);
      case "wrong_event":
        return sendError(
          reply,
          400,
          `"throughEventId" must belong to incident "${id}"`,
        );
    }
  });

  app.get<{ Params: { name: string } }>(
    "/api/nodes/:name",
    async (request, reply) => {
      const found = await getNode(options.deps, request.params.name);
      if (found) return found;

      return sendError(reply, 404, `unknown node "${request.params.name}"`);
    },
  );

  app.get("/api/metrics", async (request, reply) => {
    const parsed = MetricsQuerySchema.safeParse(request.query);

    if (!parsed.success) {
      return sendError(reply, 400, describeIssues(parsed.error));
    }

    return getMetrics(options.deps, parsed.data);
  });

  app.post<{ Body: unknown }>("/api/check", async (request, reply) => {
    // No body is the whole fleet: `curl -X POST` sends none.
    const parsed = CheckRequestSchema.safeParse(request.body ?? {});

    if (!parsed.success) {
      return sendError(reply, 400, describeIssues(parsed.error));
    }

    const result = await postCheck(options.deps, parsed.data);
    if (result) return { ...result, version };

    return sendError(reply, 404, `unknown node "${parsed.data.node}"`);
  });

  // PUT: one per node, and a second replaces the first.
  app.put<{ Params: { name: string }; Body: unknown }>(
    "/api/nodes/:name/ack",
    async (request, reply) => {
      const parsed = AcknowledgeRequestSchema.safeParse(request.body ?? {});

      if (!parsed.success) {
        return sendError(reply, 400, describeIssues(parsed.error));
      }

      const { name } = request.params;
      const result = await putAcknowledgement(options.deps, name, parsed.data);

      switch (result.kind) {
        case "unknown-node":
          return sendError(reply, 404, `unknown node "${name}"`);
        case "nothing-wrong":
          return sendError(reply, 409, `${name} is ok: nothing to acknowledge`);
        case "stored": {
          const body: AcknowledgementResponse = {
            acknowledgement: result.acknowledgement,
          };
          return body;
        }
        default: {
          const unhandled: never = result;
          throw new Error(`unhandled outcome ${JSON.stringify(unhandled)}`);
        }
      }
    },
  );

  app.delete<{ Params: { name: string } }>(
    "/api/nodes/:name/ack",
    async (request, reply) => {
      const { name } = request.params;
      const result = await deleteAcknowledgement(options.deps, name);

      switch (result.kind) {
        case "unknown-node":
          return sendError(reply, 404, `unknown node "${name}"`);
        // The node is there and has none: the goal of a DELETE is met.
        case "none": {
          const body: RemovedAcknowledgementResponse = {
            acknowledgement: null,
          };
          return body;
        }
        case "removed": {
          const body: RemovedAcknowledgementResponse = {
            acknowledgement: result.acknowledgement,
          };
          return body;
        }
        default: {
          const unhandled: never = result;
          throw new Error(`unhandled outcome ${JSON.stringify(unhandled)}`);
        }
      }
    },
  );

  app.setNotFoundHandler((_request, reply) =>
    sendError(reply, 404, "not found"),
  );

  app.setErrorHandler(async (error, request, reply) => {
    if (error instanceof InvalidQueryError) {
      return sendError(reply, 400, error.message);
    }

    const refusal = fastifyRefusal(error);
    if (refusal) return sendError(reply, refusal.status, refusal.message);

    options.logger.error("API request failed", {
      method: request.method,
      url: request.url,
      cause: error,
    });

    // The detail stays in the log, not in a response the caller may publish.
    return sendError(reply, 500, "internal error");
  });

  return app;
}

function sendError(
  reply: FastifyReply,
  status: number,
  message: string,
): FastifyReply {
  const body: ErrorResponse = { error: message };

  return reply.code(status).send(body);
}

// A 4xx Fastify raised itself (`FST_ERR_` code), whose message is the
// caller's to read; a downstream error with a `statusCode` is not.
function fastifyRefusal(
  error: unknown,
): { status: number; message: string } | undefined {
  if (!(error instanceof Error)) return undefined;
  if (!("code" in error) || typeof error.code !== "string") return undefined;
  if (!error.code.startsWith("FST_ERR_")) return undefined;
  if (!("statusCode" in error) || typeof error.statusCode !== "number") {
    return undefined;
  }
  if (error.statusCode < 400 || error.statusCode >= 500) return undefined;

  return { status: error.statusCode, message: error.message };
}

/** Constant time: `===` returns at the first differing character. */
function matchesToken(header: string | undefined, token: string): boolean {
  const prefix = "Bearer ";

  if (header === undefined || !header.startsWith(prefix)) return false;

  const offered = Buffer.from(header.slice(prefix.length));
  const expected = Buffer.from(token);

  // timingSafeEqual throws on a length mismatch.
  if (offered.length !== expected.length) return false;

  return timingSafeEqual(offered, expected);
}
