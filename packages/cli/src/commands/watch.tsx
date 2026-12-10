import { EventEmitter } from "node:events";
import chalk, { supportsColor } from "chalk";
import { render } from "ink";
import stringWidth from "string-width";
import { UsageError } from "../exit-code";
import type { Notify } from "../notify/desktop-notifier";
import type { PlaySound } from "../notify/desktop-sound";
import type { NotifyLevel } from "../notify/transitions";
import { type JournalSource, JournalStore } from "../render/journal-store";
import { terminalText } from "../render/journal-text";
import { Scroll } from "../render/scroll";
import { Watch } from "../render/watch";
import { type WatchSource, WatchStore } from "../render/watch-store";
import { type WatchTheme, watchPalette } from "../render/watch-theme";

interface WatchOptions {
  source: WatchSource;
  journalSource?: JournalSource;
  intervalMs: number;
  colour: boolean;
  theme?: WatchTheme | undefined;
  stdout: NodeJS.WriteStream;
  stdin: NodeJS.ReadStream;
  /** Both streams: ink's key handling puts stdin into raw mode. */
  isTerminal: boolean;
  notify: Notify | undefined;
  playSound?: PlaySound | undefined;
  notifyOn: NotifyLevel;
}

// The alternate screen, as `htop` uses it: nothing lands in the
// scrollback, and the screen from before the command comes back on exit.
// The cursor is hidden here, not per mount: ink shows it on every unmount.
const ENTER_ALTERNATE_SCREEN = "\u001b[?1049h\u001b[H\u001b[?25l";
const LEAVE_ALTERNATE_SCREEN = "\u001b[?25h\u001b[?1049l";
const CLEAR_SCREEN = "\u001b[2J\u001b[H";
const CLEAR_SCROLLBACK = "\u001b[3J";
const ERASE_TO_END_OF_LINE = "\u001b[K";
const END_SYNCHRONIZED_UPDATE = "\u001b[?2026l";

/** A drag sends a burst of resizes; one redraw after the last is enough. */
const RESIZE_SETTLE_MS = 100;

const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/**
 * Live until `q` or Ctrl-C, then exit 0. The first fetch happens before
 * ink takes the screen: a bad address fails like `status` does, exit 2.
 */
export async function runWatch(options: WatchOptions): Promise<void> {
  if (!options.isTerminal) {
    throw new UsageError(
      "watch redraws in a terminal, reading keys from it; for a pipe or a " +
        "file use `ephor status`",
    );
  }

  const { stdout, stdin } = options;
  const coloursAllowed = options.colour && process.env.TERM !== "dumb";
  const colourLevel = supportsColor ? supportsColor.level : 0;
  const hasTrueColour =
    coloursAllowed && (colourLevel === 3 || stdout.getColorDepth?.() === 24);
  const palette = watchPalette(options.theme, hasTrueColour);
  const colour = coloursAllowed && (colourLevel > 0 || palette !== undefined);
  const store = new WatchStore({
    source: options.source,
    initial: await options.source.state(),
    intervalMs: options.intervalMs,
    now: Date.now,
    notify: options.notify,
    playSound: options.playSound,
    notifyOn: options.notifyOn,
  });
  const journal =
    options.journalSource === undefined
      ? undefined
      : new JournalStore(options.journalSource, () => store.read().state.now);

  const scroll = new Scroll();
  const { promise: quitted, resolve: quit } = Promise.withResolvers<void>();
  let instance: ReturnType<typeof render> | undefined;
  let viewportGeneration = 0;

  const mount = () => {
    const { rows, columns } = stdout;
    const generation = viewportGeneration;
    const isCurrentViewport = () =>
      viewportGeneration === generation &&
      stdout.rows === rows &&
      stdout.columns === columns;
    const mounted = render(
      <Watch
        store={store}
        journal={journal}
        apiUrl={options.source.apiUrl}
        displayApiUrl={options.source.displayApiUrl}
        remote={options.source.remote}
        colour={colour}
        palette={palette}
        notifyOn={
          options.notify || options.playSound ? options.notifyOn : undefined
        }
        scroll={scroll}
        columns={columns}
        rows={rows}
        afterFrame={async () => {
          await mounted.waitUntilRenderFlush();
          if (instance !== mounted || !isCurrentViewport())
            throw new Error(
              "The incident frame was replaced during resize or exit",
            );
        }}
        onQuit={quit}
      />,
      {
        stdout: viewportOutput(
          stdout,
          columns,
          rows,
          palette?.background,
          isCurrentViewport,
        ),
        stdin,
        patchConsole: false,
        exitOnCtrlC: false,
        // Ink goes silent under `CI=true`; the terminal check above is ours.
        interactive: true,
        incrementalRendering: true,
      },
    );

    // Ink unmounting on its own (a render error) must not leave a dead
    // screen. An instance we replaced is not that: its exit settles after
    // the new one is already current.
    void mounted.waitUntilExit().then(
      () => {
        if (instance === mounted) quit();
      },
      () => quit(),
    );

    return mounted;
  };

  // On a resize ink erases its previous lines by count, and a line the
  // terminal wrapped meanwhile counts as two: garbage stays. So instead,
  // once the burst settles: unmount, wipe the screen, mount again.
  let settling: NodeJS.Timeout | undefined;
  const redraw = (): void => {
    viewportGeneration++;
    clearTimeout(settling);
    settling = setTimeout(() => {
      instance?.unmount();
      stdout.write(CLEAR_SCREEN);
      instance = mount();
    }, RESIZE_SETTLE_MS);
  };

  const previousColourLevel = chalk.level;
  let readError: string | undefined;
  try {
    // Ink uses this Chalk instance, whose detector misses COLORTERM=24bit.
    if (palette !== undefined) chalk.level = 3;
    stdout.write(ENTER_ALTERNATE_SCREEN);
    instance = mount();
    stdout.on("resize", redraw);
    for (const signal of STOP_SIGNALS) process.once(signal, quit);
    store.start();

    await quitted;
  } finally {
    store.stop();
    const savingReads = journal?.stop();
    clearTimeout(settling);
    stdout.off("resize", redraw);
    for (const signal of STOP_SIGNALS) process.off(signal, quit);
    const mounted = instance;
    instance = undefined;
    mounted?.unmount();
    stdout.write(LEAVE_ALTERNATE_SCREEN);
    if (palette !== undefined) chalk.level = previousColourLevel;
    readError = await savingReads;
  }
  if (readError !== undefined) throw new UsageError(terminalText(readError));
}

function viewportOutput(
  stdout: NodeJS.WriteStream,
  columns: number,
  rows: number,
  background: string | undefined,
  isCurrentViewport: () => boolean,
): NodeJS.WriteStream {
  const guardRow =
    background !== undefined && rows > 1 && columns > 0
      ? `\u001b7\u001b[${rows};1H${chalk.bgHex(background)(" ".repeat(columns))}\u001b8`
      : "";
  // Ink sees stable dimensions and never receives the real resize event.
  // Writes from the old mount are discarded while the window settles.
  return Object.assign(new EventEmitter(), {
    isTTY: stdout.isTTY,
    columns,
    rows,
    writableLength: 0,
    write(text: string, callback?: (error?: Error | null) => void): boolean {
      if (!isCurrentViewport()) {
        callback?.();
        return true;
      }
      // Ink's final newline reserves this row. Paint it before the
      // terminal presents the frame; no newline follows the last cell.
      if (text === END_SYNCHRONIZED_UPDATE)
        return stdout.write(guardRow + text, callback);
      // Ink's full-frame clear may include scrollback on very small screens.
      const frame = text.replaceAll(CLEAR_SCROLLBACK, "");
      // When a line fills the viewport, the cursor sits on its last cell.
      // Keep that cell and still erase the tail of shorter lines.
      return stdout.write(
        frame.includes(ERASE_TO_END_OF_LINE)
          ? frame
              .split("\n")
              .map((line) =>
                line.endsWith(ERASE_TO_END_OF_LINE) &&
                stringWidth(line) >= columns
                  ? line.slice(0, -ERASE_TO_END_OF_LINE.length)
                  : line,
              )
              .join("\n")
          : frame,
        callback,
      );
    },
  }) as unknown as NodeJS.WriteStream;
}
