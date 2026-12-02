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
import { ApiClient, ApiError } from "./api-client";
import { openTunnel, type Tunnel } from "./tunnel";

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
 * The collector on another machine, through an ssh tunnel opened at the
 * first request and again after ssh died: `watch` outlives a dropped link.
 */
export class RemoteCollector {
  /** Not loopback, so `check` never takes a dead remote for no daemon. */
  readonly apiUrl: string;
  readonly remote: string;
  private tunnel: Tunnel | undefined;
  private opening: Promise<Tunnel> | undefined;

  constructor(private readonly options: RemoteCollectorOptions) {
    this.apiUrl = `ssh://${options.remote}`;
    this.remote = options.remote;
  }

  state(): Promise<StateResponse> {
    return this.call((client) => client.state());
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
    this.tunnel?.close();
    this.tunnel = undefined;
  }

  // Measured: right after ssh dies, before its exit is seen, the tunnel
  // still reads open. The request never left: once more, a POST too.
  private async call<T>(
    request: (client: ApiClient) => Promise<T>,
  ): Promise<T> {
    const tunnel = await this.openTunnel();

    try {
      return await request(this.clientThrough(tunnel));
    } catch (error) {
      if (!(error instanceof ApiError && error.failure === "link-closed")) {
        throw error;
      }
      tunnel.close();
      if (this.tunnel === tunnel) this.tunnel = undefined;

      return request(this.clientThrough(await this.openTunnel()));
    }
  }

  private clientThrough(tunnel: Tunnel): ApiClient {
    const { remote, remotePort, token, tokenSource } = this.options;

    return new ApiClient({
      apiUrl: tunnel.url,
      token,
      tunnel: { remote, remotePort, tokenSource },
    });
  }

  // One tunnel at a time: `watch` polls while a slow ssh is still opening.
  private async openTunnel(): Promise<Tunnel> {
    if (this.tunnel?.isOpen()) return this.tunnel;

    this.opening ??= (this.options.open ?? openTunnel)({
      remote: this.options.remote,
      remotePort: this.options.remotePort,
    }).finally(() => {
      this.opening = undefined;
    });
    this.tunnel = await this.opening;

    return this.tunnel;
  }
}
