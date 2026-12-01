import { EventEmitter } from "node:events";
import chalk, { supportsColor } from "chalk";
import { render } from "ink";
import { UsageError } from "../exit-code";
import type { Notify } from "../notify/desktop-notifier";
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
  notifyOn: NotifyLevel;
}

// The alternate screen, as `htop` uses it: nothing lands in the
// scrollback, and the screen from before the command comes back on exit.
// The cursor is hidden here, not per mount: ink shows it on every unmount.
const ENTER_ALTERNATE_SCREEN = "\u001b[?1049h\u001b[H\u001b[?25l";
const LEAVE_ALTERNATE_SCREEN = "\u001b[?25h\u001b[?1049l";
const CLEAR_SCREEN = "\u001b[2J\u001b[H";
const CLEAR_SCROLLBACK = "\u001b[3J";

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
    notifyOn: options.notifyOn,
  });
  const journal =
    options.journalSource === undefined
      ? undefined
      : new JournalStore(options.journalSource, () => store.read().state.now);

  const scroll = new Scroll();
  const { promise: quitted, resolve: quit } = Promise.withResolvers<void>();
  let instance: ReturnType<typeof render> | undefined;

  const mount = () => {
    const { rows, columns } = stdout;
    const hasCurrentSize = () =>
      stdout.rows === rows && stdout.columns === columns;
    const guardRow =
      palette !== undefined && rows > 1 && columns > 0
        ? `\u001b7\u001b[${rows};1H${chalk.bgHex(palette.background)(" ".repeat(columns))}\u001b8`
        : undefined;
    let paintingGuardRow = false;
    const paintGuardRow = () => {
      if (guardRow === undefined || paintingGuardRow) return;
      paintingGuardRow = true;
      // Paint spaces instead of relying on the terminal's erase colour.
      // No newline or printable character follows the last cell.
      void Promise.resolve()
        .then(async () => {
          if (instance !== mounted) return;
          await mounted.waitUntilRenderFlush();
          if (instance === mounted && hasCurrentSize()) stdout.write(guardRow);
        })
        .catch(() => {})
        .finally(() => {
          paintingGuardRow = false;
        });
    };
    const mounted = render(
      <Watch
        store={store}
        journal={journal}
        apiUrl={options.source.apiUrl}
        remote={options.source.remote}
        colour={colour}
        palette={palette}
        notifyOn={options.notify ? options.notifyOn : undefined}
        scroll={scroll}
        columns={columns}
        rows={rows}
        afterFrame={async () => {
          await mounted.waitUntilRenderFlush();
          if (instance !== mounted || !hasCurrentSize())
            throw new Error(
              "The incident frame was replaced during resize or exit",
            );
        }}
        onQuit={quit}
      />,
      {
        stdout: viewportOutput(stdout, columns, rows),
        stdin,
        patchConsole: false,
        exitOnCtrlC: false,
        // Ink goes silent under `CI=true`; the terminal check above is ours.
        interactive: true,
        ...(guardRow === undefined ? {} : { onRender: paintGuardRow }),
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
): NodeJS.WriteStream {
  // Ink sees stable dimensions and never receives the real resize event.
  // Writes from the old mount are discarded while the window settles.
  return Object.assign(new EventEmitter(), {
    isTTY: stdout.isTTY,
    columns,
    rows,
    writableLength: 0,
    write(text: string, callback?: (error?: Error | null) => void): boolean {
      if (stdout.columns !== columns || stdout.rows !== rows) {
        callback?.();
        return true;
      }
      // Ink's full-frame clear may include scrollback on very small screens.
      return stdout.write(text.replaceAll(CLEAR_SCROLLBACK, ""), callback);
    },
  }) as unknown as NodeJS.WriteStream;
}
