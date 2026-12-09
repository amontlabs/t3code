/**
 * Claude usage per account and the routing rules on it. Port of `UsageWindow`, the pure parts of
 * `SubagentUsage` and `AgentPool.room`: plain values, the caller owns storage. Times are epoch ms (Swift's
 * are seconds; `decodeStatusFile` converts lastdrop's usage.json).
 */

/** One limit window, e.g. "Session" (5h), "Weekly", or a model's week ("Fable Weekly"). */
export interface UsageWindow {
  readonly label: string;
  /** 0...100, share of the window already used. Undefined when the provider returned no number. */
  readonly usedPercent?: number | undefined;
  /** Epoch ms. */
  readonly resetsAt?: number | undefined;
  /** One-off resets that clear this row only (a model's launch grants). */
  readonly resets?: LimitResets | undefined;
}

/** Resets of a usage limit the account can spend (Anthropic's grants). */
export interface LimitResets {
  readonly count: number;
  /** When each remaining reset expires, soonest first (epoch ms); may be shorter than `count`. */
  readonly expiries: ReadonlyArray<number>;
}

export const addResets = (
  r: LimitResets,
  count: number,
  expiries: ReadonlyArray<number>,
): LimitResets => ({
  count: r.count + count,
  expiries: [...r.expiries, ...expiries].toSorted((a, b) => a - b),
});

/** Without the resets whose deadline has passed. */
export function currentResets(r: LimitResets, now: number): LimitResets {
  const gone = r.expiries.filter((e) => e <= now).length;
  return { count: Math.max(0, r.count - gone), expiries: r.expiries.filter((e) => e > now) };
}

/** Where a Claude account's sign-in stands, as the keeper last judged it. */
export type SignInState = "ok" | "needsSignIn" | "signedOut";

/** An account's last reading, as lastdrop keeps it (one entry of `usage.json`). */
export interface AccountStatus {
  readonly session?: number | undefined;
  readonly weekly?: number | undefined;
  /** When it was read, epoch ms. */
  readonly at: number;
  /** Weekly limits scoped to a model, by its name ("Fable": 100). */
  readonly models?: Readonly<Record<string, number>> | undefined;
  /** The plan's name ("Max 20x"), for `planSize`. */
  readonly plan?: string | undefined;
  /** Anthropic answered 429 for this account: nobody asks again before this (epoch ms). */
  readonly blockedUntil?: number | undefined;
  /** Rate-limit answers in a row; the wait grows with it. Cleared by the next successful read. */
  readonly failures?: number | undefined;
  /** When each window resets, by its row's name ("Session", "Weekly", "Fable"), epoch ms. */
  readonly resetsAt?: Readonly<Record<string, number>> | undefined;
  /** The sign-in, as last judged; undefined counts as fine. */
  readonly signIn?: SignInState | undefined;
  readonly signInDetail?: string | undefined;
  /** When the sign-in itself ends (Claude Code's `refreshTokenExpiresAt`), epoch ms. */
  readonly signInEndsAt?: number | undefined;
  /** Whether usable extra usage / spend credits are enabled, from Anthropic's usage answer. */
  readonly extraUsage?: boolean | undefined;
  /** Models this account refused as unavailable on its plan (canonical family key -> epoch ms). */
  readonly unavailableModels?: Readonly<Record<string, number>> | undefined;
}

/** One reading of an account's limits for routing. */
export interface Reading {
  readonly session: number | undefined;
  readonly weekly: number | undefined;
  readonly models: Readonly<Record<string, number>>;
  /** Future reset times (epoch ms), by window name ("Session", "Weekly", "Fable"). */
  readonly resetsAt?: Readonly<Record<string, number>> | undefined;
  /** False when only signing in again would let it run anything. */
  readonly usable: boolean;
  /** Whether usable extra usage / spend credits are enabled, when known. */
  readonly extraUsage?: boolean | undefined;
  /** Canonical model family keys recorded as unavailable on this account. */
  readonly unavailableModels?: ReadonlyArray<string> | undefined;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** A reading routes for this long; the monitor reads every 5 minutes, and resets are projected. */
export const READING_VALID_MS = 2 * HOUR;
/** The agents pool trusts a reading this long, or `READING_VALID_MS` while the account is rate limited. */
export const POOL_READING_VALID_MS = 30 * MINUTE;
/** Longest wait after a rate limit. */
export const MAX_BACKOFF_MS = 30 * MINUTE;
/** A server's Retry-After is held within these bounds. */
const RETRY_AFTER_MIN_MS = MINUTE;
const RETRY_AFTER_MAX_MS = HOUR;

/** Nothing is known about its limits. */
export const isUnknown = (r: Reading): boolean => r.session === undefined || r.weekly === undefined;

/** Canonical lowercase family key ("claude-fable-5-2[1m]" → "fable", "claude-3-5-sonnet" → "sonnet"). */
export function modelKey(model: string | undefined): string | undefined {
  const trimmed = model
    ?.trim()
    .toLowerCase()
    .replace(/\[[^\]]*\]$/u, "")
    .trim();
  if (!trimmed || trimmed === "default") return undefined;
  const familyFirst = trimmed.match(/^claude-([a-z]+)(?:[-_\s\d]|$)/u);
  if (familyFirst?.[1]) return familyFirst[1];
  const versionFirst = trimmed.match(/^claude-\d+(?:[.-]\d+)*-([a-z]+)(?:[-_\s\d]|$)/u);
  if (versionFirst?.[1]) return versionFirst[1];
  const word = trimmed.split(/[\s_-]+/u)[0];
  return word || undefined;
}

const PLANS_WITHOUT_INCLUDED_FABLE = new Set(["pro", "free"]);

const lacksIncludedModel = (
  reading: Pick<Reading, "models">,
  plan: string | undefined,
  model: string | undefined,
): boolean => {
  if (modelKey(model) !== "fable") return false;
  if (usedForModel(reading, model) !== undefined) return false;
  const normalizedPlan = plan?.trim().toLowerCase();
  return normalizedPlan !== undefined && PLANS_WITHOUT_INCLUDED_FABLE.has(normalizedPlan);
};

/**
 * Whether `model` cannot run on this account right now: either Anthropic refused it on this account,
 * or it's a plan (Pro/Free) without included Fable and without extra usage enabled.
 */
export function isModelUnavailable(
  reading: Pick<Reading, "models" | "extraUsage" | "unavailableModels">,
  plan: string | undefined,
  model: string | undefined,
): boolean {
  const key = modelKey(model);
  if (key === undefined) return false;
  if (reading.unavailableModels?.includes(key) === true) return true;
  return lacksIncludedModel(reading, plan, model) && reading.extraUsage !== true;
}

/**
 * Whether running `model` on this account spends paid extra-usage credits rather than included plan
 * allowance (Pro/Free with extra usage enabled and no included model window).
 */
export function modelNeedsCredits(
  reading: Pick<Reading, "models" | "extraUsage" | "unavailableModels">,
  plan: string | undefined,
  model: string | undefined,
): boolean {
  if (isModelUnavailable(reading, plan, model)) return false;
  return lacksIncludedModel(reading, plan, model) && reading.extraUsage === true;
}

/** The weekly limit scoped to `model` ("claude-fable-5-2", "fable"), if the account has one. */
export function usedForModel(
  reading: Pick<Reading, "models">,
  model: string | undefined,
): number | undefined {
  const m = model?.toLowerCase();
  if (!m) return undefined;
  for (const [name, used] of Object.entries(reading.models)) {
    const word = name.toLowerCase().split(" ")[0] ?? "";
    if (word && m.includes(word)) return used;
  }
  return undefined;
}

/** When the weekly limit scoped to `model` resets (epoch ms), if the account has one. */
export function resetForModel(reading: Reading, model: string | undefined): number | undefined {
  const m = model?.toLowerCase();
  if (!m || !reading.resetsAt) return undefined;
  for (const name of Object.keys(reading.models)) {
    const word = name.toLowerCase().split(" ")[0] ?? "";
    if (word && m.includes(word)) return reading.resetsAt[name];
  }
  return undefined;
}

/** "Fable Weekly" → "Fable". */
export const modelName = (label: string): string => label.slice(0, -" Weekly".length);

const isModelRow = (label: string) => label !== "Weekly" && label.endsWith(" Weekly");

/**
 * Routing values from a reading's rows. A plan without a 5-hour window (Ultra) has nothing to run out of
 * there: once the week is read, its session counts as unused, not unknown.
 */
export function readingFromWindows(windows: ReadonlyArray<UsageWindow>): Reading {
  const used = (label: string) => windows.find((w) => w.label === label)?.usedPercent;
  const weekly = used("Weekly");
  const models: Record<string, number> = {};
  for (const w of windows) {
    if (isModelRow(w.label) && w.usedPercent !== undefined)
      models[modelName(w.label)] = w.usedPercent;
  }
  const resets = resetsFromWindows(windows);
  return {
    session: used("Session") ?? (weekly === undefined ? undefined : 0),
    weekly,
    models,
    ...(Object.keys(resets).length === 0 ? {} : { resetsAt: resets }),
    usable: true,
  };
}

/** When each window of a reading resets, by the names `AccountStatus.resetsAt` uses. */
export function resetsFromWindows(windows: ReadonlyArray<UsageWindow>): Record<string, number> {
  const resets: Record<string, number> = {};
  for (const w of windows) {
    if (w.resetsAt === undefined) continue;
    const name =
      w.label === "Session" || w.label === "Weekly"
        ? w.label
        : isModelRow(w.label)
          ? modelName(w.label)
          : undefined;
    if (name !== undefined) resets[name] = w.resetsAt;
  }
  return resets;
}

/**
 * The account's reading for routing at `now`: unknown when older than `READING_VALID_MS`. A window past its
 * reset counts as unused. `fullSince` is when the account last answered "limit reached" (Swift's
 * `AgentRegistry.fullSince`): it counts as full until a reading newer than that says otherwise.
 */
export function readingFromStatus(
  status: AccountStatus | undefined,
  now: number,
  fullSince?: number,
): Reading {
  const usable = status?.signIn === undefined || status.signIn === "ok";
  let session: number | undefined;
  let weekly: number | undefined;
  const models: Record<string, number> = {};
  const resetsAt: Record<string, number> = {};
  if (status && now - status.at < READING_VALID_MS) {
    const projected = (name: string, used: number | undefined) => {
      if (used === undefined) return undefined;
      const reset = status.resetsAt?.[name];
      if (reset !== undefined && reset <= now) return 0;
      if (reset !== undefined && Number.isFinite(reset)) resetsAt[name] = reset;
      return used;
    };
    weekly = projected("Weekly", status.weekly);
    // Older entries have no models; a session left out next to a read week is a plan without one.
    session = projected("Session", status.session ?? (status.weekly === undefined ? undefined : 0));
    for (const [name, used] of Object.entries(status.models ?? {})) {
      const value = projected(name, used);
      if (value !== undefined) models[name] = value;
    }
  }
  if (fullSince !== undefined && (status?.at ?? -Infinity) < fullSince) {
    session = 100;
    weekly = 100;
  }
  const unavailableModels =
    status?.unavailableModels === undefined
      ? undefined
      : Object.keys(status.unavailableModels).filter((k) => k !== "");
  return {
    session,
    weekly,
    models,
    ...(Object.keys(resetsAt).length === 0 ? {} : { resetsAt }),
    usable,
    ...(status?.extraUsage === undefined ? {} : { extraUsage: status.extraUsage }),
    ...(unavailableModels === undefined || unavailableModels.length === 0
      ? {}
      : { unavailableModels }),
  };
}

// MARK: Shared backoff

/** Wait after the n-th rate limit in a row: 5, 10, 20, then 30 minutes. */
export function backoffMs(failures: number): number {
  return Math.min(5 * MINUTE * 2 ** (Math.max(failures, 1) - 1), MAX_BACKOFF_MS);
}

/** When the account may be asked again; undefined when it may be now. */
export function blockedUntil(status: AccountStatus | undefined, now: number): number | undefined {
  const until = status?.blockedUntil;
  return until !== undefined && until > now ? until : undefined;
}

/**
 * Records a 429 for the account: the server's Retry-After (seconds, held to 1 minute...1 hour), else the
 * growing backoff. An account already blocked keeps its block, so a burst of requests counts as one failure.
 */
export function recordBlock(
  status: AccountStatus | undefined,
  retryAfterSeconds: number | undefined,
  now: number,
): { readonly status: AccountStatus; readonly until: number } {
  const entry: AccountStatus = status ?? { at: -Infinity };
  if (entry.blockedUntil !== undefined && entry.blockedUntil > now) {
    return { status: entry, until: entry.blockedUntil };
  }
  const failures = (entry.failures ?? 0) + 1;
  const wait =
    retryAfterSeconds === undefined
      ? backoffMs(failures)
      : Math.min(Math.max(retryAfterSeconds * 1000, RETRY_AFTER_MIN_MS), RETRY_AFTER_MAX_MS);
  const until = now + wait;
  return { status: { ...entry, failures, blockedUntil: until }, until };
}

/** A successful read ends the backoff. */
export function clearBlock(status: AccountStatus): AccountStatus {
  const { blockedUntil: _blocked, failures: _failures, ...rest } = status;
  return rest;
}

/**
 * The agents pool's room on an account (percent points left under 100%), or undefined when it has none
 * or its reading is too old. An account that can't be read right now (rate limited) keeps its last reading
 * longer.
 */
export function poolRoom(status: AccountStatus | undefined, now: number): number | undefined {
  if (!status) return undefined;
  const blocked = status.blockedUntil !== undefined && status.blockedUntil > now;
  if (now - status.at >= (blocked ? READING_VALID_MS : POOL_READING_VALID_MS)) return undefined;
  const rooms = [
    status.session === undefined ? undefined : 100 - status.session,
    status.weekly === undefined ? undefined : 100 - status.weekly,
  ].filter((r): r is number => r !== undefined);
  if (rooms.length === 0) return undefined;
  const room = Math.min(...rooms);
  return room > 0 ? room : undefined;
}

// MARK: lastdrop's usage.json

const SIGN_IN_STATES: ReadonlyArray<SignInState> = ["ok", "needsSignIn", "signedOut"];

/**
 * Decodes lastdrop's `usage.json` (dates in seconds since 1970) into statuses with epoch-ms times. Entries
 * without a numeric `at` are dropped; unknown fields are ignored; `null` reads as absent.
 */
export function decodeStatusFile(json: string): Record<string, AccountStatus> {
  const root: unknown = JSON.parse(json);
  const out: Record<string, AccountStatus> = {};
  if (!isRecord(root)) return out;
  for (const [id, raw] of Object.entries(root)) {
    if (!isRecord(raw) || typeof raw["at"] !== "number") continue;
    const num = (key: string) => (typeof raw[key] === "number" ? (raw[key] as number) : undefined);
    const date = (value: unknown) => (typeof value === "number" ? value * 1000 : undefined);
    const str = (key: string) => (typeof raw[key] === "string" ? (raw[key] as string) : undefined);
    const numbers = (value: unknown, map: (v: number) => number) => {
      if (!isRecord(value)) return undefined;
      const result: Record<string, number> = {};
      for (const [k, v] of Object.entries(value)) if (typeof v === "number") result[k] = map(v);
      return result;
    };
    const signIn = str("signIn");
    const unavailableRaw = numbers(raw["unavailableModels"], (v) => v * 1000);
    const unavailableModels =
      unavailableRaw === undefined
        ? undefined
        : Object.fromEntries(
            Object.entries(unavailableRaw).flatMap(([k, v]) => {
              const key = modelKey(k);
              return key === undefined ? [] : [[key, v] as const];
            }),
          );
    out[id] = dropUndefined({
      session: num("session"),
      weekly: num("weekly"),
      at: raw["at"] * 1000,
      models: numbers(raw["models"], (v) => v),
      plan: str("plan"),
      blockedUntil: date(raw["blockedUntil"]),
      failures: num("failures"),
      resetsAt: numbers(raw["resetsAt"], (v) => v * 1000),
      signIn: SIGN_IN_STATES.find((s) => s === signIn),
      signInDetail: str("signInDetail"),
      signInEndsAt: date(raw["signInEndsAt"]),
      extraUsage: typeof raw["extraUsage"] === "boolean" ? raw["extraUsage"] : undefined,
      unavailableModels:
        unavailableModels !== undefined && Object.keys(unavailableModels).length > 0
          ? unavailableModels
          : undefined,
    });
  }
  return out;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function dropUndefined<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}

/** `usage.json` as lastdrop writes it: dates in seconds since 1970, sorted keys. */
export function encodeStatusFile(statuses: Readonly<Record<string, AccountStatus>>): string {
  const seconds = (ms: number | undefined) => (ms === undefined ? undefined : ms / 1000);
  const out: Record<string, unknown> = {};
  for (const id of Object.keys(statuses).toSorted()) {
    const s = statuses[id]!;
    const resets =
      s.resetsAt === undefined
        ? undefined
        : Object.fromEntries(Object.entries(s.resetsAt).map(([k, v]) => [k, v / 1000]));
    const unavailableModels =
      s.unavailableModels === undefined || Object.keys(s.unavailableModels).length === 0
        ? undefined
        : Object.fromEntries(
            Object.entries(s.unavailableModels)
              .toSorted(([a], [b]) => a.localeCompare(b))
              .map(([k, v]) => [k, v / 1000]),
          );
    out[id] = dropUndefined({
      at: Number.isFinite(s.at) ? s.at / 1000 : DISTANT_PAST_SECONDS,
      blockedUntil: seconds(s.blockedUntil),
      extraUsage: s.extraUsage,
      failures: s.failures,
      models: s.models,
      plan: s.plan,
      resetsAt: resets,
      session: s.session,
      signIn: s.signIn,
      signInDetail: s.signInDetail,
      signInEndsAt: seconds(s.signInEndsAt),
      unavailableModels,
      weekly: s.weekly,
    });
  }
  return JSON.stringify(out, null, 2);
}

/** Swift's `Date.distantPast` in seconds: an entry never read. */
const DISTANT_PAST_SECONDS = -62_135_769_600;

/**
 * The status after a successful reading at `at` (the app's `SubagentUsage.update`): numbers, models and
 * resets from the windows when newer than what's kept; the plan whenever known. Clears recorded model
 * refusals when the plan changes, extra usage turns on, or a model's own window appears.
 */
export function statusWithReading(
  status: AccountStatus | undefined,
  reading: {
    readonly windows: ReadonlyArray<UsageWindow>;
    readonly at: number;
    readonly plan?: string | undefined;
    readonly extraUsage?: boolean | undefined;
  },
): AccountStatus {
  let entry: AccountStatus = status ?? { at: -Infinity };
  const prevPlan = entry.plan?.trim().toLowerCase();
  const nextPlan = reading.plan?.trim().toLowerCase();
  const planChanged = prevPlan !== undefined && nextPlan !== undefined && prevPlan !== nextPlan;
  const extraUsageEnabled = reading.extraUsage === true && entry.extraUsage !== true;
  let parsed: Reading | undefined;
  if (reading.at > entry.at) {
    parsed = readingFromWindows(reading.windows);
    entry = dropUndefined({
      ...entry,
      session: parsed.session,
      weekly: parsed.weekly,
      models: Object.keys(parsed.models).length === 0 ? undefined : parsed.models,
      resetsAt: resetsFromWindows(reading.windows),
      ...(reading.extraUsage === undefined ? {} : { extraUsage: reading.extraUsage }),
      at: reading.at,
    });
  } else if (reading.extraUsage !== undefined && entry.extraUsage === undefined) {
    entry = { ...entry, extraUsage: reading.extraUsage };
  }
  if (reading.plan !== undefined) {
    entry = { ...entry, plan: reading.plan };
  }
  if (entry.unavailableModels !== undefined) {
    if (planChanged || extraUsageEnabled) {
      entry = statusWithoutUnavailableModels(entry);
    } else if (parsed !== undefined) {
      const remaining = Object.fromEntries(
        Object.entries(entry.unavailableModels).filter(
          ([key]) => usedForModel(parsed!, key) === undefined,
        ),
      );
      entry =
        Object.keys(remaining).length === 0
          ? statusWithoutUnavailableModels(entry)
          : { ...entry, unavailableModels: remaining };
    }
  }
  return entry;
}

/** Records that this account refused `model` as unavailable on its plan. */
export function statusWithModelUnavailable(
  status: AccountStatus | undefined,
  model: string | undefined,
  at: number,
): AccountStatus | undefined {
  const key = modelKey(model);
  if (key === undefined) return status;
  const entry: AccountStatus = status ?? { at: -Infinity };
  return {
    ...entry,
    unavailableModels: { ...entry.unavailableModels, [key]: at },
  };
}

/** Clears recorded model-unavailable refusals (e.g. after re-signing in or a plan upgrade). */
export function statusWithoutUnavailableModels(status: AccountStatus): AccountStatus {
  const { unavailableModels: _removed, ...rest } = status;
  return rest;
}

/** The status with the keeper's judgement of the sign-in. */
export const statusWithSignIn = (
  status: AccountStatus | undefined,
  signIn: {
    readonly state: SignInState;
    readonly detail?: string | undefined;
    readonly endsAt?: number | undefined;
  },
): AccountStatus =>
  dropUndefined({
    ...(status ?? { at: -Infinity }),
    signIn: signIn.state,
    signInDetail: signIn.detail,
    signInEndsAt: signIn.endsAt,
  });

/** Whether a plan has no 5-hour window ("Ultra"). */
export const planHasNoSession = (plan: string | undefined): boolean =>
  plan?.trim().toLowerCase() === "ultra";

/**
 * A reading's rows as they stand at `now`: none when the reading is older than `READING_VALID_MS` (or its time is
 * unknown), and a row whose reset has passed counts as unused (no reset left to show), like `readingFromStatus`.
 */
export function currentWindows(
  windows: ReadonlyArray<UsageWindow>,
  at: number | undefined,
  now: number,
): UsageWindow[] {
  if (at === undefined || !Number.isFinite(at) || now - at >= READING_VALID_MS) return [];
  return windows.map((window) => {
    if (window.resetsAt === undefined || window.resetsAt > now) return window;
    const { resetsAt: _, ...rest } = window;
    return window.usedPercent === undefined ? rest : { ...rest, usedPercent: 0 };
  });
}

/**
 * An account's windows from its `usage.json` entry at `now`, for a reading this process didn't make (it keeps numbers
 * and resets, not rows). Session unless the plan has no 5-hour window (Ultra); then Weekly, then one weekly row per
 * model ("Fable Weekly"). Old entries and passed resets go through `currentWindows`.
 */
export function windowsFromStatus(status: AccountStatus | undefined, now: number): UsageWindow[] {
  if (status === undefined) return [];
  const row = (label: string, used: number | undefined, reset: number | undefined): UsageWindow[] =>
    used === undefined || !Number.isFinite(used)
      ? []
      : [
          {
            label,
            usedPercent: Math.min(Math.max(used, 0), 100),
            ...(reset !== undefined && Number.isFinite(reset) ? { resetsAt: reset } : {}),
          },
        ];
  return currentWindows(
    [
      ...(planHasNoSession(status.plan)
        ? []
        : row("Session", status.session, status.resetsAt?.["Session"])),
      ...row("Weekly", status.weekly, status.resetsAt?.["Weekly"]),
      ...Object.entries(status.models ?? {}).flatMap(([name, used]) =>
        row(`${name} Weekly`, used, status.resetsAt?.[name]),
      ),
    ],
    status.at,
    now,
  );
}
