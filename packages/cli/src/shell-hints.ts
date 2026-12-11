import { quoteForShell } from "./remote-command";
import { terminalText } from "./render/journal-text";

/** A literal POSIX shell argument, if it can be printed as one line. */
export function posixShellWord(text: string): string | undefined {
  if (text === "" || terminalText(text) !== text) return undefined;
  return /^[a-z0-9_./-]+$/i.test(text) ? text : quoteForShell(text);
}
