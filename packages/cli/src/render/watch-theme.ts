import type { TerminalRole } from "./terminal-style";

export const WATCH_THEMES = ["dark", "light", "terminal"] as const;
export type WatchTheme = (typeof WATCH_THEMES)[number];

export interface WatchPalette {
  background: string;
  foreground: string;
  colours: Readonly<Record<TerminalRole, string>>;
  unreadBackground: string;
}

const PALETTES: Readonly<
  Record<Exclude<WatchTheme, "terminal">, WatchPalette>
> = {
  dark: {
    background: "#181C1D",
    foreground: "#E5EFEB",
    colours: {
      action: "#68D3C5",
      success: "#96D1AA",
      warning: "#FFEFAE",
      critical: "#ED8278",
      muted: "#A0AEAC",
      unread: "#8BE0D4",
    },
    unreadBackground: "#183D3A",
  },
  light: {
    background: "#F4F2EB",
    foreground: "#182522",
    colours: {
      action: "#006C65",
      success: "#286342",
      warning: "#795500",
      critical: "#AB3937",
      muted: "#536861",
      unread: "#005C54",
    },
    unreadBackground: "#D8EBE4",
  },
};

export function watchPalette(
  theme: WatchTheme | undefined,
  hasTrueColour: boolean,
): WatchPalette | undefined {
  if (!hasTrueColour || theme === "terminal") return undefined;
  return PALETTES[theme ?? "dark"];
}
