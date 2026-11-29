import type {
  CoverageGapListResponse,
  IncidentEvent,
  IncidentReadState,
} from "@ephorate/core";
import { cleanup, render } from "ink-testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  JOURNAL_NOW,
  journalCard,
  journalDetail,
  journalEvent,
  journalGap,
  journalGapPage,
} from "../../tests/journal-data";
import { type JournalSource, JournalStore } from "../journal-store";
import { Scroll } from "../scroll";
import { Watch } from "../watch";
import { WatchStore } from "../watch-store";

const cleanups: (() => void)[] = [];

afterEach(() => {
  cleanup();
  for (const stop of cleanups.splice(0)) stop();
});

function watching(
  options: {
    rows?: number;
    events?: IncidentEvent[];
    afterFrame?: () => Promise<void>;
    incidents?: JournalSource["incidents"];
    coverageGaps?: JournalSource["coverageGaps"];
    markIncidentRead?: JournalSource["markIncidentRead"];
    ids?: number[];
    collectorNow?: () => number;
  } = {},
) {
  const events =
    options.events ??
    Array.from({ length: 8 }, (_, index) =>
      journalEvent(index + 1, 96 + index / 10),
    );
  const ids = options.ids ?? [42];
  const eventsOf = (id: number) =>
    id === 42 ? events : [journalEvent(id + 100)];
  const incidents = vi.fn<JournalSource["incidents"]>(
    options.incidents ??
      (async ({ from = 0, to = JOURNAL_NOW + 1 }) => ({
        incidents: ids.map((id) => journalCard(id, eventsOf(id).at(-1))),
        from,
        to,
        nextBeforeId: null,
      })),
  );
  const unread = new Set(ids);
  const coverageGaps = vi.fn<JournalSource["coverageGaps"]>(
    options.coverageGaps ?? (async (query) => journalGapPage(query)),
  );
  const unreadIncidents = vi.fn<JournalSource["unreadIncidents"]>(
    async (withQueue) =>
      withQueue
        ? { count: unread.size, ids: [...unread] }
        : { count: unread.size },
  );
  const mark = vi.fn<JournalSource["markIncidentRead"]>(
    options.markIncidentRead ??
      (async (id, throughEventId) => {
        if (throughEventId >= (eventsOf(id).at(-1)?.id ?? 0)) unread.delete(id);
        return { readThroughEventId: throughEventId, unread: unread.has(id) };
      }),
  );
  const incident = vi.fn<JournalSource["incident"]>(
    async (id, { afterEventId = 0 }) => {
      const detail = journalDetail(id, eventsOf(id));
      return {
        ...detail,
        events: detail.events.filter(({ id }) => id > afterEventId),
      };
    },
  );
  const journal = new JournalStore(
    {
      incidents,
      coverageGaps,
      unreadIncidents,
      incident,
      markIncidentRead: mark,
    },
    options.collectorNow ?? (() => JOURNAL_NOW),
  );
  const state = {
    now: JOURNAL_NOW,
    nodes: [
      {
        name: "gateway",
        status: "ok" as const,
        probes: [],
        metrics: [],
        reasons: [],
        reachability: null,
      },
    ],
  };
  const source = { apiUrl: "http://127.0.0.1:31556", state: async () => state };
  const store = new WatchStore({
    source,
    initial: state,
    intervalMs: 1000,
    now: () => JOURNAL_NOW * 1000,
  });
  const quit = vi.fn();
  const scroll = new Scroll();
  const screen = (rows: number) => (
    <Watch
      store={store}
      journal={journal}
      apiUrl={source.apiUrl}
      colour={false}
      notifyOn={undefined}
      scroll={scroll}
      columns={100}
      rows={rows}
      afterFrame={options.afterFrame}
      onQuit={quit}
    />
  );
  const terminal = render(screen(options.rows ?? 24));
  cleanups.push(() => {
    store.stop();
    void journal.stop();
  });
  return {
    ...terminal,
    journal,
    incidents,
    incident,
    coverageGaps,
    unreadIncidents,
    mark,
    quit,
    screen,
  };
}

async function until(condition: () => boolean): Promise<void> {
  const end = Date.now() + 2000;
  while (!condition()) {
    if (Date.now() > end)
      throw new Error("journal screen never reached the expected state");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("watch Journal tab", () => {
  it("scrolls and refreshes a Nodes incident after leaving the gap list with Tab", async () => {
    const terminal = watching({
      events: [journalEvent(1), journalEvent(3), journalEvent(5)],
      coverageGaps: async (query) => journalGapPage(query, [journalGap(7)], 7),
    });
    const shows = (text: string) =>
      terminal.lastFrame()?.includes(text) ?? false;
    terminal.stdin.write("\t");
    await until(() => shows("Coverage gaps · g browse · 2027-01-15"));
    terminal.stdin.write("g");
    await until(() => shows("Coverage gaps · Period: 24h"));
    terminal.stdin.write("\t");
    await until(() => shows("1 unread incident · i to open"));
    terminal.stdin.write("i");
    await until(() => shows("Unread 1 of 1 · #42"));
    terminal.stdin.write("\u001b[B");
    await until(() => terminal.journal.read().detail?.offset === 1);
    terminal.stdin.write("r");
    await until(() => terminal.incident.mock.calls.length === 2);
    expect(terminal.incident).toHaveBeenLastCalledWith(42, { afterEventId: 5 });
    expect(terminal.coverageGaps).toHaveBeenCalledTimes(1);
  });

  it("does not preview a gap from an old window after leaving a paged gap list", async () => {
    const rolled = Promise.withResolvers<CoverageGapListResponse>();
    const bumped = JOURNAL_NOW + 2 * 86_400;
    let now = JOURNAL_NOW;
    const terminal = watching({
      collectorNow: () => now,
      coverageGaps: async (query) => {
        if (query.beforeId !== undefined)
          return journalGapPage(query, [
            journalGap(11, JOURNAL_NOW * 1000 - 60_000, "restart"),
          ]);
        if (query.to === bumped + 1) return rolled.promise;
        return journalGapPage(query, [journalGap(20)], 20);
      },
    });
    const shows = (text: string) =>
      terminal.lastFrame()?.includes(text) ?? false;
    terminal.stdin.write("\t");
    await until(() => shows("Coverage gaps · g browse · 2027-01-15"));
    terminal.stdin.write("g");
    await until(() => shows("Between collector ticks"));
    terminal.stdin.write("j");
    await until(() => shows("Inferred at startup"));
    terminal.stdin.write("\u001b");
    await until(() => shows("Coverage gaps · g browse · 2027-01-15"));

    now = bumped;
    terminal.journal.onPoll(bumped);
    await until(() => shows("Coverage gaps · g browse · loading…"));
    expect(terminal.lastFrame()).not.toContain("2027-01-15");
    const window = { from: bumped + 1 - 86_400, to: bumped + 1 };
    expect(terminal.coverageGaps).toHaveBeenLastCalledWith({
      ...window,
      beforeId: undefined,
    });
    rolled.resolve(journalGapPage(window));
    await until(() =>
      shows("Coverage gaps · g browse · none recorded in this period"),
    );
    expect(terminal.mark).not.toHaveBeenCalled();
  });

  it("renders each slow gap preview even when another poll arrives before the reply", async () => {
    let now = JOURNAL_NOW;
    const replies = Array.from({ length: 5 }, () =>
      Promise.withResolvers<CoverageGapListResponse>(),
    );
    let nextReply = 0;
    const terminal = watching({
      collectorNow: () => now,
      coverageGaps: async () => {
        const reply = replies[nextReply++];
        if (!reply) throw new Error("unexpected preview request");
        return reply.promise;
      },
    });
    terminal.stdin.write("\t");

    for (const [index, reply] of replies.entries()) {
      await until(() => terminal.coverageGaps.mock.calls.length === index + 1);
      const from = now + 1 - 86_400;
      const to = now + 1;
      const query = { from, to, beforeId: undefined };
      expect(terminal.coverageGaps).toHaveBeenLastCalledWith(query);

      terminal.journal.onPoll(++now);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(terminal.coverageGaps).toHaveBeenCalledTimes(index + 1);
      expect(terminal.journal.read().list).toMatchObject({ from, to });

      const gap = journalGap(index + 1, (to - 1) * 1000);
      reply.resolve(journalGapPage(query, [gap]));
      const end = new Date(gap.toMs)
        .toISOString()
        .replace("T", " ")
        .replace(".000Z", "Z");
      await until(() => terminal.lastFrame()?.includes(`→ ${end}`) ?? false);
      expect(terminal.lastFrame()).not.toContain(
        "Coverage gaps · g browse · loading",
      );
      if (index + 1 < replies.length) terminal.journal.onPoll(++now);
    }
  });

  it("shows collector gaps separately, pages them read-only, and returns to the incident row", async () => {
    const terminal = watching({
      ids: [42, 40],
      coverageGaps: async (query) =>
        query.beforeId === undefined
          ? journalGapPage(query, [journalGap(20)], 20)
          : journalGapPage(query, [
              journalGap(11, JOURNAL_NOW * 1000 - 70_000, "restart"),
            ]),
    });
    const shows = (text: string) =>
      terminal.lastFrame()?.includes(text) ?? false;
    expect(terminal.coverageGaps).not.toHaveBeenCalled();
    terminal.stdin.write("\t");
    await until(() => shows("Coverage gaps · g browse · 2027-01-15"));
    terminal.stdin.write("n");
    await until(() => shows("Node filter:"));
    terminal.stdin.write("retired");
    terminal.stdin.write("\r");
    await until(() => shows("Node: retired"));
    expect(terminal.coverageGaps).toHaveBeenCalledTimes(1);
    terminal.stdin.write("j");
    await until(() => shows("> * #40"));

    terminal.stdin.write("g");
    await until(() => shows("Between collector ticks"));
    expect(terminal.lastFrame()).toContain(
      "Collector-wide observation gaps, not node outages.",
    );
    expect(terminal.lastFrame()).not.toContain("#40");
    terminal.stdin.write("\r");
    terminal.stdin.write("j");
    await until(() => shows("Inferred at startup"));
    expect(terminal.coverageGaps).toHaveBeenLastCalledWith({
      from: JOURNAL_NOW + 1 - 86_400,
      to: JOURNAL_NOW + 1,
      beforeId: 20,
    });
    terminal.stdin.write("\u001b");
    await until(() => shows("> * #40"));
    expect(terminal.lastFrame()).toContain("Node: retired");
    expect(terminal.mark).not.toHaveBeenCalled();
  });

  it("does not show missing coverage support as an empty gap list or break incidents", async () => {
    const terminal = watching({
      coverageGaps: vi
        .fn<JournalSource["coverageGaps"]>()
        .mockRejectedValueOnce(
          new Error("the collector answered 404: not found"),
        )
        .mockImplementation(async (query) => journalGapPage(query)),
    });
    const shows = (text: string) =>
      terminal.lastFrame()?.includes(text) ?? false;
    terminal.stdin.write("\t");
    await until(() => shows("Coverage gaps · g browse · unavailable"));
    expect(terminal.lastFrame()).toContain("> * #42");
    terminal.stdin.write("g");
    await until(() => shows("the collector answered 404"));
    expect(terminal.lastFrame()).not.toContain("No collector gaps recorded");
    terminal.stdin.write("r");
    await until(() => shows("No collector gaps recorded in this period."));
    terminal.stdin.write("\u001b");
    await until(() => shows("> * #42"));
    expect(terminal.mark).not.toHaveBeenCalled();
  });

  it("switches tabs, filters recorded names, and never reads incidents from the list", async () => {
    const terminal = watching();
    expect(terminal.lastFrame()).toContain("[Nodes]");
    expect(terminal.incidents).not.toHaveBeenCalled();
    terminal.stdin.write("\t");
    await until(() => terminal.lastFrame()?.includes("> * #42") ?? false);
    expect(terminal.lastFrame()).toContain("[Journal]");
    expect(terminal.mark).not.toHaveBeenCalled();
    terminal.stdin.write("p");
    await until(() => terminal.lastFrame()?.includes("Period: 7d") ?? false);
    terminal.stdin.write("n");
    await until(() => terminal.lastFrame()?.includes("Node filter:") ?? false);
    terminal.stdin.write("q");
    terminal.stdin.write("-old");
    terminal.stdin.write("\r");
    await until(() => terminal.lastFrame()?.includes("Node: q-old") ?? false);
    expect(terminal.quit).not.toHaveBeenCalled();
    expect(terminal.incidents).toHaveBeenLastCalledWith({
      node: "q-old",
      from: JOURNAL_NOW + 1 - 7 * 86_400,
      to: JOURNAL_NOW + 1,
    });
    terminal.stdin.write("\t");
    await until(() => terminal.lastFrame()?.includes("[Nodes]") ?? false);
  });

  it("marks only the complete events on screen, after the frame is flushed", async () => {
    const flushed = Promise.withResolvers<void>();
    const terminal = watching({ rows: 7, afterFrame: () => flushed.promise });
    terminal.stdin.write("\t");
    await until(() => terminal.lastFrame()?.includes("#42") ?? false);
    terminal.stdin.write("\r");
    await until(() => terminal.lastFrame()?.includes("96.2%") ?? false);
    expect(terminal.lastFrame()).not.toContain("96.3%");
    expect(terminal.lastFrame()).not.toContain("96.7%");
    expect(terminal.mark).not.toHaveBeenCalled();
    flushed.resolve();
    await until(() => terminal.mark.mock.calls.length === 1);
    expect(terminal.mark).toHaveBeenCalledExactlyOnceWith(42, 3);
    terminal.stdin.write("j");
    await until(() => terminal.mark.mock.calls.length === 2);
    expect(terminal.mark).toHaveBeenLastCalledWith(42, 4);
    expect(terminal.lastFrame()).toContain("unread");
    expect(terminal.lastFrame()?.split("\n").length).toBeLessThan(7);
  });

  it("does not acknowledge a frame abandoned before it was flushed", async () => {
    const flushed = Promise.withResolvers<void>();
    const afterFrame = vi.fn(() => flushed.promise);
    const terminal = watching({ afterFrame });
    terminal.stdin.write("\t");
    await until(() => terminal.lastFrame()?.includes("#42") ?? false);
    terminal.stdin.write("\r");
    await until(() => afterFrame.mock.calls.length === 1);
    terminal.stdin.write("\u001b");
    await until(
      () =>
        terminal.journal.read().detail === undefined &&
        !(terminal.lastFrame()?.includes("Esc close") ?? false),
    );
    flushed.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(terminal.mark).not.toHaveBeenCalled();
  });

  it("counts on startup and browses a stable unread queue from Nodes", async () => {
    const terminal = watching({ ids: [42, 40, 35] });
    const shows = (text: string) =>
      terminal.lastFrame()?.includes(text) ?? false;
    await until(() => shows("3 unread incidents · i to open"));
    expect(terminal.unreadIncidents).toHaveBeenCalledExactlyOnceWith(false);
    expect(terminal.incidents).not.toHaveBeenCalled();
    expect(terminal.mark).not.toHaveBeenCalled();
    terminal.stdin.write("i");
    await until(() => shows("Unread 1 of 3 · #42"));
    expect(terminal.lastFrame()).toContain("[Nodes]");
    expect(terminal.lastFrame()).toContain("Esc close");
    await until(() => terminal.mark.mock.calls.length === 1);
    expect(terminal.mark).toHaveBeenCalledExactlyOnceWith(42, 8);
    await until(() => shows("2 unread incidents · i to open"));
    terminal.stdin.write("\u001b[C");
    await until(() => shows("Unread 2 of 3 · #40"));
    await until(() => terminal.mark.mock.calls.length === 2);
    terminal.stdin.write("\u001b[D");
    await until(() => shows("Unread 1 of 3 · #42"));
    terminal.stdin.write("\u001b");
    await until(() => !shows("Esc close"));
    expect(terminal.lastFrame()).toContain("[Nodes]");
    expect(terminal.lastFrame()).toContain("1 unread incident · i to open");
    terminal.stdin.write("i");
    await until(() => shows("Unread 1 of 1 · #35"));
  });

  it("browses Journal in table order and returns to the last card's row", async () => {
    const terminal = watching({ ids: [42, 40, 35] });
    const shows = (text: string) =>
      terminal.lastFrame()?.includes(text) ?? false;
    terminal.stdin.write("\t");
    await until(() => shows("> * #42"));
    terminal.stdin.write("j");
    await until(() => shows("> * #40"));
    terminal.stdin.write("\r");
    await until(() => shows("#40 · gateway / disk · Open"));
    terminal.stdin.write("\u001b[D");
    await until(() => shows("#42 · gateway / disk · Open"));
    terminal.stdin.write("\u001b[C");
    await until(() => shows("#40 · gateway / disk · Open"));
    terminal.stdin.write("\u001b[C");
    await until(() => shows("#35 · gateway / disk · Open"));
    terminal.stdin.write("\u001b");
    await until(() => !shows("Esc close"));
    expect(terminal.lastFrame()).toContain("[Journal]");
    expect(terminal.lastFrame()).toMatch(/> [* ] #35/u);
  });

  it("shows a failed mark from another card and retries it from Nodes", async () => {
    const first = Promise.withResolvers<IncidentReadState>();
    const mark = vi
      .fn<JournalSource["markIncidentRead"]>()
      .mockImplementationOnce(() => first.promise)
      .mockImplementation(async (_id, throughEventId) => ({
        readThroughEventId: throughEventId,
        unread: false,
      }));
    const terminal = watching({ ids: [42, 40], markIncidentRead: mark });
    const shows = (text: string) =>
      terminal.lastFrame()?.includes(text) ?? false;
    await until(() => shows("2 unread incidents"));
    terminal.stdin.write("i");
    await until(() => mark.mock.calls.length === 1);
    terminal.stdin.write("\u001b[C");
    await until(() => shows("Unread 2 of 2 · #40"));
    first.reject(new Error("connection lost"));
    await until(() => shows("Could not mark #42 as read"));
    terminal.stdin.write("\u001b");
    await until(() => shows("r retry · Could not mark #42 as read"));
    terminal.stdin.write("r");
    await until(() => !shows("Could not mark #42 as read"));
    expect(mark.mock.calls.filter(([id]) => id === 42)).toEqual([
      [42, 8],
      [42, 8],
    ]);
  });

  it("does not read a clipped event, but can after resizing", async () => {
    const event: IncidentEvent = {
      id: 1,
      kind: "measurement_lost",
      observedAt: JOURNAL_NOW,
      assessment: {
        state: "not_measured",
        evidence: {
          kind: "measurement",
          reason: "timeout",
          detail: `${"pending result ".repeat(38)}\u001b[2J`,
        },
      },
    };
    const terminal = watching({ rows: 5, events: [event] });
    terminal.stdin.write("\t");
    await until(() => terminal.lastFrame()?.includes("#42") ?? false);
    terminal.stdin.write("\r");
    await until(() => terminal.lastFrame()?.includes("does not fit") ?? false);
    expect(terminal.mark).not.toHaveBeenCalled();
    terminal.rerender(terminal.screen(24));
    await until(() => terminal.mark.mock.calls.length === 1);
    expect(terminal.mark).toHaveBeenCalledExactlyOnceWith(42, 1);
    expect(terminal.lastFrame()).not.toContain("\u001b");
  });

  it("distinguishes an empty history from a collector that cannot answer", async () => {
    const terminal = watching({
      incidents: vi
        .fn<JournalSource["incidents"]>()
        .mockResolvedValueOnce({
          incidents: [],
          from: 1,
          to: 2,
          nextBeforeId: null,
        })
        .mockRejectedValue(new Error("the collector answered 404: not found")),
    });
    terminal.stdin.write("\t");
    await until(
      () =>
        terminal
          .lastFrame()
          ?.includes("No incidents recorded in this period.") ?? false,
    );
    expect(terminal.lastFrame()).not.toContain("all ok");
    terminal.stdin.write("r");
    await until(
      () =>
        terminal.lastFrame()?.includes("the collector answered 404") ?? false,
    );
    terminal.stdin.write("\t");
    await until(() => terminal.lastFrame()?.includes("[Nodes]") ?? false);
    expect(terminal.lastFrame()).toContain("gateway");
  });
});
