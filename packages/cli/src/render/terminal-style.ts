const TERMINAL_STYLES = {
  action: { color: "cyan", bold: true },
  success: { color: "green" },
  warning: { color: "yellow" },
  critical: { color: "red" },
  muted: { dimColor: true },
  unread: { color: "black", backgroundColor: "cyan", bold: true },
} as const;

export type TerminalRole = keyof typeof TERMINAL_STYLES;

export function terminalStyle(role: TerminalRole | undefined, colour: boolean) {
  return colour && role !== undefined ? TERMINAL_STYLES[role] : {};
}
