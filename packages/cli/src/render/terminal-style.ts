const TERMINAL_STYLES = {
  action: { color: "cyan", bold: true },
  success: { color: "green" },
  warning: { color: "yellow" },
  critical: { color: "red" },
  muted: { dimColor: true },
  unread: { color: "black", backgroundColor: "cyan", bold: true },
} as const;

export type TerminalRole = keyof typeof TERMINAL_STYLES;

export function terminalStyle(
  role: TerminalRole | undefined,
  colour: boolean,
  palette?: WatchPalette,
) {
  if (!colour) return {};
  if (palette === undefined)
    return role === undefined ? {} : TERMINAL_STYLES[role];
  if (role === "unread") {
    return {
      color: palette.colours.unread,
      backgroundColor: palette.unreadBackground,
      bold: true,
    };
  }
  return {
    color: role === undefined ? palette.foreground : palette.colours[role],
    bold: role === "action",
  };
}

import type { WatchPalette } from "./watch-theme";
