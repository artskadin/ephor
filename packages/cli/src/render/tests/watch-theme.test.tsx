import { cleanup, render } from "ink-testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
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
});
