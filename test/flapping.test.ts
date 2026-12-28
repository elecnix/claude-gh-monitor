import { describe, expect, test } from "bun:test";

import type { MonitorEvent } from "../src/gh-monitor";
import { NoticeGate, type Timers } from "../src/notice-gate";

/** A clock the test moves by hand. */
class FakeTimers implements Timers {
  now = 0;
  private due: Array<{ at: number; run: () => void }> = [];

  after(ms: number, run: () => void): () => void {
    const entry = { at: this.now + ms, run };
    this.due.push(entry);
    return () => {
      this.due = this.due.filter((other) => other !== entry);
    };
  }

  advance(ms: number): void {
    const end = this.now + ms;
    for (;;) {
      // Looked up again each time, because a callback can cancel or add timers.
      const next = this.due.filter((e) => e.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!next) {
        break;
      }
      this.due = this.due.filter((other) => other !== next);
      this.now = next.at;
      next.run();
    }
    this.now = end;
  }

  get pending(): number {
    return this.due.length;
  }
}

const SECOND = 1000;
const MINUTE = 60 * SECOND;

const brokerDrop: MonitorEvent = {
  type: "degraded",
  message:
    "⚠️ API degraded (broker) on o/r#1: broker connection lost: websocket: close 1005 (no status)",
};
const brokerBack: MonitorEvent = {
  type: "degraded",
  message: "✅ API recovered (broker) on o/r#1",
};
const lost: MonitorEvent = {
  type: "degraded",
  message: "⚠️ API degraded (backend) on o/r#1: connection lost; reconnecting",
  connection: "lost",
};
const restored: MonitorEvent = {
  type: "degraded",
  message: "✅ reconnected; resuming the watch from where it left off",
  connection: "restored",
};
const comment: MonitorEvent = { type: "new-general-comments", message: "1 new comment" };
const firstPoll: MonitorEvent = { type: "first-poll", message: "ready" };

function gate() {
  const timers = new FakeTimers();
  const out: MonitorEvent[] = [];
  const subject = new NoticeGate((event) => out.push(event), timers);
  return {
    timers,
    out,
    subject,
    push: (...events: MonitorEvent[]) => events.forEach((e) => subject.push(e)),
    degraded: () => out.filter((e) => e.type === "degraded"),
  };
}

describe("NoticeGate", () => {
  for (const [name, between] of [
    ["nothing", []],
    ["a hidden first poll", [firstPoll]],
    ["a comment", [comment]],
    ["a recovery", [brokerBack]],
    ["a recovery, a first poll and a comment", [brokerBack, firstPoll, comment]],
  ] as Array<[string, MonitorEvent[]]>) {
    test(`18 drops with ${name} between them give one notice`, () => {
      const g = gate();
      for (let i = 0; i < 18; i++) {
        g.push(brokerDrop, ...between);
        g.timers.advance(10 * SECOND);
      }
      expect(g.degraded()).toEqual([brokerDrop]);
      expect(g.out.filter((e) => e.type === comment.type)).toHaveLength(
        between.includes(comment) ? 18 : 0,
      );
    });
  }

  test("a recovery that holds is announced once, and the next outage is news", () => {
    const g = gate();
    g.push(brokerDrop, brokerBack);
    g.timers.advance(4 * MINUTE);
    expect(g.out).toEqual([brokerDrop]);
    g.timers.advance(MINUTE);
    expect(g.out).toEqual([brokerDrop, brokerBack]);
    g.push(brokerDrop);
    expect(g.degraded()).toEqual([brokerDrop, brokerBack, brokerDrop]);
  });

  test("a recovery from an outage nobody heard of is silent", () => {
    const g = gate();
    g.push(brokerBack);
    g.timers.advance(10 * MINUTE);
    expect(g.out).toEqual([]);
  });

  test("the CLI losing its daemon for a moment wakes nobody", () => {
    const g = gate();
    for (let i = 0; i < 20; i++) {
      g.push(lost);
      g.timers.advance(SECOND);
      g.push(restored, comment);
    }
    g.timers.advance(10 * MINUTE);
    expect(g.degraded()).toEqual([]);
    expect(g.out).toHaveLength(20);
  });

  test("the CLI losing its daemon for two minutes is one notice", () => {
    const g = gate();
    g.push(lost);
    g.timers.advance(2 * MINUTE);
    g.timers.advance(60 * MINUTE);
    expect(g.out).toEqual([lost]);
  });

  test("a stream that is gone for good is announced at once", () => {
    const g = gate();
    const gone = { ...lost, connection: "gone" };
    g.push(gone);
    expect(g.out).toEqual([gone]);
  });

  test("surfaces do not hide each other", () => {
    const g = gate();
    const graphql = { type: "degraded", message: "⚠️ API degraded (graphql) on o/r#1: 502" };
    g.push(brokerDrop, graphql, brokerDrop, graphql);
    expect(g.out).toEqual([brokerDrop, graphql]);
  });

  test("the surface field wins over a reworded message", () => {
    const g = gate();
    const a = { type: "degraded", degraded_surface: "graphql", message: "at 10:01" };
    g.push(a, { ...a, message: "at 10:02" });
    expect(g.out).toEqual([a]);
  });

  test("a diagnostic that names no surface is relayed once per text", () => {
    const g = gate();
    const filter = { type: "degraded", message: "⚠️ annotation filter matches no check" };
    const tier = { type: "degraded", message: "⚠️ GraphQL budget low" };
    g.push(brokerDrop, filter, tier, filter);
    expect(g.out).toEqual([brokerDrop, filter, tier]);
  });

  test("the broker transport's own notices are one surface", () => {
    const g = gate();
    const down = { type: "degraded", message: "⚠️ broker transport down for 2m0s after 7 failed reconnect attempts" };
    const degraded = { type: "degraded", message: "⚠️ broker transport degraded — falling back to interval polling until it reconnects: EOF" };
    const connected = { type: "degraded", message: "✅ broker transport connected: PR/CI updates arrive as they happen" };
    const restored = { type: "degraded", message: "✅ broker connection restored" };
    for (let i = 0; i < 18; i++) g.push(degraded, connected, brokerDrop, restored);
    g.push(down);
    expect(g.out).toEqual([degraded]);
  });

  test("a mild notice does not hide a blind one", () => {
    const g = gate();
    const mild = [
      "⚠️ GraphQL budget low on o/r#1: no longer watching annotations",
      "⚠️ reading PR state over REST because GraphQL is exhausted on o/r#1",
      "⚠️ polling paused on o/r#1: the account's REST budget has 400 requests left",
      "⚠️ API degraded (graphql) on o/r#1: 502",
    ].map((message) => ({ type: "degraded", message }));
    g.push(...mild, ...mild);
    expect(g.out).toEqual(mild);
  });

  test("the recovery that holds points at the episode's first gap", () => {
    const g = gate();
    const down = { type: "degraded", message: "⚠️ API degraded (graphql) on o/r#1: 502" };
    const up = (gap: string) => ({
      type: "degraded",
      message: `✅ API recovered (graphql) on o/r#1 — events between ${gap} were not observed`,
    });
    g.push(down, up("10:00 and 10:01"), down, up("10:02 and 10:03"), down, up("10:04 and 10:05"));
    g.timers.advance(5 * MINUTE);
    expect(g.out).toHaveLength(2);
    expect(g.out[1]?.message).toContain("10:04 and 10:05");
    expect(g.out[1]?.detail).toContain("10:00 and 10:01");
  });

  test("a second recovery without a failure neither claims one nor delays the notice", () => {
    const g = gate();
    const back = { type: "degraded", message: "✅ broker transport recovered: connected since 10:00" };
    g.push(brokerDrop, brokerBack);
    g.timers.advance(3 * MINUTE);
    g.push(back);
    g.timers.advance(2 * MINUTE);
    expect(g.out).toEqual([brokerDrop, back]);
    g.timers.advance(60 * MINUTE);
    expect(g.out).toHaveLength(2);
  });

  // The texts gh monitor prints for the start and the end of each condition.
  for (const [down, up] of [
    ["⚠️ API degraded (graphql) on o/r#1: 502", "✅ API recovered (graphql) on o/r#1"],
    ["⚠️ broker transport down for 2m0s after 7 failed reconnect attempts", "✅ broker transport recovered: connected since 10:00"],
    ["⚠️ sub-daemon x has received no events since 10:00", "✅ sub-daemon x receives events again and has held for 5m0s"],
    ["⚠️ polling paused on o/r#1: the account's REST budget has 400 requests left", "✅ polling resumed on o/r#1 after the budget reset"],
    ["⚠️ reading PR state over REST because GraphQL is exhausted on o/r#1", "✅ reading PR state over GraphQL again on o/r#1"],
    ["⚠️ GraphQL budget low on o/r#1: no longer watching annotations", "✅ GraphQL budget recovered on o/r#1: resuming full monitoring"],
  ] as Array<[string, string]>) {
    test(`"${up}" ends its episode, and the next failure is news`, () => {
      const g = gate();
      g.push({ type: "degraded", message: down }, { type: "degraded", message: up });
      g.timers.advance(5 * MINUTE);
      g.push({ type: "degraded", message: down });
      expect(g.out.map((e) => e.message)).toEqual([down, up, down]);
    });
  }

  test("close drops what is pending and everything after it", () => {
    const g = gate();
    g.push(lost, brokerDrop, brokerBack);
    g.subject.close();
    expect(g.timers.pending).toBe(0);
    g.timers.advance(60 * MINUTE);
    g.push(comment);
    expect(g.out).toEqual([brokerDrop]);
  });
});
