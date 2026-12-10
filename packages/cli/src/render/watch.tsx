import type { StateResponse } from "@ephorate/core";
import { Box, Text, useInput } from "ink";
import {
  type ReactElement,
  useEffect,
  useReducer,
  useState,
  useSyncExternalStore,
} from "react";
import type { NotifyLevel } from "../notify/transitions";
import {
  type CollectorAddress,
  collectorVersionWarning,
} from "../remote-version";
import { utcClock } from "./clock";
import type { JournalStore } from "./journal-store";
import { terminalText } from "./journal-text";
import { JournalTimelineHelp } from "./journal-timeline-help";
import { JournalView } from "./journal-view";
import type { Scroll } from "./scroll";
import { nodeHeights, StatusTable, wrappedHeight } from "./status-table";
import { terminalStyle } from "./terminal-style";
import {
  type WatchAction,
  WatchActions,
  watchActionLines,
} from "./watch-actions";
import { moveOf } from "./watch-keys";
import type { WatchStore } from "./watch-store";
import type { WatchPalette } from "./watch-theme";

interface WatchProps extends CollectorAddress {
  store: WatchStore;
  journal?: JournalStore | undefined;
  apiUrl: string;
  colour: boolean;
  palette?: WatchPalette | undefined;
  /** Said in the footer unless it is the default, so silence is explained. */
  notifyOn: NotifyLevel | undefined;
  /** Outlives a remount, so a resize keeps the place. */
  scroll: Scroll;
  /** The window, read at mount: a resize remounts the view. */
  columns: number;
  rows: number;
  afterFrame?: (() => Promise<void>) | undefined;
  focused?: boolean | undefined;
  /** `q` and Ctrl-C: the command owns the screen, so it owns the exit. */
  onQuit: () => void;
}

const TROUBLE = ["critical", "stale", "warn", "unknown"] as const;
const OUTAGE_TITLE = {
  unreachable: "Collector unreachable",
  incompatible: "Collector API incompatible",
  unreadable: "Collector API response unreadable",
  rejected: "Collector API request rejected",
} as const;

export function Watch(props: WatchProps): ReactElement {
  const content =
    props.journal === undefined ? (
      <NodesWatch {...props} />
    ) : (
      <TabbedWatch {...props} journal={props.journal} />
    );
  if (props.palette === undefined) return content;

  return (
    <Box
      flexDirection="column"
      height={Math.max(1, props.rows - 1)}
      backgroundColor={props.palette.background}
      overflow="hidden"
    >
      {content}
    </Box>
  );
}

function TabbedWatch(
  props: WatchProps & { journal: JournalStore },
): ReactElement {
  const { journal, store } = props;
  const snapshot = useSyncExternalStore(journal.subscribe, journal.read);
  const { updatedMs } = useSyncExternalStore(store.subscribe, store.read);
  useEffect(() => journal.onPoll(updatedMs), [journal, updatedMs]);
  useInput((input, key) => {
    const { detail, gapDetail, active, draft, timelineHelp } = journal.read();
    if (
      detail ||
      gapDetail ||
      draft !== undefined ||
      timelineHelp !== undefined
    )
      return;
    if (key.tab) journal.toggle();
    else if (input === "i") journal.openUnread();
    else if (!active && input === "r") journal.retryReads();
  });

  const modal =
    snapshot.detail !== undefined ||
    snapshot.gapDetail !== undefined ||
    snapshot.timelineHelp !== undefined;
  const readError = modal ? undefined : snapshot.readError;
  const unread = snapshot.unreadCount;
  const canOpenUnread = unread !== undefined && unread > 0;
  const textStyle = terminalStyle(undefined, props.colour, props.palette);
  const tabMargin = props.rows >= 6 ? 1 : 0;
  const contentRows = props.rows - 1 - tabMargin;
  const queueFeedback = modal
    ? undefined
    : snapshot.loading
      ? "Loading unread incidents…"
      : snapshot.error &&
        `Journal unavailable: ${terminalText(snapshot.error)}`;
  return (
    <Box
      flexDirection="column"
      height={modal ? Math.max(1, props.rows - 1) : undefined}
      overflow="hidden"
    >
      <WatchTabs
        journalActive={snapshot.active}
        unread={unread}
        colour={props.colour}
        palette={props.palette}
        columns={props.columns}
      />
      <Box flexDirection="column" marginTop={tabMargin}>
        {snapshot.active ? (
          <JournalView
            {...props}
            journal={journal}
            snapshot={snapshot}
            pane="list"
            focused={!modal}
            rows={contentRows}
          />
        ) : (
          <>
            {queueFeedback !== undefined && (
              <Text {...textStyle} wrap="truncate">
                {queueFeedback}
              </Text>
            )}
            {readError !== undefined && (
              <Text {...textStyle} wrap="truncate">
                {terminalText(readError)}
              </Text>
            )}
            <NodesWatch
              {...props}
              rows={
                contentRows -
                Number(queueFeedback !== undefined) -
                Number(readError !== undefined)
              }
              focused={!modal}
              tabActions={[
                ["Tab", "journal"],
                ...(canOpenUnread && !snapshot.loading
                  ? ([["i", "open unread"]] as const)
                  : []),
                ...(readError !== undefined ? ([["r", "retry"]] as const) : []),
              ]}
            />
          </>
        )}
      </Box>
      {modal && <JournalOverlay {...props} snapshot={snapshot} />}
    </Box>
  );
}

function WatchTabs({
  journalActive,
  unread,
  colour,
  palette,
  columns,
}: {
  journalActive: boolean;
  unread: number | undefined;
  colour: boolean;
  palette: WatchPalette | undefined;
  columns: number;
}): ReactElement {
  const accent = terminalStyle("action", colour, palette);
  const text = terminalStyle(undefined, colour, palette);
  const muted = terminalStyle("muted", colour, palette);
  const nodesTab = journalActive ? "Nodes" : "[Nodes]";
  const journalTab = journalActive ? "[Journal]" : "Journal";
  const badge =
    unread === 0
      ? ""
      : unread === undefined
        ? "(unread unknown)"
        : `(${unread} unread)`;
  const gap = "  ";
  const [time, setTime] = useState(() => utcClock(Date.now()));
  useEffect(() => {
    const timer = setInterval(() => setTime(utcClock(Date.now())), 1000);
    return () => clearInterval(timer);
  }, []);
  const clockLabel = `• ${time.slice(0, -1)} UTC`;
  const tabsWidth = [
    nodesTab,
    badge ? `${journalTab} ${badge}` : journalTab,
  ].join(gap).length;
  const showClock = tabsWidth + gap.length + clockLabel.length <= columns;
  return (
    <Text wrap="truncate">
      <Text {...(journalActive ? text : accent)}>{nodesTab}</Text>
      {gap}
      <Text {...(journalActive ? accent : text)}>{journalTab}</Text>
      {badge && (
        <>
          {" "}
          <Text
            {...terminalStyle(
              unread === undefined ? "muted" : "unread",
              colour,
              palette,
            )}
          >
            {badge}
          </Text>
        </>
      )}
      {showClock && (
        <>
          {gap}
          <Text {...muted}>{clockLabel}</Text>
        </>
      )}
    </Text>
  );
}

function JournalOverlay(
  props: WatchProps & {
    journal: JournalStore;
    snapshot: ReturnType<JournalStore["read"]>;
  },
): ReactElement {
  const left = props.columns >= 50 ? 3 : 0;
  const top = props.rows >= 12 ? 2 : 1;
  const width = Math.max(1, props.columns - 2 * left);
  const height = Math.max(1, props.rows - top - 1);
  const framed = height >= 8 && width >= 24;
  const edges = framed ? 2 : 0;
  const palette = props.palette;
  return (
    <Box
      position="absolute"
      top={top}
      left={left}
      width={width}
      height={height}
      overflow="hidden"
    >
      {palette === undefined && (
        // Paint spaces first: the dialog is opaque in --plain too.
        <Text wrap="truncate">
          {Array.from({ length: height }, () => " ".repeat(width)).join("\n")}
        </Text>
      )}
      <Box
        position="absolute"
        top={0}
        left={0}
        width={width}
        height={height}
        borderStyle={framed ? "single" : undefined}
        backgroundColor={palette?.background}
        {...(palette === undefined
          ? {}
          : {
              borderColor: palette.colours.muted,
              borderBackgroundColor: palette.background,
            })}
        flexDirection="column"
        overflow="hidden"
      >
        {props.snapshot.timelineHelp !== undefined ? (
          <JournalTimelineHelp
            journal={props.journal}
            offset={props.snapshot.timelineHelp}
            columns={width - edges}
            rows={height - edges}
            colour={props.colour}
            palette={props.palette}
            onQuit={props.onQuit}
          />
        ) : (
          <JournalView
            {...props}
            pane="detail"
            focused
            columns={width - edges}
            rows={height - edges + 1}
          />
        )}
      </Box>
    </Box>
  );
}

/**
 * The status table over a `WatchStore`, as many nodes as the window holds,
 * with a footer saying which, how fresh, and how to scroll.
 */
function NodesWatch(
  props: WatchProps & { tabActions?: readonly WatchAction[] },
): ReactElement {
  const { store, apiUrl, displayApiUrl = apiUrl, scroll, columns } = props;
  const { state, updatedMs, outage, notificationsFailed, soundFailed } =
    useSyncExternalStore(store.subscribe, store.read);
  const [, redraw] = useReducer((count: number) => count + 1, 0);

  const versionWarning = outage
    ? undefined
    : collectorVersionWarning(
        { remote: props.remote, apiUrl, displayApiUrl },
        state.version,
      );
  const heights = nodeHeights(state, columns, "compact");
  const total = heights.length;
  const banner = outage
    ? `${OUTAGE_TITLE[outage.kind]} · showing last snapshot from ${utcClock(updatedMs)}`
    : undefined;
  const address = `collector at ${terminalText(displayApiUrl)}`;
  const tail =
    (outage
      ? `${address} · polls failing since ${utcClock(outage.sinceMs)}\n${outage.message.split("\n").map(terminalText).join("\n")}`
      : `${address} · updated ${utcClock(updatedMs)}`) +
    (props.notifyOn === "critical"
      ? " · notify: critical and stale only"
      : "") +
    (notificationsFailed === undefined
      ? ""
      : ` · notifications off: ${notificationsFailed}`) +
    (soundFailed === undefined ? "" : ` · alert sound off: ${soundFailed}`) +
    // Its own lines: the command in it is to be copied.
    (versionWarning === undefined ? "" : `\n${versionWarning}`);

  // The footer's height is counted at its longest, every node number as
  // wide as the last. A frame as tall as the window makes ink wipe the
  // whole screen on every update (ink.js, `isFullscreen`): one line less.
  const footerHeight = wrappedHeight(
    footerText(total, total, state, outage === undefined, tail),
    columns,
  );
  const bannerHeight =
    banner === undefined ? 0 : wrappedHeight(banner, columns);
  const actions: WatchAction[] =
    props.focused === false ? [] : [...(props.tabActions ?? []), ["q", "quit"]];
  let actionLines = watchActionLines(actions, columns);
  const fleet = {
    names: heights.map((each) => each.nodeName),
    heights: heights.map((each) => each.height),
    budget:
      props.rows - 1 - 1 - bannerHeight - footerHeight - 1 - actionLines.length,
  };
  if (
    actions.length &&
    total > 1 &&
    heights.reduce((sum, node) => sum + node.height, 0) > fleet.budget
  ) {
    const withScroll = watchActionLines(
      [...actions, ["↑↓ PgUp/PgDn", "scroll"]],
      columns,
    );
    // Keep at least one node line before adding the optional scroll hint.
    if (fleet.budget > withScroll.length - actionLines.length) {
      fleet.budget -= withScroll.length - actionLines.length;
      actionLines = withScroll;
    }
  }
  const { first, count } = scroll.viewport(fleet);
  const drawnHeight = fleet.heights
    .slice(first, first + count)
    .reduce((sum, height) => sum + height, 0);

  useInput(
    (input, key) => {
      if (input === "q" || (key.ctrl && input === "c")) {
        props.onQuit();
        return;
      }

      const move = moveOf(input, key);
      if (move === undefined) return;

      scroll.move(move, fleet);
      redraw();
    },
    { isActive: props.focused ?? true },
  );

  // Wrapped by ink, so its height is known and the frame is erased whole.
  return (
    <Box flexDirection="column">
      {banner !== undefined && (
        <Text
          {...terminalStyle("warning", props.colour, props.palette)}
          bold={props.colour}
        >
          {banner}
        </Text>
      )}
      {/* Cut at the budget: a node taller than the window is drawn alone,
          and the frame must still stay below the window's height. */}
      {total === 0 ? (
        <Text
          {...terminalStyle(undefined, props.colour, props.palette)}
          wrap="truncate"
        >
          {outage ? "No nodes in last snapshot" : "No nodes enabled"}
        </Text>
      ) : (
        <StatusTable
          state={state}
          details="compact"
          colour={props.colour}
          palette={props.palette}
          visible={{ first, count }}
          height={1 + Math.min(drawnHeight, Math.max(0, fleet.budget))}
        />
      )}
      <Box marginTop={1} flexDirection="column">
        <Text {...terminalStyle("muted", props.colour, props.palette)}>
          {footerText(
            first + 1,
            first + count,
            state,
            outage === undefined,
            tail,
          )}
        </Text>
        <WatchActions
          lines={actionLines}
          colour={props.colour}
          palette={props.palette}
        />
      </Box>
    </Box>
  );
}

// `nodes 1–18 of 200 · 3 critical, 12 warn`: where the window is, and
// what is wrong across the whole fleet, the part not drawn included.
function footerText(
  from: number,
  to: number,
  state: StateResponse,
  hasCurrentState: boolean,
  tail: string,
): string {
  const total = state.nodes.length;
  if (total === 0)
    return hasCurrentState ? tail : `current node state unknown · ${tail}`;
  const range = `nodes ${from}–${to} of ${total}`;
  if (!hasCurrentState)
    return `${range} · current node state unknown · ${tail}`;
  const counts = TROUBLE.map((status) => ({
    status,
    count: state.nodes.filter((node) => node.status === status).length,
  })).filter((each) => each.count > 0);
  const trouble =
    counts.length === 0
      ? "all ok"
      : counts.map((each) => `${each.count} ${each.status}`).join(", ");
  return `${range} · ${trouble} · ${tail}`;
}
