import type { MonitorEvent } from "./gh-monitor";

/** How long a recovery must hold before the session hears of it. */
export const STEADY_MS = 5 * 60_000;

/** How long the CLI may be cut off from its daemon before the session hears. */
export const RECONNECT_GRACE_MS = 2 * 60_000;

/** One-shot timers, replaced in tests. */
export interface Timers {
  /** Runs `run` after `ms`, and returns a function that cancels it. */
  after(ms: number, run: () => void): () => void;
}

const realTimers: Timers = {
  after(ms, run) {
    const timer = setTimeout(run, ms);
    return () => clearTimeout(timer);
  },
};

interface Episode {
  /** The session was told of this episode's start. */
  told: boolean;
  /** Recoveries seen since the start was told, the latest last. */
  recoveries: MonitorEvent[];
  cancel?: () => void;
}

/**
 * Decides which `degraded` notices of one watch reach the session.
 *
 * Every notice that reaches a session wakes it and costs a model turn. The
 * rules, per surface:
 *
 * - The first notice of an episode is relayed. The rest are not, whatever
 *   other events arrive in between.
 * - A recovery is relayed once it has held for STEADY_MS. A new failure before
 *   that continues the episode, so a surface that flaps gives one notice.
 * - `connection: "lost"` is the CLI's own link to its daemon, which it restores
 *   by itself within seconds when the daemon restarts. It is relayed only when
 *   it lasts for RECONNECT_GRACE_MS.
 *
 * Every other event is relayed at once.
 */
export class NoticeGate {
  private readonly episodes = new Map<string, Episode>();
  private closed = false;

  constructor(
    private readonly relay: (event: MonitorEvent) => void,
    private readonly timers: Timers = realTimers,
  ) {}

  push(event: MonitorEvent): void {
    if (this.closed) {
      return;
    }
    if (event.type !== "degraded") {
      this.relay(event);
      return;
    }
    const surface = surfaceOf(event);
    if (surface === undefined) {
      // A diagnostic about the watch itself. No later notice ends it, so its
      // text is what makes it new.
      const key = `text:${event.message ?? ""}`;
      if (!this.episodes.has(key)) {
        this.episodes.set(key, { told: true, recoveries: [] });
        this.relay(event);
      }
    } else if (isRecovery(event)) {
      this.recovered(surface, event);
    } else {
      this.failed(surface, event);
    }
  }

  /** Drops everything pending. Nothing is relayed after this. */
  close(): void {
    this.closed = true;
    for (const episode of this.episodes.values()) {
      episode.cancel?.();
    }
    this.episodes.clear();
  }

  private failed(surface: string, event: MonitorEvent): void {
    const open = this.episodes.get(surface);
    if (open?.told) {
      open.cancel?.();
      open.cancel = undefined;
      return;
    }
    if (open) {
      return; // still inside its grace period
    }
    const episode: Episode = { told: false, recoveries: [] };
    this.episodes.set(surface, episode);
    const tell = () => {
      episode.cancel = undefined;
      episode.told = true;
      this.relay(event);
    };
    if (event.connection === "lost") {
      episode.cancel = this.timers.after(RECONNECT_GRACE_MS, tell);
    } else {
      tell();
    }
  }

  private recovered(surface: string, event: MonitorEvent): void {
    const episode = this.episodes.get(surface);
    if (!episode) {
      return; // the session never heard that anything was wrong
    }
    episode.cancel?.();
    if (!episode.told) {
      this.episodes.delete(surface);
      return;
    }
    // The first and the latest are enough to state the whole episode.
    episode.recoveries = [...episode.recoveries.slice(0, 1), event];
    episode.cancel = this.timers.after(STEADY_MS, () => {
      this.episodes.delete(surface);
      this.relay(closing(episode.recoveries));
    });
  }
}

/**
 * The notice that ends an episode: the latest recovery. A recovery can state a
 * window whose events were missed, so when earlier ones did not hold, the
 * notice quotes the first, where the episode's gaps begin.
 */
function closing(recoveries: MonitorEvent[]): MonitorEvent {
  const last = recoveries[recoveries.length - 1]!;
  const first = recoveries[0]!;
  if (first === last || first.message === last.message) {
    return last;
  }
  const note = `It failed again after earlier recoveries. The first was: ${first.message ?? ""}`;
  return { ...last, detail: last.detail ? `${last.detail}\n\n${note}` : note };
}

/** Every recovery the CLI announces carries this mark. */
function isRecovery(event: MonitorEvent): boolean {
  return event.connection === "restored" || (event.message ?? "").includes("✅");
}

/**
 * The part of the watch a degraded notice is about, or undefined for a notice
 * about nothing that can recover.
 *
 * The CLI's output has no surface field up to v1.34.1, so the message decides.
 */
function surfaceOf(event: MonitorEvent): string | undefined {
  if (event.connection) {
    return "daemon connection";
  }
  if (event.degraded_surface) {
    return event.degraded_surface;
  }
  const message = event.message ?? "";
  const named = message.match(/API (?:degraded|recovered) \(([^)]+)\)/);
  if (named) {
    return named[1];
  }
  return MESSAGES.find(([pattern]) => pattern.test(message))?.[1];
}

const MESSAGES: Array<[RegExp, string]> = [
  [/broker (?:transport|connection)/, "broker"],
  [/sub-daemon \S+ (?:has received no events|receives events again)/, "broker"],
  [/polling (?:paused|resumed) on/, "rate-limit-floor"],
  [/reading PR state over/, "rest mode"],
  [/GraphQL budget/, "graphql budget"],
];
