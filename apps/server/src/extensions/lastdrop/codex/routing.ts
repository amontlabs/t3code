/**
 * The routing over lastdrop's files: the account list, each home's sign-in, the readings and the thread records
 * (`@t3tools/lastdrop-node`'s `CodexAccountFiles`), with T3's own reading of Codex's rate limits.
 */
import type { ServerProviderUsageLimits } from "@t3tools/contracts";
import {
  chooseCodexAccount,
  type CodexAccountFiles,
  codexAccountFiles,
  type CodexRoom,
  type CodexUsageRecord,
  fileLogger,
  isCodexAccountFull,
  type PoolRoom,
  recordedCodexAccount,
} from "@t3tools/lastdrop-node";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { ServerConfig } from "../../../config.ts";
import {
  codexRateLimitsToLimits,
  codexUsageLimitResetAt,
  mergeCodexRateLimits,
} from "../../../provider/codexUsageLimits.ts";
import { lastdropDataDir } from "../../dataDir.ts";
import type { CodexRouting } from "./factory.ts";

const setting = (name: string) =>
  Config.String(name).pipe(Config.option, Effect.orElseSucceed(Option.none));

interface LiveCodexRouting {
  readonly routing: LastdropCodexRouting;
  readonly sharedHome: string;
}

const routings = new Map<string, LiveCodexRouting>();

/**
 * The routing over this server's lastdrop files and the shared `~/.codex` it routes away from, shared by the
 * client-factory wrapper, the Codex driver wrapper and the accounts service. Undefined under vitest (T3's tests
 * build these), with `LASTDROP_CODEX_ROUTING=0`, or without T3's server config.
 */
export const lastdropCodexRouting: Effect.Effect<LiveCodexRouting | undefined> = Effect.gen(
  function* () {
    const underTest = yield* setting("VITEST");
    const off = yield* setting("LASTDROP_CODEX_ROUTING");
    const config = yield* Effect.serviceOption(ServerConfig);
    if (
      underTest._tag === "Some" ||
      (off._tag === "Some" && off.value === "0") ||
      Option.isNone(config)
    ) {
      return undefined;
    }
    const dataDir = lastdropDataDir(config.value);
    // One routing per data folder: its full marks are this server's memory, and every user must see the same.
    const known = routings.get(dataDir);
    if (known !== undefined) return known;
    const home = yield* HostProcess.HomeDirectory;
    const live = {
      routing: makeCodexRouting({
        files: codexAccountFiles(dataDir),
        now: Date.now,
        log: fileLogger(`${dataDir}/lastdrop.log`),
      }),
      sharedHome: `${home}/.codex`,
    };
    routings.set(dataDir, live);
    return live;
  },
);

/** A reading older than this says nothing about the account's room now. */
const CODEX_READING_VALID_MS = 2 * 60 * 60_000;
/** How long an account counts as full when Codex says it hit a limit without saying until when. */
const FULL_WITHOUT_RESET_MS = 60 * 60_000;

const isoOf = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

/**
 * T3's limit windows for a reading (Codex's main allowance), or undefined without one. Banked resets name the
 * available credit that expires first, so **Use reset** redeems that one on this account.
 */
export function codexLimits(
  record: CodexUsageRecord | undefined,
): ServerProviderUsageLimits | undefined {
  if (record?.limits === undefined) return undefined;
  const limits = codexRateLimitsToLimits({
    snapshot: record.limits,
    resetCredits: record.resetCredits,
    checkedAt: isoOf(record.readAt),
  });
  const next = (record.resetCredits?.credits ?? [])
    .filter((credit) => credit.status === "available")
    .toSorted((a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity))[0];
  return limits.resetCredits && next && limits.resetCredits.availableCount > 0
    ? { ...limits, resetCredits: { ...limits.resetCredits, nextCreditId: next.id } }
    : limits;
}

/** What picking knows of an account's room from its reading: unknown without a recent one. */
export function codexRoom(
  key: string,
  signedIn: boolean,
  record: CodexUsageRecord | undefined,
  now: number,
): CodexRoom {
  const limits = codexLimits(record);
  if (
    record === undefined ||
    limits === undefined ||
    now - record.readAt > CODEX_READING_VALID_MS
  ) {
    return { key, signedIn };
  }
  const used = (kinds: ReadonlyArray<string>) =>
    Math.max(
      0,
      ...limits.windows
        .filter((w) => kinds.includes(w.kind))
        // A window whose reset has passed is unused again.
        .map((w) =>
          w.resetsAt !== undefined && Date.parse(w.resetsAt) <= now ? 0 : w.usedPercent,
        ),
    );
  const resetAt = (kinds: ReadonlyArray<string>) => {
    const times = limits.windows
      .filter((w) => kinds.includes(w.kind) && w.resetsAt !== undefined)
      .map((w) => Date.parse(w.resetsAt!))
      .filter((ms) => Number.isFinite(ms) && ms > now);
    return times.length === 0 ? undefined : Math.min(...times);
  };
  const sessionResetsAt = resetAt(["session"]);
  const weeklyResetsAt = resetAt(["weekly", "monthly"]);
  const reached = record.limits?.rateLimitReachedType;
  const reset = codexUsageLimitResetAt(record.limits);
  const fullUntil =
    reached === undefined || reached === null
      ? undefined
      : reset === null
        ? record.readAt + FULL_WITHOUT_RESET_MS
        : Date.parse(reset);
  return {
    key,
    signedIn,
    sessionUsed: used(["session"]),
    weeklyUsed: used(["weekly", "monthly"]),
    ...(sessionResetsAt === undefined ? {} : { sessionResetsAt }),
    ...(weeklyResetsAt === undefined ? {} : { weeklyResetsAt }),
    ...(fullUntil === undefined ? {} : { fullUntil }),
  };
}

/** An account a turn's end left at a limit: until when, and when it was seen (epoch ms). */
interface FullMark {
  readonly until: number;
  readonly at: number;
}

/** Every account's room, in the list's order; `fullUntil` holds the accounts seen at a limit. */
async function codexRooms(
  files: CodexAccountFiles,
  now: number,
  fullUntil: ReadonlyMap<string, FullMark>,
): Promise<CodexRoom[]> {
  const [list, usage] = await Promise.all([files.list(), files.usage()]);
  return Promise.all(
    list.accounts.map(async (account) => {
      const room = codexRoom(
        account.key,
        await files.signedIn(account.key),
        usage[account.key],
        now,
      );
      const marked = fullUntil.get(account.key)?.until;
      return marked === undefined || marked <= now || (room.fullUntil ?? 0) >= marked
        ? room
        : { ...room, fullUntil: marked };
    }),
  );
}

export interface LastdropCodexRouting extends CodexRouting {
  /** The account a new thread would open on now (the roomiest), or undefined while none is signed in. */
  readonly pick: () => Promise<{ readonly account: string; readonly home: string } | undefined>;
  /** Whether any account can take a run, for the agents' Codex entries; null while none is signed in. */
  readonly room: () => Promise<PoolRoom | null>;
  /**
   * The account's usage was read in full, in a read that began at `startedAt`: that reading speaks for the
   * account, so a mark a turn's end left before then goes (a reset redeemed since would otherwise stay hidden
   * until the old reset time). A mark from after the read began is newer than its numbers and stays.
   */
  readonly usageRead: (account: string, startedAt: number) => void;
}

export function makeCodexRouting(options: {
  readonly files: CodexAccountFiles;
  readonly now: () => number;
  readonly log: (line: string) => void;
}): LastdropCodexRouting {
  const { files, now, log } = options;
  // A turn that ended at a limit marks its account here (the server's memory), so the reopen leaves it even
  // before Codex's own update reaches the reading.
  const fullUntil = new Map<string, FullMark>();
  return {
    route: async (threadId) => {
      const at = now();
      const [rooms, threads] = await Promise.all([
        codexRooms(files, at, fullUntil),
        files.threads(),
      ]);
      const choice = chooseCodexAccount({
        rooms,
        recorded: recordedCodexAccount(threads, threadId),
        now: at,
      });
      if (choice === undefined) return undefined;
      log(`codex: thread ${threadId} opens on ${choice.key} (${choice.why})`);
      return { account: choice.key, home: files.home(choice.key) };
    },
    pick: async () => {
      const at = now();
      const choice = chooseCodexAccount({ rooms: await codexRooms(files, at, fullUntil), now: at });
      return choice === undefined
        ? undefined
        : { account: choice.key, home: files.home(choice.key) };
    },
    room: async () => {
      const at = now();
      const [rooms, usage] = await Promise.all([codexRooms(files, at, fullUntil), files.usage()]);
      const signedIn = rooms.filter((room) => room.signedIn);
      if (signedIn.length === 0) return null;
      const open = signedIn.filter((room) => !isCodexAccountFull(room, at));
      if (open.length === 0) {
        return {
          full: signedIn.map((room) => ({
            name: room.key,
            ...(room.fullUntil === undefined ? {} : { until: room.fullUntil }),
          })),
          roomReadAt: undefined,
        };
      }
      const readAt = Math.max(
        ...open.map((room) =>
          room.sessionUsed === undefined && room.weeklyUsed === undefined
            ? -Infinity
            : (usage[room.key]?.readAt ?? -Infinity),
        ),
      );
      return { full: undefined, roomReadAt: Number.isFinite(readAt) ? readAt : undefined };
    },
    usageRead: (account, startedAt) => {
      const marked = fullUntil.get(account);
      if (marked !== undefined && marked.at < startedAt) fullUntil.delete(account);
    },
    recordThread: (account, threadId, nativeThreadId) =>
      files.recordThread(nativeThreadId, { account, threadId, at: now() }),
    observeLimits: (account, snapshot) =>
      files.updateUsage(account, (current) => {
        const limits = mergeCodexRateLimits(current?.limits, snapshot);
        if (limits === undefined) return current;
        const { error: _, ...rest } = current ?? { readAt: now() };
        return { ...rest, readAt: now(), limits };
      }),
    atLimit: async (account) => {
      const at = now();
      const reset = codexUsageLimitResetAt((await files.usage())[account]?.limits);
      const resetMs = reset === null ? Number.NaN : Date.parse(reset);
      fullUntil.set(account, { until: resetMs > at ? resetMs : at + FULL_WITHOUT_RESET_MS, at });
      const choice = chooseCodexAccount({ rooms: await codexRooms(files, at, fullUntil), now: at });
      return choice === undefined || choice.why === "allFull" || choice.key === account
        ? undefined
        : choice.key;
    },
    log,
  };
}
