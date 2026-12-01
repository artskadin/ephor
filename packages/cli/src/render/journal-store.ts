import {
  type CoverageGapListQuery,
  type CoverageGapListResponse,
  type IncidentDetailResponse,
  type IncidentEventsQuery,
  type IncidentListQuery,
  type IncidentListResponse,
  type IncidentReadState,
  type IncidentUnreadResponse,
  NODE_NAME_FRAGMENT_FORM,
} from "@ephorate/core";
import type { ScrollMove } from "./scroll";

export interface JournalSource {
  incidents(query: IncidentListQuery): Promise<IncidentListResponse>;
  coverageGaps(query: CoverageGapListQuery): Promise<CoverageGapListResponse>;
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

interface CoverageView {
  open: boolean;
  list?: CoverageGapListResponse | undefined;
  selectedId?: number | undefined;
  loading: boolean;
  error?: string | undefined;
  window?: JournalWindow | undefined;
}

interface JournalWindow {
  from: number;
  to: number;
}

interface JournalSnapshot {
  active: boolean;
  nodeContains?: string | undefined;
  draft?: string | undefined;
  period: (typeof PERIODS)[number];
  coverage: CoverageView;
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
    coverage: { open: false, loading: false },
    loading: false,
  };
  private readonly listeners = new Set<() => void>();
  private readonly readResults = new Map<number, IncidentReadState>();
  private readonly reads = new Map<number, ReadProgress>();
  private generation = 0;
  private pollingGeneration: number | undefined;
  private lastPollMs: number | undefined;
  private loadedOlder = false;
  private coverageGeneration = 0;
  private backgroundCoverageGeneration: number | undefined;
  private loadedOlderGaps = false;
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
    this.update({
      active,
      loading: false,
      error: undefined,
      coverage: this.closeCoverage(),
    });
    if (!active) {
      void this.fetchUnreadCount();
    } else {
      if (this.loadedOlder) this.refreshCoveragePreview(true);
      else void this.fetchFirst(true);
    }
  }

  async stop(): Promise<string | undefined> {
    this.stopped = true;
    this.generation++;
    this.coverageGeneration++;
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
    const { active, detail, draft, loading, coverage } = this.snapshot;
    void this.fetchUnreadCount();
    if (!active || detail || draft !== undefined) return;
    if (coverage.open) {
      if (!coverage.loading && !this.loadedOlderGaps)
        void this.fetchCoverage(undefined, this.window(), "poll");
    } else if (
      !loading &&
      !coverage.loading &&
      !this.loadedOlder &&
      this.pollingGeneration !== this.generation
    ) {
      void this.pollFirstPage();
    }
  }

  nextPeriod(): void {
    const index = PERIODS.indexOf(this.snapshot.period);
    const period = PERIODS[(index + 1) % PERIODS.length] ?? PERIODS[0];
    this.coverageGeneration++;
    this.changeFilter({
      period,
      coverage: { open: this.snapshot.coverage.open, loading: false },
    });
    if (this.snapshot.coverage.open) void this.fetchCoverage();
  }

  openCoverage(): void {
    const { active, coverage, detail, draft } = this.snapshot;
    if (!active || detail || draft !== undefined || coverage.open) return;
    this.updateCoverage({ open: true });
    if (!coverage.loading && !coverage.list && !coverage.error)
      this.refreshCoveragePreview();
  }

  beginFilter(): void {
    this.update({ draft: this.snapshot.nodeContains ?? "", error: undefined });
  }

  editFilter(text: string): void {
    this.update({ draft: text, error: undefined });
  }

  applyFilter(): void {
    const nodeContains = this.snapshot.draft?.trim() ?? "";
    if (nodeContains !== "" && !NODE_NAME_FRAGMENT_FORM.test(nodeContains)) {
      this.update({
        error: "Use a node name or part of it (letters, digits, - and _).",
      });
      return;
    }
    this.changeFilter({
      nodeContains: nodeContains || undefined,
      draft: undefined,
    });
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
    } else if (this.snapshot.coverage.open) {
      const refresh = this.loadedOlderGaps || this.snapshot.coverage.loading;
      this.update({ coverage: this.closeCoverage() });
      this.refreshCoveragePreview(refresh);
      if (!this.snapshot.list && !this.snapshot.loading) void this.fetchFirst();
    }
  }

  refresh(): void {
    const { detail, coverage } = this.snapshot;
    if (detail === undefined && coverage.open) {
      if (
        !coverage.loading ||
        this.backgroundCoverageGeneration === this.coverageGeneration
      )
        void this.fetchCoverage();
      return;
    }
    this.retryReads();
    if (detail === undefined) {
      if (!this.snapshot.loading) void this.fetchFirst(true);
    } else if (!this.snapshot.loading) {
      void this.fetchDetail(detail.id, detail.data?.events.at(-1)?.id);
    }
  }

  openSelected(): void {
    const { selectedId, list, coverage } = this.snapshot;
    if (coverage.open) return;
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
    const { detail, list, selectedId, loading, coverage } = this.snapshot;
    if (detail === undefined && coverage.open) {
      const { list, selectedId, loading } = coverage;
      if (!list?.gaps.length) return;
      const current = Math.max(
        0,
        list.gaps.findIndex(({ id }) => id === selectedId),
      );
      const target = moved(move, current, list.gaps.length, pageSize);
      if (
        target >= list.gaps.length &&
        list.nextBeforeId !== null &&
        !loading
      ) {
        void this.fetchCoverage(list);
      } else {
        this.updateCoverage({
          selectedId: list.gaps[Math.min(target, list.gaps.length - 1)]?.id,
        });
      }
      return;
    }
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

  private window(): JournalWindow {
    const to = this.collectorNow() + 1;
    return { from: Math.max(0, to - this.snapshot.period.seconds), to };
  }

  private async fetchFirst(refreshPreview = false): Promise<void> {
    const { nodeContains } = this.snapshot;
    const window = this.window();
    this.loadedOlder = false;
    const generation = this.generation + 1;
    await this.load(
      () => this.source.incidents({ nodeContains, ...window }),
      (list) => this.firstPage(list),
    );
    if (generation === this.generation && !this.snapshot.coverage.open)
      this.refreshCoveragePreview(refreshPreview, this.snapshot.list ?? window);
  }

  private async pollFirstPage(): Promise<void> {
    const generation = ++this.generation;
    this.pollingGeneration = generation;
    const coverageGeneration = this.coverageGeneration;
    const canPublish = () =>
      generation === this.generation &&
      coverageGeneration === this.coverageGeneration &&
      !this.snapshot.coverage.open &&
      this.snapshot.draft === undefined;
    try {
      const list = await this.source.incidents({
        nodeContains: this.snapshot.nodeContains,
        ...this.window(),
      });
      if (!canPublish()) return;
      const coverage = await this.readCoveragePreview(list);
      if (!canPublish()) return;
      const selectedGap = coverage.list?.gaps.find(
        ({ id }) => id === this.snapshot.coverage.selectedId,
      );
      this.update({
        ...this.firstPage(list),
        coverage: {
          ...coverage,
          selectedId: (selectedGap ?? coverage.list?.gaps[0])?.id,
        },
        error: undefined,
      });
    } catch (error) {
      if (canPublish()) this.update({ error: errorText(error) });
    } finally {
      if (this.pollingGeneration === generation)
        this.pollingGeneration = undefined;
    }
  }

  private firstPage(
    list: IncidentListResponse,
  ): Pick<JournalSnapshot, "list" | "selectedId"> {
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
  }

  private async readCoveragePreview({
    from,
    to,
  }: JournalWindow): Promise<CoverageView> {
    const window = { from, to };
    const preview = { open: false, loading: false, window };
    try {
      const list = await this.source.coverageGaps({
        ...window,
        beforeId: undefined,
      });
      return { ...preview, list };
    } catch (error) {
      return { ...preview, error: errorText(error) };
    }
  }

  private refreshCoveragePreview(
    force = false,
    window: JournalWindow = this.snapshot.list ?? this.window(),
  ): void {
    const { coverage } = this.snapshot;
    const matches =
      coverage.window?.from === window.from && coverage.window.to === window.to;
    if (!matches || (force && !coverage.loading))
      void this.fetchCoverage(undefined, window, "preview");
  }

  private async fetchCoverage(
    previous?: CoverageGapListResponse,
    window = this.window(),
    mode: "foreground" | "poll" | "preview" = "foreground",
  ): Promise<void> {
    if (!previous) this.loadedOlderGaps = false;
    const beforeId = previous?.nextBeforeId ?? undefined;
    const { from, to } = previous ?? window;
    const generation = ++this.coverageGeneration;
    this.backgroundCoverageGeneration =
      mode === "foreground" ? undefined : generation;
    const selectedAtRequest = this.snapshot.coverage.selectedId;
    this.updateCoverage(
      mode === "poll"
        ? { loading: true }
        : {
            window: { from, to },
            loading: true,
            error: undefined,
            list:
              this.snapshot.coverage.list?.from === from &&
              this.snapshot.coverage.list.to === to
                ? this.snapshot.coverage.list
                : undefined,
          },
    );
    try {
      const page = await this.source.coverageGaps({ from, to, beforeId });
      if (generation !== this.coverageGeneration) return;
      this.loadedOlderGaps = previous !== undefined;
      const gaps = [...(previous?.gaps ?? []), ...page.gaps];
      const { open, selectedId } = this.snapshot.coverage;
      const selected =
        open && previous && selectedId === selectedAtRequest
          ? (page.gaps[0] ?? gaps.find(({ id }) => id === selectedId))
          : gaps.find(({ id }) => id === selectedId);
      this.updateCoverage({
        window: { from, to },
        list: { ...page, gaps },
        selectedId: (selected ?? gaps[0])?.id,
        loading: false,
        error: undefined,
      });
    } catch (error) {
      if (generation === this.coverageGeneration)
        this.updateCoverage({ loading: false, error: errorText(error) });
    }
  }

  private updateCoverage(change: Partial<CoverageView>): void {
    this.update({ coverage: { ...this.snapshot.coverage, ...change } });
  }

  private closeCoverage(): CoverageView {
    const coverage = this.snapshot.coverage;
    const wasPaged = this.loadedOlderGaps;
    this.coverageGeneration++;
    this.loadedOlderGaps = false;
    return {
      ...coverage,
      open: false,
      loading: false,
      ...(wasPaged ? { list: undefined, selectedId: undefined } : {}),
    };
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
          nodeContains: this.snapshot.nodeContains,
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
    const { detail, list } = this.snapshot;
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
    if (!state.unread) void this.fetchUnreadCount(true);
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
