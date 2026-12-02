import {
  type IncidentDetailResponse,
  type IncidentEventsQuery,
  type IncidentReadState,
  type IncidentUnreadResponse,
  type JournalEntry,
  type JournalPage,
  type JournalQuery,
  type JournalTimeline,
  type JournalTimelineQuery,
  NODE_NAME_FRAGMENT_FORM,
  type RecordedCoverageGap,
} from "@ephorate/core";
import {
  journalEntryKey,
  journalPrecedes,
  textLineIndex,
} from "./journal-text";
import type { ScrollMove } from "./scroll";

export interface JournalSource {
  journal(query: JournalQuery): Promise<JournalPage>;
  journalTimeline?(query: JournalTimelineQuery): Promise<JournalTimeline>;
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
  addressOffset?: number | null | undefined;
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

interface JournalWindow {
  from: number;
  to: number;
}

type TimelineResult = { data: JournalTimeline } | { error: string };

interface DisplayedPage extends JournalPage {
  scope: JournalTimelineQuery;
  gapsOnly: boolean;
  timeline?: TimelineResult | undefined;
}

interface TextPage {
  lineStarts: readonly number[];
  pageSize: number;
}

interface JournalSnapshot {
  active: boolean;
  nodeContains?: string | undefined;
  draft?: string | undefined;
  period: (typeof PERIODS)[number];
  gapsOnly: boolean;
  list?: DisplayedPage | undefined;
  timelineEnabled: boolean;
  timelineHelp?: number | undefined;
  selectedKey?: string | undefined;
  unreadCount?: number | undefined;
  detail?: Detail | undefined;
  gapDetail?: RecordedCoverageGap | undefined;
  loading: boolean;
  error?: string | undefined;
  readError?: string | undefined;
}

/** Outlives the Ink tree so a resize cannot lose selection or seen events. */
export class JournalStore {
  private snapshot: JournalSnapshot = {
    active: false,
    period: PERIODS[0],
    gapsOnly: false,
    timelineEnabled: false,
    loading: false,
  };
  private readonly listeners = new Set<() => void>();
  private readonly readResults = new Map<number, IncidentReadState>();
  private readonly reads = new Map<number, ReadProgress>();
  private generation = 0;
  private pollingGeneration: number | undefined;
  private lastPollMs: number | undefined;
  private windowPinned = false;
  private loadingTimeline: { scope: JournalTimelineQuery } | undefined;
  private releaseTimelineGate: (() => void) | undefined;
  private mixedView:
    | {
        list: DisplayedPage | undefined;
        selectedKey: string | undefined;
        windowPinned: boolean;
      }
    | undefined;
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

  setTimelineEnabled(visible: boolean): void {
    const timelineEnabled =
      visible && this.source.journalTimeline !== undefined;
    if (timelineEnabled === this.snapshot.timelineEnabled) return;
    if (!timelineEnabled) this.releaseTimelineGate?.();
    this.update({ timelineEnabled });
    if (timelineEnabled) this.fillTimeline();
  }

  toggle(): void {
    if (
      this.snapshot.detail ||
      this.snapshot.gapDetail ||
      this.snapshot.timelineHelp !== undefined
    )
      return;
    const active = !this.snapshot.active;
    this.generation++;
    this.update({
      active,
      loading: false,
      error: undefined,
    });
    if (!active) {
      this.setTimelineEnabled(false);
      this.restoreDisplayedScope();
      void this.fetchUnreadCount();
    } else if (!this.windowPinned) void this.fetchFirst();
    else if (!this.snapshot.list)
      void this.fetchFirst(this.mixedView?.list, true);
    else this.fillTimeline();
  }

  async stop(): Promise<string | undefined> {
    this.stopped = true;
    this.generation++;
    this.releaseTimelineGate?.();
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
    const {
      active,
      detail,
      gapDetail,
      draft,
      loading,
      list,
      timelineEnabled,
      timelineHelp,
    } = this.snapshot;
    void this.fetchUnreadCount();
    if (
      active &&
      !detail &&
      !gapDetail &&
      timelineHelp === undefined &&
      draft === undefined &&
      !loading &&
      !this.windowPinned &&
      !(
        timelineEnabled &&
        list &&
        this.loadingTimeline?.scope === list.scope
      ) &&
      this.pollingGeneration !== this.generation
    )
      void this.pollFirstPage();
  }

  nextPeriod(): void {
    const index = PERIODS.indexOf(this.snapshot.period);
    const period = PERIODS[(index + 1) % PERIODS.length] ?? PERIODS[0];
    this.changeFilter({ period });
  }

  filterGaps(): void {
    const { active, gapsOnly, detail, gapDetail, draft, list, selectedKey } =
      this.snapshot;
    if (!active || gapsOnly || detail || gapDetail || draft !== undefined)
      return;
    if (this.scopeChanging()) return;
    const { windowPinned } = this;
    this.mixedView = { list, selectedKey, windowPinned };
    const keepFrame =
      this.snapshot.timelineEnabled &&
      list?.timeline !== undefined &&
      "data" in list.timeline;
    this.update(
      keepFrame
        ? { gapsOnly: true }
        : { gapsOnly: true, list: undefined, selectedKey: undefined },
    );
    void this.fetchFirst(list, windowPinned);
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
    } else if (this.snapshot.timelineHelp !== undefined) {
      this.update({ timelineHelp: undefined });
    } else if (this.snapshot.detail || this.snapshot.gapDetail) {
      this.generation++;
      this.update({
        detail: undefined,
        gapDetail: undefined,
        loading: false,
        error: undefined,
      });
    } else if (this.snapshot.gapsOnly) {
      const mixed = this.mixedView;
      this.mixedView = undefined;
      this.generation++;
      this.windowPinned = mixed?.windowPinned ?? false;
      this.update({
        gapsOnly: false,
        list: mixed?.list && {
          ...mixed.list,
          entries: mixed.list.entries.map((entry) =>
            this.withLocalEntry(entry),
          ),
        },
        selectedKey: mixed?.selectedKey,
        loading: false,
        error: undefined,
      });
      if (!mixed?.list) void this.fetchFirst();
      else this.fillTimeline();
    }
  }

  refresh(): void {
    const { detail, gapDetail, gapsOnly, list, loading } = this.snapshot;
    if (gapDetail) return;
    this.retryReads();
    if (detail === undefined) {
      if (!loading || (gapsOnly && this.windowPinned && !list?.gapsOnly))
        void this.fetchFirst();
    } else if (!loading) {
      void this.fetchDetail(detail.id, detail.data?.events.at(-1)?.id);
    }
  }

  openTimelineHelp(): void {
    const { active, list, detail, gapDetail, timelineHelp, loading } =
      this.snapshot;
    if (
      !active ||
      loading ||
      detail ||
      gapDetail ||
      timelineHelp !== undefined ||
      list?.timeline === undefined ||
      !("data" in list.timeline)
    )
      return;
    this.generation++;
    this.releaseTimelineGate?.();
    this.update({ timelineHelp: 0 });
  }

  moveTimelineHelp(move: ScrollMove, page: TextPage): void {
    const offset = this.snapshot.timelineHelp;
    if (offset === undefined) return;
    const last = Math.max(0, page.lineStarts.length - page.pageSize);
    const current = Math.min(textLineIndex(page.lineStarts, offset), last);
    const next = Math.min(
      last,
      moved(move, current, page.lineStarts.length, page.pageSize),
    );
    this.update({ timelineHelp: page.lineStarts[next] ?? 0 });
  }

  openSelected(): void {
    if (this.scopeChanging()) return;
    const { selectedKey, list } = this.snapshot;
    const entry =
      list?.entries.find((row) => journalEntryKey(row) === selectedKey) ??
      list?.entries[0];
    if (entry?.kind === "incident") this.open(entry.incident.id);
    else if (entry) {
      this.generation++;
      this.update({ gapDetail: entry.gap, loading: false, error: undefined });
    }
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
    const current = list.entries.findIndex(
      (row) => row.kind === "incident" && row.incident.id === detail.id,
    );
    if (current === -1) return;
    const target =
      direction === 1
        ? list.entries.slice(current + 1).find((row) => row.kind === "incident")
        : list.entries
            .slice(0, current)
            .findLast((row) => row.kind === "incident");
    if (target !== undefined) this.open(target.incident.id);
    else if (
      direction === 1 &&
      list.nextCursor !== null &&
      !this.snapshot.loading
    ) {
      void this.fetchOlder(list, detail.id);
    }
  }

  private open(id: number, queue?: UnreadQueue): void {
    this.update({
      detail: { id, offset: 0, queue },
      ...(queue === undefined ? { selectedKey: `incident:${id}` } : {}),
    });
    void this.fetchDetail(id);
  }

  move(move: ScrollMove, pageSize: number, address?: TextPage): void {
    const { detail, gapDetail, list, selectedKey, loading } = this.snapshot;
    if (gapDetail) return;
    if (detail) {
      if (address !== undefined && this.moveAddress(detail, move, address))
        return;
      const events = detail.data?.events ?? [];
      if (events.length === 0) {
        if (address !== undefined)
          this.update({ detail: { ...detail, addressOffset: null } });
        return;
      }
      const target = moved(move, detail.offset, events.length, pageSize);
      const cursor = detail.data?.nextAfterEventId;
      if (target >= events.length && cursor != null && !loading) {
        void this.fetchDetail(detail.id, cursor, events.length);
      } else {
        this.update({
          detail: {
            ...detail,
            offset: Math.min(target, events.length - 1),
            addressOffset: null,
          },
        });
      }
      return;
    }
    if (!list?.entries.length || this.scopeChanging()) return;
    const { entries } = list;
    const current = Math.max(
      0,
      entries.findIndex((entry) => journalEntryKey(entry) === selectedKey),
    );
    const target = moved(move, current, entries.length, pageSize);
    if (target >= entries.length && list.nextCursor !== null && !loading) {
      void this.fetchOlder(list);
    } else {
      const entry = entries[Math.min(target, entries.length - 1)];
      if (entry) this.update({ selectedKey: journalEntryKey(entry) });
    }
  }

  private moveAddress(
    detail: Detail,
    move: ScrollMove,
    page: TextPage,
  ): boolean {
    if (move === "end") return false;
    const last = Math.max(0, page.lineStarts.length - page.pageSize);
    if (move === "top") {
      this.update({ detail: { ...detail, offset: 0, addressOffset: 0 } });
      return true;
    }
    if (detail.offset !== 0) return false;
    if (detail.addressOffset === null) {
      if (move !== "up" && move !== "pageUp") return false;
      this.update({
        detail: { ...detail, addressOffset: page.lineStarts[last] ?? 0 },
      });
      return true;
    }
    const current = Math.min(
      textLineIndex(page.lineStarts, detail.addressOffset),
      last,
    );
    const next = moved(move, current, page.lineStarts.length, page.pageSize);
    this.update({
      detail: {
        ...detail,
        addressOffset:
          next > last && current === last
            ? null
            : (page.lineStarts[Math.min(next, last)] ?? 0),
      },
    });
    return true;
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
    if (this.snapshot.timelineEnabled) this.update(fields);
    else {
      this.mixedView = undefined;
      this.update({ ...fields, selectedKey: undefined, list: undefined });
    }
    void this.fetchFirst(this.window(), false, true);
  }

  private scopeChanging(): boolean {
    const { list, nodeContains, period, gapsOnly } = this.snapshot;
    return (
      list !== undefined &&
      (list.scope.period !== period.label ||
        list.scope.nodeContains !== nodeContains ||
        list.gapsOnly !== gapsOnly)
    );
  }

  private restoreDisplayedScope(): void {
    const { list } = this.snapshot;
    if (list === undefined || !this.scopeChanging()) return;
    if (!list.gapsOnly) this.mixedView = undefined;
    const period =
      PERIODS.find(({ label }) => label === list.scope.period) ?? PERIODS[0];
    this.update({
      period,
      nodeContains: list.scope.nodeContains,
      gapsOnly: list.gapsOnly,
    });
  }

  private window(): JournalWindow {
    const to = this.collectorNow() + 1;
    return { from: Math.max(0, to - this.snapshot.period.seconds), to };
  }

  private async fetchFirst(
    window = this.window(),
    pinWindow = false,
    resetSelection = false,
  ): Promise<void> {
    if (this.snapshot.list === undefined) this.windowPinned = pinWindow;
    const generation = this.generation + 1;
    let fill = false;
    await this.load(
      () => this.readFirstPage(window),
      ({ list, needsTimeline }) => {
        this.windowPinned = pinWindow;
        if (resetSelection) this.mixedView = undefined;
        fill = needsTimeline;
        return this.firstPage(list, resetSelection);
      },
    );
    if (generation === this.generation) {
      if (this.snapshot.error !== undefined) this.restoreDisplayedScope();
      this.fillTimeline(fill);
    }
  }

  private async pollFirstPage(): Promise<void> {
    const generation = ++this.generation;
    this.pollingGeneration = generation;
    const canPublish = () =>
      generation === this.generation && this.snapshot.draft === undefined;
    try {
      const { list, needsTimeline } = await this.readFirstPage(this.window());
      if (canPublish()) {
        this.update({ ...this.firstPage(list), error: undefined });
        this.fillTimeline(needsTimeline);
      }
    } catch (error) {
      if (canPublish()) this.update({ error: errorText(error) });
    } finally {
      if (this.pollingGeneration === generation)
        this.pollingGeneration = undefined;
    }
  }

  private firstPage(
    list: DisplayedPage,
    resetSelection = false,
  ): Pick<JournalSnapshot, "list" | "selectedKey"> {
    const key = resetSelection ? undefined : this.snapshot.selectedKey;
    const selected =
      list.entries.find((entry) => journalEntryKey(entry) === key) ??
      list.entries[0];
    return {
      list: {
        ...list,
        entries: list.entries.map((entry) => this.withLocalEntry(entry)),
      },
      selectedKey: selected && journalEntryKey(selected),
    };
  }

  private async readFirstPage({
    from,
    to,
  }: JournalWindow): Promise<{ list: DisplayedPage; needsTimeline: boolean }> {
    const {
      nodeContains,
      period,
      gapsOnly,
      timelineEnabled,
      list: previous,
    } = this.snapshot;
    const scope = { from, to, period: period.label, nodeContains };
    const prior = previous?.timeline;
    const sameFilter =
      previous?.scope.period === scope.period &&
      previous.scope.nodeContains === nodeContains;
    const paired = timelineEnabled && prior !== undefined && "data" in prior;
    const reuse =
      paired &&
      sameFilter &&
      previous !== undefined &&
      previous.from === from &&
      previous.to === to &&
      previous.gapsOnly !== gapsOnly;
    // Keep an established table and chart together. An initial or unavailable
    // chart must not delay showing the table.
    const chart = paired && !reuse ? this.waitForTimeline(scope) : undefined;
    const page = await this.source.journal({
      from,
      to,
      nodeContains,
      ...(gapsOnly ? { kind: "gap" } : {}),
    });
    const sameWindow = page.from === scope.from && page.to === scope.to;
    return {
      list: {
        ...page,
        gapsOnly,
        scope: { ...scope, from: page.from, to: page.to },
        timeline:
          reuse && sameWindow
            ? prior
            : chart && sameWindow
              ? await chart
              : sameFilter && prior && "error" in prior
                ? prior
                : undefined,
      },
      needsTimeline: !paired,
    };
  }

  private async waitForTimeline(
    scope: JournalTimelineQuery,
  ): Promise<TimelineResult | undefined> {
    const pending = Promise.withResolvers<undefined>();
    const release = () => pending.resolve(undefined);
    this.releaseTimelineGate?.();
    this.releaseTimelineGate = release;
    try {
      return await Promise.race([this.readTimeline(scope), pending.promise]);
    } finally {
      if (this.releaseTimelineGate === release)
        this.releaseTimelineGate = undefined;
    }
  }

  private async readTimeline(
    scope: JournalTimelineQuery,
  ): Promise<TimelineResult> {
    try {
      const data = await this.source.journalTimeline?.(scope);
      if (
        data === undefined ||
        data.from !== scope.from ||
        data.to !== scope.to
      )
        throw new Error(
          "The collector did not return a timeline for this window.",
        );
      return { data };
    } catch (error) {
      return { error: errorText(error) };
    }
  }

  private fillTimeline(retry = false): void {
    const { active, list, timelineEnabled } = this.snapshot;
    if (
      !active ||
      !timelineEnabled ||
      !list ||
      (list.timeline !== undefined && !retry)
    )
      return;
    const scope = list.scope;
    if (this.loadingTimeline?.scope === scope) return;
    const request = { scope };
    this.loadingTimeline = request;
    void this.readTimeline(scope).then((timeline) => {
      if (this.loadingTimeline !== request) return;
      this.loadingTimeline = undefined;
      const current = this.snapshot.list;
      // Paging and read marks preserve scope identity; a new query replaces it.
      if (!this.stopped && current?.scope === scope)
        this.update({ list: { ...current, timeline } });
    });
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
    previous: DisplayedPage,
    openFrom?: number,
  ): Promise<void> {
    const generation = this.generation + 1;
    const { selectedKey, gapsOnly } = this.snapshot;
    const entries: JournalEntry[] = [];
    let nextId: number | undefined;
    await this.load(
      async () => {
        const keys = new Set(previous.entries.map(journalEntryKey));
        const cursors = new Set<string>();
        let last = previous.entries.at(-1);
        let cursor = previous.nextCursor;
        while (cursor !== null && this.generation === generation) {
          if (cursors.has(cursor))
            throw new Error("The collector repeated a journal cursor.");
          cursors.add(cursor);
          const page = await this.source.journal({ cursor });
          if (page.from !== previous.from || page.to !== previous.to)
            throw new Error("The collector changed the journal window.");
          for (const entry of page.entries) {
            const key = journalEntryKey(entry);
            if (
              keys.has(key) ||
              (last && !journalPrecedes(last, entry)) ||
              (gapsOnly && entry.kind !== "gap")
            )
              throw new Error(
                "The collector returned journal rows out of order.",
              );
            keys.add(key);
            entries.push(entry);
            last = entry;
            if (entry.kind === "incident") nextId ??= entry.incident.id;
          }
          cursor = page.nextCursor;
          if (openFrom === undefined || nextId !== undefined) break;
        }
        return cursor;
      },
      (nextCursor) => {
        this.windowPinned = true;
        const next = entries[0];
        const current = this.snapshot.list;
        return {
          list: {
            ...(current?.scope === previous.scope ? current : previous),
            nextCursor,
            entries: [...previous.entries, ...entries].map((entry) =>
              this.withLocalEntry(entry),
            ),
          },
          selectedKey:
            openFrom === undefined &&
            next &&
            selectedKey === this.snapshot.selectedKey
              ? journalEntryKey(next)
              : this.snapshot.selectedKey,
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
            addressOffset: this.snapshot.detail?.addressOffset,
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
              entries: list.entries.map((entry) =>
                entry.kind === "incident" && entry.incident.id === id
                  ? this.withLocalEntry(entry)
                  : entry,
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

  private withLocalEntry(entry: JournalEntry): JournalEntry {
    if (entry.kind === "gap") return entry;
    const { incident } = entry;
    const cursor = this.readResults.get(incident.id)?.readThroughEventId;
    if (cursor == null || cursor < (incident.readThroughEventId ?? 0))
      return entry;
    return {
      ...entry,
      incident: {
        ...incident,
        readThroughEventId: Math.min(cursor, incident.lastEventId),
        unread: cursor < incident.lastEventId,
      },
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
