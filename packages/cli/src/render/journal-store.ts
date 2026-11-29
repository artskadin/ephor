import type {
  IncidentDetailResponse,
  IncidentEventsQuery,
  IncidentListQuery,
  IncidentListResponse,
  IncidentReadState,
  IncidentUnreadResponse,
} from "@ephorate/core";
import type { ScrollMove } from "./scroll";

export interface JournalSource {
  incidents(query: IncidentListQuery): Promise<IncidentListResponse>;
  unreadIncidents(withQueue: boolean): Promise<IncidentUnreadResponse>;
  incident(
    id: number,
    query: IncidentEventsQuery,
  ): Promise<IncidentDetailResponse>;
  markIncidentRead(
    id: number,
    throughEventId: number,
  ): Promise<IncidentReadState>;
}

const PERIODS = [
  { label: "24h", seconds: 86_400 },
  { label: "7d", seconds: 7 * 86_400 },
  { label: "30d", seconds: 30 * 86_400 },
] as const;

interface Detail {
  id: number;
  offset: number;
  data?: IncidentDetailResponse | undefined;
  queue?: UnreadQueue | undefined;
}

interface UnreadQueue {
  ids: readonly number[];
  index: number;
}

interface ReadProgress {
  eventIds: number[];
  shownEventIds: Set<number>;
  pending?: number | undefined;
  saving?: Promise<void> | undefined;
  failure?: string | undefined;
}

interface JournalSnapshot {
  active: boolean;
  node?: string | undefined;
  draft?: string | undefined;
  period: (typeof PERIODS)[number];
  list?: IncidentListResponse | undefined;
  selectedId?: number | undefined;
  unreadCount?: number | undefined;
  detail?: Detail | undefined;
  loading: boolean;
  error?: string | undefined;
  readError?: string | undefined;
}

/** Outlives the Ink tree so a resize cannot lose selection or seen events. */
export class JournalStore {
  private snapshot: JournalSnapshot = {
    active: false,
    period: PERIODS[0],
    loading: false,
  };
  private readonly listeners = new Set<() => void>();
  private readonly readResults = new Map<number, IncidentReadState>();
  private readonly reads = new Map<number, ReadProgress>();
  private generation = 0;
  private lastPollMs: number | undefined;
  private loadedOlder = false;
  private countLoading = false;
  private countGeneration = 0;
  private stopped = false;

  constructor(
    private readonly source: JournalSource,
    private readonly collectorNow: () => number,
  ) {}

  read = (): JournalSnapshot => this.snapshot;
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  toggle(): void {
    if (this.snapshot.detail) return;
    const active = !this.snapshot.active;
    this.generation++;
    this.update({ active, loading: false, error: undefined });
    if (!active) void this.fetchUnreadCount();
    else if (!this.loadedOlder) void this.fetchFirst();
  }

  async stop(): Promise<string | undefined> {
    this.stopped = true;
    this.generation++;
    await Promise.all(
      Array.from(this.reads, async ([id, progress]) => {
        // Let the in-flight write finish, then retry a remaining prefix once.
        await progress.saving;
        await this.flushRead(id, progress);
      }),
    );
    return this.readError();
  }

  retryReads(): void {
    if (this.stopped) return;
    for (const [id, progress] of this.reads) {
      if (progress.failure !== undefined) void this.flushRead(id, progress);
    }
  }

  onPoll(updatedMs: number): void {
    if (this.stopped || this.lastPollMs === updatedMs) return;
    this.lastPollMs = updatedMs;
    this.retryReads();
    const { active, detail, draft, loading } = this.snapshot;
    if (!active) {
      void this.fetchUnreadCount();
      return;
    }
    if (!detail && draft === undefined && !loading && !this.loadedOlder) {
      void this.fetchFirst();
    }
  }

  nextPeriod(): void {
    const index = PERIODS.indexOf(this.snapshot.period);
    const period = PERIODS[(index + 1) % PERIODS.length] ?? PERIODS[0];
    this.changeFilter({ period });
  }

  beginFilter(): void {
    this.update({ draft: this.snapshot.node ?? "", error: undefined });
  }

  editFilter(text: string): void {
    this.update({ draft: text, error: undefined });
  }

  applyFilter(): void {
    const node = this.snapshot.draft?.trim() ?? "";
    if (node !== "" && !/^[a-z0-9][a-z0-9_-]*$/i.test(node)) {
      this.update({ error: "Use a node name (letters, digits, - and _)." });
      return;
    }
    this.changeFilter({ node: node || undefined, draft: undefined });
  }

  back(): void {
    if (this.snapshot.draft !== undefined) {
      this.update({ draft: undefined, error: undefined });
    } else if (this.snapshot.detail) {
      this.generation++;
      this.update({
        detail: undefined,
        loading: false,
        error: undefined,
      });
    }
  }

  refresh(): void {
    this.retryReads();
    if (this.snapshot.loading) return;
    const { detail } = this.snapshot;
    if (detail === undefined) {
      void this.fetchFirst();
    } else {
      void this.fetchDetail(detail.id, detail.data?.events.at(-1)?.id);
    }
  }

  openSelected(): void {
    const { selectedId, list } = this.snapshot;
    const id = selectedId ?? list?.incidents[0]?.id;
    if (id === undefined) return;
    this.open(id);
  }

  openUnread(): void {
    const { active, unreadCount, detail, loading } = this.snapshot;
    if (active || detail || loading || !unreadCount) return;
    void this.fetchUnreadQueue();
  }

  nextIncident(direction: -1 | 1): void {
    const { detail, list } = this.snapshot;
    if (detail === undefined) return;
    if (detail.queue) {
      const index = detail.queue.index + direction;
      const id = detail.queue.ids[index];
      if (id !== undefined) this.open(id, { ...detail.queue, index });
      return;
    }
    if (list === undefined) return;
    const current = list.incidents.findIndex(({ id }) => id === detail.id);
    if (current === -1) return;
    const target = list.incidents[current + direction];
    if (target !== undefined) this.open(target.id);
    else if (
      direction === 1 &&
      list.nextBeforeId !== null &&
      !this.snapshot.loading
    ) {
      void this.fetchOlder(list, detail.id);
    }
  }

  private open(id: number, queue?: UnreadQueue): void {
    this.update({
      detail: { id, offset: 0, queue },
      ...(queue === undefined ? { selectedId: id } : {}),
    });
    void this.fetchDetail(id);
  }

  move(move: ScrollMove, pageSize: number): void {
    const { detail, list, selectedId, loading } = this.snapshot;
    if (detail) {
      const events = detail.data?.events ?? [];
      if (events.length === 0) return;
      const target = moved(move, detail.offset, events.length, pageSize);
      const cursor = detail.data?.nextAfterEventId;
      if (target >= events.length && cursor != null && !loading) {
        void this.fetchDetail(detail.id, cursor, events.length);
      } else {
        this.update({
          detail: { ...detail, offset: Math.min(target, events.length - 1) },
        });
      }
      return;
    }
    if (!list?.incidents.length) return;
    const cards = list.incidents;
    const current = Math.max(
      0,
      cards.findIndex(({ id }) => id === selectedId),
    );
    const target = moved(move, current, cards.length, pageSize);
    if (target >= cards.length && list.nextBeforeId !== null && !loading) {
      void this.fetchOlder(list);
    } else {
      this.update({
        selectedId: cards[Math.min(target, cards.length - 1)]?.id,
      });
    }
  }

  /** Called by the committed detail view, never by the fetch callback. */
  saw(incidentId: number, eventIds: readonly number[]): void {
    const detail = this.snapshot.detail;
    if (this.stopped || detail?.id !== incidentId || !detail.data) return;
    const progress = this.reads.get(incidentId) ?? {
      eventIds: [],
      shownEventIds: new Set<number>(),
    };
    const covered = Math.max(
      detail.data.incident.readThroughEventId ?? 0,
      progress.pending ?? 0,
    );
    let lastShown = 0;
    for (const id of eventIds) {
      if (id <= covered) continue;
      progress.shownEventIds.add(id);
      lastShown = Math.max(lastShown, id);
    }
    // Keep IDs from later pages even if the card reopens on the first page.
    if (lastShown > (progress.eventIds.at(-1) ?? 0)) {
      progress.eventIds = detail.data.events
        .filter(({ id }) => id > covered && id <= lastShown)
        .map(({ id }) => id);
    }
    let through = covered;
    for (const id of progress.eventIds) {
      if (id <= covered) continue;
      if (!progress.shownEventIds.has(id)) break;
      through = id;
    }
    progress.eventIds = progress.eventIds.filter((id) => id > through);
    for (const id of progress.shownEventIds) {
      if (id <= through) progress.shownEventIds.delete(id);
    }
    if (through > covered) progress.pending = through;
    if (progress.eventIds.length > 0 || progress.pending !== undefined)
      this.reads.set(incidentId, progress);
    else this.reads.delete(incidentId);
    if (progress.failure === undefined)
      void this.flushRead(incidentId, progress);
  }

  private changeFilter(fields: Partial<JournalSnapshot>): void {
    this.update({ ...fields, selectedId: undefined, list: undefined });
    void this.fetchFirst();
  }

  private async fetchFirst(): Promise<void> {
    const { period, node } = this.snapshot;
    const to = this.collectorNow() + 1;
    this.loadedOlder = false;
    await this.load(
      () =>
        this.source.incidents({
          node,
          from: Math.max(0, to - period.seconds),
          to,
        }),
      (list) => {
        const selected =
          list.incidents.find(({ id }) => id === this.snapshot.selectedId) ??
          list.incidents[0];
        return {
          list: {
            ...list,
            incidents: list.incidents.map((card) => this.withLocalCursor(card)),
          },
          selectedId: selected?.id,
        };
      },
    );
  }

  private async fetchUnreadCount(force = false): Promise<void> {
    if (this.countLoading && !force) return;
    const generation = ++this.countGeneration;
    this.countLoading = true;
    try {
      const { count } = await this.source.unreadIncidents(false);
      if (!this.stopped && generation === this.countGeneration)
        this.update({ unreadCount: count });
    } catch {
      if (!this.stopped && generation === this.countGeneration)
        this.update({ unreadCount: undefined });
    } finally {
      if (generation === this.countGeneration) this.countLoading = false;
    }
  }

  private async fetchUnreadQueue(): Promise<void> {
    let ids: readonly number[] = [];
    const generation = this.generation + 1;
    await this.load(
      () => this.source.unreadIncidents(true),
      (snapshot) => {
        if (snapshot.ids === undefined)
          throw new Error("The collector did not return an unread queue.");
        ids = snapshot.ids;
        // An older count request must not overwrite the queue's count.
        this.countGeneration++;
        this.countLoading = false;
        return { unreadCount: snapshot.count };
      },
    );
    const first = ids[0];
    if (
      first !== undefined &&
      this.generation === generation &&
      !this.snapshot.active
    ) {
      this.open(first, { ids, index: 0 });
    }
  }

  private async fetchOlder(
    previous: IncidentListResponse,
    openFrom?: number,
  ): Promise<void> {
    const { from, to, nextBeforeId } = previous;
    if (nextBeforeId === null) return;
    const generation = this.generation + 1;
    let nextId: number | undefined;
    await this.load(
      () =>
        this.source.incidents({
          node: this.snapshot.node,
          from,
          to,
          beforeId: nextBeforeId,
        }),
      (page) => {
        this.loadedOlder = true;
        nextId = page.incidents[0]?.id;
        return {
          list: {
            ...page,
            incidents: [...previous.incidents, ...page.incidents].map((card) =>
              this.withLocalCursor(card),
            ),
          },
          selectedId:
            openFrom === undefined
              ? (nextId ?? this.snapshot.selectedId)
              : this.snapshot.selectedId,
        };
      },
    );
    if (
      openFrom !== undefined &&
      nextId !== undefined &&
      this.generation === generation &&
      this.snapshot.detail?.id === openFrom
    ) {
      this.open(nextId);
    }
  }

  private async fetchDetail(
    id: number,
    afterEventId?: number,
    offset?: number,
  ): Promise<void> {
    const previous = this.snapshot.detail;
    await this.load(
      () => this.source.incident(id, { afterEventId }),
      (page) => {
        if (page.incident.id !== id)
          throw new Error("The collector returned the wrong incident.");
        let previousId = afterEventId ?? 0;
        for (const event of page.events) {
          if (event.id <= previousId || event.id > page.incident.lastEventId) {
            throw new Error("The collector returned events out of order.");
          }
          previousId = event.id;
        }
        if (
          page.nextAfterEventId !== null &&
          page.nextAfterEventId !== page.events.at(-1)?.id
        ) {
          throw new Error("The collector returned an invalid event cursor.");
        }
        const events =
          afterEventId === undefined
            ? page.events
            : [...(previous?.data?.events ?? []), ...page.events];
        return {
          detail: {
            id,
            queue: previous?.queue,
            offset: Math.min(
              offset ?? this.snapshot.detail?.offset ?? 0,
              Math.max(0, events.length - 1),
            ),
            data: {
              ...page,
              incident: this.withLocalCursor(page.incident),
              events,
            },
          },
        };
      },
    );
  }

  private async load<T>(
    fetch: () => Promise<T>,
    apply: (value: T) => Partial<JournalSnapshot>,
  ): Promise<void> {
    const generation = ++this.generation;
    this.update({ loading: true, error: undefined });
    try {
      const value = await fetch();
      if (this.generation === generation)
        this.update({ ...apply(value), loading: false });
    } catch (error) {
      if (this.generation === generation)
        this.update({ loading: false, error: errorText(error) });
    }
  }

  private flushRead(
    id: number,
    progress: ReadProgress,
  ): Promise<void> | undefined {
    if (progress.pending === undefined) return;
    progress.saving ??= this.saveRead(id, progress).finally(() => {
      progress.saving = undefined;
      if (progress.pending === undefined && progress.eventIds.length === 0)
        this.reads.delete(id);
      else if (progress.failure === undefined)
        return this.flushRead(id, progress);
    });
    return progress.saving;
  }

  private async saveRead(id: number, progress: ReadProgress): Promise<void> {
    try {
      while (progress.pending !== undefined) {
        const through = progress.pending;
        const state = await this.source.markIncidentRead(id, through);
        const saved = state.readThroughEventId ?? 0;
        if (saved < through)
          throw new Error("the collector did not save the cursor");
        if (progress.pending <= saved) progress.pending = undefined;
        progress.failure = undefined;
        if (!this.stopped) this.applyRead(id, state);
      }
    } catch (error) {
      progress.failure = errorText(error);
      if (!this.stopped) this.update({ readError: this.readError() });
    }
  }

  private readError(): string | undefined {
    const failed = [...this.reads].filter(
      ([, progress]) => progress.failure !== undefined,
    );
    const first = failed[0];
    if (first === undefined) return;
    const [id, { failure }] = first;
    const others = failed.length > 1 ? ` (+${failed.length - 1} more)` : "";
    return `Could not mark #${id} as read${others}: ${failure}`;
  }

  private applyRead(id: number, state: IncidentReadState): void {
    this.readResults.set(id, state);
    const { detail, list, active } = this.snapshot;
    this.update({
      readError: this.readError(),
      ...(detail?.id === id && detail.data
        ? {
            detail: {
              ...detail,
              data: {
                ...detail.data,
                incident: this.withLocalCursor(detail.data.incident),
              },
            },
          }
        : {}),
      ...(list
        ? {
            list: {
              ...list,
              incidents: list.incidents.map((card) =>
                card.id === id ? this.withLocalCursor(card) : card,
              ),
            },
          }
        : {}),
    });
    if (!active && !state.unread) void this.fetchUnreadCount(true);
  }

  private withLocalCursor<Card extends IncidentDetailResponse["incident"]>(
    card: Card,
  ): Card {
    const local = this.readResults.get(card.id);
    if (
      local === undefined ||
      (local.readThroughEventId ?? 0) < (card.readThroughEventId ?? 0)
    )
      return card;
    return {
      ...card,
      readThroughEventId: local.readThroughEventId,
      unread:
        local.unread || card.lastEventId > (local.readThroughEventId ?? 0),
    };
  }

  private update(change: Partial<JournalSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...change };
    for (const listener of this.listeners) listener();
  }
}

function moved(
  move: ScrollMove,
  current: number,
  length: number,
  pageSize: number,
): number {
  return {
    down: current + 1,
    up: Math.max(0, current - 1),
    pageDown: current + Math.max(1, pageSize),
    pageUp: Math.max(0, current - Math.max(1, pageSize)),
    top: 0,
    end: length - 1,
  }[move];
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
