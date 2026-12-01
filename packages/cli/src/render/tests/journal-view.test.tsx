import type { IncidentEvent, JournalPage } from "@ephorate/core";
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
    { journal: pages, unreadIncidents, incident, markIncidentRead: mark },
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
      () => terminal.shows("Gaps only · UTC") && terminal.shows("Gap ended"),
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
    await until(() => !terminal.shows("Gaps only · UTC"));
    expect(terminal.journal.read().selectedKey).toBe("gap:42");
  });

  it("preserves date, subject and critical fact in a narrow table", async () => {
    const terminal = watching({ columns: 40 });
    terminal.stdin.write("\t");
    await until(() => terminal.shows("gateway/disk"));
    expect(terminal.lastFrame()).toMatch(/01-15 +08:00 +gateway\/disk +96%/);
    expect(terminal.lastFrame()).toContain("UTC");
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

  it("distinguishes entry recovery from resumed measurements in plain narrow rows", async () => {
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
    const terminal = watching({
      columns: 40,
      collectorNow: () => now,
      page: async () =>
        journalPage({ from: now - 86_399, to: now + 1 }, [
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
          incidentEntry({
            ...journalCard(41, measured),
            ...end,
            subject: {
              kind: "measurement",
              nodeName: "prague-02",
              check: { kind: "endpoint", endpoint, targets: ["ru"] },
            },
          }),
        ]),
    });
    terminal.stdin.write("\t");
    await until(() => terminal.shows("Data back"));
    expect(terminal.lastFrame()).toMatch(/prague-02 +Entry ok/);
    expect(terminal.lastFrame()).toMatch(/prague-02 +Data back/);
    expect(terminal.mark).not.toHaveBeenCalled();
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

  it("navigates between incident cards over a gap and returns to the last row", async () => {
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
