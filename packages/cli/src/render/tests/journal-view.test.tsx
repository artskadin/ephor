import type {
  IncidentEvent,
  JournalPage,
  JournalTimeline,
} from "@ephorate/core";
import { cleanup, render } from "ink-testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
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
    columns?: number;
    rows?: number;
    events?: IncidentEvent[];
    afterFrame?: () => Promise<void>;
    page?: JournalSource["journal"];
    chart?: NonNullable<JournalSource["journalTimeline"]>;
    incident?: JournalSource["incident"];
    markIncidentRead?: JournalSource["markIncidentRead"];
    unreadIncidents?: JournalSource["unreadIncidents"];
    ids?: number[];
    collectorNow?: () => number;
  } = {},
) {
  const events = options.events ?? [
    journalEvent(1),
    journalEvent(3),
    journalEvent(5),
  ];
  const ids = options.ids ?? [42];
  const eventsOf = (id: number) =>
    id === 42 ? events : [journalEvent(id + 100)];
  const pages = vi.fn<JournalSource["journal"]>(
    options.page ??
      (async (query) =>
        journalPage(
          "cursor" in query
            ? undefined
            : { from: query.from ?? 0, to: query.to ?? JOURNAL_NOW + 1 },
          "kind" in query && query.kind === "gap"
            ? []
            : ids.map((id) =>
                incidentEntry(journalCard(id, eventsOf(id).at(-1))),
              ),
        )),
  );
  const unread = new Set(ids);
  const unreadIncidents = vi.fn<JournalSource["unreadIncidents"]>(
    options.unreadIncidents ??
      (async (withQueue) =>
        withQueue
          ? { count: unread.size, ids: [...unread] }
          : { count: unread.size }),
  );
  const mark = vi.fn<JournalSource["markIncidentRead"]>(
    options.markIncidentRead ??
      (async (id, throughEventId) => {
        if (throughEventId >= (eventsOf(id).at(-1)?.id ?? 0)) unread.delete(id);
        return { readThroughEventId: throughEventId, unread: unread.has(id) };
      }),
  );
  const incident = vi.fn<JournalSource["incident"]>(
    options.incident ??
      (async (id, { afterEventId = 0 }) => {
        const detail = journalDetail(id, eventsOf(id));
        return {
          ...detail,
          events: detail.events.filter(({ id }) => id > afterEventId),
        };
      }),
  );
  const journal = new JournalStore(
    {
      journal: pages,
      unreadIncidents,
      incident,
      markIncidentRead: mark,
      ...(options.chart === undefined
        ? {}
        : { journalTimeline: options.chart }),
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
  const screen = (rows: number, columns: number) => (
    <Watch
      store={store}
      journal={journal}
      apiUrl={source.apiUrl}
      colour={false}
      notifyOn={undefined}
      scroll={scroll}
      columns={columns}
      rows={rows}
      afterFrame={options.afterFrame}
      onQuit={quit}
    />
  );
  const terminal = render(screen(options.rows ?? 24, options.columns ?? 100));
  cleanups.push(() => {
    store.stop();
    void journal.stop();
  });
  const shows = (text: string) => terminal.lastFrame()?.includes(text) ?? false;
  return {
    ...terminal,
    journal,
    pages,
    incident,
    unreadIncidents,
    mark,
    quit,
    screen,
    shows,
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
  it("fits all 60 plain cells at 80 columns, but hides the chart at 79 or in a short window", async () => {
    const chart = vi.fn<NonNullable<JournalSource["journalTimeline"]>>(
      async (query) =>
        journalTimelineOf(query, [
          {
            incident: "critical",
            observations: "partial",
            collectorGap: true,
            expectedSlots: 2,
            measuredSlots: 1,
            fullSlots: 1,
          },
          {
            incident: "warn",
            observations: "full",
            expectedSlots: 1,
            measuredSlots: 1,
            fullSlots: 1,
          },
          { observations: "not_monitored" },
        ]),
    );
    const terminal = watching({ columns: 79, chart });
    terminal.stdin.write("\t");
    await until(() => terminal.shows("gateway"));
    terminal.stdin.write("p");
    await until(() => terminal.shows("Period: 7d"));
    terminal.stdin.write("p");
    await until(() => terminal.shows("Period: 30d"));
    expect(terminal.lastFrame()).not.toContain("Observations");
    terminal.rerender(terminal.screen(12, 80));
    expect(chart).not.toHaveBeenCalled();
    expect(terminal.lastFrame()).toContain("gateway");

    terminal.rerender(terminal.screen(24, 80));
    await until(() => terminal.shows("mixed with gap"));
    const lines = terminal.lastFrame()?.split("\n") ?? [];
    const problems = lines.find((line) => line.startsWith("Problems"));
    const observations = lines.find((line) => line.startsWith("Observations"));
    const timelineHeading = lines.findIndex((line) =>
      line.startsWith("Timeline"),
    );
    const range = lines[timelineHeading];
    expect(lines[timelineHeading + 1]?.slice(11, 16)).toBe("12-16");
    const labels = lines[timelineHeading + 1]?.slice(13);
    const ruler = lines[timelineHeading + 2]?.slice(13);
    expect(problems?.slice(13)).toBe(`!▲${"─".repeat(58)}`);
    expect(observations?.slice(13)).toBe(`▓━·${"?".repeat(57)}`);
    expect(lines).toContain(
      "─ no measured problem ▲ warning ! critical · Measurement errors excluded",
    );
    expect(range).toMatch(
      /2026-12-\d\d.*2027-01-15 08:00:01 UTC · 12h per symbol/,
    );
    expect(labels?.slice(8, 13)).toBe("12-21");
    expect(labels?.slice(58)).toBe("01-15");
    expect(ruler?.[1]).toBe("─");
    expect(ruler?.[2]).toBe("┬");
    expect(ruler?.[10]).toBe("┳");
    expect(ruler?.[60]).toBe("┤");
    const tableHeading = lines.findIndex((line) =>
      line.includes("LAST OBSERVATION"),
    );
    expect(lines[tableHeading - 1]?.trim()).toBe("");
    expect(lines).toContainEqual(expect.stringContaining("LAST OBSERVATION"));
    expect(terminal.mark).not.toHaveBeenCalled();
    terminal.rerender(terminal.screen(24, 79));
    await until(() => !terminal.shows("Observations"));
    expect(terminal.lastFrame()).toContain("gateway");
    expect(chart).toHaveBeenCalledTimes(1);
  });

  it("aligns UTC ticks with their cells and labels the date change on the daily ruler", async () => {
    const terminal = watching({
      columns: 80,
      chart: async (query) =>
        journalTimelineOf(query, [{ incident: "critical" }]),
    });
    terminal.stdin.write("\t");
    await until(() => terminal.shows("UTC · 30m per symbol"));
    const lines = terminal.lastFrame()?.split("\n") ?? [];
    expect(lines).toContain("Node: all · Period: 24h");
    const start = lines.findIndex((line) => line.startsWith("Timeline"));
    const axis = lines[start + 1];
    const labels = axis?.slice(13);
    const ruler = lines[start + 2]?.slice(13);
    expect(axis?.slice(11, 16)).toBe("08:00");
    expect(labels?.[0]).toBe(":");
    expect(labels?.slice(10, 15)).toBe("14:00");
    expect(labels?.slice(22, 39)).toBe("20:00 01-15·02:00");
    expect(labels?.[36]).toBe(":");
    expect(ruler?.[0]).toBe("├");
    expect(lines[start + 2]).toMatch(/^1h ticks/);
    expect(ruler?.[1]).toBe("─");
    expect(ruler?.[2]).toBe("┬");
    expect(ruler?.[12]).toBe("┳");
    expect(ruler?.[36]).toBe("┳");
    expect(ruler?.[48]).toBe("┤");
    expect(lines[start + 3]?.[13]).toBe("!");

    terminal.stdin.write("p");
    await until(() => terminal.shows("UTC · 3h per symbol"));
    const weekly = terminal.lastFrame()?.split("\n") ?? [];
    const weekStart = weekly.findIndex((line) => line.startsWith("Timeline"));
    const weekLabels = weekly[weekStart + 1]?.slice(13);
    const weekRuler = weekly[weekStart + 2]?.slice(13);
    expect(weekLabels?.slice(6, 11)).toBe("01-09");
    expect(weekly[weekStart + 2]).toMatch(/^6h ticks/);
    expect(weekRuler?.[1]).toBe("─");
    expect(weekRuler?.[2]).toBe("┬");
    expect(weekRuler?.[4]).toBe("┬");
    expect(weekRuler?.[8]).toBe("┳");
  });

  it("opens scrollable timeline help from the legend without changing the table selection or reading events", async () => {
    const terminal = watching({
      columns: 80,
      ids: [42, 40],
      chart: async (query) => journalTimelineOf(query),
    });
    terminal.stdin.write("\t");
    await until(() =>
      /not monitored +\[h\] help/.test(terminal.lastFrame() ?? ""),
    );
    expect(terminal.lastFrame()).toContain("2 unread");
    terminal.stdin.write("j");
    await until(() => terminal.journal.read().selectedKey === "incident:40");
    terminal.stdin.write("h");
    await until(() => terminal.shows("How to read the timeline"));
    const helpRows = () =>
      (terminal.lastFrame() ?? "").split("\n").flatMap((line) => {
        const content = line.split("│")[1];
        return content === undefined ? [] : [content.trimEnd()];
      });
    const help = helpRows();
    expect(help.slice(0, 10)).toEqual([
      "How to read the timeline",
      "",
      "Read one column at a time. Both rows describe the same UTC interval.",
      "",
      "  Problems     !    A critical problem was measured.",
      "  Observations ━    All expected checks returned complete results.",
      "",
      "  Problems     ─    No warning or critical result was recorded.",
      "  Observations ░    No results were confirmed. Health is unknown.",
      "",
    ]);
    const controls = help.findIndex((line) => line.startsWith("[Esc] close"));
    expect(help[controls - 1]).toBe("");
    terminal.stdin.write("\t");
    expect(terminal.journal.read().active).toBe(true);

    terminal.stdin.write("\u001b[6~");
    await until(() => terminal.shows("Time scale"));
    terminal.stdin.write("\u001b[5~");
    await until(() => terminal.shows("Read one column at a time."));

    terminal.rerender(terminal.screen(60, 80));
    await until(() => terminal.shows("Between ticks"));
    const expanded = helpRows();
    for (const prefix of [
      "─  No measured problem",
      "▲  Warning",
      "!  Critical",
      "━  Full",
      "▒  Partial",
      "░  Gap",
      "▓  Mixed with gap",
      "?  Unknown",
      "·  Not monitored",
    ]) {
      const paragraph = expanded.findIndex((line) =>
        line.trimStart().startsWith(prefix),
      );
      expect(paragraph).toBeGreaterThan(0);
      expect(expanded[paragraph - 1]).not.toBe("");
    }
    const full = expanded.findIndex((line) => line.startsWith("  ━  Full"));
    const explanation = expanded[full]?.indexOf("All expected checks");
    expect(expanded[full + 1]?.search(/\S/)).toBe(explanation);

    terminal.rerender(terminal.screen(14, 42));
    await until(
      () =>
        terminal.shows("How to read the timeline") &&
        terminal.shows("[Esc] close"),
    );
    terminal.stdin.write("G");
    await until(() => terminal.shows("intervals red."));
    const firstHelpLine = () => helpRows()[2]?.trim();
    for (
      let attempt = 0;
      attempt < 40 && firstHelpLine() !== "is incomplete.";
      attempt++
    ) {
      const frame = terminal.lastFrame();
      terminal.stdin.write("k");
      await until(() => terminal.lastFrame() !== frame);
    }
    expect(firstHelpLine()).toBe("is incomplete.");
    const frame = terminal.lastFrame();
    const offset = terminal.journal.read().timelineHelp;
    terminal.rerender(terminal.screen(14, 43));
    await until(() => terminal.lastFrame() !== frame);
    expect(firstHelpLine()).toBe("is incomplete.");
    expect(terminal.journal.read().timelineHelp).toBe(offset);
    expect(terminal.lastFrame()).toContain("[Esc] close");
    terminal.stdin.write("\u001b");
    await until(() => terminal.journal.read().timelineHelp === undefined);
    expect(terminal.journal.read().selectedKey).toBe("incident:40");
    expect(terminal.journal.read().unreadCount).toBe(2);
    expect(terminal.incident).not.toHaveBeenCalled();
    expect(terminal.mark).not.toHaveBeenCalled();
  });

  it("only offers timeline help after the pending period has replaced the displayed list", async () => {
    const pending = Promise.withResolvers<JournalTimeline>();
    const chart = vi
      .fn<NonNullable<JournalSource["journalTimeline"]>>()
      .mockImplementationOnce(async (query) => journalTimelineOf(query))
      .mockReturnValueOnce(pending.promise);
    const terminal = watching({ columns: 80, ids: [42, 40], chart });
    terminal.stdin.write("\t");
    await until(() => terminal.shows("[h] help"));
    terminal.stdin.write("j");
    await until(() => terminal.journal.read().selectedKey === "incident:40");
    terminal.stdin.write("p");
    await until(
      () =>
        terminal.shows("Period: 24h · updating") &&
        chart.mock.calls.length === 2,
    );
    expect(terminal.lastFrame()).not.toContain("[h] help");
    terminal.journal.openTimelineHelp();
    expect(terminal.journal.read().timelineHelp).toBeUndefined();
    terminal.stdin.write("h");
    expect(terminal.journal.read().timelineHelp).toBeUndefined();
    expect(terminal.journal.read().selectedKey).toBe("incident:40");

    const query = chart.mock.lastCall?.[0];
    if (query === undefined) throw new Error("expected weekly timeline");
    pending.resolve(journalTimelineOf(query));
    await until(
      () => terminal.shows("Period: 7d") && terminal.shows("[h] help"),
    );
    terminal.stdin.write("j");
    await until(() => terminal.journal.read().selectedKey === "incident:40");
    terminal.stdin.write("h");
    await until(() => terminal.shows("How to read the timeline"));
    terminal.stdin.write("\u001b");
    await until(
      () =>
        terminal.shows("[h] help") &&
        !terminal.shows("How to read the timeline"),
    );
    expect(terminal.journal.read().selectedKey).toBe("incident:40");
    expect(terminal.mark).not.toHaveBeenCalled();
  });

  it("lets a list row open while the timeline is slow and still works after a timeline error", async () => {
    const response = Promise.withResolvers<JournalTimeline>();
    const terminal = watching({ chart: () => response.promise });
    terminal.stdin.write("\t");
    await until(
      () => terminal.shows("Loading timeline…") && terminal.shows("gateway"),
    );
    expect(terminal.mark).not.toHaveBeenCalled();
    terminal.stdin.write("\r");
    await until(() => terminal.shows("#42 · gateway"));
    response.reject(new Error("collector answered 404"));
    terminal.stdin.write("\u001b");
    await until(() =>
      terminal.shows("Timeline unavailable: collector answered 404"),
    );
    expect(terminal.lastFrame()).toContain("UTC · Node: all");
    expect(terminal.lastFrame()).toContain("LAST OBSERVATION");
    expect(terminal.lastFrame()).toContain("[Enter] open");
    expect(terminal.lastFrame()).not.toContain("Collector unreachable");
  });

  it("unblocks a pending table on height-only resize when the timeline no longer fits", async () => {
    const pending = Promise.withResolvers<JournalTimeline>();
    const chart = vi
      .fn<NonNullable<JournalSource["journalTimeline"]>>()
      .mockImplementationOnce(async (query) => journalTimelineOf(query))
      .mockReturnValueOnce(pending.promise);
    const terminal = watching({ columns: 80, rows: 24, chart });
    terminal.stdin.write("\t");
    await until(() => terminal.shows("Observations"));
    terminal.stdin.write("p");
    await until(
      () =>
        terminal.shows("Period: 24h") &&
        terminal.shows("updating") &&
        chart.mock.calls.length === 2,
    );

    terminal.rerender(terminal.screen(14, 80));
    await until(() => terminal.shows("Period: 7d"));
    expect(terminal.lastFrame()).not.toContain("Observations");
    terminal.stdin.write("\r");
    await until(() => terminal.shows("#42 · gateway"));
    const query = chart.mock.lastCall?.[0];
    if (query === undefined) throw new Error("expected weekly timeline");
    pending.resolve(journalTimelineOf(query));
    expect(terminal.journal.read().list?.timeline).toBeUndefined();
  });

  it("labels the table times as UTC when neither the timeline nor the tab clock fits", async () => {
    const terminal = watching({
      columns: 40,
      rows: 14,
      ids: [42, 40],
      chart: async (query) => journalTimelineOf(query),
    });
    terminal.stdin.write("\t");
    await until(() => terminal.shows("gateway") && terminal.shows("2 unread"));
    terminal.stdin.write("p");
    await until(
      () => terminal.shows("Period: 7d") && terminal.shows("gateway"),
    );
    const lines = terminal.lastFrame()?.split("\n") ?? [];
    expect(lines[0]).not.toContain("UTC");
    expect(lines).not.toContainEqual(expect.stringMatching(/^Timeline/));
    expect(lines).toContain("UTC · Node: all · Period: 7d");
    expect(lines).toContainEqual(
      expect.stringMatching(/\d\d-\d\d \d\d:\d\d gateway/),
    );
  });

  it("shows two episodes and a gap once each without duplicating recovery text", async () => {
    const recovered: IncidentEvent = {
      id: 8,
      kind: "recovered",
      observedAt: JOURNAL_NOW,
      assessment: {
        state: "healthy",
        evidence: { kind: "threshold", value: 44 },
      },
    };
    const terminal = watching({
      events: [recovered],
      page: async () =>
        journalPage({}, [
          incidentEntry({
            ...journalCard(42, recovered),
            state: "recovered",
            endedAt: JOURNAL_NOW,
            endReason: "recovery_observed",
          }),
          gapEntry(journalGap(42, JOURNAL_NOW * 1000 - 1)),
          incidentEntry(
            journalCard(40, {
              ...journalEvent(11),
              observedAt: JOURNAL_NOW - 10,
            }),
          ),
        ]),
    });
    terminal.stdin.write("\t");
    await until(() => terminal.shows("LAST OBSERVATION"));
    expect(terminal.lastFrame()).toMatch(
      /UPDATED +SCOPE +CHECK +STATE +LAST OBSERVATION/,
    );
    expect(terminal.lastFrame()).toMatch(/gateway +disk +Recovered +44%/);
    expect(terminal.lastFrame()).toMatch(/gateway +disk +Open +96%/);
    expect(terminal.lastFrame()).toMatch(
      /Collector +observations +Gap ended +15s/,
    );
    expect(terminal.lastFrame()).not.toContain("Recovered: 44%");
    expect(terminal.lastFrame()).not.toContain("#42");
    expect(terminal.mark).not.toHaveBeenCalled();
    terminal.stdin.write("\r");
    await until(() => terminal.shows("Recovered: 44%"));
  });

  it("opens gap details before returning to the same mixed row on Escape", async () => {
    const gap = gapEntry(journalGap(42, JOURNAL_NOW * 1000, "restart"));
    const terminal = watching({
      page: async (query) =>
        journalPage(
          {},
          "kind" in query ? [gap] : [gap, incidentEntry(journalCard(42))],
        ),
    });
    terminal.stdin.write("\t");
    await until(() => terminal.shows("Gap ended"));
    await until(() => terminal.shows("1 unread"));
    terminal.stdin.write("g");
    await until(
      () => terminal.shows("Gaps only") && terminal.shows("Gap ended"),
    );
    terminal.stdin.write("\r");
    await until(() => terminal.shows("Inferred at startup"));
    expect(terminal.lastFrame()).toContain(
      "2027-01-15 07:59:44.875Z → 2027-01-15 08:00:00Z",
    );
    expect(terminal.lastFrame()).toContain("Gap #42");
    expect(terminal.lastFrame()).toContain("1 unread");
    expect(terminal.mark).not.toHaveBeenCalled();
    expect(terminal.incident).not.toHaveBeenCalled();
    terminal.stdin.write("\u001b");
    await until(() => !terminal.shows("Gap #42"));
    terminal.stdin.write("\u001b");
    await until(() => !terminal.shows("Gaps only"));
    expect(terminal.journal.read().selectedKey).toBe("gap:42");
  });

  it("moves from a collector gap to Data back and back without closing the cards", async () => {
    const gap = gapEntry(journalGap(42, Date.UTC(2027, 0, 15, 13, 4)));
    const event: IncidentEvent = {
      id: 7,
      observedAt: Date.UTC(2027, 0, 15, 12, 7) / 1000,
      kind: "recovered",
      assessment: {
        state: "healthy",
        evidence: { kind: "measurement", reason: "results_returned" },
      },
    };
    const card = {
      ...journalCard(42, event),
      state: "recovered" as const,
      endedAt: event.observedAt,
      endReason: "recovery_observed" as const,
      subject: {
        kind: "measurement" as const,
        nodeName: "gateway",
        check: { kind: "probe" as const, probe: "system" },
      },
    };
    const now = Date.UTC(2027, 0, 15, 14) / 1000;
    const terminal = watching({
      ids: [42],
      events: [event],
      collectorNow: () => now,
      page: async () =>
        journalPage({ from: now - 86_399, to: now + 1 }, [
          gap,
          incidentEntry(card),
        ]),
      incident: async () => ({ ...journalDetail(42, [event]), incident: card }),
    });
    terminal.stdin.write("\t");
    await until(
      () => terminal.shows("Gap ended") && terminal.shows("Data back"),
    );
    expect(terminal.lastFrame()).toMatch(
      /13:04 Collector +observations +Gap ended/,
    );
    expect(terminal.lastFrame()).toMatch(/12:07 gateway +system.*Data back/);
    terminal.stdin.write("\r");
    await until(() => terminal.shows("Gap #42 · Collector / observations"));
    expect(terminal.mark).not.toHaveBeenCalled();
    expect(terminal.lastFrame()).toContain("1 unread");

    terminal.stdin.write("\u001b[C");
    await until(() => terminal.shows("Data back: results returned"));
    await until(() => terminal.journal.read().unreadCount === 0);
    expect(terminal.mark).toHaveBeenCalledExactlyOnceWith(42, event.id);
    terminal.stdin.write("\u001b[D");
    await until(() => terminal.shows("Gap #42 · Collector / observations"));
    expect(terminal.journal.read().unreadCount).toBe(0);
    expect(terminal.mark).toHaveBeenCalledTimes(1);
    terminal.stdin.write("\u001b");
    await until(() => !terminal.shows("Gap #42"));
    expect(terminal.journal.read().selectedKey).toBe("gap:42");

    terminal.stdin.write("\r");
    await until(() => terminal.shows("Gap #42"));
    terminal.stdin.write("\u001b[C");
    await until(() => terminal.shows("Data back: results returned"));
    terminal.stdin.write("\u001b");
    await until(() => !terminal.shows("Data back: results returned"));
    expect(terminal.journal.read().selectedKey).toBe("incident:42");
  });

  it("preserves date, subject and critical fact in a narrow table", async () => {
    const terminal = watching({ columns: 40 });
    terminal.stdin.write("\t");
    await until(() => terminal.shows("gateway/disk"));
    expect(terminal.lastFrame()).toMatch(/01-15 +08:00 +gateway\/disk +96%/);
    expect(terminal.lastFrame()).toContain("Node: all · Period: 24h");
    expect(terminal.lastFrame()).toContain("[Enter] open");
    expect(terminal.mark).not.toHaveBeenCalled();
  });

  it("keeps resumed measurement, gap duration and the full destination at 40 columns across New Year", async () => {
    const now = Date.UTC(2027, 0, 1, 1) / 1000;
    const subject = {
      kind: "network" as const,
      nodeName: "prague-02",
      endpoint: {
        name: "vpn",
        transport: "https" as const,
        destination: "https://vpn-prague.example.com/proxy/observations",
      },
      targets: ["ru"],
    };
    const assessment = {
      state: "breached" as const,
      severity: "critical" as const,
      evidence: {
        kind: "network" as const,
        verdict: "blocked" as const,
        countries: [],
      },
    };
    const resumed: IncidentEvent = {
      id: 44,
      kind: "measurement_resumed",
      observedAt: now - 60,
      assessment,
    };
    const blocked: IncidentEvent = {
      id: 43,
      kind: "changed",
      observedAt: now - 120,
      assessment,
    };
    const gap = {
      ...journalGap(40, (now - 180) * 1000),
      fromMs: (now - 1080) * 1000,
    };
    const terminal = watching({
      columns: 40,
      collectorNow: () => now,
      events: [resumed],
      incident: async (id) => {
        const detail = journalDetail(id, [resumed]);
        return { ...detail, incident: { ...detail.incident, subject } };
      },
      page: async () =>
        journalPage({ from: now - 86399, to: now + 1 }, [
          incidentEntry({
            ...journalCard(42, resumed),
            subject,
            firstObservedAt: now - 600,
          }),
          incidentEntry({
            ...journalCard(41, blocked),
            subject,
            firstObservedAt: now - 600,
          }),
          gapEntry(gap),
        ]),
    });
    terminal.stdin.write("\t");
    await until(() => terminal.shows("R:blocked"));
    expect(terminal.lastFrame()).toContain("2027-01-01");
    expect(terminal.lastFrame()).toMatch(/prague-02 +R:blocked/);
    expect(terminal.lastFrame()).toMatch(/prague-02 +blocked/);
    expect(terminal.lastFrame()).toMatch(/Collector +Gap 15m/);
    expect(terminal.lastFrame()).toContain("R=resumed");
    terminal.stdin.write("\r");
    await until(() => terminal.shows("observations"));
    const text = terminal
      .lastFrame()
      ?.split("\n")
      .map((line) => line.replaceAll("│", "").trim())
      .join("");
    expect(text).toContain(subject.endpoint.destination);
  });

  it("distinguishes entry recovery from resumed measurements in rows and cards", async () => {
    const now = Date.UTC(2027, 0, 1, 1) / 1000;
    const endpoint = {
      name: "vpn-entry",
      transport: "https" as const,
      destination: "https://vpn-prague.example.com/proxy/observations",
    };
    const recovered: IncidentEvent = {
      id: 44,
      kind: "recovered",
      observedAt: now - 60,
      assessment: {
        state: "healthy",
        evidence: { kind: "network", verdict: "ok", countries: [] },
      },
    };
    const measured: IncidentEvent = {
      ...recovered,
      id: 43,
      assessment: {
        state: "healthy",
        evidence: { kind: "measurement", reason: "results_returned" },
      },
    };
    const end = {
      state: "recovered" as const,
      endedAt: now - 60,
      endReason: "recovery_observed" as const,
    };
    const measurement = {
      ...journalCard(41, measured),
      ...end,
      subject: {
        kind: "measurement" as const,
        nodeName: "prague-02",
        check: { kind: "endpoint" as const, endpoint, targets: ["ru"] },
      },
    };
    const failed: IncidentEvent = {
      id: 39,
      observedAt: now - 120,
      kind: "opened",
      assessment: {
        state: "breached",
        severity: "warn",
        evidence: {
          kind: "measurement",
          reason: "endpoint_attempt_failed",
          countries: [
            {
              country: "ru",
              role: "target",
              selected: 5,
              reported: 0,
              passed: 0,
              invalid: 5,
            },
            {
              country: "de",
              role: "control",
              selected: 3,
              reported: 0,
              passed: 0,
            },
          ],
        },
      },
    };
    const missing: IncidentEvent = {
      id: 45,
      kind: "opened",
      observedAt: now - 30,
      assessment: {
        state: "breached",
        severity: "warn",
        evidence: {
          kind: "measurement",
          reason: "endpoint_attempt_failed",
          detail: "invalid provider result",
        },
      },
    };
    const terminal = watching({
      columns: 40,
      collectorNow: () => now,
      chart: async (query) =>
        journalTimelineOf(query, [
          {
            observations: "partial",
            expectedSlots: 2,
            measuredSlots: 1,
            fullSlots: 1,
          },
        ]),
      incident: async () => ({
        ...journalDetail(measurement.id, [failed, measured]),
        incident: measurement,
      }),
      page: async () =>
        journalPage({ from: now - 86_399, to: now + 1 }, [
          incidentEntry({
            ...journalCard(43, missing),
            subject: measurement.subject,
          }),
          incidentEntry({
            ...journalCard(42, recovered),
            ...end,
            subject: {
              kind: "network",
              nodeName: "prague-02",
              endpoint,
              targets: ["ru"],
            },
          }),
          incidentEntry(measurement),
        ]),
    });
    terminal.stdin.write("\t");
    await until(() => terminal.shows("Data back"));
    expect(terminal.lastFrame()).toMatch(/prague-02 +Entry ok/);
    expect(terminal.lastFrame()).toMatch(/prague-02 +Data back/);
    expect(terminal.lastFrame()).toMatch(/prague-02 +No data/);
    expect(terminal.mark).not.toHaveBeenCalled();

    terminal.rerender(terminal.screen(24, 60));
    await until(() => terminal.shows("No data: invalid"));
    terminal.rerender(terminal.screen(24, 100));
    await until(() => terminal.shows("Measurement errors excluded"));
    expect(terminal.lastFrame()).toMatch(/^Problems +─{48}$/m);
    expect(terminal.lastFrame()).toMatch(/^Observations ▒/m);
    expect(terminal.lastFrame()).toMatch(/vpn-entry +Recovered +ok/);
    expect(terminal.lastFrame()).toMatch(/vpn-entry… +Data back/);
    expect(terminal.lastFrame()).toMatch(/vpn-entry… +No data/);
    terminal.stdin.write("j");
    await until(() => terminal.journal.read().selectedKey === "incident:42");
    terminal.stdin.write("j");
    await until(() => terminal.journal.read().selectedKey === "incident:41");
    terminal.stdin.write("\r");
    await until(() => terminal.shows("vpn-entry measurement · Data back"));
    const card = (terminal.lastFrame() ?? "")
      .split("\n")
      .map((line) => line.split("│")[1] ?? "")
      .join(" ")
      .replace(/\s+/g, " ");
    expect(card).toContain("ru: no usable results (5 rejected of 5 selected)");
    expect(card).toMatch(/de \(control\): no results \(3 selected\)/);
    expect(card).toContain("Data back: results returned");
    expect(terminal.lastFrame()).not.toContain("Recovered: results returned");
  });

  it("scrolls through a long HTTPS address before the first event without hiding Escape", async () => {
    const address = `https://vpn-prague.example.com/${"abcdefghij/".repeat(25)}address-end`;
    const event: IncidentEvent = {
      id: 5,
      kind: "changed",
      observedAt: JOURNAL_NOW,
      assessment: {
        state: "breached",
        severity: "critical",
        evidence: { kind: "network", verdict: "blocked", countries: [] },
      },
    };
    const terminal = watching({
      columns: 40,
      rows: 12,
      events: [event],
      incident: async (id) => {
        const detail = journalDetail(id, [event]);
        return {
          ...detail,
          incident: {
            ...detail.incident,
            subject: {
              kind: "network",
              nodeName: "prague",
              endpoint: {
                name: "vpn",
                transport: "https",
                destination: address,
              },
              targets: ["ru"],
            },
          },
        };
      },
    });
    terminal.stdin.write("\t");
    await until(() => terminal.shows("gateway/disk"));
    terminal.stdin.write("\r");
    await until(() => terminal.shows("HTTPS https://vpn-prague"));
    expect(terminal.lastFrame()).toContain("[Esc] close");
    expect(terminal.lastFrame()).not.toContain("address-end");
    expect(terminal.mark).not.toHaveBeenCalled();

    for (let step = 0; step < 12 && !terminal.shows("address-end"); step++) {
      const previous = terminal.lastFrame();
      const offset = terminal.journal.read().detail?.addressOffset ?? 0;
      terminal.stdin.write("j");
      await until(
        () =>
          (terminal.journal.read().detail?.addressOffset ?? 0) > offset &&
          terminal.lastFrame() !== previous,
      );
      expect(terminal.lastFrame()).toContain("[Esc] close");
    }
    expect(terminal.lastFrame()).toContain("address-end");
    expect(terminal.mark).not.toHaveBeenCalled();
    terminal.stdin.write("j");
    await until(() => terminal.mark.mock.calls.length === 1);
    expect(terminal.mark).toHaveBeenCalledExactlyOnceWith(42, event.id);
    expect(terminal.lastFrame()).toContain("Changed: blocked");
    expect(terminal.lastFrame()).toContain("[Esc] close");
    terminal.stdin.write("k");
    await until(() => terminal.shows("address-end"));
    terminal.stdin.write("\u001b");
    await until(() => terminal.journal.read().detail === undefined);
  });

  it("does not skip unread address text when resizing the card", async () => {
    const tags = Array.from(
      { length: 170 },
      (_, index) => `tag${String(index).padStart(3, "0")}`,
    );
    const destination = `https://vpn-prague.example.com/${tags.join("/")}`;
    const terminal = watching({
      columns: 40,
      rows: 12,
      incident: async (id) => {
        const detail = journalDetail(id, [journalEvent(5)]);
        return {
          ...detail,
          incident: {
            ...detail.incident,
            subject: {
              kind: "network",
              nodeName: "prague",
              endpoint: { name: "vpn", transport: "https", destination },
              targets: ["ru"],
            },
          },
        };
      },
    });
    const observedTags = () =>
      [...(terminal.lastFrame() ?? "").matchAll(/tag\d{3}/g)].map(
        ([text]) => text,
      );
    terminal.stdin.write("\t");
    await until(() => terminal.shows("gateway/disk"));
    terminal.stdin.write("\r");
    await until(() => terminal.shows("HTTPS https://vpn-prague"));
    for (let page = 0; page < 3; page++) {
      const offset = terminal.journal.read().detail?.addressOffset ?? 0;
      const frame = terminal.lastFrame();
      terminal.stdin.write("\u001b[6~");
      await until(
        () =>
          (terminal.journal.read().detail?.addressOffset ?? 0) > offset &&
          terminal.lastFrame() !== frame,
      );
    }

    const previous = observedTags();
    expect(previous.length).toBeGreaterThan(0);
    terminal.rerender(terminal.screen(12, 80));
    await until(() => (terminal.lastFrame()?.split("\n")[0]?.length ?? 0) > 40);
    const widened = observedTags();
    expect(widened.some((tag) => previous.includes(tag))).toBe(true);
    expect(terminal.lastFrame()).toContain("[Esc] close");
    expect(terminal.mark).not.toHaveBeenCalled();
  });

  it("keeps the unread badge and UTC clock independent of the list and its filters", async () => {
    const terminal = watching({ ids: [42, 40] });
    expect(terminal.pages).not.toHaveBeenCalled();
    await until(() => terminal.shows("[i] open unread"));
    expect(terminal.lastFrame()).toMatch(
      /^\[Nodes\] {2}Journal \(2 unread\) {2}• \d\d:\d\d:\d\d UTC\n\nNODE/,
    );
    terminal.stdin.write("\t");
    await until(() => terminal.shows("LAST OBSERVATION"));
    expect(terminal.lastFrame()).toMatch(
      /^Nodes {2}\[Journal\] \(2 unread\) {2}• \d\d:\d\d:\d\d UTC/,
    );
    expect(terminal.lastFrame()).not.toContain("[i] open unread");
    terminal.stdin.write("p");
    await until(() => terminal.shows("Period: 7d"));
    terminal.stdin.write("n");
    await until(() => terminal.shows("[Ctrl-U] clear"));
    terminal.stdin.write("\tq-old");
    await until(() => terminal.shows("Node filter: q-old_"));
    expect(terminal.quit).not.toHaveBeenCalled();
    expect(terminal.mark).not.toHaveBeenCalled();
    terminal.stdin.write("\r");
    await until(() => terminal.shows("Node: q-old"));
    expect(terminal.pages).toHaveBeenLastCalledWith({
      nodeContains: "q-old",
      from: JOURNAL_NOW + 1 - 7 * 86_400,
      to: JOURNAL_NOW + 1,
    });
    expect(terminal.lastFrame()?.match(/2 unread/g)).toHaveLength(1);
    terminal.stdin.write("n");
    await until(() => terminal.shows("Node filter: q-old_"));
    terminal.stdin.write("x");
    terminal.stdin.write("\u001b");
    await until(() => !terminal.shows("Node filter:"));
    expect(terminal.lastFrame()).toContain("Node: q-old");
  });

  it("does not mistake an unavailable count for zero", async () => {
    const terminal = watching({
      unreadIncidents: vi
        .fn<JournalSource["unreadIncidents"]>()
        .mockRejectedValueOnce(new Error("route not available"))
        .mockResolvedValue({ count: 0 }),
    });
    await until(() => terminal.unreadIncidents.mock.calls.length === 1);
    expect(terminal.lastFrame()).toContain("unread unknown");
    terminal.journal.onPoll(JOURNAL_NOW * 1000 + 1);
    await until(() => !terminal.shows("unread unknown"));
    expect(terminal.lastFrame()?.split("\n")[0]).toMatch(
      /^\[Nodes\] {2}Journal {2}• \d\d:\d\d:\d\d UTC$/,
    );
    expect(terminal.lastFrame()).not.toContain("[i]");
  });

  it("keeps the prior table stable during polling and does not erase invalid filter feedback", async () => {
    const pending = Promise.withResolvers<JournalPage>();
    const terminal = watching({
      page: vi
        .fn<JournalSource["journal"]>()
        .mockResolvedValueOnce(
          journalPage({}, [incidentEntry(journalCard(42))]),
        )
        .mockReturnValueOnce(pending.promise),
    });
    terminal.stdin.write("\t");
    await until(() => terminal.shows("LAST OBSERVATION"));
    terminal.journal.onPoll(JOURNAL_NOW + 1);
    await until(() => terminal.pages.mock.calls.length === 2);
    expect(terminal.lastFrame()).not.toContain("Loading");
    expect(terminal.lastFrame()).toContain("gateway");
    terminal.stdin.write("n");
    await until(() => terminal.shows("Node filter:"));
    terminal.stdin.write("bad/name");
    terminal.stdin.write("\r");
    await until(() => terminal.shows("Use a node name"));
    pending.resolve(journalPage());
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(terminal.journal.read().list?.entries).toHaveLength(1);
    expect(terminal.lastFrame()).toContain("Use a node name");
  });

  it("does not replace the manual gap reload with a delayed automatic reply", async () => {
    let now = JOURNAL_NOW;
    const pending = Promise.withResolvers<JournalPage>();
    const terminal = watching({
      collectorNow: () => now,
      page: vi
        .fn<JournalSource["journal"]>()
        .mockResolvedValueOnce(
          journalPage({}, [incidentEntry(journalCard(42))]),
        )
        .mockResolvedValueOnce(journalPage())
        .mockReturnValueOnce(pending.promise)
        .mockResolvedValueOnce(
          journalPage({ to: JOURNAL_NOW + 2 }, [gapEntry(journalGap(20))]),
        ),
    });
    terminal.stdin.write("\t");
    await until(() => terminal.shows("LAST OBSERVATION"));
    terminal.stdin.write("g");
    await until(() =>
      terminal.shows("No collector gaps recorded in this period."),
    );
    terminal.journal.onPoll(++now);
    await until(() => terminal.pages.mock.calls.length === 3);
    terminal.stdin.write("r");
    await until(() => terminal.shows("Gap ended"));
    pending.resolve(journalPage({ to: now + 1 }));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(terminal.journal.read().list?.entries[0]).toMatchObject({
      gap: { id: 20 },
    });
  });

  it("abandons a pending gap filter when returning to the selected mixed row", async () => {
    const pending = Promise.withResolvers<JournalPage>();
    const terminal = watching({
      page: vi
        .fn<JournalSource["journal"]>()
        .mockResolvedValueOnce(
          journalPage({}, [incidentEntry(journalCard(42))]),
        )
        .mockReturnValueOnce(pending.promise),
    });
    terminal.stdin.write("\t");
    await until(() => terminal.shows("LAST OBSERVATION"));
    terminal.stdin.write("g");
    await until(() => terminal.shows("Gaps only"));
    terminal.stdin.write("\u001b");
    await until(() => terminal.shows("gateway"));
    pending.resolve(journalPage({}, [gapEntry(journalGap(20))]));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(terminal.journal.read().selectedKey).toBe("incident:42");
    expect(terminal.lastFrame()).not.toContain("Gap ended");
  });

  it("only marks complete events after the frame is flushed", async () => {
    const flushed = Promise.withResolvers<void>();
    const terminal = watching({
      rows: 7,
      afterFrame: () => flushed.promise,
      events: [
        journalEvent(1, 96.1),
        journalEvent(2, 96.2),
        journalEvent(3, 96.3),
        journalEvent(4, 96.4),
      ],
    });
    terminal.stdin.write("\t");
    await until(() => terminal.shows("96.4%"));
    terminal.stdin.write("\r");
    await until(() => terminal.shows("Changed: 96.1%"));
    const shown = [1, 2, 3, 4].filter((id) =>
      terminal.shows(`Changed: 96.${id}%`),
    );
    expect(shown.length).toBeLessThan(4);
    expect(terminal.mark).not.toHaveBeenCalled();
    flushed.resolve();
    await until(() => terminal.mark.mock.calls.length === 1);
    expect(terminal.mark).toHaveBeenCalledExactlyOnceWith(42, shown.at(-1));
  });

  it("does not mark a card closed before its frame was flushed", async () => {
    const flushed = Promise.withResolvers<void>();
    const terminal = watching({ afterFrame: () => flushed.promise });
    await until(() => terminal.shows("[i] open unread"));
    terminal.stdin.write("i");
    await until(() => terminal.shows("Changed: 96%"));
    terminal.stdin.write("\u001b");
    await until(() => !terminal.shows("Changed:"));
    flushed.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(terminal.mark).not.toHaveBeenCalled();
  });

  it("keeps the unread queue order from Nodes and refreshes the open detail", async () => {
    const terminal = watching({ ids: [42, 40] });
    await until(() => terminal.shows("[i] open unread"));
    terminal.stdin.write("i");
    await until(
      () =>
        terminal.shows("Unread 1 of 2 · #42") && terminal.shows("Changed: 96%"),
    );
    terminal.stdin.write("\u001b[B");
    await until(() => terminal.journal.read().detail?.offset === 1);
    terminal.stdin.write("r");
    await until(() => terminal.incident.mock.calls.length === 2);
    expect(terminal.incident).toHaveBeenLastCalledWith(42, { afterEventId: 5 });
    terminal.stdin.write("\u001b[C");
    await until(() => terminal.shows("Unread 2 of 2 · #40"));
    terminal.stdin.write("\u001b[D");
    await until(() => terminal.shows("Unread 1 of 2 · #42"));
    expect(terminal.pages).not.toHaveBeenCalled();
  });

  it("opens the intervening gap between two incident cards", async () => {
    const terminal = watching({
      page: async () =>
        journalPage({}, [
          incidentEntry(journalCard(42)),
          gapEntry(journalGap(42, JOURNAL_NOW * 1000 - 1)),
          incidentEntry(
            journalCard(40, {
              ...journalEvent(40),
              observedAt: JOURNAL_NOW - 1,
            }),
          ),
        ]),
    });
    terminal.stdin.write("\t");
    await until(() => terminal.shows("Gap ended"));
    terminal.stdin.write("\r");
    await until(() => terminal.shows("#42 · gateway"));
    terminal.stdin.write("\u001b[C");
    await until(() => terminal.shows("Gap #42 · Collector / observations"));
    terminal.stdin.write("\u001b[C");
    await until(() => terminal.shows("#40 · gateway"));
    terminal.stdin.write("\u001b");
    await until(() => terminal.journal.read().detail === undefined);
    expect(terminal.journal.read().selectedKey).toBe("incident:40");
    expect(terminal.incident.mock.calls.map(([id]) => id)).toEqual([42, 40]);
  });

  it("does not read a clipped event, but can after resizing", async () => {
    const longEvent: IncidentEvent = {
      id: 8,
      observedAt: JOURNAL_NOW,
      kind: "measurement_lost",
      assessment: {
        state: "not_measured",
        evidence: {
          kind: "measurement",
          reason: "timeout",
          detail: "detail ".repeat(110),
        },
      },
    };
    const terminal = watching({ rows: 9, events: [longEvent] });
    terminal.stdin.write("\t");
    await until(() => terminal.shows("LAST OBSERVATION"));
    terminal.stdin.write("\r");
    await until(() => terminal.shows("does not fit"));
    expect(terminal.mark).not.toHaveBeenCalled();
    terminal.rerender(terminal.screen(26, 100));
    await until(() => terminal.mark.mock.calls.length === 1);
    expect(terminal.mark).toHaveBeenCalledExactlyOnceWith(42, 8);
  });

  it("keeps Nodes usable when the journal route is unavailable, rather than reporting an empty history", async () => {
    const terminal = watching({
      page: vi
        .fn<JournalSource["journal"]>()
        .mockRejectedValueOnce(new Error("collector answered 404"))
        .mockResolvedValue(journalPage()),
    });
    terminal.stdin.write("\t");
    await until(() =>
      terminal.shows("Journal unavailable: collector answered 404"),
    );
    expect(terminal.lastFrame()).not.toContain("No incidents");
    terminal.stdin.write("r");
    await until(() =>
      terminal.shows("No incidents or collector gaps recorded in this period."),
    );
    terminal.stdin.write("\t");
    await until(() => terminal.shows("[Nodes]"));
    expect(terminal.lastFrame()).toContain("all ok");
    expect(terminal.lastFrame()).not.toContain("Collector unreachable");
  });
});
