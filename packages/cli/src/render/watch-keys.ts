import type { Key } from "ink";
import type { ScrollMove } from "./scroll";

const MOVE_BY_LETTER: Readonly<Record<string, ScrollMove>> = {
  j: "down",
  k: "up",
  g: "top",
  G: "end",
};

export function moveOf(input: string, key: Key): ScrollMove | undefined {
  if (key.downArrow) return "down";
  if (key.upArrow) return "up";
  if (key.pageDown) return "pageDown";
  if (key.pageUp) return "pageUp";
  if (key.home) return "top";
  if (key.end) return "end";

  return MOVE_BY_LETTER[input];
}
