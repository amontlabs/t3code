/**
 * The agents adapter: each session runs on one entry of its agent's chain, forwarded to that
 * entry's native instance. Records name the lastdrop instance, `driver` stays the inner one. At a
 * usage limit partway it marks the entry out, adds a notice, ends the run as held for its continuation
 * and signals `fallback.ts`.
 */
import {
  ProviderDriverKind,
  TurnItemId,
  type ModelSelection,
  type NodeId,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderCapabilities,
  type ProviderInstanceId,
  type RunId,
  type RuntimeMode,
  type ServerProviderModel,
  type ThreadId,
} from "@t3tools/contracts";
import { modelUnavailable } from "@t3tools/lastdrop-node";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import {
  ProviderAdapterOpenSessionError,
  ProviderAdapterResumeThreadError,
  type ProviderAdapterV2,
  type ProviderAdapterV2Error,
  type ProviderAdapterV2Event,
  type ProviderAdapterV2SessionRuntime,
} from "@t3tools/provider-core/server/ProviderAdapter";

import { AcpProviderCapabilitiesV2 } from "@t3tools/provider-acp/server/adapter";

import {
  stepId,
  stepLabel,
  stepSelection,
  type AgentDefinition,
  type AgentStep,
} from "./catalog.ts";
import {
  defaultCommandAnswerServices,
  makeSessionAnswers,
  type CommandAnswerServices,
} from "./commandAnswers.ts";
import { entryRuntimePolicy } from "./permissions.ts";
import { isUsageLimit } from "../endpointRoom.ts";
import { antigravityQuotaReset } from "./antigravityQuota.ts";
import type { FallbackSignals, Room } from "./room.ts";
import type { NativeEntry } from "./shared.ts";
import { makeStoredMap, type StoredMap } from "./store.ts";

type Adapter = ProviderAdapterV2["Service"];

const LASTDROP_DRIVER = ProviderDriverKind.make("lastdropAgents");

/**
 * An open failure whose message is its reason: T3 shows the failed open's `message`, and T3's own names only
 * the session.
 */
class RouterOpenSessionError extends ProviderAdapterOpenSessionError {
  override get message(): string {
    return typeof this.cause === "string" ? this.cause : super.message;
  }
}

/** What a failed open said: its cause's own words when it carries one, as T3 reads a failure. */
const openFailureText = (error: { readonly message: string; readonly cause?: unknown }): string =>
  error.cause instanceof Error
    ? error.cause.message
    : typeof error.cause === "string"
      ? error.cause
      : error.message;

export interface RouterOptions {
  readonly instanceId: ProviderInstanceId;
  /** The agents now (the catalog reloads live). */
  readonly agents: () => ReadonlyArray<AgentDefinition>;
  /**
   * The native instance's adapter, looked up when a session opens (late: no layer cycle).
   * Undefined when the instance is missing or disabled: the entry is skipped like one without room.
   */
  readonly resolveTarget: (instanceId: ProviderInstanceId) => Effect.Effect<Adapter | undefined>;
  readonly room: Room;
  readonly fallbacks: FallbackSignals;
  /** Which entry made each native thread, by native id; shared by the driver's sessions. */
  readonly nativeEntries?: StoredMap<NativeEntry>;
  /** The runtime modes the entry's instance supports (its snapshot's). */
  readonly innerRuntimeModes?: (
    instanceId: ProviderInstanceId,
  ) => Effect.Effect<ReadonlyArray<RuntimeMode> | undefined>;
  /** The models the entry's instance publishes, for its effort option's id and levels. */
  readonly innerModels?: (
    instanceId: ProviderInstanceId,
  ) => Effect.Effect<ReadonlyArray<ServerProviderModel> | undefined>;
  /** Rules, judge and log for the approval requests lastdrop answers under `auto`. */
  readonly commandAnswers?: CommandAnswerServices;
  /**
   * True when the entry's account pool wrapper already queued a move to another account for this thread:
   * leave the limit terminal to that continuation instead of marking the entry out or switching providers.
   */
  readonly accountMoving?: (threadId: ThreadId, step: AgentStep) => boolean;
}

/** Maps the runtime policy at the top of an adapter input to what the entry's instance needs. */
const withEntryPolicy = <A>(
  step: AgentStep,
  supported: ReadonlyArray<RuntimeMode> | undefined,
  value: A,
): A =>
  isPlainObject(value) && isPlainObject(value.runtimePolicy)
    ? ({
        ...value,
        runtimePolicy: entryRuntimePolicy(step, value.runtimePolicy as never, supported),
      } as A)
    : value;

/**
 * Capabilities every target offers: booleans all must be true, numbers the least, arrays the
 * common values; the first target's other values. Instance-level calls carry no thread.
 */
const intersect = (values: ReadonlyArray<unknown>): unknown => {
  const [first, ...rest] = values;
  if (rest.length === 0) return first;
  if (typeof first === "boolean") return values.every((value) => value === true);
  if (typeof first === "number")
    return Math.min(...values.filter((value): value is number => typeof value === "number"));
  if (Array.isArray(first))
    return first.filter((item) =>
      rest.every((value) => Array.isArray(value) && value.includes(item)),
    );
  if (isPlainObject(first)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(first))
      out[key] = intersect(values.map((value) => (isPlainObject(value) ? value[key] : undefined)));
    return out;
  }
  return first;
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" &&
  value !== null &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

/**
 * Rewrites instance ids deep inside adapter records. `modelSelection` objects are swapped whole
 * (`selection`), other `providerInstanceId`/`instanceId`/`createdByProviderInstanceId` fields
 * equal to `from` become `to`. Non-plain objects (DateTime, Uint8Array) are left alone.
 */
const restamp = (
  value: unknown,
  from: ProviderInstanceId,
  to: ProviderInstanceId,
  selection: (inner: ModelSelection) => ModelSelection,
): unknown => {
  if (Array.isArray(value)) return value.map((entry) => restamp(entry, from, to, selection));
  if (!isPlainObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (
      (key === "modelSelection" || key === "currentModelSelection") &&
      isPlainObject(entry) &&
      entry.instanceId === from
    ) {
      out[key] = selection(entry as unknown as ModelSelection);
    } else if (
      (key === "providerInstanceId" ||
        key === "instanceId" ||
        key === "createdByProviderInstanceId") &&
      entry === from
    ) {
      out[key] = to;
    } else {
      out[key] = restamp(entry, from, to, selection);
    }
  }
  return out;
};

interface Picked {
  readonly index: number;
  readonly step: AgentStep;
  readonly target: Adapter;
}

export const makeRouterAdapter = (options: RouterOptions): Adapter => {
  const outerId = options.instanceId;
  const nativeEntries = options.nativeEntries ?? makeStoredMap<NativeEntry>();

  const findAgent = (name: string) =>
    options.agents().find((candidate) => candidate.enabled && candidate.name === name);

  /** The entry's adapter when its instance exists and it has room; else why not (`noRoom` for the latter). */
  const check = Effect.fn("LastdropRouter.check")(function* (step: AgentStep) {
    const target = yield* options.resolveTarget(step.instanceId);
    if (target === undefined) return { reason: `${stepLabel(step)} is not set up` } as const;
    const out = yield* options.room.out(step);
    if (out !== undefined) return { reason: `${stepLabel(step)} ${out}`, noRoom: true } as const;
    return { target } as const;
  });

  /** The first usable entry, in `order`. */
  const firstUsable = Effect.fn("LastdropRouter.firstUsable")(function* (
    agent: AgentDefinition,
    order: ReadonlyArray<number>,
  ) {
    for (const index of order) {
      const step = agent.chain[index]!;
      const checked = yield* check(step);
      if ("target" in checked) return { index, step, target: checked.target } satisfies Picked;
    }
    return undefined;
  });

  const chainOrder = (agent: AgentDefinition, first?: number) => [
    ...(first === undefined ? [] : [first]),
    ...agent.chain.map((_, index) => index).filter((index) => index !== first),
  ];

  /**
   * The entry that made the session's native thread: from the stored map, else from the previous
   * session's driver when exactly one entry runs on it. Unknown means it is never resumed.
   */
  const previousEntry = Effect.fn("LastdropRouter.previousEntry")(function* (
    agent: AgentDefinition,
    input: Parameters<Adapter["openSession"]>[0],
  ) {
    const nativeId = input.initialNativeThreadId;
    if (nativeId === undefined) return undefined;
    const stored = nativeEntries.get(nativeId);
    if (stored !== undefined) {
      const index = agent.chain.findIndex((step) => stepId(step) === stored.entry);
      return index >= 0
        ? index
        : agent.chain.findIndex((step) => step.instanceId === stored.instanceId);
    }
    const driver = input.resumeFromSession?.driver;
    if (driver === undefined) return undefined;
    const drivers = yield* Effect.forEach(agent.chain, (step) =>
      options.resolveTarget(step.instanceId).pipe(Effect.map((target) => target?.driver)),
    );
    const matches = drivers.flatMap((each, index) => (each === driver ? [index] : []));
    return matches.length === 1 ? matches[0] : undefined;
  });

  const openSession: Adapter["openSession"] = Effect.fn("LastdropRouter.openSession")(
    function* (input) {
      const fail = (cause: string) =>
        new RouterOpenSessionError({
          driver: LASTDROP_DRIVER,
          providerSessionId: input.providerSessionId,
          cause,
        });
      const agent = findAgent(input.modelSelection.model);
      if (agent === undefined)
        return yield* fail(`lastdrop has no agent named ${input.modelSelection.model}.`);
      const previous = yield* previousEntry(agent, input);
      const known = previous !== undefined && previous >= 0 ? previous : undefined;
      // A thread stays on its entry while it has room; else the chain in order. Each entry is
      // opened at most once; the notice names the one that opened, and why others did not.
      const order = chainOrder(agent, known);
      /** Why each entry passed over did not open, by its place in the chain. */
      const skipped = new Map<number, string>();
      /** The entries passed over for room alone: the ones a newer usage reading could bring back. */
      const noRoom = new Set<number>();
      const openOn = Effect.fn("LastdropRouter.openOn")(function* (indexes: ReadonlyArray<number>) {
        for (const index of indexes) {
          const step = agent.chain[index]!;
          const checked = yield* check(step);
          if (!("target" in checked)) {
            skipped.set(index, checked.reason);
            if ("noRoom" in checked) noRoom.add(index);
            else noRoom.delete(index);
            continue;
          }
          noRoom.delete(index);
          const target = checked.target;
          const innerModels =
            options.innerModels === undefined
              ? undefined
              : yield* options.innerModels(step.instanceId);
          const supported =
            options.innerRuntimeModes === undefined
              ? undefined
              : yield* options.innerRuntimeModes(step.instanceId);
          const sameEntry = index === known;
          const innerInput = {
            ...input,
            modelSelection: stepSelection(step, input.modelSelection, innerModels),
            // Another entry's native thread and session are never resumed here.
            ...(sameEntry
              ? {}
              : { initialNativeThreadId: undefined, resumeFromSession: undefined }),
          };
          const opened = yield* Effect.result(
            target.openSession(
              withEntryPolicy(
                step,
                supported,
                restamp(
                  innerInput,
                  outerId,
                  step.instanceId,
                  (selection) => selection,
                ) as typeof input,
              ),
            ),
          );
          if (opened._tag === "Failure") {
            skipped.set(
              index,
              `${stepLabel(step)} failed to open: ${openFailureText(opened.failure)}`,
            );
            continue;
          }
          skipped.delete(index);
          return { index, step, target, inner: opened.success, innerModels, supported, sameEntry };
        }
        return undefined;
      });
      let opened = yield* openOn(order);
      if (opened === undefined && noRoom.size > 0) {
        // No entry is left and some only for room: a reset used outside the app may not have reached a
        // reading yet, so their usage is read again, once, before the open fails.
        yield* options.room.refresh([...noRoom].map((index) => agent.chain[index]!));
        opened = yield* openOn(order.filter((index) => noRoom.has(index)));
      }
      const why = (indexes: ReadonlyArray<number>) =>
        indexes.flatMap((index) => skipped.get(index) ?? []).join("; ");
      if (opened === undefined)
        return yield* fail(`No entry of ${agent.name} can run: ${why(order)}.`);
      const { index, step } = opened;
      // Only the entries tried before it: a later one's reason may predate the usage read that let this one open.
      const reasons = why(order.slice(0, order.indexOf(index)));
      const moved = known !== undefined ? index !== known : index !== 0;
      const notice = !moved
        ? undefined
        : known !== undefined
          ? `${agent.name} continues on ${stepLabel(step)}: ${reasons}. The conversation is handed over.`
          : `${agent.name} runs on ${stepLabel(step)}: ${reasons}.`;
      const closers: Array<Effect.Effect<void>> = [];
      yield* Effect.addFinalizer(() => Effect.all(closers, { discard: true }));
      return makeSession({
        closers,
        agent,
        index,
        step,
        target: opened.target,
        inner: opened.inner,
        innerModels: opened.innerModels,
        supported: opened.supported,
        outerSelection: input.modelSelection,
        outerPolicy: input.runtimePolicy,
        adoptedNativeId: opened.sameEntry ? input.initialNativeThreadId : undefined,
        openNotice: notice,
      });
    },
  );

  const makeSession = (session: {
    readonly agent: AgentDefinition;
    readonly index: number;
    readonly step: AgentStep;
    readonly target: Adapter;
    readonly inner: ProviderAdapterV2SessionRuntime;
    readonly innerModels: ReadonlyArray<ServerProviderModel> | undefined;
    readonly supported: ReadonlyArray<RuntimeMode> | undefined;
    readonly outerSelection: ModelSelection;
    /** The thread's own runtime policy at open, before the entry's mapping. */
    readonly outerPolicy: Parameters<Adapter["openSession"]>[0]["runtimePolicy"];
    /** The native thread this session resumes, when the entry was inferred, not stored. */
    readonly adoptedNativeId: string | undefined;
    readonly openNotice: string | undefined;
    /** Run when the session's scope closes. */
    readonly closers: Array<Effect.Effect<void>>;
  }): ProviderAdapterV2SessionRuntime => {
    const { agent, step, inner } = session;
    const innerId = step.instanceId;
    const thisStep = stepId(step);
    let outerSelection = session.outerSelection;
    let pendingNotice = session.openNotice;
    /** Set once this session hands a run over: a later limit here is T3's own (`atTerminal`). */
    let handedOver = false;
    /** Antigravity turns whose chat message was agy's quota notice, with its reset (`atTerminal`). */
    const quotaNotices = new Map<string, { readonly resetAt: string | null }>();
    /**
     * Provider threads whose conversation this entry did not make (handed over from another one).
     * On them a restart continuation is no native resume: the turn must send its prompt.
     */
    const handedIn = new Set<string>();
    /** The turn each provider thread runs now: a notice row needs its run and node. */
    const turns = new Map<
      string,
      { readonly threadId: ThreadId; readonly runId: RunId; readonly nodeId: NodeId }
    >();
    if (session.adoptedNativeId !== undefined)
      nativeEntries.set(session.adoptedNativeId, { entry: thisStep, instanceId: innerId });
    /** Approval requests lastdrop answers under `auto` (`commandAnswers.ts`). */
    const answers = makeSessionAnswers({
      agent,
      step,
      services: options.commandAnswers ?? defaultCommandAnswerServices,
      openPolicy: session.outerPolicy,
      respond: (request) => inner.respondToRuntimeRequest(request),
    });
    session.closers.push(answers.close);

    const toInnerSelection = (outer: ModelSelection): ModelSelection => {
      if (outer.instanceId !== outerId) return outer;
      outerSelection = outer;
      return stepSelection(step, outer, session.innerModels);
    };
    const toInner = <A>(value: A): A =>
      withEntryPolicy(
        step,
        session.supported,
        restamp(value, outerId, innerId, toInnerSelection) as A,
      );
    const toOuter = <A>(value: A): A =>
      restamp(value, innerId, outerId, (selection) =>
        selection.model === step.model ? outerSelection : { ...selection, instanceId: outerId },
      ) as A;

    const remember = (thread: OrchestrationV2ProviderThread) => {
      const nativeId = thread.nativeThreadRef?.nativeId;
      if (nativeId != null)
        nativeEntries.set(nativeId, {
          entry: thisStep,
          instanceId: innerId,
          agent: agent.name,
          ...(thread.appThreadId === null ? {} : { appThreadId: thread.appThreadId }),
        });
      return thread;
    };

    const noticeEvent = Effect.fn("LastdropRouter.noticeEvent")(function* (input: {
      readonly driver: ProviderAdapterV2Event["driver"];
      readonly providerThreadId: string;
      readonly providerTurnId: string;
      readonly ordinal: number;
      readonly title: string;
      readonly message: string;
    }) {
      const turn = turns.get(input.providerThreadId);
      if (turn === undefined) return undefined;
      const now = yield* DateTime.now;
      return {
        type: "turn_item.updated",
        driver: input.driver,
        turnItem: {
          id: TurnItemId.make(`lastdrop-notice:${input.providerTurnId}:${input.ordinal}`),
          threadId: turn.threadId,
          runId: turn.runId,
          nodeId: turn.nodeId,
          providerThreadId: input.providerThreadId,
          providerTurnId: input.providerTurnId,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: input.ordinal,
          status: "completed",
          title: input.title,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "system_notice",
          message: input.message,
        },
      } as ProviderAdapterV2Event;
    });

    /** The first turn of a session that is not on the agent's usual entry says which one runs. */
    const atTurnStart = Effect.fn("LastdropRouter.atTurnStart")(function* (
      event: Extract<ProviderAdapterV2Event, { type: "provider_turn.updated" }>,
    ) {
      if (pendingNotice === undefined) return [event];
      const notice = yield* noticeEvent({
        driver: event.driver,
        providerThreadId: event.providerTurn.providerThreadId,
        providerTurnId: event.providerTurn.id,
        ordinal: 0,
        title: `Running on ${stepLabel(step)}`,
        message: pendingNotice,
      });
      if (notice === undefined) return [event];
      pendingNotice = undefined;
      return [event, notice];
    });

    /**
     * At a usage limit: mark the entry out; when another entry can run, say so and go on. The run
     * then ends as `cancelled`, held open by T3's restart-continuation marker (`fallback.ts`), not
     * `failed`: whatever waits on it (`--wait`, a delegate_task parent, the thread's status) follows
     * it to the continuation and sees that run's outcome instead of a failure.
     */
    const atTerminal = Effect.fn("LastdropRouter.atTerminal")(function* (
      event: Extract<ProviderAdapterV2Event, { type: "turn.terminal" }>,
    ) {
      const quota = quotaNotices.get(event.providerTurnId);
      quotaNotices.delete(event.providerTurnId);
      const unavailable =
        event.status === "failed" &&
        step.provider === "claude" &&
        modelUnavailable(event.failure.message);
      if (
        event.status !== "failed" ||
        (quota === undefined && !unavailable && !isUsageLimit(step.provider, event.failure))
      )
        return [event];
      const turn = turns.get(event.providerThreadId);
      if (turn !== undefined && options.accountMoving?.(turn.threadId, step) === true) {
        return [event];
      }
      yield* options.room.markOut(step, event.failure.resetAt ?? quota?.resetAt);
      const other = yield* firstUsable(
        agent,
        agent.chain.map((_, index) => index).filter((index) => index !== session.index),
      );
      // A session that already handed over was meant to be released; when it was not, the run
      // fails as T3's own (an error row, T3's limit recovery) rather than hand over in a loop.
      if (other === undefined || turn === undefined || handedOver) return [event];
      const held = yield* options.fallbacks.offer({
        threadId: turn.threadId,
        runId: turn.runId,
        agent: agent.name,
        from: stepLabel(step),
      });
      if (!held) return [event];
      handedOver = true;
      const notice = yield* noticeEvent({
        driver: event.driver,
        providerThreadId: event.providerThreadId,
        providerTurnId: event.providerTurnId,
        ordinal: (event.failureItemOrdinal ?? event.runOrdinal * 100) + 1,
        title: "Continuing on another entry",
        message: unavailable
          ? `${agent.name} couldn't run ${stepLabel(step)} (model unavailable on the available Claude accounts). lastdrop continues on the next entry with room; the next run names it.`
          : `${agent.name} reached a usage limit on ${stepLabel(step)}. lastdrop continues on the next entry with room; the next run names it.`,
      });
      const handover: ProviderAdapterV2Event = {
        type: "turn.terminal",
        driver: event.driver,
        providerThreadId: event.providerThreadId,
        providerTurnId: event.providerTurnId,
        runOrdinal: event.runOrdinal,
        status: "cancelled",
        failure: null,
        reason: unavailable
          ? `lastdrop: ${agent.name} continues on the next entry because ${stepLabel(step)} isn't available on any Claude account.`
          : `lastdrop: ${agent.name} continues on the next entry after a usage limit on ${stepLabel(step)}.`,
        threadDisposition: event.threadDisposition,
      };
      return notice === undefined ? [handover] : [notice, handover];
    });

    const noteQuota = Effect.fn("LastdropRouter.noteQuota")(function* (
      event: ProviderAdapterV2Event,
      providerTurnId: string | null,
      text: string,
    ) {
      const resetAt =
        providerTurnId === null ? undefined : antigravityQuotaReset(text, yield* DateTime.now);
      if (providerTurnId !== null && resetAt !== undefined)
        quotaNotices.set(providerTurnId, { resetAt });
      return [event];
    });

    const mapEvents = (
      events: Stream.Stream<ProviderAdapterV2Event, ProviderAdapterV2Error>,
      /** Only T3's own event pump answers requests; another subscriber just watches. */
      answering = false,
    ): Stream.Stream<ProviderAdapterV2Event, ProviderAdapterV2Error> =>
      events.pipe(
        Stream.mapEffect((event) => (answering ? answers.onEvent(event) : Effect.succeed([event]))),
        Stream.flatMap((batch) => Stream.fromIterable(batch)),
        Stream.mapEffect((event) =>
          event.type === "turn.terminal"
            ? atTerminal(event)
            : event.type === "provider_turn.updated"
              ? atTurnStart(event)
              : event.type === "turn_item.updated" &&
                  event.turnItem.type === "assistant_message" &&
                  step.provider === "antigravity"
                ? noteQuota(event, event.turnItem.providerTurnId, event.turnItem.text)
                : Effect.succeed([event]),
        ),
        Stream.flatMap((batch) => Stream.fromIterable(batch)),
        Stream.map((event) => toOuter(event)),
      );

    const forward = <I, O>(
      call: ((input: I) => Effect.Effect<O, ProviderAdapterV2Error>) | undefined,
    ) =>
      call === undefined
        ? undefined
        : (callInput: I) => call(toInner(callInput)).pipe(Effect.map((out) => toOuter(out)));

    /**
     * The native thread is not this instance's: made on another instance, or by an entry nobody
     * recorded. A native thread is never resumed on a different instance.
     */
    const fromOtherEntry = (thread: OrchestrationV2ProviderThread): boolean => {
      const nativeId = thread.nativeThreadRef?.nativeId;
      if (nativeId == null) return thread.driver !== inner.driver;
      const made = nativeEntries.get(nativeId);
      return made === undefined || made.instanceId !== innerId;
    };

    const threadCall = <I, O>(call: (input: I) => Effect.Effect<O, ProviderAdapterV2Error>) =>
      forward(call)!;

    const runtime: ProviderAdapterV2SessionRuntime = {
      ...inner,
      instanceId: outerId,
      get providerSession() {
        return toOuter(inner.providerSession);
      },
      events: mapEvents(inner.events, true),
      ...(inner.subscribeEvents === undefined
        ? {}
        : {
            subscribeEvents: inner.subscribeEvents.pipe(
              Effect.map((subscription) => ({
                ...subscription,
                events: mapEvents(subscription.events),
              })),
            ),
          }),
      ...(inner.hasPendingBackgroundWorkForThread === undefined
        ? {}
        : {
            hasPendingBackgroundWorkForThread: (providerThread, probe) =>
              inner.hasPendingBackgroundWorkForThread!(toInner(providerThread), probe),
          }),
      ...(inner.getModelContextWindow === undefined
        ? {}
        : {
            getModelContextWindow: (selection, cwd) =>
              inner.getModelContextWindow!(
                toInner({ modelSelection: selection }).modelSelection,
                cwd,
              ),
          }),
      ...(inner.canReuseContextUsage === undefined
        ? {}
        : {
            canReuseContextUsage: (previous, next) =>
              inner.canReuseContextUsage!(
                toInner({ modelSelection: previous }).modelSelection,
                toInner({ modelSelection: next }).modelSelection,
              ),
          }),
      ensureThread: (input) => {
        const existing = input.existingProviderThread;
        // A row another entry made keeps its id; its native parts are this entry's to make.
        const adopted =
          existing !== undefined && (fromOtherEntry(existing) || existing.driver !== inner.driver)
            ? {
                ...input,
                existingProviderThread: {
                  ...existing,
                  driver: inner.driver,
                  nativeThreadRef: null,
                  nativeConversationHeadRef: null,
                  nativeMetadata: null,
                  goal: null,
                },
              }
            : input;
        if (adopted !== input) handedIn.add(existing!.id);
        return threadCall(inner.ensureThread)(adopted).pipe(Effect.map(remember));
      },
      resumeThread: (input) =>
        fromOtherEntry(input.providerThread)
          ? Effect.fail(
              new ProviderAdapterResumeThreadError({
                driver: inner.driver,
                providerSessionId: inner.providerSessionId,
                providerThreadId: input.providerThread.id,
                cause: `This thread's conversation is on another entry of ${agent.name}; it continues on ${stepLabel(step)} with a handoff.`,
              }),
            )
          : threadCall(inner.resumeThread)(input).pipe(Effect.map(remember)),
      startTurn: (input) => {
        turns.set(input.providerThread.id, {
          threadId: input.threadId,
          runId: input.runId,
          nodeId: input.rootNodeId,
        });
        answers.onMessage(input.providerThread.id, input.message.text, input.runtimePolicy);
        // T3 keeps `restartContinuationOfRunId` for a run it continues (lastdrop's fallback, a
        // restart): an adapter such as Codex then resumes its native turn and drops the prompt
        // (the continue text, the handoff context). An entry other than the one that ran it has
        // no native turn to resume, so it gets the prompt as a new turn.
        const { restartContinuationOfRunId: _continued, ...prompted } = input;
        const resumable =
          session.openNotice === undefined && !handedIn.has(input.providerThread.id);
        return threadCall(inner.startTurn)(resumable ? input : prompted);
      },
      steerTurn: (input) => {
        answers.onMessage(input.providerThread.id, input.message.text);
        return threadCall(inner.steerTurn)(input);
      },
      interruptTurn: threadCall(inner.interruptTurn),
      respondToRuntimeRequest: threadCall(inner.respondToRuntimeRequest),
      readThreadSnapshot: threadCall(inner.readThreadSnapshot),
      rollbackThread: threadCall(inner.rollbackThread),
      forkThread: (input) => threadCall(inner.forkThread)(input).pipe(Effect.map(remember)),
    };
    const optional = {
      injectHistory: forward(inner.injectHistory),
      compactThread: forward(inner.compactThread),
      stopTask: forward(inner.stopTask),
      awaitBackgroundTasks: forward(inner.awaitBackgroundTasks),
      stopSubagent: forward(inner.stopSubagent),
      unloadThread: forward(inner.unloadThread),
      uploadFeedback: forward(inner.uploadFeedback),
    };
    const mcpApps =
      inner.mcpApps === undefined
        ? undefined
        : {
            listTools: forward(inner.mcpApps.listTools)!,
            callTool: forward(inner.mcpApps.callTool)!,
            readResource: forward(inner.mcpApps.readResource)!,
          };
    return Object.assign(
      runtime,
      Object.fromEntries(Object.entries(optional).filter(([, call]) => call !== undefined)),
      mcpApps === undefined ? {} : { mcpApps },
    ) as ProviderAdapterV2SessionRuntime;
  };

  /** The entry a new session of `model` would open on now, for transitions. */
  const currentEntry = Effect.fn("LastdropRouter.currentEntry")(function* (model: string) {
    const agent = findAgent(model);
    if (agent === undefined) return undefined;
    return yield* firstUsable(agent, chainOrder(agent));
  });

  /** What every target instance offers; T3's ACP defaults when none is set up. Never fails. */
  const capabilities = Effect.fn("LastdropRouter.capabilities")(function* () {
    const ids = [
      ...new Set(options.agents().flatMap((agent) => agent.chain.map((step) => step.instanceId))),
    ];
    const found = yield* Effect.forEach(ids, (id) =>
      options
        .resolveTarget(id)
        .pipe(
          Effect.flatMap((target) =>
            target === undefined
              ? Effect.undefined
              : target.getCapabilities().pipe(Effect.orElseSucceed(() => undefined)),
          ),
        ),
    );
    const known = found.filter(
      (caps): caps is OrchestrationV2ProviderCapabilities => caps !== undefined,
    );
    return known.length === 0
      ? AcpProviderCapabilitiesV2
      : (intersect(known) as OrchestrationV2ProviderCapabilities);
  });

  return {
    instanceId: outerId,
    driver: LASTDROP_DRIVER,
    getCapabilities: capabilities,
    planSelectionTransition: (input) =>
      input.current.model !== input.target.model
        ? // Another agent may run elsewhere: a new provider thread with T3's handoff.
          Effect.succeed({ type: "create_with_handoff" as const })
        : currentEntry(input.target.model).pipe(
            Effect.flatMap((entry) =>
              entry === undefined
                ? Effect.succeed({ type: "create_with_handoff" as const })
                : entry.target
                    .planSelectionTransition({
                      ...input,
                      current: stepSelection(entry.step, input.current),
                      target: stepSelection(entry.step, input.target),
                    })
                    .pipe(Effect.orElseSucceed(() => ({ type: "create_with_handoff" as const }))),
            ),
          ),
    openSession,
  };
};
