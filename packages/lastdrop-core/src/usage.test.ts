// Ported from headroom Tests/LastDropTests/UsageBackoffTests.swift (see PORTING.md). Swift keeps the status in
// usage.json; the port works on the status values, so "another process sees it in the file" becomes "the
// returned status says so".
import { describe, expect, it } from "vite-plus/test";

import {
  type AccountStatus,
  backoffMs,
  blockedUntil,
  clearBlock,
  decodeStatusFile,
  encodeStatusFile,
  isModelUnavailable,
  modelKey,
  modelNeedsCredits,
  poolRoom,
  readingFromStatus,
  recordBlock,
  statusWithModelUnavailable,
  statusWithReading,
  windowsFromStatus,
  currentWindows,
  READING_VALID_MS,
} from "./usage.ts";

const now = Date.UTC(2026, 10, 14, 12, 0, 0);
const minutes = (n: number) => n * 60_000;

describe("usage backoff", () => {
  it("one process blocks the others", () => {
    expect(blockedUntil(undefined, now)).toBeUndefined();
    const { status, until } = recordBlock(undefined, undefined, now);
    expect(until - now).toBe(300_000);
    // Another process sees it in the status.
    expect(blockedUntil(status, now)).toBe(until);
    // Swift: ClaudeProvider.fetch refuses while blocked; that's the provider's code (step 3).
  });

  it("backoff grows and is capped", () => {
    expect([1, 2, 3, 4, 5].map(backoffMs)).toEqual(
      [300, 600, 1200, 1800, 1800].map((s) => s * 1000),
    );
    let t = now;
    let status: AccountStatus | undefined;
    const waits: Array<number> = [];
    for (let i = 0; i < 3; i += 1) {
      const block = recordBlock(status, undefined, t);
      status = block.status;
      waits.push(block.until - t);
      t = block.until + 1000;
    }
    expect(waits).toEqual([300_000, 600_000, 1_200_000]);
  });

  it("a burst counts once and the server's Retry-After wins", () => {
    const first = recordBlock(undefined, 900, now);
    expect(first.until - now).toBe(900_000);
    const second = recordBlock(first.status, undefined, now);
    expect(second.until).toBe(first.until);
    expect(second.status.failures).toBe(1);
  });

  it("success clears the block", () => {
    const { status } = recordBlock(undefined, undefined, now);
    const cleared = clearBlock(status);
    expect(blockedUntil(cleared, now)).toBeUndefined();
    expect(cleared.failures).toBeUndefined();
  });

  it("a recent reading is used while blocked", () => {
    const status: AccountStatus = {
      session: 26,
      weekly: 2,
      at: now - minutes(90),
      blockedUntil: now + minutes(10),
      failures: 2,
    };
    const usage = readingFromStatus(status, now);
    expect(usage.session).toBe(26);
    expect(usage.weekly).toBe(2);
  });

  it("a reading older than two hours is unknown while blocked", () => {
    const status: AccountStatus = {
      session: 26,
      weekly: 2,
      at: now - minutes(180),
      blockedUntil: now + minutes(10),
      failures: 1,
    };
    const usage = readingFromStatus(status, now);
    expect(usage.session).toBeUndefined();
    expect(usage.weekly).toBeUndefined();
  });

  it("a runner uses the app's fresh reading without fetching", () => {
    // 14 minutes old: the reading comes back as is, and nothing is blocked.
    const status: AccountStatus = { session: 40, weekly: 10, at: now - minutes(14) };
    expect(readingFromStatus(status, now).session).toBe(40);
    expect(blockedUntil(status, now)).toBeUndefined();
  });

  it("old status files decode", () => {
    const json = `{"main":{"session":5,"weekly":1,"at":800000000,"plan":"Max 20x"},"Pro":{"session":null,"weekly":null,"at":800000000}}`;
    const status = decodeStatusFile(json);
    expect(status["main"]?.plan).toBe("Max 20x");
    expect(status["main"]?.at).toBe(800_000_000_000);
    expect(status["main"]?.blockedUntil).toBeUndefined();
    expect(status["Pro"]?.failures).toBeUndefined();
  });

  it("the pool keeps a blocked account's reading longer", () => {
    const plain: AccountStatus = { session: 26, weekly: 2, at: now - minutes(90) };
    const blocked: AccountStatus = { ...plain, blockedUntil: now + minutes(5) };
    expect(poolRoom(plain, now)).toBeUndefined();
    expect(poolRoom(blocked, now)).toBeDefined();
  });
});

// Not in the Swift tests: the rules `SubagentUsage.reading(_:now:)` and `usage(_:)` apply, pinned here because
// the port has no file or app around them.
describe("reading a status for routing", () => {
  it("a window past its reset counts as unused and drops its stale reset", () => {
    const status: AccountStatus = {
      session: 95,
      weekly: 60,
      models: { Fable: 100 },
      at: now - minutes(30),
      resetsAt: { Session: now - minutes(1), Fable: now - minutes(1), Weekly: now + minutes(60) },
    };
    const reading = readingFromStatus(status, now);
    expect(reading.session).toBe(0);
    expect(reading.weekly).toBe(60);
    expect(reading.models).toEqual({ Fable: 0 });
    expect(reading.resetsAt).toEqual({ Weekly: now + minutes(60) });
  });

  it("a session left out beside a read week is a plan without one", () => {
    expect(readingFromStatus({ weekly: 20, at: now }, now).session).toBe(0);
    expect(readingFromStatus({ at: now }, now).session).toBeUndefined();
  });

  it("a sign-in that needs signing in again is not usable; none judged is", () => {
    expect(readingFromStatus({ at: now, signIn: "needsSignIn" }, now).usable).toBe(false);
    expect(readingFromStatus({ at: now }, now).usable).toBe(true);
  });

  it("an account that answered 'limit reached' is full until a newer reading", () => {
    const status: AccountStatus = { session: 10, weekly: 10, at: now - minutes(5) };
    const full = readingFromStatus(status, now, now - minutes(1));
    expect([full.session, full.weekly]).toEqual([100, 100]);
    const later = readingFromStatus(status, now, now - minutes(10));
    expect([later.session, later.weekly]).toEqual([10, 10]);
  });
});

describe("windows from a usage.json entry", () => {
  it("has no session row for Ultra, and a weekly row per model", () => {
    expect(
      windowsFromStatus(
        {
          at: now,
          session: 0,
          weekly: 98,
          models: { Fable: 53 },
          plan: "Ultra",
          resetsAt: { Weekly: now + minutes(60), Fable: now + minutes(60) },
        },
        now,
      ),
    ).toEqual([
      { label: "Weekly", usedPercent: 98, resetsAt: now + minutes(60) },
      { label: "Fable Weekly", usedPercent: 53, resetsAt: now + minutes(60) },
    ]);
  });

  it("decides the session row from the plan: an idle Max account keeps it", () => {
    expect(
      windowsFromStatus({ at: now, session: 0, weekly: 4, plan: "Max 20x" }, now).map(
        (window) => window.label,
      ),
    ).toEqual(["Session", "Weekly"]);
    expect(windowsFromStatus({ at: now, session: 12 }, now)[0]?.label).toBe("Session");
    expect(windowsFromStatus({ at: now, session: 0, weekly: 4, plan: "ultra" }, now)).toEqual([
      { label: "Weekly", usedPercent: 4 },
    ]);
    expect(windowsFromStatus(undefined, now)).toEqual([]);
  });

  it("drops an old or never-read entry and zeroes a window whose reset passed", () => {
    expect(windowsFromStatus({ at: now - READING_VALID_MS, weekly: 40 }, now)).toEqual([]);
    expect(windowsFromStatus({ at: -Infinity, weekly: 40 }, now)).toEqual([]);
    expect(
      windowsFromStatus(
        {
          at: now - minutes(30),
          session: 80,
          weekly: 40,
          resetsAt: { Session: now - minutes(1), Weekly: now + minutes(60) },
        },
        now,
      ),
    ).toEqual([
      { label: "Session", usedPercent: 0 },
      { label: "Weekly", usedPercent: 40, resetsAt: now + minutes(60) },
    ]);
  });

  it("current windows: the same rules for this app's own reading", () => {
    const windows = [{ label: "Session", usedPercent: 70, resetsAt: now - 1 }];
    expect(currentWindows(windows, now - minutes(10), now)).toEqual([
      { label: "Session", usedPercent: 0 },
    ]);
    expect(currentWindows(windows, now - READING_VALID_MS - 1, now)).toEqual([]);
    expect(currentWindows(windows, undefined, now)).toEqual([]);
  });
});

describe("model availability on an account", () => {
  it("normalizes Claude model identifiers into canonical family keys", () => {
    expect(modelKey("claude-fable-5-2")).toBe("fable");
    expect(modelKey("claude-fable-5-2[1m]")).toBe("fable");
    expect(modelKey("Fable 5.2")).toBe("fable");
    expect(modelKey("claude-3-5-sonnet-20241022")).toBe("sonnet");
    expect(modelKey("default")).toBeUndefined();
    expect(modelKey(undefined)).toBeUndefined();
  });

  it("treats Pro/Free without extra usage or a model window as lacking Fable, while keeping other models available", () => {
    const plain = { models: {} };
    expect(isModelUnavailable(plain, "Pro", "claude-fable-5-2")).toBe(true);
    expect(isModelUnavailable(plain, "Free", "fable")).toBe(true);
    expect(isModelUnavailable(plain, "Pro", "claude-opus-4-6")).toBe(false);
    expect(isModelUnavailable(plain, "Pro", "claude-sonnet-4-6")).toBe(false);
    expect(isModelUnavailable(plain, "Ultra", "claude-fable-5-2")).toBe(false);
    expect(isModelUnavailable(plain, "Max 5x", "claude-fable-5-2")).toBe(false);
    // Pro with extra usage enabled can run Fable on paid credits, not blocked.
    const withCredits = { models: {}, extraUsage: true };
    expect(isModelUnavailable(withCredits, "Pro", "claude-fable-5-2")).toBe(false);
    expect(modelNeedsCredits(withCredits, "Pro", "claude-fable-5-2")).toBe(true);
    expect(modelNeedsCredits(withCredits, "Pro", "claude-opus-4-6")).toBe(false);
    // A runtime refusal overrides extraUsage and blocks any plan for that model only.
    const refused = { models: {}, extraUsage: true, unavailableModels: ["fable"] };
    expect(isModelUnavailable(refused, "Pro", "claude-fable-5-2")).toBe(true);
    expect(modelNeedsCredits(refused, "Pro", "claude-fable-5-2")).toBe(false);
    expect(isModelUnavailable(refused, "Max 5x", "claude-fable-5-2")).toBe(true);
    expect(isModelUnavailable(refused, "Max 5x", "claude-sonnet-4-6")).toBe(false);
    // An explicit model window on Pro overrides the plan heuristic.
    expect(isModelUnavailable({ models: { Fable: 10 } }, "Pro", "claude-fable-5-2")).toBe(false);
  });

  it("persists extraUsage and unavailableModels in usage.json and clears refusals on upgrade, extraUsage or model window", () => {
    const initial: AccountStatus = { session: 10, weekly: 20, at: now, plan: "Max 5x" };
    const refused = statusWithModelUnavailable(initial, "claude-fable-5-2", now + 1000)!;
    const decoded = decodeStatusFile(encodeStatusFile({ acc: { ...refused, extraUsage: false } }));
    expect(decoded["acc"]?.extraUsage).toBe(false);
    expect(decoded["acc"]?.unavailableModels).toEqual({ fable: now + 1000 });
    // Even after the 2h usage reading expires, extraUsage and recorded refusals stay readable.
    const stale = readingFromStatus(decoded["acc"], now + READING_VALID_MS + 1000);
    expect(stale.session).toBeUndefined();
    expect(stale.extraUsage).toBe(false);
    expect(stale.unavailableModels).toEqual(["fable"]);

    // Routine refresh on same plan keeps the refusal.
    const samePlan = statusWithReading(decoded["acc"], {
      windows: [{ label: "Weekly", usedPercent: 25 }],
      at: now + minutes(5),
      plan: "Max 5x",
      extraUsage: false,
    });
    expect(samePlan.unavailableModels).toEqual({ fable: now + 1000 });
    // Upgrading plan, enabling extra usage, or gaining a Fable window clears it.
    expect(
      statusWithReading(samePlan, {
        windows: [{ label: "Weekly", usedPercent: 25 }],
        at: now + minutes(10),
        plan: "Ultra",
        extraUsage: false,
      }).unavailableModels,
    ).toBeUndefined();
    expect(
      statusWithReading(samePlan, {
        windows: [{ label: "Weekly", usedPercent: 25 }],
        at: now + minutes(10),
        plan: "Max 5x",
        extraUsage: true,
      }).unavailableModels,
    ).toBeUndefined();
    expect(
      statusWithReading(samePlan, {
        windows: [
          { label: "Weekly", usedPercent: 25 },
          { label: "Fable Weekly", usedPercent: 0 },
        ],
        at: now + minutes(10),
        plan: "Max 5x",
        extraUsage: false,
      }).unavailableModels,
    ).toBeUndefined();
  });
});
