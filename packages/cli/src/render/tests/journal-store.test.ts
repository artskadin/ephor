import type {
  CoverageGapListResponse,
  IncidentListResponse,
  IncidentReadState,
} from "@ephorate/core";
import { describe, expect, it, vi } from "vitest";
import {
  JOURNAL_NOW,
  journalCard,
  journalDetail,
  journalEvent,
  journalGap,
  journalGapPage,
} from "../../tests/journal-data";
import { type JournalSource, JournalStore } from "../journal-store";

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

function fixture(
  overrides: Partial<JournalSource> = {},
  collectorNow = () => JOURNAL_NOW,
) {
  const source = {
    incidents: vi.fn<JournalSource["incidents"]>(
      async ({ from = 0, to = JOURNAL_NOW + 1 }) => ({
        from,
        to,
        nextBeforeId: null,
        incidents: [journalCard(42, journalEvent(5))],
      }),
    ),
    coverageGaps: vi.fn<JournalSource["coverageGaps"]>(async (query) =>
      journalGapPage(query),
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
  it("loads lazily and keeps the node search and collector time on poll", async () => {
    const { journal, source } = fixture();
    expect(source.incidents).not.toHaveBeenCalled();
    expect(source.coverageGaps).not.toHaveBeenCalled();
    journal.toggle();
    await turn();
    expect(source.incidents).toHaveBeenCalledWith({
      nodeContains: undefined,
      from: JOURNAL_NOW + 1 - 86_400,
      to: JOURNAL_NOW + 1,
    });
    journal.nextPeriod();
    journal.beginFilter();
    journal.editFilter("old");
    journal.applyFilter();
    await turn();
    expect(source.incidents).toHaveBeenLastCalledWith({
      nodeContains: "old",
      from: JOURNAL_NOW + 1 - 7 * 86_400,
      to: JOURNAL_NOW + 1,
    });
    expect(source.coverageGaps.mock.calls).toEqual([
      [
        {
          from: JOURNAL_NOW + 1 - 86_400,
          to: JOURNAL_NOW + 1,
          beforeId: undefined,
        },
      ],
      [
        {
          from: JOURNAL_NOW + 1 - 7 * 86_400,
          to: JOURNAL_NOW + 1,
          beforeId: undefined,
        },
      ],
    ]);
    journal.onPoll(1);
    await turn();
    expect(source.incidents).toHaveBeenLastCalledWith({
      nodeContains: "old",
      from: JOURNAL_NOW + 1 - 7 * 86_400,
      to: JOURNAL_NOW + 1,
    });
    expect(source.markIncidentRead).not.toHaveBeenCalled();
  });

  it.each(["data", "an error"])(
    "ignores %s from an older gap page after changing periods",
    async (outcome) => {
      const delayed = Promise.withResolvers<CoverageGapListResponse>();
      const coverageGaps = vi
        .fn<JournalSource["coverageGaps"]>()
        .mockImplementationOnce(async (query) =>
          journalGapPage(query, [journalGap(20)], 20),
        )
        .mockImplementationOnce(() => delayed.promise)
        .mockImplementation(async (query) =>
          journalGapPage(query, [journalGap(7)]),
        );
      const { journal } = fixture({ coverageGaps });
      journal.onPoll(1);
      expect(coverageGaps).not.toHaveBeenCalled();
      journal.toggle();
      await turn();
      journal.openCoverage();
      journal.move("down", 1);
      journal.nextPeriod();
      await turn();
      if (outcome === "data")
        delayed.resolve(journalGapPage({}, [journalGap(2)]));
      else delayed.reject(new Error("old page failed"));
      await turn();
      expect(journal.read().coverage.list?.gaps.map(({ id }) => id)).toEqual([
        7,
      ]);
      expect(journal.read().coverage.error).toBeUndefined();
      expect(journal.read().coverage.open).toBe(true);
      expect(journal.read().period.label).toBe("7d");
      journal.toggle();
      journal.onPoll(2);
      expect(coverageGaps).toHaveBeenCalledTimes(3);
    },
  );

  it("uses the original gap window across pages and leaves incident selection alone", async () => {
    let now = JOURNAL_NOW;
    const coverageGaps = vi
      .fn<JournalSource["coverageGaps"]>()
      .mockImplementation(async (query) =>
        query.beforeId === undefined
          ? journalGapPage(query, [journalGap(10), journalGap(8)], 8)
          : journalGapPage(query, [journalGap(5)]),
      );
    const { journal, source } = fixture({ coverageGaps }, () => now);
    journal.toggle();
    await turn();
    journal.openCoverage();
    now += 86_400;
    journal.move("pageDown", 2);
    await turn();
    expect(coverageGaps).toHaveBeenLastCalledWith({
      from: JOURNAL_NOW + 1 - 86_400,
      to: JOURNAL_NOW + 1,
      beforeId: 8,
    });
    expect(journal.read().coverage.list?.gaps.map(({ id }) => id)).toEqual([
      10, 8, 5,
    ]);
    expect(journal.read().coverage.selectedId).toBe(5);
    journal.back();
    await turn();
    expect(coverageGaps).toHaveBeenLastCalledWith({
      from: JOURNAL_NOW + 1 - 86_400,
      to: JOURNAL_NOW + 1,
      beforeId: undefined,
    });
    journal.onPoll(1);
    await turn();
    expect(coverageGaps).toHaveBeenLastCalledWith({
      from: now + 1 - 86_400,
      to: now + 1,
      beforeId: undefined,
    });
    expect(journal.read().selectedId).toBe(42);
    expect(source.markIncidentRead).not.toHaveBeenCalled();
  });

  it("uses the incident table's fixed window after leaving gap browsing", async () => {
    let now = JOURNAL_NOW;
    const incidents = vi
      .fn<JournalSource["incidents"]>()
      .mockImplementation(
        async ({ from = 0, to = JOURNAL_NOW + 1, beforeId }) => ({
          from,
          to,
          incidents: [journalCard(beforeId === undefined ? 42 : 40)],
          nextBeforeId: beforeId === undefined ? 42 : null,
        }),
      );
    const { journal, source } = fixture({ incidents }, () => now);
    journal.toggle();
    await turn();
    journal.move("down", 1);
    await turn();
    journal.openCoverage();
    now += 2 * 86_400;
    journal.refresh();
    await turn();
    expect(journal.read().coverage.list?.to).toBe(now + 1);
    journal.back();
    await turn();
    expect(source.coverageGaps).toHaveBeenLastCalledWith({
      from: JOURNAL_NOW + 1 - 86_400,
      to: JOURNAL_NOW + 1,
      beforeId: undefined,
    });
    expect(journal.read().selectedId).toBe(40);
  });

  it("advances on the next poll after a slow preview fails", async () => {
    let now = JOURNAL_NOW;
    const delayed = Promise.withResolvers<CoverageGapListResponse>();
    const coverageGaps = vi
      .fn<JournalSource["coverageGaps"]>()
      .mockImplementationOnce(() => delayed.promise)
      .mockImplementation(async (query) => journalGapPage(query));
    const { journal } = fixture({ coverageGaps }, () => now);
    journal.toggle();
    await turn();
    journal.onPoll(++now);
    await turn();
    expect(coverageGaps).toHaveBeenCalledTimes(1);

    delayed.reject(new Error("collector timed out"));
    await turn();
    expect(journal.read().coverage.error).toBe("collector timed out");
    journal.onPoll(++now);
    await turn();
    expect(journal.read().coverage.list?.to).toBe(now + 1);
    expect(journal.read().coverage.error).toBeUndefined();
  });

  it("changes the incident period without waiting for its old preview", async () => {
    const delayed = Promise.withResolvers<CoverageGapListResponse>();
    const coverageGaps = vi
      .fn<JournalSource["coverageGaps"]>()
      .mockImplementationOnce(() => delayed.promise)
      .mockImplementation(async (query) =>
        journalGapPage(query, [journalGap(7)]),
      );
    const { journal } = fixture({ coverageGaps });
    journal.toggle();
    await turn();
    expect(journal.read().coverage.loading).toBe(true);

    journal.nextPeriod();
    await turn();
    const from = JOURNAL_NOW + 1 - 7 * 86_400;
    expect(journal.read().list?.from).toBe(from);
    expect(journal.read().coverage.list?.from).toBe(from);
    delayed.resolve(journalGapPage({}, [journalGap(2)]));
    await turn();
    expect(journal.read().period.label).toBe("7d");
    expect(journal.read().coverage.list?.gaps.map(({ id }) => id)).toEqual([7]);
  });

  it("does not show a late response from a different filter", async () => {
    const pending = Promise.withResolvers<IncidentListResponse>();
    const request = vi
      .fn<JournalSource["incidents"]>()
      .mockImplementationOnce(() => pending.promise)
      .mockResolvedValue({
        incidents: [journalCard(2)],
        from: 2,
        to: 3,
        nextBeforeId: null,
      });
    const { journal } = fixture({ incidents: request });
    journal.toggle();
    journal.nextPeriod();
    await turn();
    pending.resolve({
      incidents: [journalCard(1)],
      from: 1,
      to: 3,
      nextBeforeId: null,
    });
    await turn();
    expect(journal.read().list?.incidents.map(({ id }) => id)).toEqual([2]);
    expect(journal.read().period.label).toBe("7d");
  });

  it("preserves the window when loading older cards and keeps the selection by id", async () => {
    const request = vi
      .fn<JournalSource["incidents"]>()
      .mockResolvedValueOnce({
        incidents: [journalCard(9), journalCard(8)],
        from: 123,
        to: 456,
        nextBeforeId: 8,
      })
      .mockResolvedValueOnce({
        incidents: [journalCard(5)],
        from: 123,
        to: 456,
        nextBeforeId: null,
      });
    const { journal } = fixture({ incidents: request });
    journal.toggle();
    await turn();
    journal.move("pageDown", 2);
    await turn();
    expect(request).toHaveBeenLastCalledWith({
      nodeContains: undefined,
      from: 123,
      to: 456,
      beforeId: 8,
    });
    expect(journal.read().list?.incidents.map(({ id }) => id)).toEqual([
      9, 8, 5,
    ]);
    expect(journal.read().selectedId).toBe(5);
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

  it("opens the next card across pages using the same window and node filter", async () => {
    const incidents = vi
      .fn<JournalSource["incidents"]>()
      .mockImplementation(async ({ beforeId }) => ({
        incidents:
          beforeId === undefined
            ? [journalCard(9), journalCard(8)]
            : [journalCard(5)],
        from: 123,
        to: 456,
        nextBeforeId: beforeId === undefined ? 8 : null,
      }));
    const { journal, source } = fixture({ incidents });
    journal.toggle();
    journal.beginFilter();
    journal.editFilter("gate");
    journal.applyFilter();
    await turn();
    journal.openSelected();
    await turn();
    journal.nextIncident(1);
    await turn();
    journal.nextIncident(1);
    await turn();
    expect(incidents).toHaveBeenLastCalledWith({
      nodeContains: "gate",
      from: 123,
      to: 456,
      beforeId: 8,
    });
    expect(journal.read().detail?.id).toBe(5);
    journal.nextIncident(-1);
    await turn();
    expect(journal.read().detail?.id).toBe(8);
    journal.back();
    expect(journal.read()).toMatchObject({
      active: true,
      selectedId: 8,
      nodeContains: "gate",
    });
    expect(source.markIncidentRead).not.toHaveBeenCalled();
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
    journal.nextIncident(1);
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
    journal.nextIncident(1);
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
    expect(journal.read().list?.incidents[0]?.readThroughEventId).toBe(14);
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

    journal.nextIncident(1);
    await turn();
    journal.nextIncident(-1);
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
    incidents: async () => ({
      from: 100,
      to: JOURNAL_NOW + 1,
      nextBeforeId: null,
      incidents: [
        journalCard(8, journalEvent(14)),
        journalCard(7, journalEvent(11)),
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
