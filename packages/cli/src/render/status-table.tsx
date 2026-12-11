import {
  type Acknowledgement,
  type DecisiveCount,
  endpointMetric,
  endpointProblemReason,
  formatDuration,
  type MetricStatus,
  type MetricView,
  type NodeState,
  REACHABILITY_VERDICT_METRIC,
  STATUS_RANK,
  type StateResponse,
} from "@ephorate/core";
import { Box, Text } from "ink";
import type { ReactElement } from "react";
import wrapAnsi from "wrap-ansi";
import { isPortLabel } from "../state-response";
import { terminalText } from "./journal-text";
import { type TerminalRole, terminalStyle } from "./terminal-style";
import type { WatchPalette } from "./watch-theme";

interface StatusTableProps {
  state: StateResponse;
  details?: DetailsMode;
  /** See `colourEnabled`. */
  colour: boolean;
  palette?: WatchPalette | undefined;
  /** Of the ordered nodes, the ones drawn; all when absent. */
  visible?: { first: number; count: number } | undefined;
  /** Height of watch's viewport; absent in a one-shot table. */
  height?: number;
}

type DetailsMode = "full" | "compact";
type Endpoint = NonNullable<NodeState["endpoints"]>[number];

interface Cell {
  text: string;
  ageSeconds?: number | undefined;
  /** Paints the value: a stale `down` is still a red `down`. */
  role?: TerminalRole | undefined;
  /** Paints the age. */
  stale: boolean;
}

/** Drawn when any node has the probe; a dash on the nodes that do not. */
interface Column {
  title: string;
  probe: string;
  read: (node: NodeState) => Cell | undefined;
}

const NEVER_ARRIVED = "-";
const GAP = 2;
const ACK_INDENT = " ".repeat(GAP);
const REASON_INDENT = 4;
const REASON_MARKER = "– ";
const GENERIC_PORT_ISSUE = "system.ports reports a problem";

// Metric ids are named here and nowhere else in the client.
const COLUMNS: readonly Column[] = [
  {
    title: "REACH",
    probe: "reachability",
    read: (node) => {
      if (node.endpoints?.length) return reachabilityCell(node, node.endpoints);
      const view = metricView(node, REACHABILITY_VERDICT_METRIC);
      const verdict = node.reachability ?? "unknown";
      return (
        view &&
        cellFromView(view, verdict, verdict === "ok" && view.status !== "stale")
      );
    },
  },
  percentColumn("LOAD", "system", "system.load_percent"),
  percentColumn("MEM", "system", "system.mem_percent"),
  percentColumn("DISK", "system", "system.disk_percent"),
  {
    title: "TRAFFIC",
    probe: "system",
    read: (node) =>
      trafficCell(
        {
          received: metricView(node, "system.received_mbps"),
          sent: metricView(node, "system.sent_mbps"),
        },
        {
          received: metricView(node, "system.received_percent"),
          sent: metricView(node, "system.sent_percent"),
        },
      ),
  },
  {
    title: "PORTS",
    probe: "system",
    read: (node) => {
      const view = metricView(node, "system.ports");

      return view && cellFromView(view, portsText(view));
    },
  },
];

const ROLE_BY_STATUS: Readonly<Record<MetricStatus, TerminalRole | undefined>> =
  {
    ok: undefined,
    warn: "warning",
    stale: "warning",
    critical: "critical",
    unknown: "muted",
  };

// Two lines per node, the values and their ages, then its acknowledgement,
// not dimmed, then one line per reason. `!` before the name survives
// without colour; an acknowledgement changes neither.
export function StatusTable({
  state,
  details = "full",
  colour,
  palette,
  visible,
  height,
}: StatusTableProps): ReactElement {
  // Widths from every node, so scrolling cannot move a column.
  const { columns, rows: allRows, widths } = layoutTable(state, details);
  const rows =
    visible === undefined
      ? allRows
      : allRows.slice(visible.first, visible.first + visible.count);
  const keys = ["NODE", ...columns.map((column) => column.title)];
  const textStyle = terminalStyle(undefined, colour, palette);

  // Clip both axes here: Ink uses the innermost clipping rectangle.
  return (
    <Box
      flexDirection="column"
      height={height}
      overflowX="hidden"
      overflowY={height === undefined ? "visible" : "hidden"}
    >
      <Line
        cells={[
          { text: "NODE" },
          ...columns.map((column) => ({ text: column.title })),
        ]}
        widths={widths}
        keys={keys}
        colour={colour}
        palette={palette}
      />
      {/* Give reasons their full height; watch's viewport clips the bottom. */}
      {rows.map((row) => (
        <Box key={row.nodeName} flexDirection="column" flexShrink={0}>
          <Line
            cells={[row.nameCell, ...row.values]}
            widths={widths}
            keys={keys}
            colour={colour}
            palette={palette}
          />
          {row.ages.some((cell) => cell.text !== "") && (
            <Line
              cells={[{ text: "" }, ...row.ages]}
              widths={widths}
              keys={keys}
              colour={colour}
              palette={palette}
            />
          )}
          {row.acknowledgement !== undefined && (
            <Text {...textStyle}>{`${ACK_INDENT}${row.acknowledgement}`}</Text>
          )}
          {row.reasons.length > 0 && (
            <Box flexDirection="column" paddingLeft={REASON_INDENT}>
              {row.reasons.map((reason, index) => (
                <Box key={index}>
                  <Box width={REASON_MARKER.length} flexShrink={0}>
                    <Text {...textStyle}>{REASON_MARKER}</Text>
                  </Box>
                  <Text>
                    {reason.map(({ text, role }, part) => (
                      <Text
                        key={part}
                        {...terminalStyle(role ?? "muted", colour, palette)}
                      >
                        {text}
                      </Text>
                    ))}
                  </Text>
                </Box>
              ))}
            </Box>
          )}
        </Box>
      ))}
    </Box>
  );
}

// Ink wraps a `Text` with wrap-ansi, `{ trim: false, hard: true }`
// (ink/build/wrap-text.js); counting the same way gives the height exact.
export function wrappedHeight(text: string, columns: number): number {
  return wrapAnsi(text, columns, { trim: false, hard: true }).split("\n")
    .length;
}

/** Each node's lines at `columns` wide, in the table's order. */
export function nodeHeights(
  state: StateResponse,
  columns: number,
  details: DetailsMode = "full",
): { nodeName: string; height: number }[] {
  const reasonColumns = Math.max(
    1,
    columns - REASON_INDENT - REASON_MARKER.length,
  );
  return layoutTable(state, details).rows.map((row) => {
    let height = 1;
    if (row.ages.some((cell) => cell.text !== "")) height += 1;
    if (row.acknowledgement !== undefined) {
      height += wrappedHeight(`${ACK_INDENT}${row.acknowledgement}`, columns);
    }
    for (const reason of row.reasons) {
      height += wrappedHeight(reasonText(reason), reasonColumns);
    }

    return { nodeName: row.nodeName, height };
  });
}

/** The widest line: ink lays out a cell per column per line, so no more. */
export function statusTableWidth(state: StateResponse): number {
  const { columns, rows, widths } = layoutTable(state);
  const lineWidth =
    widths.reduce((sum, width) => sum + width, 0) + GAP * columns.length;
  return Math.max(
    lineWidth,
    ...rows.flatMap(({ reasons, acknowledgement }) => [
      ...reasons.map(
        (reason) =>
          REASON_INDENT + REASON_MARKER.length + reasonText(reason).length,
      ),
      acknowledgement === undefined
        ? 0
        : ACK_INDENT.length + acknowledgement.length,
    ]),
  );
}

interface Layout {
  columns: readonly Column[];
  rows: Row[];
  /** NODE first, then one per drawn column. */
  widths: number[];
}

function layoutTable(
  state: StateResponse,
  details: DetailsMode = "full",
): Layout {
  const columns = COLUMNS.filter(
    (column) =>
      (details === "full" || column.title !== "PORTS") &&
      state.nodes.some((node) => node.probes.includes(column.probe)),
  );
  const rows = [...state.nodes]
    .sort(worstFirst)
    .map((node) => buildRow(node, columns, state.now, details));

  // From the plain text, so colour cannot move a column.
  const widths = [
    Math.max("NODE".length, ...rows.map((row) => row.nameCell.text.length)),
    ...columns.map((column, index) =>
      Math.max(
        column.title.length,
        ...rows.map((row) =>
          Math.max(
            row.values[index]?.text.length ?? 0,
            row.ages[index]?.text.length ?? 0,
          ),
        ),
      ),
    ),
  ];

  return { columns, rows, widths };
}

// Worst first, so a fleet's trouble is at the top; then by name, compared
// by code unit: a locale would order `B` and `b` differently per machine.
function worstFirst(left: NodeState, right: NodeState): number {
  const byStatus = STATUS_RANK[right.status] - STATUS_RANK[left.status];
  if (byStatus !== 0) return byStatus;

  return left.name < right.name ? -1 : left.name > right.name ? 1 : 0;
}

interface TableCell {
  text: string;
  role?: TerminalRole | undefined;
}

function reasonText(parts: readonly TableCell[]): string {
  return parts.map(({ text }) => text).join("");
}

// The last cell is not padded, so no line ends in spaces. Cells never
// shrink or wrap: in a window narrower than the table, `watch` cuts the
// right columns off instead of stacking every cell letter by letter.
function Line({
  cells,
  widths,
  keys,
  colour,
  palette,
}: {
  cells: readonly TableCell[];
  widths: readonly number[];
  keys: readonly string[];
  colour: boolean;
  palette: WatchPalette | undefined;
}): ReactElement {
  return (
    // Not shrunk either: in `watch`'s cut box a squeezed line drew over the
    // one above it.
    <Box flexDirection="row" flexShrink={0}>
      {cells.map(({ text, role }, index) => (
        <Box
          key={keys[index]}
          {...(index < cells.length - 1
            ? { width: widths[index] ?? 0, marginRight: GAP }
            : {})}
          flexShrink={0}
        >
          <Text {...terminalStyle(role, colour, palette)} wrap="truncate">
            {text}
          </Text>
        </Box>
      ))}
    </Box>
  );
}

interface Row {
  nodeName: string;
  nameCell: TableCell;
  values: TableCell[];
  ages: TableCell[];
  acknowledgement?: string;
  reasons: TableCell[][];
}

// The value line is painted by what the value says, the age line by its
// staleness, the name by the node's status.
function buildRow(
  node: NodeState,
  columns: readonly Column[],
  now: number,
  details: DetailsMode,
): Row {
  const cells = columns.map((column) =>
    node.probes.includes(column.probe) ? column.read(node) : undefined,
  );

  const row: Row = {
    nodeName: node.name,
    nameCell: {
      text: `${node.status === "ok" ? "" : "! "}${terminalText(node.name)}`,
      role: node.status === "unknown" ? undefined : ROLE_BY_STATUS[node.status],
    },
    values: cells.map((cell) =>
      cell ? { text: cell.text, role: cell.role } : { text: NEVER_ARRIVED },
    ),
    ages: cells.map((cell) =>
      cell?.ageSeconds !== undefined
        ? {
            text: `${cell.stale ? "stale " : ""}${formatDuration(cell.ageSeconds)}`,
            role: cell.stale ? "warning" : "muted",
          }
        : { text: "" },
    ),
    reasons: reasonsFor(node, details).map((reason) =>
      reason.map((part) => ({
        ...part,
        text: terminalText(part.text),
      })),
    ),
  };
  if (node.acknowledged !== undefined) {
    row.acknowledgement = acknowledgementText(node.acknowledged, now);
  }

  return row;
}

function reasonsFor(node: NodeState, details: DetailsMode): TableCell[][] {
  const endpoints = node.endpoints ?? [];
  const compact = details === "compact";
  const displayedEndpoints = compact
    ? endpoints.filter(needsEndpointDetail)
    : endpoints;
  const repeatedReasons = new Set(
    displayedEndpoints
      .filter((endpoint) => compact || endpoint.error !== undefined)
      .map(endpointProblemReason),
  );
  const portIssue = compact ? portIssueReason(node) : undefined;
  if (portIssue !== undefined) repeatedReasons.add(GENERIC_PORT_ISSUE);
  return [
    ...node.reasons
      .filter((reason) => {
        if (repeatedReasons.has(reason)) return false;
        const [, kind, detail] =
          /^reachability probe failing: (\S+) \((.*)\)$/s.exec(reason) ?? [];
        if (kind === undefined || detail === undefined) return true;
        const attemptDetail =
          kind === "bad_response"
            ? detail.replace(/^status: (\d{3})$/, "HTTP $1")
            : detail;
        return !displayedEndpoints.some(
          ({ error }) =>
            error === `${kind}: ${detail}` ||
            error === `${kind}: ${attemptDetail}`,
        );
      })
      .map((reason) => [
        { text: compact ? compactNodeReason(reason) : reason },
      ]),
    ...(portIssue === undefined ? [] : [[{ text: portIssue }]]),
    ...displayedEndpoints.flatMap((endpoint) =>
      endpointReasons(node, endpoint, details),
    ),
  ];
}

function portIssueReason(node: NodeState): string | undefined {
  if (!node.probes.includes("system")) return undefined;
  const ports = metricView(node, "system.ports");
  if (
    ports?.ok !== false ||
    node.reasons.some((reason) => reason.startsWith("system.ports:"))
  )
    return undefined;
  const detail =
    typeof ports.meta?.detail === "string" && ports.meta.detail
      ? ports.meta.detail
      : portsText(ports);
  if (detail === "!" && node.reasons.includes(GENERIC_PORT_ISSUE))
    return undefined;
  const age =
    ports.status === "stale"
      ? ` (stale${ports.ageSeconds === undefined ? "" : ` ${formatDuration(ports.ageSeconds)}`})`
      : "";
  return `ports · ${detail === "!" ? "check failed" : detail}${age}`;
}

function needsEndpointDetail(endpoint: Endpoint): boolean {
  return (
    endpoint.status !== "ok" ||
    endpoint.verdict !== "ok" ||
    endpoint.error !== undefined ||
    endpoint.regions.length === 0 ||
    endpoint.regions.some(({ total, passed }) => total === 0 || passed < total)
  );
}

function compactNodeReason(reason: string): string {
  const [, value, comparison, severity, bound] =
    /^system\.disk_percent is (\S+), (above|below) the (warn|critical) threshold of (\S+)$/.exec(
      reason,
    ) ?? [];
  if (value === undefined) return reason;
  return `disk · ${value}% ${comparison} ${severity === "warn" ? "warning" : severity} threshold of ${bound}%`;
}

function reachabilityCell(
  node: NodeState,
  endpoints: NonNullable<NodeState["endpoints"]>,
): Cell {
  if (endpoints.every(({ transport }) => transport === "udp")) {
    return { text: "not measured", role: "muted", stale: false };
  }
  const verdict = node.reachability ?? "unknown";
  const measured = endpoints.filter(({ verdict }) => verdict !== null);
  const fresh = measured.filter(({ status }) => status !== "stale");
  // With a failed attempt, only date a fresh measurement of this verdict.
  const ageSources = endpoints.some(({ error }) => error !== undefined)
    ? fresh.filter(
        (endpoint) =>
          endpoint.error === undefined && endpoint.verdict === verdict,
      )
    : fresh.length > 0
      ? fresh
      : measured;
  const ages = ageSources.flatMap(({ ageSeconds }) =>
    ageSeconds === undefined ? [] : [ageSeconds],
  );
  return {
    text: verdict,
    ageSeconds: ages.length > 0 ? Math.max(...ages) : undefined,
    role:
      verdict === "down" || verdict === "blocked"
        ? "critical"
        : verdict === "partial"
          ? "warning"
          : verdict === "ok"
            ? "success"
            : "muted",
    stale: fresh.length === 0 && measured.length > 0,
  };
}

function endpointReasons(
  node: NodeState,
  endpoint: Endpoint,
  details: DetailsMode,
): TableCell[][] {
  const method = endpoint.transport.toUpperCase();
  const label = `${endpoint.name} · ${method} ${endpoint.destination}`;
  if (endpoint.error !== undefined)
    return failedEndpointReasons(
      node,
      endpoint,
      label,
      endpoint.error,
      details,
    );

  const freshness =
    endpoint.status === "stale"
      ? details === "compact" && endpoint.ageSeconds !== undefined
        ? ` (stale ${formatDuration(endpoint.ageSeconds)})`
        : " (stale)"
      : "";
  if (endpoint.verdict === null) {
    const detail = endpoint.reason ?? "no measurement yet";
    const age = details === "compact" ? freshness : "";
    return [[{ text: `${label} · not measured${age}: ${detail}` }]];
  }

  const evidence = coverageText(endpoint.regions, details);
  const result =
    evidence === ""
      ? "no regional result"
      : details === "compact"
        ? evidence
        : `${method === "TCP" ? "TCP connections" : "HTTPS successes"}: ${evidence}`;
  const separator = details === "compact" ? " · " : ": ";
  return [
    [
      { text: `${label} · ` },
      endpointVerdictCell(endpoint.verdict),
      { text: `${freshness}${separator}${result}` },
    ],
    ...rejectedResultReasons(endpoint.regions),
  ];
}

function failedEndpointReasons(
  node: NodeState,
  endpoint: Endpoint,
  label: string,
  error: string,
  details: DetailsMode,
): TableCell[][] {
  const attempt = metricView(node, endpointMetric(endpoint.name, "attempt"));
  const saved = metricView(node, endpointMetric(endpoint.name, "verdict"));
  const attemptedRegions = endpoint.attemptRegions ?? [];
  const attemptCoverage = coverageText(attemptedRegions, details);
  const savedCoverage = coverageText(endpoint.regions, details);
  const stale = saved?.status === "stale" ? " (stale)" : "";
  const lastResult: TableCell[] =
    endpoint.verdict === null
      ? [{ text: "No usable result yet." }]
      : [
          { text: `Last usable result${ageAgo(saved)}: ` },
          endpointVerdictCell(endpoint.verdict),
          { text: `${stale}${savedCoverage ? ` · ${savedCoverage}` : ""}` },
        ];
  return [
    [{ text: label }],
    [
      {
        text: `Last attempt${ageAgo(attempt)}: ${error.replace(/^bad_response: /, "")}${attemptCoverage ? ` · ${attemptCoverage}` : ""}`,
      },
    ],
    ...rejectedResultReasons(attemptedRegions),
    lastResult,
    ...(endpoint.verdict === null
      ? []
      : rejectedResultReasons(endpoint.regions, "Previous result · ")),
  ];
}

function endpointVerdictCell(
  verdict: NonNullable<Endpoint["verdict"]>,
): TableCell {
  return {
    text: verdict,
    role: verdict === "down" || verdict === "blocked" ? "critical" : undefined,
  };
}

function ageAgo(view: MetricView | undefined): string {
  return view?.ageSeconds === undefined
    ? ""
    : ` ${formatDuration(view.ageSeconds)} ago`;
}

function rejectedResultReasons(
  countries: readonly DecisiveCount[],
  prefix = "",
): TableCell[][] {
  return countries.flatMap(({ region, invalid }) =>
    invalid === undefined
      ? []
      : [
          [
            {
              text: `${prefix}${invalid} ${region.toUpperCase()} ${invalid === 1 ? "result" : "results"} rejected: invalid response from check-host`,
            },
          ],
        ],
  );
}

function coverageText(
  countries: readonly DecisiveCount[],
  details: DetailsMode,
): string {
  return countries
    .map(({ region, method, passed, total, required, reported, invalid }) => {
      const country = details === "compact" ? region.toUpperCase() : region;
      const control = required ? "" : " (control)";
      const label = `${country}${control}`;
      if (total === 0) return `${label}: no provider points`;
      if (reported === 0) {
        const results =
          invalid === undefined ? "no results" : "no usable results";
        return details === "compact"
          ? `${label}: ${results} (${total} selected)`
          : `${label}: ${results} from ${total} selected ${total === 1 ? "point" : "points"}`;
      }
      const coverage =
        reported === undefined
          ? ""
          : ` (${reported}/${total} ${invalid === undefined ? "reported" : "usable"})`;
      if (details === "compact") {
        const outcome = method === "http" ? " succeeded" : " connected";
        return `${country} ${passed}/${reported ?? total}${invalid === undefined ? "" : outcome}${control}${coverage}`;
      }
      return `${label} ${passed}/${reported ?? total} reporting points${coverage}`;
    })
    .join(", ");
}

// Ages by the collector's clock, `now` from its answer: a bastion's clock
// and the PC's may differ.
function acknowledgementText(
  acknowledgement: Acknowledgement,
  now: number,
): string {
  const parts = [
    `acknowledged ${formatDuration(now - acknowledgement.since)} ago`,
  ];
  if (acknowledgement.untilOk) parts.push("until ok");
  if (acknowledgement.until !== undefined) {
    parts.push(`${formatDuration(acknowledgement.until - now)} left`);
  }
  const note =
    acknowledgement.note === undefined
      ? ""
      : `: ${terminalText(acknowledgement.note)}`;

  return `${parts.join(", ")}${note}`;
}

function percentColumn(title: string, probe: string, metric: string): Column {
  return {
    title,
    probe,
    read: (node) => {
      const view = metricView(node, metric);
      const value = finiteValue(view?.value);

      return (
        view &&
        cellFromView(view, value === undefined ? "?" : `${Math.round(value)}%`)
      );
    },
  };
}

interface TrafficViews {
  received: MetricView | undefined;
  sent: MetricView | undefined;
}

// One unit for the column, so rows compare without reading M or G. The
// percent of the promised port is the fuller side's, its arrow saying
// which; the tint is the worst of all four: a threshold may sit on any.
function trafficCell(
  rates: TrafficViews,
  percents: TrafficViews,
): Cell | undefined {
  if (rates.received === undefined && rates.sent === undefined) {
    return undefined;
  }

  const views = [
    rates.received,
    rates.sent,
    percents.received,
    percents.sent,
  ].filter((view) => view !== undefined);
  const worse = views.reduce((left, right) =>
    STATUS_RANK[right.severity] > STATUS_RANK[left.severity] ? right : left,
  );
  const ages = views.flatMap((view) =>
    view.ageSeconds === undefined ? [] : [view.ageSeconds],
  );

  return {
    text:
      `↓${mbpsText(rates.received?.value)} ↑${mbpsText(rates.sent?.value)} ` +
      `Mbit/s${fullestPercentText(percents)}`,
    ageSeconds: ages.length > 0 ? Math.max(...ages) : undefined,
    role: ROLE_BY_STATUS[worse.severity],
    stale: views.some((view) => view.status === "stale"),
  };
}

/** ` ↑85%`, or nothing without a bandwidth in the config. */
function fullestPercentText(percents: TrafficViews): string {
  const received = finiteValue(percents.received?.value);
  const sent = finiteValue(percents.sent?.value);
  if (received === undefined && sent === undefined) return "";

  return (sent ?? -1) > (received ?? -1)
    ? ` ↑${Math.round(sent ?? 0)}%`
    : ` ↓${Math.round(received ?? 0)}%`;
}

// A tenth below 10 (an idle node reads 0.3), whole above it; rounded to
// the tenth first, or 9.96 would print as 10.0.
function mbpsText(value: number | null | undefined): string {
  const mbps = finiteValue(value);
  if (mbps === undefined) return "?";

  const tenths = Math.round(mbps * 10) / 10;
  return tenths < 10 ? tenths.toFixed(1) : `${Math.round(tenths)}`;
}

function finiteValue(value: number | null | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

// What listens, for reference: without `ports` in the config nothing is
// compared; with them, the first thing wrong in the probe's own words.
function portsText(view: MetricView): string {
  if (view.ok !== false) {
    if (!Array.isArray(view.meta?.listening)) return "ok";

    const listening = stringListIn(view.meta, "listening");
    return listening.length > 0 ? cutShort("", listening) : "none";
  }

  const missing = stringListIn(view.meta, "missing");
  if (missing.length > 0) return cutShort("missing ", missing);

  const undeclared = stringListIn(view.meta, "undeclared");
  if (undeclared.length > 0) return cutShort("extra ", undeclared);

  if (typeof view.meta?.unreadable === "string") return "unreadable";

  return "!";
}

// One node's twenty ports widened the column for all, 153 characters a
// line. What is wrong reads in full under the node; the rest in --json.
export const PORTS_CELL_WIDTH = 24;

/** As many as fit with the count of the rest: `22, 53, 80 +17`. */
function cutShort(prefix: string, items: readonly string[]): string {
  for (let shown = items.length; shown > 1; shown -= 1) {
    const rest = items.length - shown;
    const text = `${prefix}${items.slice(0, shown).join(", ")}${rest > 0 ? ` +${rest}` : ""}`;
    if (text.length <= PORTS_CELL_WIDTH) return text;
  }

  // A label is the user's: even one item may not fit.
  const rest = items.length - 1;
  const suffix = rest > 0 ? ` +${rest}` : "";
  const room = PORTS_CELL_WIDTH - prefix.length - suffix.length;
  const first = items[0] ?? "";
  return `${prefix}${first.length <= room ? first : `${first.slice(0, room - 1)}…`}${suffix}`;
}

function stringListIn(
  meta: Record<string, unknown> | undefined,
  key: string,
): string[] {
  const value = meta?.[key];

  return Array.isArray(value)
    ? value.filter(isPortLabel).map((label) => terminalText(String(label)))
    : [];
}

function metricView(node: NodeState, metric: string): MetricView | undefined {
  return node.metrics.find((view) => view.metric === metric);
}

function cellFromView(
  view: MetricView,
  text: string,
  confirmsSuccess = false,
): Cell {
  return {
    text,
    ageSeconds: view.ageSeconds,
    role:
      confirmsSuccess && view.severity === "ok"
        ? "success"
        : ROLE_BY_STATUS[view.severity],
    stale: view.status === "stale",
  };
}
