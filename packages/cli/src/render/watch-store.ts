import type { StateResponse } from "@ephorate/core";
import { ApiError } from "../api-client";
import type { Notify } from "../notify/desktop-notifier";
import type { PlaySound } from "../notify/desktop-sound";
import {
  describeTransition,
  isWorthNotifying,
  type NotifyLevel,
  SUMMARY_FROM,
  summarizeTransitions,
  type Transition,
  transitionsBetween,
} from "../notify/transitions";
import type { CollectorAddress } from "../remote-version";
import { clock } from "./clock";

/** What `watch` needs of `ApiClient`; a test stands in a fake. */
export interface WatchSource extends CollectorAddress {
  apiUrl: string;
  state(): Promise<StateResponse>;
}

interface Outage {
  sinceMs: number;
  message: string;
  kind: "unreachable" | "incompatible" | "unreadable" | "rejected";
}

const OUTAGE_NOTICE = {
  unreachable: "ephor: collector unreachable",
  incompatible: "ephor: collector needs an update",
  unreadable: "ephor: collector response unreadable",
  rejected: "ephor: collector API request rejected",
} as const;

interface WatchSnapshot {
  state: StateResponse;
  /** Epoch milliseconds of the last successful poll. */
  updatedMs: number;
  outage: Outage | undefined;
  /** Why desktop notifications stopped, after the first one that failed. */
  notificationsFailed: string | undefined;
  soundFailed: string | undefined;
}

interface WatchStoreOptions {
  source: WatchSource;
  /** Fetched before the first frame: a failure there is the command's. */
  initial: StateResponse;
  intervalMs: number;
  /** Epoch milliseconds. */
  now: () => number;
  /** A desktop notification per node whose status changed; off if unset. */
  notify?: Notify | undefined;
  playSound?: PlaySound | undefined;
  /** Which changes notify; the collector going and coming back always do. */
  notifyOn?: NotifyLevel | undefined;
}

/**
 * The polling loop, outside React: the view is remounted on every window
 * resize, and the last table and the outage must survive that. A poll
 * that fails keeps the last state and records since when.
 */
export class WatchStore {
  private snapshot: WatchSnapshot;
  private readonly listeners = new Set<() => void>();
  private timer: NodeJS.Timeout | undefined;
  private stopped = false;
  private readonly soundLifetime = new AbortController();
  private playingSound = false;

  constructor(private readonly options: WatchStoreOptions) {
    this.snapshot = {
      state: options.initial,
      updatedMs: options.now(),
      outage: undefined,
      notificationsFailed: undefined,
      soundFailed: undefined,
    };
  }

  /** The same object until something changes: `useSyncExternalStore`. */
  read = (): WatchSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);

    return () => void this.listeners.delete(listener);
  };

  start(): void {
    this.timer = setTimeout(() => void this.poll(), this.options.intervalMs);
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    this.soundLifetime.abort();
  }

  private async poll(): Promise<void> {
    const { source, now, intervalMs } = this.options;

    try {
      const state = await source.state();
      if (this.stopped) return;

      const previous = this.snapshot.state;
      const outage = this.snapshot.outage;
      this.publish({
        ...this.snapshot,
        state,
        updatedMs: now(),
        outage: undefined,
      });

      const messages = transitionMessages(
        previous,
        state,
        this.options.notifyOn ?? "warn",
      );
      if (outage !== undefined) {
        messages.unshift({
          title: "ephor: collector back",
          body: `${source.displayApiUrl ?? source.apiUrl} answers again, no usable state since ${clock(outage.sinceMs)}`,
        });
      }
      void this.announce(messages);
    } catch (error) {
      if (this.stopped) return;

      // The first failure dates the interruption. The diagnostic can change
      // if, for example, a rebooted collector rejects the client's token.
      const previous = this.snapshot.outage;
      const kind = outageKind(error);
      const message = error instanceof Error ? error.message : String(error);
      if (previous?.kind !== kind || previous.message !== message) {
        this.publish({
          ...this.snapshot,
          outage: { sinceMs: previous?.sinceMs ?? now(), message, kind },
        });
      }
      if (previous === undefined) {
        void this.announce([
          {
            title: OUTAGE_NOTICE[kind],
            body: firstLine(error),
          },
        ]);
      }
    }

    this.timer = setTimeout(() => void this.poll(), intervalMs);
  }

  // One at a time, and the first failure switches notifications off: a
  // missing `notify-send` must not fail once per node, and the footer
  // says why once.
  private async announce(messages: readonly Message[]): Promise<void> {
    void this.announceSound(messages);
    const { notify, playSound } = this.options;
    if (notify === undefined) return;

    let requestedSound = false;
    for (const { title, body, sound = false } of messages) {
      if (this.stopped || this.snapshot.notificationsFailed !== undefined) {
        return;
      }

      try {
        const requestSound: boolean =
          sound &&
          !requestedSound &&
          (playSound === undefined || this.snapshot.soundFailed !== undefined);
        requestedSound ||= requestSound;
        await notify(title, body, requestSound);
      } catch (error) {
        if (this.stopped) return;

        this.publish({
          ...this.snapshot,
          notificationsFailed: firstLine(error),
        });
      }
    }
  }

  private async announceSound(messages: readonly Message[]): Promise<void> {
    const { playSound } = this.options;
    if (
      this.stopped ||
      playSound === undefined ||
      this.playingSound ||
      this.snapshot.soundFailed !== undefined ||
      !messages.some(({ sound }) => sound)
    )
      return;

    this.playingSound = true;
    try {
      await playSound(this.soundLifetime.signal);
    } catch (error) {
      if (!this.stopped)
        this.publish({ ...this.snapshot, soundFailed: firstLine(error) });
    } finally {
      this.playingSound = false;
    }
  }

  private publish(snapshot: WatchSnapshot): void {
    this.snapshot = snapshot;
    for (const listener of this.listeners) listener();
  }
}

function outageKind(error: unknown): Outage["kind"] {
  if (!(error instanceof ApiError)) return "unreachable";
  switch (error.failure) {
    case "incompatible":
      return "incompatible";
    case "bad-answer":
      return "unreadable";
    case "unauthorized":
    case "rejected":
      return "rejected";
    default:
      return "unreachable";
  }
}

/** `execFile` echoes the whole command and stderr; the footer has a line. */
function firstLine(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);

  return (message.split("\n")[0] ?? message).slice(0, 80);
}

interface Message {
  title: string;
  body: string;
  sound?: boolean;
}

// A burst (200 nodes after a restart) is one summary, counted after the
// level's filter: forty nodes into warn under `critical` say nothing.
function transitionMessages(
  previous: StateResponse,
  next: StateResponse,
  level: NotifyLevel,
): Message[] {
  const transitions = transitionsBetween(previous, next).filter((transition) =>
    isWorthNotifying(transition, level),
  );
  const hasSound = ({ to }: Transition) => to === "warn" || to === "critical";

  return transitions.length >= SUMMARY_FROM
    ? [
        {
          ...summarizeTransitions(transitions),
          sound: transitions.some(hasSound),
        },
      ]
    : transitions.map((transition) => ({
        ...describeTransition(transition),
        sound: hasSound(transition),
      }));
}
