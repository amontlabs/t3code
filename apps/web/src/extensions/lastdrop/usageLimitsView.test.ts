import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  UsageLimitSourceId,
  type UsageLimitSourceAccount,
} from "@t3tools/contracts";
import type { LimitPresentations } from "@t3tools/shared/usageLimits";
import { describe, expect, it } from "vite-plus/test";

import { limitGroups, limitsSummary, shortPlan } from "./usageLimitsView";

const NOW = Date.UTC(2026, 10, 15, 12);
const claude = ProviderDriverKind.make("claudeAgent");
const codex = ProviderDriverKind.make("codex");

const reading = (
  id: string,
  email: string | undefined,
  windows: UsageLimitSourceAccount["usageLimits"]["windows"],
  driver = claude,
): UsageLimitSourceAccount => ({
  id,
  driver,
  ...(email ? { email } : {}),
  usageLimits:
    windows.length > 0
      ? { checkedAt: "2026-11-15T11:59:00.000Z", windows }
      : {
          checkedAt: "2026-11-15T11:59:00.000Z",
          windows: [],
          unavailable: { reason: "probeFailed", message: "Needs sign-in." },
        },
});

const presentations = (accounts: UsageLimitSourceAccount[]): LimitPresentations =>
  new Map([
    [
      EnvironmentId.make("local"),
      {
        entry: { target: { label: "This Mac" } },
        serverConfig: {
          providers: [],
          usageLimitSources: [
            {
              id: UsageLimitSourceId.make("lastdrop"),
              kind: "cliproxy",
              label: "lastdrop",
              checkedAt: "2026-11-15T12:00:00.000Z",
              accounts,
            },
          ],
        },
      },
    ],
  ]);

describe("the usage limits list", () => {
  it("lists each account apart with its windows, lastdrop's names and badges, and accounts without a reading last", () => {
    const groups = limitGroups({
      presentations: presentations([
        reading("claude-2", "b@example.com", [
          {
            id: "seven_day",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 25,
            resetsAt: "2026-11-15T14:30:00.000Z",
          },
          {
            id: "seven_day_fable",
            kind: "weekly",
            label: "Weekly · Fable",
            usedPercent: 60,
            resetsAt: "2026-11-15T14:30:00.000Z",
          },
          { id: "five_hour", kind: "session", label: "Session", usedPercent: 90 },
        ]),
        reading("main", "a@example.com", [
          { id: "seven_day", kind: "weekly", label: "Weekly", usedPercent: 50 },
        ]),
        reading("claude-3", undefined, []),
        reading(
          "Z.ai",
          undefined,
          [{ id: "five_hour", kind: "session", label: "Session", usedPercent: 4 }],
          ProviderDriverKind.make("Zai"),
        ),
        reading(
          "codex-c1",
          "c@example.com",
          [{ id: "primary", kind: "session", label: "Session", usedPercent: 20 }],
          codex,
        ),
        reading("codex-c2", undefined, [], codex),
      ]),
      now: NOW,
      driverLabel: () => undefined,
      lastdrop: [
        {
          key: "claude-2",
          name: "Work",
          email: "B@example.com",
          signIn: "ok",
          signInEndsSoon: false,
          nextFor: ["Threads", "Subagents"],
          priority: true,
        },
        { key: "claude-3", name: "Max", signIn: "signedOut", signInEndsSoon: false, nextFor: [] },
      ],
      lastdropCodex: [
        { key: "c1", title: "Personal", email: "C@example.com" },
        { key: "c2", title: "Team" },
      ],
    });
    expect(groups.map((group) => group.label)).toEqual(["claudeAgent", "codex", "Z.ai"]);
    // Codex rows take the fork account's name, signed in (by e-mail) or not (by its row id).
    expect(groups[1]?.entries.map((entry) => [entry.name, entry.detail])).toEqual([
      ["Personal", "c@example.com"],
      ["Team", undefined],
    ]);
    const [claudeGroup] = groups;
    expect(claudeGroup?.entries.map((entry) => entry.name)).toEqual([
      "a@example.com",
      "Work",
      "Max",
    ]);
    const work = claudeGroup?.entries[1];
    expect(work?.detail).toBe("b@example.com");
    expect(work?.nextFor).toEqual(["Threads", "Subagents"]);
    expect(work?.priorityKey).toBe("claude-2");
    expect(work?.priority).toBe(true);
    expect(claudeGroup?.entries[2]?.priorityKey).toBe("claude-3");
    expect(claudeGroup?.entries[2]?.priority).toBe(false);
    expect(groups[1]?.entries[0]?.priorityKey).toBeUndefined();
    expect(groups[1]?.entries[0]?.priority).toBe(false);
    expect(work?.main).toEqual([
      { id: "five_hour", label: "Session", leftPercent: 10, resets: null },
      { id: "seven_day", label: "Weekly", leftPercent: 75, resets: "Resets in 2h 30m" },
    ]);
    // The model's week resets with the week: its line doesn't repeat it.
    expect(work?.more).toEqual([
      { id: "seven_day_fable", label: "Weekly · Fable", leftPercent: 40, resets: null },
    ]);
    // A signed-out account has no e-mail: its name comes by its key.
    expect(claudeGroup?.entries[2]?.notice).toBe("Needs sign-in.");
    expect(limitsSummary(groups)).toBe(
      "claudeAgent: a@example.com: Weekly 50% left; Work (priority; next for Threads, Subagents): Session 10% left, " +
        "Weekly 75% left, Weekly · Fable 40% left; Max: Needs sign-in. codex: Personal: Session 80% left; " +
        "Team: Needs sign-in. Z.ai: Z.ai: Session 96% left.",
    );
    expect(limitsSummary([])).toBe("No account reports limits yet.");
    // An older list's unnamed `main` reads "Main", as in the accounts section.
    const unnamed = limitGroups({
      presentations: presentations([reading("main", undefined, [])]),
      now: NOW,
      driverLabel: () => undefined,
      lastdrop: [{ key: "main", signIn: "signedOut", signInEndsSoon: false, nextFor: [] }],
    });
    expect(unnamed[0]?.entries.map((entry) => entry.name)).toEqual(["Main"]);
  });

  it("an enabled provider that reads limits but shows none says why", () => {
    const provider = (driver: string, auth: Partial<ServerProvider["auth"]>) =>
      ({
        instanceId: ProviderInstanceId.make(driver),
        driver: ProviderDriverKind.make(driver),
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated", ...auth },
      }) as ServerProvider;
    const groups = limitGroups({
      presentations: new Map([
        [
          EnvironmentId.make("local"),
          {
            entry: { target: { label: "This Mac" } },
            serverConfig: {
              providers: [
                provider("antigravity", { status: "unauthenticated" }),
                // Signed in, but its limits were never read.
                provider("claudeAgent", { email: "a@example.com" }),
              ],
            },
          },
        ],
      ]),
      now: NOW,
      driverLabel: (driver) => (driver === "antigravity" ? "Antigravity" : undefined),
    });
    expect(
      groups.map((group) => [group.label, group.entries.map((entry) => entry.notice)]),
    ).toEqual([
      ["claudeAgent", ["No limits read yet."]],
      ["Antigravity", ["Signed out."]],
    ]);
  });

  it("follows the viewer's order and shows OpenRouter's dollars and keys", () => {
    const openRouter = ProviderDriverKind.make("OpenRouter");
    const week = (usedPercent: number) => [
      { id: "seven_day", kind: "weekly" as const, label: "Weekly", usedPercent },
    ];
    const key = { name: "agents", total: 3, today: 1, disabled: false };
    const groups = limitGroups({
      presentations: presentations([
        reading("a", "a@example.com", week(10)),
        reading("b", "b@example.com", week(20)),
        reading("c", "c@example.com", week(30)),
        {
          ...reading(
            "OpenRouter",
            undefined,
            [
              {
                id: "credits",
                kind: "other",
                label: "Credits",
                usedPercent: 58,
                detail: "$4.20 of $10.00 left",
              },
            ],
            openRouter,
          ),
          keys: [key],
        },
      ]),
      now: NOW,
      driverLabel: () => undefined,
      // A stale id is skipped; an account the order doesn't name keeps its place after the named ones.
      order: {
        providers: ["OpenRouter", "gone"],
        accounts: { claudeAgent: ["c@example.com", "a@example.com"] },
      },
    });
    expect(groups.map((group) => [group.label, group.entries.map((entry) => entry.name)])).toEqual([
      ["OpenRouter", ["OpenRouter"]],
      ["claudeAgent", ["c@example.com", "a@example.com", "b@example.com"]],
    ]);
    const credits = groups[0]?.entries[0];
    expect(credits?.main[0]?.detail).toBe("$4.20 of $10.00 left");
    expect(credits?.keys).toEqual([key]);
    expect(limitsSummary(groups.slice(0, 1))).toBe(
      "OpenRouter: OpenRouter: Credits $4.20 of $10.00 left.",
    );
  });

  it("shortens plan names", () => {
    expect(shortPlan("Claude Ultra Subscription")).toBe("Ultra");
    expect(shortPlan("ChatGPT Plus Subscription")).toBe("Plus");
    expect(shortPlan("GLM Coding Pro")).toBe("GLM Coding Pro");
    expect(shortPlan(undefined)).toBeUndefined();
  });
});
