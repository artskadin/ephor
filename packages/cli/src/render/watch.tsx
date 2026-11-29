import type { StateResponse } from "@ephorate/core";
import { Box, Text, useInput } from "ink";
import {
  type ReactElement,
  useEffect,
  useReducer,
  useSyncExternalStore,
} from "react";
import type { NotifyLevel } from "../notify/transitions";
import { collectorVersionWarning } from "../remote-version";
import { clock } from "./clock";
import type { JournalStore } from "./journal-store";
import { terminalText } from "./journal-text";
import { JournalView } from "./journal-view";
import type { Scroll } from "./scroll";
import { nodeHeights, StatusTable, wrappedHeight } from "./status-table";
import { moveOf } from "./watch-keys";
import type { WatchStore } from "./watch-store";

interface WatchProps {
  store: WatchStore;
  journal?: JournalStore | undefined;
  apiUrl: string;
  /** The ssh host of a collector elsewhere, named when its ephor differs. */
  remote?: string | undefined;
  colour: boolean;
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

export function Watch(props: WatchProps): ReactElement {
  return props.journal === undefined ? (
    <NodesWatch {...props} />
  ) : (
    <TabbedWatch {...props} journal={props.journal} />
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
    const { detail, active } = journal.read();
    if (detail) return;
    if (key.tab) journal.toggle();
    else if (input === "i") journal.openUnread();
    else if (!active && input === "r") journal.retryReads();
  });

  const modal = snapshot.detail !== undefined;
  const unread = snapshot.unreadCount ?? 0;
  const notice = unread > 0;
  const readError = modal ? undefined : snapshot.readError;
  return (
    <Box
      flexDirection="column"
      height={modal ? Math.max(1, props.rows - 1) : undefined}
      overflow="hidden"
    >
      {snapshot.active ? (
        <JournalView
          {...props}
          journal={journal}
          snapshot={snapshot}
          pane="list"
          focused={!modal}
        />
      ) : (
        <>
          <Text wrap="truncate">[Nodes] Journal · Tab switch</Text>
          {notice && (
            <Text wrap="truncate">
              {`${unread} unread ${unread === 1 ? "incident" : "incidents"} · i to open · Tab for Journal${
                !modal && snapshot.loading
                  ? " · Loading…"
                  : !modal && snapshot.error
                    ? ` · ${terminalText(snapshot.error)}`
                    : ""
              }`}
            </Text>
          )}
          {readError !== undefined && (
            <Text wrap="truncate">{`r retry · ${terminalText(readError)}`}</Text>
          )}
          <NodesWatch
            {...props}
            rows={
              props.rows - 1 - Number(notice) - Number(readError !== undefined)
            }
            focused={!modal}
          />
        </>
      )}
      {modal && <IncidentOverlay {...props} snapshot={snapshot} />}
    </Box>
  );
}

function IncidentOverlay(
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
  // Paint spaces first: the dialog is opaque in --plain too, without ANSI.
  const backdrop = Array.from({ length: height }, () => " ".repeat(width)).join(
    "\n",
  );
  return (
    <Box
      position="absolute"
      top={top}
      left={left}
      width={width}
      height={height}
      overflow="hidden"
    >
      <Text wrap="truncate">{backdrop}</Text>
      <Box
        position="absolute"
        top={0}
        left={0}
        width={width}
        height={height}
        borderStyle={framed ? "single" : undefined}
        flexDirection="column"
        overflow="hidden"
      >
        <JournalView
          {...props}
          pane="detail"
          focused
          columns={width - edges}
          rows={height - edges + 1}
        />
      </Box>
    </Box>
  );
}

/**
 * The status table over a `WatchStore`, as many nodes as the window holds,
 * with a footer saying which, how fresh, and how to scroll.
 */
function NodesWatch(props: WatchProps): ReactElement {
  const { store, apiUrl, scroll, columns } = props;
  const { state, updatedMs, outage, notificationsFailed } =
    useSyncExternalStore(store.subscribe, store.read);
  const [, redraw] = useReducer((count: number) => count + 1, 0);

  const versionWarning = collectorVersionWarning(
    { remote: props.remote, apiUrl },
    state.version,
  );
  const heights = nodeHeights(state, columns);
  const total = heights.length;
  const tail =
    (outage
      ? `collector at ${apiUrl} ` +
        (outage.isUnreadable
          ? "answers in a form this ephor cannot read"
          : "unreachable") +
        " since " +
        `${clock(outage.sinceMs)}, last update ${clock(updatedMs)}: ` +
        outage.message
      : `collector at ${apiUrl} · updated ${clock(updatedMs)} · q to quit`) +
    (props.notifyOn === "critical"
      ? " · notify: critical and stale only"
      : "") +
    (notificationsFailed === undefined
      ? ""
      : ` · notifications off: ${notificationsFailed}`) +
    // Its own lines: the command in it is to be copied.
    (versionWarning === undefined ? "" : `\n${versionWarning}`);

  // The footer's height is counted at its longest, every node number as
  // wide as the last. A frame as tall as the window makes ink wipe the
  // whole screen on every update (ink.js, `isFullscreen`): one line less.
  const footerHeight = wrappedHeight(
    footerText(total, total, total, state, true, tail),
    columns,
  );
  const fleet = {
    names: heights.map((each) => each.nodeName),
    heights: heights.map((each) => each.height),
    budget: props.rows - 1 - 1 - footerHeight - 1,
  };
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
      {/* Cut at the budget: a node taller than the window is drawn alone,
          and the frame must still stay below the window's height. */}
      <Box
        height={1 + Math.min(drawnHeight, Math.max(0, fleet.budget))}
        overflowY="hidden"
      >
        <StatusTable
          state={state}
          colour={props.colour}
          visible={{ first, count }}
        />
      </Box>
      <Box marginTop={1}>
        <Text dimColor={props.colour}>
          {footerText(
            first + 1,
            first + count,
            total,
            state,
            count < total,
            tail,
          )}
        </Text>
      </Box>
    </Box>
  );
}

// `nodes 1–18 of 200 · 3 critical, 12 warn`: where the window is, and
// what is wrong across the whole fleet, the part not drawn included.
function footerText(
  from: number,
  to: number,
  total: number,
  state: StateResponse,
  canScroll: boolean,
  tail: string,
): string {
  const range = total === 0 ? "no nodes" : `nodes ${from}–${to} of ${total}`;
  const counts = TROUBLE.map((status) => ({
    status,
    count: state.nodes.filter((node) => node.status === status).length,
  })).filter((each) => each.count > 0);
  const trouble =
    counts.length === 0
      ? "all ok"
      : counts.map((each) => `${each.count} ${each.status}`).join(", ");
  const keys = canScroll ? " · ↑↓ PgUp PgDn" : "";

  return `${range} · ${trouble}${keys} · ${tail}`;
}
