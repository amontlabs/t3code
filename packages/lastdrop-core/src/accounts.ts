/**
 * Which Claude account a subagent or a T3 thread runs on, from one pool: exhaust any account with room
 * (< 100%), preferring a user-selected priority account first, then the soonest reset, then the smallest
 * plan for subagents or the most room in Pro-sized windows for threads.
 */
import { PRO_SIZE, type PlanSize, planSize } from "./planSize.ts";
import {
  isModelUnavailable,
  modelNeedsCredits,
  type Reading,
  resetForModel,
  usedForModel,
} from "./usage.ts";

export interface Candidate {
  /** The account's id ("main", "claude-2"). */
  readonly id: string;
  readonly name: string;
  /** Percent of the 5-hour window used, 0...100; undefined when unknown. */
  readonly sessionUsed: number | undefined;
  /** Percent of the week used; undefined when unknown. */
  readonly weeklyUsed: number | undefined;
  /** The weekly limit scoped to the run's model ("Fable Weekly"), when the account has one. */
  readonly modelUsed?: number | undefined;
  /** When the 5-hour window resets (epoch ms); undefined when unknown, passed, or absent (Ultra). */
  readonly sessionResetsAt?: number | undefined;
  /** When the weekly window resets (epoch ms); undefined when unknown or passed. */
  readonly weeklyResetsAt?: number | undefined;
  /** When the run's model-scoped weekly window resets (epoch ms); undefined when none. */
  readonly modelResetsAt?: number | undefined;
  /** The calling session runs on it: among unknown accounts, it is tried last. */
  readonly isOwn?: boolean | undefined;
  /** Pro when left out. */
  readonly size?: PlanSize | undefined;
  /** User-selected priority account: wins ahead of reset, plan size and room checks while it has room. */
  readonly priority?: boolean | undefined;
  /** The run's model is not available on this account; skip it for this model (fine for other models). */
  readonly modelUnavailable?: boolean | undefined;
  /** Running the model here would spend paid usage credits; prefer included-plan accounts first. */
  readonly modelNeedsCredits?: boolean | undefined;
}

const sizeOf = (c: Candidate): PlanSize => c.size ?? PRO_SIZE;

/** Minute bucketing collapses sub-second `resets_at` jitter from Anthropic's API into one reset time. */
const RESET_BUCKET_MS = 60_000;

const resetBucket = (ms: number | undefined): number =>
  ms === undefined || !Number.isFinite(ms) ? Infinity : Math.round(ms / RESET_BUCKET_MS);

const weeklyResetBucket = (c: Candidate): number =>
  Math.min(resetBucket(c.weeklyResetsAt), resetBucket(c.modelResetsAt));

const sessionResetBucket = (c: Candidate): number => resetBucket(c.sessionResetsAt);

/** Negative when `a` includes the model in its plan and `b` would spend paid extra-usage credits. */
function compareCredits(a: Candidate, b: Candidate): number {
  const aCredits = a.modelNeedsCredits === true ? 1 : 0;
  const bCredits = b.modelNeedsCredits === true ? 1 : 0;
  return aCredits - bCredits;
}

/** Negative when `a` has explicit priority over `b`. */
function comparePriority(a: Candidate, b: Candidate): number {
  const aPriority = a.priority === true ? 1 : 0;
  const bPriority = b.priority === true ? 1 : 0;
  return bPriority - aPriority;
}

/** Negative when `a` resets sooner than `b` (weekly/model reset first, then 5-hour session reset). */
function compareReset(a: Candidate, b: Candidate): number {
  const weeklyA = weeklyResetBucket(a);
  const weeklyB = weeklyResetBucket(b);
  if (weeklyA !== weeklyB) return weeklyA < weeklyB ? -1 : 1;
  const sessionA = sessionResetBucket(a);
  const sessionB = sessionResetBucket(b);
  if (sessionA !== sessionB) return sessionA < sessionB ? -1 : 1;
  return 0;
}

/**
 * The subagent's account: any account with room (< 100%), preferring a priority account first, then the
 * soonest reset, then the smallest plan, then the most room left. When no account is known to have room,
 * one whose usage is unknown (priority first, then another than the session's own) is tried: it refuses
 * quickly if it's full, while one known to be full surely fails.
 */
export function pick<C extends Candidate>(candidates: ReadonlyArray<C>): C | undefined {
  const room = (c: Candidate): number | undefined => {
    if (c.modelUnavailable === true) return undefined;
    if (c.sessionUsed === undefined || c.weeklyUsed === undefined) return undefined;
    let r = Math.min(100 - c.sessionUsed, 100 - c.weeklyUsed);
    if (c.modelUsed !== undefined) r = Math.min(r, 100 - c.modelUsed);
    return r > 0 ? r : undefined;
  };
  let best: { candidate: C; room: number } | undefined;
  for (const c of candidates) {
    const r = room(c);
    if (r === undefined) continue;
    if (!best) {
      best = { candidate: c, room: r };
      continue;
    }
    // Ties keep the earlier one in the order.
    const credits = compareCredits(c, best.candidate);
    if (credits < 0) {
      best = { candidate: c, room: r };
      continue;
    }
    if (credits > 0) continue;
    const priority = comparePriority(c, best.candidate);
    if (priority < 0) {
      best = { candidate: c, room: r };
      continue;
    }
    if (priority > 0) continue;
    const reset = compareReset(c, best.candidate);
    if (reset < 0) {
      best = { candidate: c, room: r };
      continue;
    }
    if (reset > 0) continue;
    const size = sizeOf(c).session;
    const bestSize = sizeOf(best.candidate).session;
    if (size < bestSize || (size === bestSize && r > best.room)) best = { candidate: c, room: r };
  }
  return best?.candidate ?? unknown(candidates);
}

/** The last resort: an account nothing is known about, included-plan and priority first, then another than the session's own. */
export function unknown<C extends Candidate>(candidates: ReadonlyArray<C>): C | undefined {
  const list = candidates.filter(
    (c) =>
      c.modelUnavailable !== true && (c.sessionUsed === undefined || c.weeklyUsed === undefined),
  );
  const firstOf = (subset: ReadonlyArray<C>) =>
    subset.find((c) => c.priority === true && !c.isOwn) ??
    subset.find((c) => c.priority === true) ??
    subset.find((c) => !c.isOwn) ??
    subset[0];
  return firstOf(list.filter((c) => c.modelNeedsCredits !== true)) ?? firstOf(list);
}

/**
 * Room in Pro-sized windows: what's left of the 5-hour window and of the week, times the plan's size,
 * whichever is tighter. Undefined when unknown or the model isn't available on this account.
 */
export function threadRoom(c: Candidate): number | undefined {
  if (c.modelUnavailable === true) return undefined;
  if (c.sessionUsed === undefined || c.weeklyUsed === undefined) return undefined;
  const size = sizeOf(c);
  let room = Math.min(size.session * (100 - c.sessionUsed), size.weekly * (100 - c.weeklyUsed));
  if (c.modelUsed !== undefined) room = Math.min(room, size.weekly * (100 - c.modelUsed));
  return room / 100;
}

/**
 * The account a T3 Code thread starts on, or moves to when moving costs nothing: any account with room
 * (< 100%), preferring included-plan accounts first, then a priority account, then the soonest reset, then
 * the most room in Pro-sized windows. If none is known to have room, one whose usage is unknown. Undefined
 * when every account is at a limit or lacks the model.
 */
export function pickForThread<C extends Candidate>(candidates: ReadonlyArray<C>): C | undefined {
  let found: { candidate: C; room: number } | undefined;
  for (const c of candidates) {
    const r = threadRoom(c);
    if (r === undefined || r <= 0) continue;
    if (!found) {
      found = { candidate: c, room: r };
      continue;
    }
    const credits = compareCredits(c, found.candidate);
    if (credits < 0) {
      found = { candidate: c, room: r };
      continue;
    }
    if (credits > 0) continue;
    const priority = comparePriority(c, found.candidate);
    if (priority < 0) {
      found = { candidate: c, room: r };
      continue;
    }
    if (priority > 0) continue;
    const reset = compareReset(c, found.candidate);
    if (reset < 0 || (reset === 0 && r > found.room)) found = { candidate: c, room: r };
  }
  return found?.candidate ?? unknown(candidates);
}

/**
 * Where new work goes now, as badges per account id: "Threads" (a new T3 thread), "Subagents" (a delegated
 * Claude run), and each model with its own weekly limit ("Fable": a subagent on that model). Accounts that
 * can't run (`usable` false) take nothing.
 */
export function routingBadges(
  accounts: ReadonlyArray<{
    readonly id: string;
    readonly reading: Reading;
    readonly plan?: string | undefined;
    readonly priority?: boolean | undefined;
  }>,
): Readonly<Record<string, ReadonlyArray<string>>> {
  const usable = accounts.filter((a) => a.reading.usable);
  const candidates = (model: string | undefined): Candidate[] =>
    usable.map((a) => ({
      id: a.id,
      name: a.id,
      sessionUsed: a.reading.session,
      weeklyUsed: a.reading.weekly,
      modelUsed: usedForModel(a.reading, model),
      sessionResetsAt: a.reading.resetsAt?.["Session"],
      weeklyResetsAt: a.reading.resetsAt?.["Weekly"],
      modelResetsAt: resetForModel(a.reading, model),
      size: planSize(a.plan),
      priority: a.priority,
      ...(isModelUnavailable(a.reading, a.plan, model) ? { modelUnavailable: true } : {}),
      ...(modelNeedsCredits(a.reading, a.plan, model) ? { modelNeedsCredits: true } : {}),
    }));
  const badges: Record<string, string[]> = {};
  const mark = (id: string | undefined, badge: string) => {
    if (id !== undefined) (badges[id] ??= []).push(badge);
  };
  mark(pickForThread(candidates(undefined))?.id, "Threads");
  mark(pick(candidates(undefined))?.id, "Subagents");
  const models = new Set(usable.flatMap((a) => Object.keys(a.reading.models)));
  for (const model of [...models].toSorted()) {
    mark(pick(candidates(model.toLowerCase()))?.id, model);
  }
  return badges;
}

/** True while the account can still answer: model available and below 100% of every window. */
export function hasRoom(c: Candidate): boolean {
  if (c.modelUnavailable === true) return false;
  if (c.sessionUsed === undefined || c.weeklyUsed === undefined) return false;
  return c.sessionUsed < 100 && c.weeklyUsed < 100 && (c.modelUsed ?? 0) < 100;
}

/**
 * The account the calling session runs as: the Claude app passes it to its Code-tab sessions; a terminal
 * session is the one its config folder is signed in to. `signedInUuid` reads a config folder's
 * `.claude.json` (`oauthAccount.accountUuid`; undefined folder = the default one) and is the caller's I/O.
 */
export function ownAccountUuid(
  environment: Readonly<Record<string, string | undefined>>,
  signedInUuid: (configDir: string | undefined) => string | undefined,
): string | undefined {
  const expand = (path: string): string => {
    const home = environment["HOME"];
    return home && (path === "~" || path.startsWith("~/")) ? home + path.slice(1) : path;
  };
  // The folder a run is signed in at wins: a T3 thread on another account carries the Claude app's UUID too.
  const secure = environment["CLAUDE_SECURESTORAGE_CONFIG_DIR"];
  if (secure) {
    const uuid = signedInUuid(expand(secure));
    if (uuid) return uuid;
  }
  const app = environment["CLAUDE_CODE_ACCOUNT_UUID"];
  if (app) return app;
  const dir = environment["CLAUDE_CONFIG_DIR"];
  return signedInUuid(dir === undefined ? undefined : expand(dir));
}
