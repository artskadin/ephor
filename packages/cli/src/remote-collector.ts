import type {
  AcknowledgementResponse,
  AcknowledgeRequest,
  CheckRequest,
  CheckResponse,
  CoverageGapListQuery,
  CoverageGapListResponse,
  IncidentDetailResponse,
  IncidentEventsQuery,
  IncidentListQuery,
  IncidentListResponse,
  IncidentReadState,
  IncidentUnreadResponse,
  JournalPage,
  JournalQuery,
  JournalTimeline,
  JournalTimelineQuery,
  RemovedAcknowledgementResponse,
  StateResponse,
} from "@ephorate/core";
import { ApiClient } from "./api-client";
import { openTunnel, TUNNEL_LOOPBACK } from "./tunnel";

interface RemoteCollectorOptions {
  remote: string;
  remotePort: number;
  token: string;
  /** Where the token came from, said when it is rejected. */
  tokenSource: string;
  /** `openTunnel`; a test puts its own in place. */
  open?: typeof openTunnel | undefined;
}

/**
 * The agent opens its SSH pipe on demand, and replaces it on a later
 * request if it closes.
 */
export class RemoteCollector {
  /** Not loopback, so `check` never takes a dead remote for no daemon. */
  readonly apiUrl: string;
  readonly remote: string;
  private connection: { agent: Agent; client: ApiClient } | undefined;

  constructor(private readonly options: RemoteCollectorOptions) {
    this.apiUrl = `ssh://${options.remote}`;
    this.remote = options.remote;
  }

  state(signal?: AbortSignal): Promise<StateResponse> {
    return this.call((client) => client.state(signal));
  }

  incidents(query: IncidentListQuery): Promise<IncidentListResponse> {
    return this.call((client) => client.incidents(query));
  }

  journal(query: JournalQuery): Promise<JournalPage> {
    return this.call((client) => client.journal(query));
  }

  journalTimeline(query: JournalTimelineQuery): Promise<JournalTimeline> {
    return this.call((client) => client.journalTimeline(query));
  }

  coverageGaps(query: CoverageGapListQuery): Promise<CoverageGapListResponse> {
    return this.call((client) => client.coverageGaps(query));
  }

  unreadIncidents(withQueue: boolean): Promise<IncidentUnreadResponse> {
    return this.call((client) => client.unreadIncidents(withQueue));
  }

  incident(
    id: number,
    query: IncidentEventsQuery,
  ): Promise<IncidentDetailResponse> {
    return this.call((client) => client.incident(id, query));
  }

  markIncidentRead(
    id: number,
    throughEventId: number,
  ): Promise<IncidentReadState> {
    return this.call((client) => client.markIncidentRead(id, throughEventId));
  }

  check(request: CheckRequest): Promise<CheckResponse> {
    return this.call((client) => client.check(request));
  }

  acknowledge(
    node: string,
    request: AcknowledgeRequest,
  ): Promise<AcknowledgementResponse> {
    return this.call((client) => client.acknowledge(node, request));
  }

  unacknowledge(node: string): Promise<RemovedAcknowledgementResponse> {
    return this.call((client) => client.unacknowledge(node));
  }

  close(): void {
    this.connection?.agent.destroy();
    this.connection = undefined;
  }

  private async call<T>(
    request: (client: ApiClient) => Promise<T>,
  ): Promise<T> {
    if (this.connection === undefined) {
      const {
        remote,
        remotePort,
        token,
        tokenSource,
        open = openTunnel,
      } = this.options;
      const agent = open({ remote, remotePort });
      this.connection = {
        agent,
        client: new ApiClient({
          apiUrl: `http://${TUNNEL_LOOPBACK}:${remotePort}`,
          token,
          tunnel: { remote, tokenSource, agent },
        }),
      };
    }
    return request(this.connection.client);
  }
}

import type { Agent } from "node:http";
