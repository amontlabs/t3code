import { describe, expect, it } from "vite-plus/test";

import { type Candidate, ownAccountUuid, pick, pickForThread, routingBadges } from "./accounts.ts";
import { planName, planSize } from "./planSize.ts";
import { readingFromWindows, resetForModel, usedForModel } from "./usage.ts";

const candidate = (
  id: string,
  session: number | undefined,
  weekly: number | undefined,
  extra: Partial<Candidate> = {},
): Candidate => ({ id, name: id, sessionUsed: session, weeklyUsed: weekly, ...extra });

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const T0 = Date.UTC(2026, 11, 2, 12, 0, 0);

describe("choosing an account", () => {
  it("picks the account with most room when resets tie", () => {
    const picked = pick([candidate("A", 60, 20), candidate("B", 10, 30)]);
    expect(picked?.id).toBe("B");
  });

  it("exhausts accounts all the way to 100% with no threshold", () => {
    expect(pick([candidate("A", 100, 10), candidate("B", 10, 100)])).toBeUndefined();
    expect(pick([candidate("A", 99, 10)])?.id).toBe("A");
    expect(pick([candidate("A", 10, 99)])?.id).toBe("A");
    expect(pick([candidate("A", 10, 93, { modelUsed: 97 })])?.id).toBe("A");
    expect(pick([candidate("A", 10, 93, { modelUsed: 100 })])).toBeUndefined();
    expect(pickForThread([candidate("A", 99, 99)])?.id).toBe("A");
    expect(pickForThread([candidate("A", 100, 10), candidate("B", 10, 100)])).toBeUndefined();
  });

  it("prioritizes the account whose weekly reset is closer for both threads and subagents", () => {
    const ultra = candidate("main", 0, 6, {
      modelUsed: 7,
      weeklyResetsAt: T0 + 7 * DAY,
      modelResetsAt: T0 + 7 * DAY,
      size: planSize("Ultra"),
    });
    const max = candidate("claude-2", 0, 93, {
      modelUsed: 97,
      weeklyResetsAt: T0 + DAY,
      modelResetsAt: T0 + DAY,
      size: planSize("Max 5x"),
    });
    // Even with only 7% weekly / 3% model left on a smaller plan, closer reset wins until 100%.
    expect(pickForThread([ultra, max])?.id).toBe("claude-2");
    expect(pick([ultra, max])?.id).toBe("claude-2");
    // Once the model hits 100% on claude-2, that model moves to main while other models keep draining claude-2.
    expect(pickForThread([ultra, { ...max, modelUsed: 100 }])?.id).toBe("main");
    expect(pick([ultra, { ...max, modelUsed: 100 }])?.id).toBe("main");
    // A ticking reset beats an unstarted/unknown reset (treated as farthest away).
    expect(
      pickForThread([
        candidate("fresh", 0, 0, { size: planSize("Ultra") }),
        candidate("ticking", 20, 80, { weeklyResetsAt: T0 + 2 * DAY, size: planSize("Pro") }),
      ])?.id,
    ).toBe("ticking");
    // Closer weekly reset still wins even when a larger plan resets sooner than a smaller plan.
    const soonerUltra = candidate("main", 0, 30, {
      weeklyResetsAt: T0 + 2 * DAY,
      size: planSize("Ultra"),
    });
    const laterMax = candidate("claude-2", 0, 0, {
      weeklyResetsAt: T0 + 7 * DAY,
      size: planSize("Max 5x"),
    });
    expect(pick([soonerUltra, laterMax])?.id).toBe("main");
    expect(pickForThread([soonerUltra, laterMax])?.id).toBe("main");
  });

  it("uses model weekly reset when earlier, session reset on weekly tie, and ignores sub-minute jitter", () => {
    // Model-scoped weekly reset earlier than the account's own weekly reset wins for that model.
    const a = candidate("A", 0, 10, {
      modelUsed: 50,
      weeklyResetsAt: T0 + 6 * DAY,
      modelResetsAt: T0 + DAY,
    });
    const b = candidate("B", 0, 10, {
      modelUsed: 10,
      weeklyResetsAt: T0 + 3 * DAY,
      modelResetsAt: T0 + 3 * DAY,
    });
    expect(pick([a, b])?.id).toBe("A");
    expect(pickForThread([a, b])?.id).toBe("A");

    // A 5-hour session reset breaks ties when weekly resets match, but never beats a closer weekly reset.
    const sameWeekSoonSession = candidate("A", 40, 20, {
      weeklyResetsAt: T0 + 5 * DAY,
      sessionResetsAt: T0 + HOUR,
    });
    const sameWeekLaterSession = candidate("B", 10, 10, {
      weeklyResetsAt: T0 + 5 * DAY,
      sessionResetsAt: T0 + 4 * HOUR,
    });
    expect(pickForThread([sameWeekLaterSession, sameWeekSoonSession])?.id).toBe("A");
    expect(pick([sameWeekLaterSession, sameWeekSoonSession])?.id).toBe("A");

    const laterWeekActiveSession = candidate("A", 20, 10, {
      weeklyResetsAt: T0 + 6 * DAY,
      sessionResetsAt: T0 + HOUR,
    });
    const soonerWeekIdleSession = candidate("B", 0, 80, {
      weeklyResetsAt: T0 + DAY,
    });
    expect(pickForThread([laterWeekActiveSession, soonerWeekIdleSession])?.id).toBe("B");
    expect(pick([laterWeekActiveSession, soonerWeekIdleSession])?.id).toBe("B");

    // Sub-second resets_at jitter in the same minute collapses to a tie, falling through to room/plan size.
    const jitterA = candidate("A", 0, 50, { weeklyResetsAt: T0 + DAY - 57 });
    const jitterB = candidate("B", 0, 10, { weeklyResetsAt: T0 + DAY + 203 });
    expect(pickForThread([jitterA, jitterB])?.id).toBe("B");
  });

  it("unknown usage is the last resort", () => {
    // A known account with room wins.
    expect(pick([candidate("A", undefined, 10), candidate("B", 50, 50)])?.id).toBe("B");
    // None known to have room: the unknown one is tried rather than failing on a full one.
    expect(pick([candidate("A", undefined, 10), candidate("B", 100, 50)])?.id).toBe("A");
    expect(pickForThread([candidate("A", undefined, undefined), candidate("B", 100, 50)])?.id).toBe(
      "A",
    );
  });

  it("2026-11-11's incident goes to the unknown account", () => {
    // A session on Max, out of Fable; Ultra unreadable. The Fable subagent goes to Ultra, not to Max.
    const max = candidate("claude-2", 24, 93, { modelUsed: 100, isOwn: true });
    const ultra = candidate("main", undefined, undefined);
    expect(pick([ultra, max])?.id).toBe("main");
    // Unknown accounts other than the session's own come first.
    const ownUnknown = candidate("own", undefined, undefined, { isOwn: true });
    expect(pick([ownUnknown, candidate("other", undefined, undefined)])?.id).toBe("other");
  });

  it("an account with room under 100% takes subagents, including the session's own", () => {
    const ultra = candidate("main", 0, 35, { isOwn: true, size: planSize("Ultra") });
    const max5 = candidate("claude-2", 100, 12, { size: planSize("Max 5x") });
    expect(pick([ultra, max5])?.id).toBe("main");
    expect(pick([candidate("Pro", 99, 25)])?.id).toBe("Pro");
    expect(pick([candidate("Pro", 100, 25)])).toBeUndefined();
    expect(pick([candidate("Pro", 10, 100)])).toBeUndefined();
  });

  it("a plan without a five-hour window has room", () => {
    // Ultra: only weekly rows. The session counts as unused, not unknown.
    const reading = readingFromWindows([{ label: "Weekly", usedPercent: 0 }]);
    expect(reading.session).toBe(0);
    expect(readingFromWindows([]).session).toBeUndefined();
    const ultra: Candidate = {
      id: "main",
      name: "main",
      sessionUsed: reading.session,
      weeklyUsed: reading.weekly,
      size: planSize("Ultra"),
    };
    expect(pick([ultra])?.name).toBe("main");
    expect(pickForThread([ultra])?.name).toBe("main");
  });

  it("the run's model limit counts", () => {
    const reading = readingFromWindows([
      { label: "Session", usedPercent: 38, resetsAt: T0 + HOUR },
      { label: "Weekly", usedPercent: 80, resetsAt: T0 + 3 * DAY },
      { label: "Fable Weekly", usedPercent: 100, resetsAt: T0 + 2 * DAY },
    ]);
    expect(usedForModel(reading, "claude-fable-5-2")).toBe(100);
    expect(usedForModel(reading, "fable")).toBe(100);
    expect(usedForModel(reading, "opus")).toBeUndefined();
    expect(resetForModel(reading, "claude-fable-5-2")).toBe(T0 + 2 * DAY);
    expect(resetForModel(reading, "opus")).toBeUndefined();
    const max = candidate("Max", 38, 50, { modelUsed: usedForModel(reading, "fable") });
    const ultra = candidate("Ultra", 0, 0);
    expect(pick([max, ultra])?.name).toBe("Ultra");
    expect(pick([max])).toBeUndefined();
  });

  it("badges name where threads, subagents and each model's subagents go", () => {
    const reading = (
      session: number,
      weekly: number,
      models: Record<string, number> = {},
      resetsAt?: Record<string, number>,
    ) => ({
      session,
      weekly,
      models,
      ...(resetsAt ? { resetsAt } : {}),
      usable: true,
    });
    // On a reset tie: Ultra has the most room (threads); Max 5x is the smallest plan (subagents)
    // but is out of Fable, so Fable subagents go to Ultra.
    const tied = routingBadges([
      { id: "main", plan: "Ultra", reading: reading(0, 50, { Fable: 40 }) },
      { id: "claude-2", plan: "Max 5x", reading: reading(10, 60, { Fable: 100 }) },
      { id: "signed-out", reading: { ...reading(0, 0), usable: false } },
    ]);
    expect(tied).toEqual({ main: ["Threads", "Fable"], "claude-2": ["Subagents"] });

    // With a closer reset: claude-2 at 93% weekly / 97% Fable wins everything until exhausted.
    const sooner = routingBadges([
      {
        id: "main",
        plan: "Ultra",
        reading: reading(0, 6, { Fable: 7 }, { Weekly: T0 + 7 * DAY, Fable: T0 + 7 * DAY }),
      },
      {
        id: "claude-2",
        plan: "Max 5x",
        reading: reading(0, 93, { Fable: 97 }, { Weekly: T0 + DAY, Fable: T0 + DAY }),
      },
    ]);
    expect(sooner).toEqual({ "claude-2": ["Threads", "Subagents", "Fable"] });

    // A priority account wins over a closer reset, falling back per-model or globally once full.
    const prioritized = routingBadges([
      {
        id: "main",
        plan: "Ultra",
        priority: true,
        reading: reading(0, 6, { Fable: 7 }, { Weekly: T0 + 7 * DAY, Fable: T0 + 7 * DAY }),
      },
      {
        id: "claude-2",
        plan: "Max 5x",
        reading: reading(0, 93, { Fable: 97 }, { Weekly: T0 + DAY, Fable: T0 + DAY }),
      },
    ]);
    expect(prioritized).toEqual({ main: ["Threads", "Subagents", "Fable"] });

    const modelFull = routingBadges([
      {
        id: "main",
        plan: "Ultra",
        priority: true,
        reading: reading(0, 6, { Fable: 100 }, { Weekly: T0 + 7 * DAY, Fable: T0 + 7 * DAY }),
      },
      {
        id: "claude-2",
        plan: "Max 5x",
        reading: reading(0, 93, { Fable: 97 }, { Weekly: T0 + DAY, Fable: T0 + DAY }),
      },
    ]);
    expect(modelFull).toEqual({ main: ["Threads", "Subagents"], "claude-2": ["Fable"] });
  });

  it("a priority account wins ahead of earlier resets, smaller plans and more room until full", () => {
    const priorityUltra = candidate("main", 80, 90, {
      modelUsed: 95,
      weeklyResetsAt: T0 + 7 * DAY,
      sessionResetsAt: T0 + 5 * HOUR,
      modelResetsAt: T0 + 7 * DAY,
      size: planSize("Ultra"),
      priority: true,
    });
    const soonerMax = candidate("claude-2", 5, 10, {
      modelUsed: 10,
      weeklyResetsAt: T0 + DAY,
      sessionResetsAt: T0 + HOUR,
      modelResetsAt: T0 + DAY,
      size: planSize("Max 5x"),
    });
    expect(pickForThread([soonerMax, priorityUltra])?.id).toBe("main");
    expect(pick([soonerMax, priorityUltra])?.id).toBe("main");

    // Once full on session, weekly, or the requested model, normal checks take over.
    expect(pickForThread([soonerMax, { ...priorityUltra, sessionUsed: 100 }])?.id).toBe("claude-2");
    expect(pick([soonerMax, { ...priorityUltra, weeklyUsed: 100 }])?.id).toBe("claude-2");
    expect(pick([soonerMax, { ...priorityUltra, modelUsed: 100 }])?.id).toBe("claude-2");

    // Unknown priority still yields to known room, but wins among unknown accounts.
    const unknownPriority = candidate("main", undefined, undefined, { priority: true });
    expect(pickForThread([unknownPriority, soonerMax])?.id).toBe("claude-2");
    expect(pickForThread([candidate("other", undefined, undefined), unknownPriority])?.id).toBe(
      "main",
    );
    expect(
      pick([candidate("other", undefined, undefined), { ...unknownPriority, isOwn: true }])?.id,
    ).toBe("main");
  });

  it("the session's own account takes subagents until 100%", () => {
    const own = candidate("Own", 95, 10, { isOwn: true });
    expect(pick([own])?.name).toBe("Own");
    expect(pick([{ ...own, sessionUsed: 100 }])).toBeUndefined();
  });

  it("plan size comes from the sign-in's tier", () => {
    expect(planSize(planName("max", "default_claude_max_5x"))).toEqual({ session: 5, weekly: 5 });
  });

  it("own account comes from the session", () => {
    expect(ownAccountUuid({ CLAUDE_CODE_ACCOUNT_UUID: "u1" }, () => undefined)).toBe("u1");
  });

  // Swift reads `.claude.json` from a temporary folder; the port takes the reader as an argument.
  it("own account follows the secure storage folder first", () => {
    const signedIn = (dir: string | undefined) => (dir === "/tmp/own" ? "max-uuid" : undefined);
    expect(
      ownAccountUuid(
        { CLAUDE_SECURESTORAGE_CONFIG_DIR: "/tmp/own", CLAUDE_CODE_ACCOUNT_UUID: "app-uuid" },
        signedIn,
      ),
    ).toBe("max-uuid");
    // A folder with no sign-in falls through to the app's UUID.
    expect(
      ownAccountUuid(
        { CLAUDE_SECURESTORAGE_CONFIG_DIR: "/nonexistent-x", CLAUDE_CODE_ACCOUNT_UUID: "app-uuid" },
        signedIn,
      ),
    ).toBe("app-uuid");
  });

  it("skips accounts where the model is unavailable and prefers included plans over paid extra usage", () => {
    const proNoFable = candidate("claude-2", 10, 10, {
      priority: true,
      weeklyResetsAt: T0 + DAY,
      size: planSize("Pro"),
      modelUnavailable: true,
    });
    const ultra = candidate("main", 0, 50, {
      modelUsed: 17,
      weeklyResetsAt: T0 + 6 * DAY,
      modelResetsAt: T0 + 6 * DAY,
      size: planSize("Ultra"),
    });
    expect(pick([proNoFable, ultra])?.id).toBe("main");
    expect(pickForThread([proNoFable, ultra])?.id).toBe("main");
    // Even with unknown usage, an account lacking the model is never picked as last resort.
    expect(
      pick([
        candidate("claude-2", undefined, undefined, { priority: true, modelUnavailable: true }),
      ]),
    ).toBeUndefined();

    // Pro with extra usage yields to included Ultra (even when Pro is priority), and steps in once Ultra is full.
    const proCredits = candidate("claude-2", 10, 10, {
      priority: true,
      weeklyResetsAt: T0 + DAY,
      size: planSize("Pro"),
      modelNeedsCredits: true,
    });
    expect(pick([proCredits, ultra])?.id).toBe("main");
    expect(pickForThread([proCredits, ultra])?.id).toBe("main");
    expect(pick([proCredits, { ...ultra, modelUsed: 100 }])?.id).toBe("claude-2");
    expect(pickForThread([proCredits, { ...ultra, modelUsed: 100 }])?.id).toBe("claude-2");

    // Routing badges keep Threads/Subagents on priority Pro while putting Fable on Ultra.
    const badges = routingBadges([
      {
        id: "main",
        plan: "Ultra",
        reading: {
          session: 0,
          weekly: 17,
          models: { Fable: 17 },
          resetsAt: { Weekly: T0 + 6 * DAY, Fable: T0 + 6 * DAY },
          usable: true,
        },
      },
      {
        id: "claude-2",
        plan: "Pro",
        priority: true,
        reading: {
          session: 76,
          weekly: 11,
          models: {},
          resetsAt: { Session: T0 + 4 * HOUR, Weekly: T0 + DAY },
          usable: true,
        },
      },
    ]);
    expect(badges).toEqual({ main: ["Fable"], "claude-2": ["Threads", "Subagents"] });
  });
});
