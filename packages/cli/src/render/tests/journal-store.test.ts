import type {
  IncidentReadState,
  JournalPage,
  JournalTimeline,
} from "@ephorate/core";
import { describe, expect, it, vi } from "vitest";
import {
  gapEntry,
  incidentEntry,
  JOURNAL_NOW,
  journalCard,
  journalDetail,
  journalEvent,
  journalGap,
  journalPage,
  journalTimelineOf,
} from "../../tests/journal-data";
import { type JournalSource, JournalStore } from "../journal-store";

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

function fixture(
  overrides: Partial<JournalSource> = {},
  collectorNow = () => JOURNAL_NOW,
) {
  const source = {
    journal: vi.fn<JournalSource["journal"]>(async (query) =>
      journalPage(
        "cursor" in query
          ? undefined
          : { from: query.from ?? 0, to: query.to ?? JOURNAL_NOW + 1 },
        [incidentEntry(journalCard(42, journalEvent(5)))],
      ),
    ),
    unreadIncidents: vi.fn<JournalSource["unreadIncidents"]>(async () => ({
      count: 0,
    })),
    incident: vi.fn<JournalSource["incident"]>(async (id) =>
      journalDetail(id, [journalEvent(1), journalEvent(3), journalEvent(5)]),
    ),
    markIncidentRead: vi.fn<JournalSource["markIncidentRead"]>(
      async (_id, throughEventId) => ({
        readThroughEventId: throughEventId,
        unread: throughEventId < 5,
      }),
    ),
  };
  const journal = new JournalStore({ ...source, ...overrides }, collectorNow);
  return { journal, source };
}

describe("JournalStore", () => {
  it.each(["period change", "poll"] as const)(
    "publishes the new table and timeline together after a %s",
    async (action) => {
      let now = JOURNAL_NOW;
      const delayed = Promise.withResolvers<JournalTimeline>();
      const chart = vi
        .fn<NonNullable<JournalSource["journalTimeline"]>>()
        .mockImplementationOnce(async (query) => journalTimelineOf(query))
        .mockReturnValueOnce(delayed.promise);
      const { journal } = fixture({ journalTimeline: chart }, () => now);
      journal.setTimelineEnabled(true);
      journal.toggle();
      await turn();
      const previous = journal.read().list;
      expect(previous?.timeline).toHaveProperty("data");
      now += 60;
      if (action === "period change") journal.nextPeriod();
      else journal.onPoll(1);
      await turn();

      expect(journal.read().list).toBe(previous);
      const query = chart.mock.lastCall?.[0];
      if (query === undefined) throw new Error("expected a timeline refresh");
      expect(query.to).toBe(now + 1);
      expect(query.period).toBe(action === "period change" ? "7d" : "24h");
      delayed.resolve(journalTimelineOf(query));
      await turn();
      expect(journal.read().list).toMatchObject({
        from: query.from,
        to: query.to,
        scope: query,
        timeline: { data: { from: query.from, to: query.to } },
      });
    },
  );

  it("shows the initial list without waiting for the chart and drops a chart for the previous name filter", async () => {
    const old = Promise.withResolvers<JournalTimeline>();
    const chart = vi
      .fn<NonNullable<JournalSource["journalTimeline"]>>()
      .mockReturnValueOnce(old.promise)
      .mockImplementation(async (query) => journalTimelineOf(query));
    const { journal } = fixture({ journalTimeline: chart });
    journal.setTimelineEnabled(true);
    journal.toggle();
    await turn();
    const previous = chart.mock.calls[0]?.[0];
    if (previous === undefined)
      throw new Error("expected the first timeline request");
    expect(journal.read().loading).toBe(false);
    expect(journal.read().list?.entries).toHaveLength(1);
    expect(journal.read().list?.timeline).toBeUndefined();

    journal.beginFilter();
    journal.editFilter("slo");
    journal.applyFilter();
    await turn();
    const current = journal.read().list;
    expect(current).toMatchObject({
      scope: { nodeContains: "slo" },
      timeline: { data: journalTimelineOf(previous) },
    });
    old.resolve(journalTimelineOf(previous, [{ incident: "critical" }]));
    await turn();
    expect(journal.read().list).toBe(current);
  });

  it("does not paint an abandoned chart over a newer request for a restored window", async () => {
    const old = Promise.withResolvers<JournalTimeline>();
    const gaps = Promise.withResolvers<JournalTimeline>();
    const chart = vi
      .fn<NonNullable<JournalSource["journalTimeline"]>>()
      .mockReturnValueOnce(old.promise)
      .mockReturnValueOnce(gaps.promise)
      .mockImplementation(async (query) =>
        journalTimelineOf(query, [{ incident: "warn" }]),
      );
    const { journal } = fixture({ journalTimeline: chart });
    journal.setTimelineEnabled(true);
    journal.toggle();
    await turn();
    const original = journal.read().list?.scope;
    if (original === undefined) throw new Error("expected the mixed window");
    journal.filterGaps();
    await turn();
    journal.back();
    await turn();
    const restored = journal.read().list;
    expect(restored?.scope).toBe(original);
    expect(restored?.timeline).toMatchObject({
      data: journalTimelineOf(original, [{ incident: "warn" }]),
    });
    old.resolve(journalTimelineOf(original, [{ incident: "critical" }]));
    gaps.resolve(journalTimelineOf(original));
    await turn();
    expect(journal.read().list).toBe(restored);
  });

  it("keeps the existing graph while applying the gaps-only row filter", async () => {
    const gaps = Promise.withResolvers<JournalPage>();
    const request = vi
      .fn<JournalSource["journal"]>()
      .mockResolvedValueOnce(
        journalPage({}, [
          incidentEntry(journalCard(9)),
          gapEntry(journalGap(8)),
        ]),
      )
      .mockReturnValueOnce(gaps.promise);
    const chart = vi.fn<NonNullable<JournalSource["journalTimeline"]>>(
      async (query) => journalTimelineOf(query),
    );
    const { journal } = fixture({ journal: request, journalTimeline: chart });
    journal.setTimelineEnabled(true);
    journal.toggle();
    await turn();
    const previous = journal.read().list;
    expect(previous?.timeline).toHaveProperty("data");
    journal.filterGaps();
    await turn();
    expect(journal.read().list).toBe(previous);
    gaps.resolve(journalPage({}, [gapEntry(journalGap(8))]));
    await turn();
    expect(journal.read().list?.gapsOnly).toBe(true);
    expect(journal.read().list?.timeline).toBe(previous?.timeline);
    expect(chart).toHaveBeenCalledTimes(1);
    journal.back();
    expect(journal.read().list?.gapsOnly).toBe(false);
    expect(journal.read().list?.timeline).toBe(previous?.timeline);
  });

  it("does not hold the next table page for a chart after the terminal becomes narrow", async () => {
    const pending = Promise.withResolvers<JournalTimeline>();
    const chart = vi
      .fn<NonNullable<JournalSource["journalTimeline"]>>()
      .mockImplementationOnce(async (query) => journalTimelineOf(query))
      .mockReturnValueOnce(pending.promise);
    const { journal } = fixture({ journalTimeline: chart });
    journal.setTimelineEnabled(true);
    journal.toggle();
    await turn();
    journal.nextPeriod();
    await turn();
    expect(journal.read().list?.scope.period).toBe("24h");
    journal.setTimelineEnabled(false);
    await turn();
    const narrow = journal.read().list;
    expect(narrow?.scope.period).toBe("7d");
    expect(narrow?.timeline).toBeUndefined();
    expect(journal.read().loading).toBe(false);
    if (narrow === undefined) throw new Error("expected the weekly page");
    pending.resolve(journalTimelineOf(narrow.scope));
    await turn();
    expect(journal.read().list).toBe(narrow);
  });

  it("keeps the previous chart and rows navigable if the new table query fails", async () => {
    const request = vi
      .fn<JournalSource["journal"]>()
      .mockResolvedValueOnce(
        journalPage({}, [
          incidentEntry(journalCard(9)),
          incidentEntry(journalCard(8)),
        ]),
      )
      .mockRejectedValueOnce(new Error("week unavailable"));
    const { journal, source } = fixture({
      journal: request,
      journalTimeline: async (query) => journalTimelineOf(query),
    });
    journal.setTimelineEnabled(true);
    journal.toggle();
    await turn();
    const previous = journal.read().list;
    journal.nextPeriod();
    await turn();

    expect(journal.read().period.label).toBe("24h");
    expect(journal.read().error).toBe("week unavailable");
    expect(journal.read().list).toBe(previous);
    journal.move("down", 1);
    journal.openSelected();
    await turn();
    expect(source.incident).toHaveBeenLastCalledWith(8, {
      afterEventId: undefined,
    });
  });

  it("keeps a chart that finishes while fetching an older page", async () => {
    const chart = Promise.withResolvers<JournalTimeline>();
    const older = Promise.withResolvers<JournalPage>();
    const request = vi
      .fn<JournalSource["journal"]>()
      .mockResolvedValueOnce(
        journalPage({}, [incidentEntry(journalCard(9))], "older"),
      )
      .mockReturnValueOnce(older.promise);
    const { journal } = fixture({
      journal: request,
      journalTimeline: () => chart.promise,
    });
    journal.setTimelineEnabled(true);
    journal.toggle();
    await turn();
    const scope = journal.read().list?.scope;
    if (scope === undefined) throw new Error("expected the first page");
    journal.move("down", 1);
    chart.resolve(journalTimelineOf(scope));
    await turn();
    const drawn = journal.read().list?.timeline;
    expect(drawn).toHaveProperty("data");
    older.resolve(journalPage(scope, [incidentEntry(journalCard(8))]));
    await turn();
    expect(journal.read().list?.timeline).toBe(drawn);
    expect(journal.read().selectedKey).toBe("incident:8");
  });

  it("does not starve a slow initial chart by rolling the table on each poll", async () => {
    let now = JOURNAL_NOW;
    const pending = Promise.withResolvers<JournalTimeline>();
    const chart = vi
      .fn<NonNullable<JournalSource["journalTimeline"]>>()
      .mockReturnValueOnce(pending.promise)
      .mockImplementation(async (query) => journalTimelineOf(query));
    const { journal, source } = fixture({ journalTimeline: chart }, () => now);
    journal.setTimelineEnabled(true);
    journal.toggle();
    await turn();
    const first = journal.read().list?.scope;
    if (first === undefined) throw new Error("expected the first page");
    for (let poll = 1; poll <= 3; poll++) {
      now += 10;
      journal.onPoll(poll);
      await turn();
    }
    expect(journal.read().list?.scope).toBe(first);
    expect(source.journal).toHaveBeenCalledTimes(1);
    expect(chart).toHaveBeenCalledTimes(1);
    pending.resolve(journalTimelineOf(first));
    await turn();
    expect(journal.read().list?.timeline).toHaveProperty("data");
    journal.onPoll(4);
    await turn();
    expect(journal.read().list).toMatchObject({
      to: now + 1,
      timeline: { data: { to: now + 1 } },
    });
  });

  it("backfills the pinned window on resize without advancing it or refetching for older pages", async () => {
    let now = JOURNAL_NOW;
    const scope = { from: now + 1 - 86_400, to: now + 1 };
    const request = vi
      .fn<JournalSource["journal"]>()
      .mockResolvedValueOnce(
        journalPage(scope, [incidentEntry(journalCard(9))], "older"),
      )
      .mockResolvedValueOnce(
        journalPage(scope, [gapEntry(journalGap(8))], "oldest"),
      )
      .mockResolvedValueOnce(
        journalPage(scope, [incidentEntry(journalCard(7))]),
      );
    const chart = vi.fn<NonNullable<JournalSource["journalTimeline"]>>(
      async (query) => journalTimelineOf(query),
    );
    const { journal } = fixture(
      { journal: request, journalTimeline: chart },
      () => now,
    );
    journal.toggle();
    await turn();
    journal.move("down", 1);
    await turn();
    expect(chart).not.toHaveBeenCalled();

    now += 600;
    journal.setTimelineEnabled(true);
    await turn();
    expect(chart).toHaveBeenCalledExactlyOnceWith({
      ...scope,
      nodeContains: undefined,
      period: "24h",
    });
    journal.move("down", 1);
    await turn();
    journal.onPoll(1);
    await turn();
    expect(chart).toHaveBeenCalledTimes(1);
    expect(journal.read().list?.timeline).toMatchObject({ data: scope });
    expect(journal.read().selectedKey).toBe("incident:7");
  });

  it("loads lazily and keeps the node search and collector time on poll", async () => {
    const { journal, source } = fixture();
    expect(source.journal).not.toHaveBeenCalled();
    journal.toggle();
    await turn();
    expect(source.journal).toHaveBeenCalledWith({
      nodeContains: undefined,
      from: JOURNAL_NOW + 1 - 86_400,
      to: JOURNAL_NOW + 1,
    });
    journal.nextPeriod();
    journal.beginFilter();
    journal.editFilter("old");
    journal.applyFilter();
    await turn();
    expect(source.journal).toHaveBeenLastCalledWith({
      nodeContains: "old",
      from: JOURNAL_NOW + 1 - 7 * 86_400,
      to: JOURNAL_NOW + 1,
    });
    journal.onPoll(1);
    await turn();
    expect(source.journal).toHaveBeenLastCalledWith({
      nodeContains: "old",
      from: JOURNAL_NOW + 1 - 7 * 86_400,
      to: JOURNAL_NOW + 1,
    });
    expect(source.markIncidentRead).not.toHaveBeenCalled();
  });

  it("uses a separate API filter for gaps and restores the mixed window and selection", async () => {
    let now = JOURNAL_NOW;
    const gap = gapEntry(journalGap(8));
    const request = vi
      .fn<JournalSource["journal"]>()
      .mockResolvedValueOnce(
        journalPage({}, [incidentEntry(journalCard(9)), gap]),
      )
      .mockResolvedValueOnce(journalPage({}, [gap]));
    const { journal, source } = fixture({ journal: request }, () => now);
    journal.toggle();
    await turn();
    journal.move("down", 1);
    journal.filterGaps();
    now += 86_400;
    await turn();
    expect(request).toHaveBeenLastCalledWith({
      kind: "gap",
      nodeContains: undefined,
      from: JOURNAL_NOW + 1 - 86_400,
      to: JOURNAL_NOW + 1,
    });
    journal.openSelected();
    expect(journal.read().gapDetail?.id).toBe(8);
    journal.back();
    expect(journal.read().gapsOnly).toBe(true);
    journal.back();
    expect(journal.read().gapsOnly).toBe(false);
    expect(journal.read().selectedKey).toBe("gap:8");
    expect(journal.read().list?.entries).toHaveLength(2);
    expect(source.incident).not.toHaveBeenCalled();
    expect(source.markIncidentRead).not.toHaveBeenCalled();
  });

  it("pins the gap filter from an older mixed page until a manual reload", async () => {
    let now = JOURNAL_NOW;
    const window = { from: now + 1 - 86_400, to: now + 1 };
    const gap = gapEntry(journalGap(8, (window.from + 2) * 1000));
    const request = vi
      .fn<JournalSource["journal"]>()
      .mockImplementation(async (query) => {
        if ("cursor" in query) return journalPage(window, [gap]);
        if (query.kind === "gap")
          return journalPage(
            { from: query.from ?? window.from, to: query.to ?? window.to },
            query.from === window.from ? [gap] : [],
          );
        return journalPage(window, [incidentEntry(journalCard(9))], "older");
      });
    const { journal } = fixture({ journal: request }, () => now);
    journal.toggle();
    await turn();
    journal.move("down", 1);
    await turn();
    expect(journal.read().selectedKey).toBe("gap:8");

    now += 120;
    journal.filterGaps();
    await turn();
    expect(journal.read().list).toMatchObject({ ...window, entries: [gap] });
    const requests = request.mock.calls.length;
    journal.onPoll(1);
    await turn();
    expect(request).toHaveBeenCalledTimes(requests);
    expect(journal.read().list).toMatchObject({ ...window, entries: [gap] });

    journal.refresh();
    await turn();
    expect(journal.read().list).toMatchObject({ to: now + 1, entries: [] });
    journal.onPoll(2);
    await turn();
    expect(request).toHaveBeenCalledTimes(requests + 2);
    journal.back();
    expect(journal.read().list).toMatchObject(window);
    expect(journal.read().selectedKey).toBe("gap:8");
  });

  it.each(["manual reload", "return to tab"] as const)(
    "lets %s replace an unfinished pinned gap request",
    async (action) => {
      let now = JOURNAL_NOW;
      const window = { from: now + 1 - 86_400, to: now + 1 };
      const gap = gapEntry(journalGap(8, (window.from + 2) * 1000));
      const slow = Promise.withResolvers<JournalPage>();
      const request = vi
        .fn<JournalSource["journal"]>()
        .mockResolvedValueOnce(
          journalPage(window, [incidentEntry(journalCard(9))], "older"),
        )
        .mockResolvedValueOnce(journalPage(window, [gap]))
        .mockReturnValueOnce(slow.promise)
        .mockImplementation(async (query) => {
          if ("cursor" in query) throw new Error("expected first page");
          return journalPage(
            { from: query.from ?? window.from, to: query.to ?? window.to },
            query.from === window.from ? [gap] : [],
          );
        });
      const { journal } = fixture({ journal: request }, () => now);
      journal.toggle();
      await turn();
      journal.move("down", 1);
      await turn();
      now += 120;
      journal.filterGaps();
      expect(journal.read().loading).toBe(true);
      expect(journal.read().list).toBeUndefined();

      if (action === "manual reload") journal.refresh();
      else {
        journal.toggle();
        journal.toggle();
      }
      await turn();
      const expected =
        action === "manual reload"
          ? { from: now + 1 - 86_400, to: now + 1, entries: [] }
          : { ...window, entries: [gap] };
      expect(journal.read().list).toMatchObject(expected);
      expect(journal.read().loading).toBe(false);
      expect(request).toHaveBeenCalledTimes(4);
      slow.resolve(journalPage(window));
      await turn();
      expect(journal.read().list).toMatchObject(expected);
    },
  );

  it("does not show a late response from a different filter", async () => {
    const pending = Promise.withResolvers<JournalPage>();
    const request = vi
      .fn<JournalSource["journal"]>()
      .mockImplementationOnce(() => pending.promise)
      .mockResolvedValue({
        entries: [incidentEntry(journalCard(2))],
        from: 2,
        to: 3,
        nextCursor: null,
      });
    const { journal } = fixture({ journal: request });
    journal.toggle();
    journal.nextPeriod();
    await turn();
    pending.resolve({
      entries: [incidentEntry(journalCard(1))],
      from: 1,
      to: 3,
      nextCursor: null,
    });
    await turn();
    expect(journal.read().selectedKey).toBe("incident:2");
    expect(journal.read().period.label).toBe("7d");
  });

  it("preserves the window when loading older cards and keeps the selection by id", async () => {
    const request = vi
      .fn<JournalSource["journal"]>()
      .mockResolvedValueOnce({
        entries: [incidentEntry(journalCard(9)), gapEntry(journalGap(8))],
        from: 123,
        to: 456,
        nextCursor: "older",
      })
      .mockResolvedValueOnce({
        entries: [incidentEntry(journalCard(5))],
        from: 123,
        to: 456,
        nextCursor: null,
      });
    const { journal } = fixture({ journal: request });
    journal.toggle();
    await turn();
    journal.move("pageDown", 2);
    await turn();
    expect(request).toHaveBeenLastCalledWith({ cursor: "older" });
    expect(journal.read().list?.entries.map((row) => row.kind)).toEqual([
      "incident",
      "gap",
      "incident",
    ]);
    expect(journal.read().selectedKey).toBe("incident:5");
    journal.onPoll(1234);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("never marks fetched events or jumps a skipped event, and serializes the read cursor", async () => {
    const saved = Promise.withResolvers<IncidentReadState>();
    const mark = vi
      .fn<JournalSource["markIncidentRead"]>()
      .mockImplementationOnce(() => saved.promise)
      .mockResolvedValueOnce({ readThroughEventId: 5, unread: true });
    const { journal } = fixture({ markIncidentRead: mark });
    journal.toggle();
    await turn();
    journal.openSelected();
    await turn();
    expect(mark).not.toHaveBeenCalled();

    journal.saw(42, [3]);
    expect(mark).not.toHaveBeenCalled();
    journal.saw(42, [1]);
    expect(mark).toHaveBeenCalledExactlyOnceWith(42, 3);
    journal.saw(42, [5]);
    expect(mark).toHaveBeenCalledTimes(1);
    saved.resolve({ readThroughEventId: 3, unread: true });
    await turn();
    expect(mark).toHaveBeenLastCalledWith(42, 5);
    expect(journal.read().detail?.data?.incident).toMatchObject({
      readThroughEventId: 5,
      unread: true,
    });
  });

  it("appends the next detail page without marking events that were only loaded", async () => {
    const first = {
      ...journalDetail(42, [journalEvent(1)]),
      incident: journalCard(42, journalEvent(5)),
      nextAfterEventId: 1,
    };
    const detail = vi
      .fn<JournalSource["incident"]>()
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce({
        ...journalDetail(42, [journalEvent(5)]),
        nextAfterEventId: null,
      });
    const { journal, source } = fixture({ incident: detail });
    journal.toggle();
    await turn();
    journal.openSelected();
    await turn();
    journal.move("down", 1);
    await turn();
    expect(detail).toHaveBeenLastCalledWith(42, { afterEventId: 1 });
    expect(journal.read().detail?.data?.events.map(({ id }) => id)).toEqual([
      1, 5,
    ]);
    expect(journal.read().detail?.offset).toBe(1);
    expect(source.markIncidentRead).not.toHaveBeenCalled();
  });

  it("opens adjacent gaps and incidents across pages using the same window and node filter", async () => {
    const request = vi
      .fn<JournalSource["journal"]>()
      .mockImplementation(async (query) => {
        if (!("cursor" in query))
          return journalPage(
            {},
            [incidentEntry(journalCard(9)), incidentEntry(journalCard(8))],
            "gap-page",
          );
        if (query.cursor === "gap-page")
          return journalPage(
            {},
            [gapEntry(journalGap(8, JOURNAL_NOW * 1000 - 1))],
            "incident-page",
          );
        return journalPage({}, [
          incidentEntry(
            journalCard(5, {
              ...journalEvent(5),
              observedAt: JOURNAL_NOW - 1,
            }),
          ),
        ]);
      });
    const { journal, source } = fixture({ journal: request });
    journal.toggle();
    journal.beginFilter();
    journal.editFilter("gate");
    journal.applyFilter();
    await turn();
    journal.openSelected();
    await turn();
    journal.moveCard(1);
    await turn();
    expect(journal.read().detail?.id).toBe(8);
    journal.moveCard(1);
    await turn();
    expect(request).toHaveBeenLastCalledWith({ cursor: "gap-page" });
    expect(journal.read().gapDetail?.id).toBe(8);
    expect(journal.read().detail).toBeUndefined();
    journal.moveCard(1);
    await turn();
    expect(request).toHaveBeenLastCalledWith({ cursor: "incident-page" });
    expect(journal.read().detail?.id).toBe(5);
    expect(journal.read().gapDetail).toBeUndefined();
    journal.moveCard(-1);
    await turn();
    expect(journal.read().gapDetail?.id).toBe(8);
    journal.back();
    expect(journal.read()).toMatchObject({
      active: true,
      selectedKey: "gap:8",
      nodeContains: "gate",
      list: { from: JOURNAL_NOW - 86_399, to: JOURNAL_NOW + 1 },
    });
    expect(source.markIncidentRead).not.toHaveBeenCalled();
  });

  it("does not reopen a card when a page requested from a gap arrives after Escape", async () => {
    const older = Promise.withResolvers<JournalPage>();
    const gap = gapEntry(journalGap(42));
    const { journal, source } = fixture({
      journal: async (query) =>
        "cursor" in query ? older.promise : journalPage({}, [gap], "older"),
    });
    await openFirst(journal);
    expect(journal.read().gapDetail?.id).toBe(42);
    journal.moveCard(1);
    expect(journal.read().loading).toBe(true);

    journal.back();
    older.resolve(
      journalPage({}, [
        incidentEntry(
          journalCard(40, { ...journalEvent(40), observedAt: JOURNAL_NOW - 1 }),
        ),
      ]),
    );
    await turn();

    expect(journal.read().loading).toBe(false);
    expect(journal.read().gapDetail).toBeUndefined();
    expect(journal.read().detail).toBeUndefined();
    expect(journal.read().selectedKey).toBe("gap:42");
    expect(journal.read().list?.entries).toEqual([gap]);
    expect(source.incident).not.toHaveBeenCalled();
    expect(source.markIncidentRead).not.toHaveBeenCalled();
  });

  it("keeps the gap card open when a later row invalidates the older page", async () => {
    const gap = gapEntry(journalGap(42));
    const older = incidentEntry(
      journalCard(40, { ...journalEvent(40), observedAt: JOURNAL_NOW - 1 }),
    );
    const { journal, source } = fixture({
      journal: async (query) =>
        "cursor" in query
          ? journalPage({}, [older, gap])
          : journalPage({}, [gap], "older"),
    });
    await openFirst(journal);
    journal.moveCard(1);
    await turn();

    expect(journal.read().error).toContain("journal rows out of order");
    expect(journal.read().gapDetail?.id).toBe(42);
    expect(journal.read().selectedKey).toBe("gap:42");
    expect(journal.read().list?.entries).toEqual([gap]);
    expect(source.incident).not.toHaveBeenCalled();
  });

  it("saves shown prefixes independently when moving between cards", async () => {
    const saved = Promise.withResolvers<IncidentReadState>();
    const mark = vi
      .fn<JournalSource["markIncidentRead"]>()
      .mockImplementationOnce(() => saved.promise)
      .mockImplementation(async (_id, throughEventId) => ({
        readThroughEventId: throughEventId,
        unread: false,
      }));
    const incident = vi
      .fn<JournalSource["incident"]>()
      .mockResolvedValueOnce(
        journalDetail(42, [journalEvent(1), journalEvent(3)]),
      )
      .mockResolvedValueOnce(journalDetail(40, [journalEvent(2)]));
    const { journal } = fixture({
      markIncidentRead: mark,
      incident,
      unreadIncidents: async (withQueue) =>
        withQueue ? { count: 2, ids: [42, 40] } : { count: 2 },
    });
    journal.onPoll(1);
    await turn();
    journal.openUnread();
    await turn();
    journal.saw(42, [1]);
    journal.saw(42, [3]);
    journal.moveCard(1);
    await turn();
    journal.saw(40, [2]);
    expect(mark.mock.calls).toEqual([
      [42, 1],
      [40, 2],
    ]);
    saved.resolve({ readThroughEventId: 1, unread: true });
    await turn();
    expect(mark.mock.calls).toEqual([
      [42, 1],
      [40, 2],
      [42, 3],
    ]);
    expect(journal.read().detail?.id).toBe(40);
  });

  it("ignores a delayed count older than the queue and drops a queue after switching tabs", async () => {
    const count = Promise.withResolvers<{ count: number }>();
    const queue = Promise.withResolvers<{ count: number; ids: number[] }>();
    const unreadIncidents = vi
      .fn<JournalSource["unreadIncidents"]>()
      .mockResolvedValueOnce({ count: 3 })
      .mockImplementationOnce(() => count.promise)
      .mockResolvedValueOnce({ count: 1, ids: [42] })
      .mockImplementationOnce(() => queue.promise);
    const { journal, source } = fixture({ unreadIncidents });
    journal.onPoll(1);
    await turn();
    journal.onPoll(2);
    journal.openUnread();
    await turn();
    count.resolve({ count: 3 });
    await turn();
    expect(journal.read().unreadCount).toBe(1);
    expect(journal.read().detail?.id).toBe(42);
    journal.back();
    journal.openUnread();
    journal.toggle();
    queue.resolve({ count: 1, ids: [40] });
    await turn();
    expect(journal.read().detail).toBeUndefined();
    expect(source.incident).toHaveBeenCalledExactlyOnceWith(42, {
      afterEventId: undefined,
    });
  });

  it("keeps and retries a failed prefix after moving to a different card", async () => {
    const first = Promise.withResolvers<IncidentReadState>();
    const mark = vi
      .fn<JournalSource["markIncidentRead"]>()
      .mockImplementationOnce(() => first.promise)
      .mockRejectedValueOnce(new Error("still offline"))
      .mockResolvedValueOnce({ readThroughEventId: 14, unread: false });
    const { journal } = progressFixture({ markIncidentRead: mark });
    await openFirst(journal);
    journal.saw(8, [10]);
    journal.saw(8, [12, 14]);
    journal.moveCard(1);
    await turn();
    first.reject(new Error("connection lost"));
    await turn();
    expect(journal.read().detail?.id).toBe(7);
    expect(journal.read().readError).toContain("#8");
    expect(mark.mock.calls).toEqual([[8, 10]]);

    journal.onPoll(1);
    await turn();
    expect(journal.read().readError).toContain("still offline");
    expect(mark.mock.calls).toEqual([
      [8, 10],
      [8, 14],
    ]);
    journal.refresh();
    await turn();
    expect(mark.mock.calls).toEqual([
      [8, 10],
      [8, 14],
      [8, 14],
    ]);
    expect(journal.read().readError).toBeUndefined();
    expect(journal.read().list?.entries[0]).toMatchObject({
      incident: { readThroughEventId: 14 },
    });
  });

  it("reports a pending prefix that cannot be saved on exit without looping", async () => {
    const first = Promise.withResolvers<IncidentReadState>();
    const mark = vi
      .fn<JournalSource["markIncidentRead"]>()
      .mockImplementationOnce(() => first.promise)
      .mockRejectedValue(new Error("still offline"));
    const { journal } = progressFixture({ markIncidentRead: mark });
    await openFirst(journal);
    journal.saw(8, [10]);
    journal.saw(8, [12, 14]);
    const stopped = journal.stop();
    first.reject(new Error("connection lost"));
    await expect(stopped).resolves.toContain("#8");
    expect(mark.mock.calls).toEqual([
      [8, 10],
      [8, 14],
    ]);
  });

  it("remembers an event from a later page until its gap is shown after reopening", async () => {
    const events = [journalEvent(10), journalEvent(12)];
    const fullCard = journalDetail(8, [...events, journalEvent(14)]).incident;
    const { journal, source } = progressFixture({
      incident: async (id, { afterEventId }) => {
        if (id === 7) return journalDetail(7, [journalEvent(11)]);
        return {
          incident: fullCard,
          events: afterEventId === undefined ? events : [journalEvent(14)],
          nextAfterEventId: afterEventId === undefined ? 12 : null,
        };
      },
    });
    await openFirst(journal);
    journal.saw(8, [10]);
    journal.move("pageDown", 2);
    await turn();
    journal.saw(8, [14]);
    await turn();
    expect(source.markIncidentRead.mock.calls).toEqual([[8, 10]]);

    journal.moveCard(1);
    await turn();
    journal.moveCard(-1);
    await turn();
    expect(journal.read().detail?.data?.events).toEqual(events);
    journal.saw(8, [12]);
    await turn();
    expect(source.markIncidentRead.mock.calls).toEqual([
      [8, 10],
      [8, 14],
    ]);
  });
});

function progressFixture(overrides: Partial<JournalSource>) {
  return fixture({
    journal: async () => ({
      from: 100,
      to: JOURNAL_NOW + 1,
      nextCursor: null,
      entries: [
        incidentEntry(journalCard(8, journalEvent(14))),
        incidentEntry(journalCard(7, journalEvent(11))),
      ],
    }),
    incident: async (id) =>
      journalDetail(
        id,
        (id === 8 ? [10, 12, 14] : [11]).map((id) => journalEvent(id)),
      ),
    ...overrides,
  });
}

async function openFirst(journal: JournalStore): Promise<void> {
  journal.toggle();
  await turn();
  journal.openSelected();
  await turn();
}
