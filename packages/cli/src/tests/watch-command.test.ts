import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { IncidentReadState, StateResponse } from "@ephorate/core";
import chalk from "chalk";
import { describe, expect, it, vi } from "vitest";
import { ApiClient, ApiError } from "../api-client";
import { runWatch } from "../commands/watch";
import { UsageError } from "../exit-code";
import type { JournalSource } from "../render/journal-store";
import {
  journalCard,
  journalDetail,
  journalEvent,
  journalGapPage,
} from "./journal-data";
import { ephor } from "./run-binary";
import { closedPortUrl, stateOf, TOKEN } from "./test-server";

const ENTER_ALTERNATE_SCREEN = "\u001b[?1049h";
const LEAVE_ALTERNATE_SCREEN = "\u001b[?25h\u001b[?1049l";
const CLEAR_SCREEN = "\u001b[2J\u001b[H";
const END_SYNCHRONIZED_UPDATE = "\u001b[?2026l";

/** Both refusals happen before ink is asked to draw anything. */
function refusing(isTerminal: boolean, apiUrl: string) {
  return {
    source: new ApiClient({ apiUrl, token: TOKEN }),
    intervalMs: 1000,
    colour: false,
    stdout: process.stdout,
    stdin: process.stdin,
    isTerminal,
    notify: undefined,
    notifyOn: "warn" as const,
  };
}

/**
 * A terminal of the given size that records what is written to it and
 * can be resized and typed into: ink needs a TTY-shaped pair.
 */
function fakeTerminal(columns: number) {
  const writes: string[] = [];
  const stdout = Object.assign(new EventEmitter(), {
    isTTY: true,
    columns,
    rows: 20,
    write(chunk: string, callback?: unknown): boolean {
      writes.push(chunk);
      if (typeof callback === "function") callback();

      return true;
    },
  }) as unknown as NodeJS.WriteStream;
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  }) as unknown as NodeJS.ReadStream & PassThrough;

  return { stdout, stdin, writes, output: () => writes.join("") };
}

async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 2000;

  while (!condition()) {
    if (Date.now() > deadline) throw new Error("condition never held");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("runWatch", () => {
  it("rejects an unknown theme before entering the alternate screen", async () => {
    const result = await ephor(["watch", "--theme", "purple"]);
    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(
      /--theme.*Allowed choices are dark, light, terminal/,
    );
  });

  it("refuses a stdout that is not a terminal, pointing at status", async () => {
    await expect(
      runWatch(refusing(false, "http://127.0.0.1:1")),
    ).rejects.toThrow(UsageError);
    await expect(
      runWatch(refusing(false, "http://127.0.0.1:1")),
    ).rejects.toThrow(/ephor status/);
  });

  it("fails like status when the first fetch cannot reach the collector", async () => {
    await expect(
      runWatch(refusing(true, await closedPortUrl())),
    ).rejects.toThrow(ApiError);
  });

  it("takes the alternate screen, redraws from scratch after a resize, and gives the screen back on q", async () => {
    const terminal = fakeTerminal(80);
    const state: StateResponse = stateOf({ name: "achilles", status: "ok" });
    const source = {
      apiUrl: "http://127.0.0.1:31556",
      state: async () => state,
    };

    const finished = runWatch({
      source,
      intervalMs: 1000,
      colour: false,
      stdout: terminal.stdout,
      stdin: terminal.stdin,
      isTerminal: true,
      notify: undefined,
      notifyOn: "warn",
    });
    await until(() => terminal.output().includes("[q] quit"));

    const firstFrameAt = terminal.output().indexOf("achilles");
    expect(terminal.output().indexOf(ENTER_ALTERNATE_SCREEN)).toBeLessThan(
      firstFrameAt,
    );

    // A burst of resizes: one wipe and one full frame after it settles.
    const before = terminal.writes.length;
    terminal.stdout.columns = 40;
    terminal.stdout.emit("resize");
    terminal.stdout.emit("resize");
    await until(() =>
      terminal.writes.slice(before).join("").includes(CLEAR_SCREEN),
    );
    await until(
      () =>
        terminal.writes.slice(before).join("").split("[q] quit").length >= 2,
    );
    const afterResize = terminal.writes.slice(before).join("");
    expect(afterResize.split(CLEAR_SCREEN).length).toBe(2);
    expect(afterResize.indexOf(CLEAR_SCREEN)).toBeLessThan(
      afterResize.lastIndexOf("achilles"),
    );

    // The remount must not count as ink exiting: still watching.
    const stillWatching = await Promise.race([
      finished.then(() => false),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 50)),
    ]);
    expect(stillWatching).toBe(true);

    terminal.stdin.write("q");
    await finished;

    expect(terminal.output().endsWith(LEAVE_ALTERNATE_SCREEN)).toBe(true);
  }, 10_000);

  it("repaints a smaller themed viewport without clearing scrollback or relying on erase colours", async () => {
    const terminal = fakeTerminal(80);
    terminal.stdout.rows = 32;
    terminal.stdout.getColorDepth = () => 24;
    const beforeColour = chalk.level;
    const state = stateOf();
    const finished = runWatch({
      ...refusing(true, "http://127.0.0.1:31556"),
      source: { apiUrl: "http://127.0.0.1:31556", state: async () => state },
      stdout: terminal.stdout,
      stdin: terminal.stdin,
      colour: true,
      theme: "light",
    });
    const bottom = (rows: number, columns: number) =>
      `\u001b7\u001b[${rows};1H\u001b[48;2;244;242;235m${" ".repeat(columns)}\u001b[49m\u001b8`;
    try {
      await until(() =>
        terminal.output().includes(bottom(32, 80) + END_SYNCHRONIZED_UPDATE),
      );
      const before = terminal.writes.length;
      terminal.stdout.columns = 64;
      terminal.stdout.rows = 18;
      terminal.stdout.emit("resize");
      await until(() =>
        terminal.output().includes(bottom(18, 64) + END_SYNCHRONIZED_UPDATE),
      );
      const resized = terminal.writes.slice(before).join("");
      expect(resized).toContain(CLEAR_SCREEN);
      expect(resized).not.toContain("\u001b[3J");
      expect(resized).toContain("\u001b[38;2;24;37;34mNo nodes enabled");
    } finally {
      terminal.stdin.write("q");
      await finished;
    }
    expect(terminal.output().endsWith(LEAVE_ALTERNATE_SCREEN)).toBe(true);
    expect(chalk.level).toBe(beforeColour);
  });

  it.each([
    { mode: "Graphite", colour: true, theme: "dark" },
    { mode: "terminal", colour: true, theme: "terminal" },
    { mode: "plain", colour: false, theme: undefined },
  ] as const)(
    "keeps the final cell on a clock tick in $mode and erases shorter tails",
    async ({ mode, colour, theme }) => {
      const terminal = fakeTerminal(40);
      terminal.stdout.getColorDepth = () => 24;
      const address = "http://127.0.0.1:31556";
      const state = stateOf({ name: "achilles", status: "ok" });
      const finished = runWatch({
        ...refusing(true, address),
        intervalMs: 60_000,
        source: { apiUrl: address, state: async () => state },
        journalSource: {
          coverageGaps: async (query) => journalGapPage(query),
          incidents: async () => ({
            from: 0,
            to: 1,
            incidents: [],
            nextBeforeId: null,
          }),
          unreadIncidents: async () => ({ count: 9 }),
          incident: async (id) => journalDetail(id, []),
          markIncidentRead: async () => ({
            readThroughEventId: null,
            unread: false,
          }),
        },
        stdout: terminal.stdout,
        stdin: terminal.stdin,
        colour,
        theme,
      });
      const clockText = /9 unread\).*?• (\d\d:\d\d:\d\dZ)/g;
      const clockValues = () =>
        new Set(
          Array.from(terminal.output().matchAll(clockText), ([, time]) => time),
        );
      try {
        await until(
          () =>
            terminal.output().includes("achilles") && clockValues().size > 0,
        );
        const before = terminal.writes.length;
        await until(() => clockValues().size > 1);
        const delta = terminal.writes.slice(before).join("");
        expect(delta).toContain("[Nodes]");
        expect(delta).not.toContain("achilles");
        expect(delta).not.toContain("\u001b[2K");
        expect(delta).not.toContain("\u001b[K");
        if (mode === "Graphite") {
          expect(delta).toContain(`\u001b8${END_SYNCHRONIZED_UPDATE}`);
        } else {
          const beforeTab = terminal.writes.length;
          terminal.stdin.write("\t");
          await until(() =>
            terminal.writes.slice(beforeTab).join("").includes("Period:"),
          );
          const heading = terminal.writes
            .slice(beforeTab)
            .join("")
            .split("\n")
            .find((line) => line.includes("Period:"));
          expect(heading).toContain("\u001b[K");
        }
      } finally {
        terminal.stdin.write("q");
        await finished;
      }
    },
  );

  it("only marks events from a new frame after resizing away and back", async () => {
    const terminal = fakeTerminal(100);
    const address = "http://127.0.0.1:31556";
    const state = stateOf({ name: "gateway", status: "ok" });
    const event = journalEvent(14, 97);
    const requested = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<ReturnType<typeof journalDetail>>();
    const outputAtRead: string[] = [];
    const finished = runWatch({
      ...refusing(true, address),
      source: { apiUrl: address, state: async () => state },
      journalSource: {
        coverageGaps: async (query) => journalGapPage(query),
        incidents: async () => ({
          from: 0,
          to: 1,
          incidents: [journalCard(8, event)],
          nextBeforeId: null,
        }),
        unreadIncidents: async () => ({ count: 1 }),
        incident: () => {
          requested.resolve();
          return reply.promise;
        },
        markIncidentRead: async (_id, throughEventId) => {
          outputAtRead.push(terminal.output());
          return { readThroughEventId: throughEventId, unread: false };
        },
      },
      stdout: terminal.stdout,
      stdin: terminal.stdin,
    });
    try {
      await until(() => terminal.output().includes("[Nodes]"));
      terminal.stdin.write("\t");
      await until(() => terminal.output().includes("> * #8"));
      terminal.stdin.write("\r");
      await requested.promise;
      const before = terminal.output().length;

      terminal.stdout.columns = 80;
      terminal.stdout.emit("resize");
      terminal.stdout.columns = 100;
      terminal.stdout.emit("resize");
      reply.resolve(journalDetail(8, [event]));
      await until(() => outputAtRead.length > 0);

      const written = outputAtRead[0]?.slice(before) ?? "";
      expect(written).toContain(CLEAR_SCREEN);
      expect(written.indexOf(CLEAR_SCREEN)).toBeLessThan(
        written.indexOf("Changed: 97%"),
      );
    } finally {
      terminal.stdin.write("q");
      await finished;
    }
  });

  it("quits the screen immediately but waits for shown events from the previous card", async () => {
    const terminal = fakeTerminal(100);
    const first = Promise.withResolvers<IncidentReadState>();
    const final = Promise.withResolvers<IncidentReadState>();
    const mark = vi
      .fn<JournalSource["markIncidentRead"]>()
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => final.promise);
    const opening = journalEvent(10, 96);
    const rest = [journalEvent(12, 97), journalEvent(14, 98)];
    const card = journalCard(8, rest[1]);
    const finished = runWatch({
      ...refusing(true, "http://127.0.0.1:31556"),
      stdout: terminal.stdout,
      stdin: terminal.stdin,
      source: {
        apiUrl: "http://127.0.0.1:31556",
        state: async () => stateOf({ name: "gateway", status: "ok" }),
      },
      journalSource: {
        coverageGaps: async (query) => journalGapPage(query),
        incidents: async () => ({
          from: 0,
          to: 1,
          nextBeforeId: null,
          incidents: [card, journalCard(7, journalEvent(11))],
        }),
        unreadIncidents: async () => ({ count: 2 }),
        incident: async (id, { afterEventId }) => {
          if (id === 7) return journalDetail(7, []);
          return {
            incident: card,
            events: afterEventId === undefined ? [opening] : rest,
            nextAfterEventId: afterEventId === undefined ? 10 : null,
          };
        },
        markIncidentRead: mark,
      },
    });
    let exited = false;
    const exit = finished.then(() => {
      exited = true;
    });
    try {
      await until(() => terminal.output().includes("[Nodes]"));
      terminal.stdin.write("\t");
      await until(() => terminal.output().includes("> * #8"));
      terminal.stdin.write("\r");
      await until(() => mark.mock.calls.length === 1);
      terminal.stdin.write("j");
      await until(() => terminal.output().includes("Changed: 97%"));
      // The next event frame must finish flushing before we leave the card.
      await new Promise<void>((resolve) => setImmediate(resolve));
      terminal.stdin.write("\u001b[C");
      await until(() => terminal.output().includes("#7 · gateway / disk"));
      terminal.stdin.write("q");
      await until(() => terminal.output().includes(LEAVE_ALTERNATE_SCREEN));
      expect(exited).toBe(false);
      expect(mark.mock.calls).toEqual([[8, 10]]);
      first.resolve({ readThroughEventId: 10, unread: true });
      await until(() => mark.mock.calls.length === 2);
      expect(mark.mock.calls).toEqual([
        [8, 10],
        [8, 14],
      ]);
      expect(exited).toBe(false);
      final.resolve({ readThroughEventId: 14, unread: false });
      await exit;
    } finally {
      first.resolve({ readThroughEventId: 10, unread: true });
      final.resolve({ readThroughEventId: 14, unread: false });
      terminal.stdin.write("q");
      await exit;
    }
  });
});
