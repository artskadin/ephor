import { TIMELINE_BUCKET_SECONDS } from "@ephorate/core";
import { cleanup, render } from "ink-testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import { journalTimelineOf } from "../../tests/journal-data";
import { JournalTimelineChart } from "../journal-timeline";
import { Scroll } from "../scroll";
import { terminalStyle } from "../terminal-style";
import { Watch } from "../watch";
import { WatchStore } from "../watch-store";
import { watchPalette } from "../watch-theme";

vi.hoisted(() => {
  process.env.FORCE_COLOR = "3";
});

afterEach(cleanup);

describe("watch themes", () => {
  it("defaults to Graphite only when the renderer supports true colour", () => {
    expect(watchPalette(undefined, true)?.background).toBe("#181C1D");
    expect(watchPalette("light", true)?.background).toBe("#F4F2EB");
    expect(watchPalette("terminal", true)).toBeUndefined();
    expect(watchPalette(undefined, false)).toBeUndefined();
    expect(watchPalette("light", false)).toBeUndefined();
  });

  it("prioritizes plain output over a palette in the styling layer", () => {
    const palette = watchPalette("light", true);
    expect(terminalStyle("unread", false, palette)).toEqual({});
    expect(terminalStyle("action", true, palette)).toEqual({
      color: "#006C65",
      bold: true,
    });
  });

  it("paints empty rows while leaving one row for Ink's terminal cursor", () => {
    const state = { now: 1_800_000_000, nodes: [] };
    const source = {
      apiUrl: "http://127.0.0.1:31556",
      state: async () => state,
    };
    const store = new WatchStore({
      source,
      initial: state,
      intervalMs: 1_000,
      now: () => state.now * 1_000,
    });
    const terminal = render(
      <Watch
        store={store}
        apiUrl={source.apiUrl}
        colour
        palette={watchPalette("light", true)}
        notifyOn={undefined}
        scroll={new Scroll()}
        columns={100}
        rows={12}
        onQuit={() => {}}
      />,
    );
    const rows = terminal.lastFrame()?.split("\n") ?? [];
    expect(rows).toHaveLength(11);
    expect(rows[0]).toContain("\u001b[38;2;24;37;34mNo nodes enabled");
    expect(rows.at(-1)).toBe(
      `\u001b[48;2;244;242;235m${" ".repeat(100)}\u001b[49m`,
    );
  });

  it.each([
    ["24h", 48, "08:07", "1h"],
    ["7d", 56, "01-08", "6h"],
    ["30d", 60, "12-16", "1d"],
  ] as const)(
    "keeps the first %s label and help key out of ANSI dimming",
    (period, count, firstLabel, tickInterval) => {
      const to = Date.UTC(2027, 0, 15, 8, 7, 1) / 1000;
      const data = journalTimelineOf({
        from: to - TIMELINE_BUCKET_SECONDS[period] * count,
        to,
        period,
      });
      const terminal = render(
        <JournalTimelineChart
          data={data}
          period={period}
          showHelp
          colour
          palette={watchPalette("terminal", true)}
        />,
      );
      const [, labels, ticks] = terminal.lastFrame()?.split("\n") ?? [];
      const action = "\u001b[1m\u001b[36m";
      const dim = "\u001b[2m";
      const normalIntensity = "\u001b[22m";
      expect(
        labels?.startsWith(`${" ".repeat(11)}${action}${firstLabel}`),
      ).toBe(true);
      expect(ticks).toContain(
        `${dim}${`${tickInterval} ticks`.padEnd(13)}${normalIntensity}${action}├`,
      );
      expect(terminal.lastFrame()).toContain(
        `not monitored${normalIntensity}  ${action}[h]\u001b[39m${normalIntensity}${dim} help`,
      );
    },
  );
});
