/**
 * Fallback partway through a run, through T3's real orchestrator: agent `build` runs on Codex,
 * whose first run does some work and then ends at a usage limit. lastdrop must say so in the
 * thread, continue on Claude (the next entry) in a new provider conversation, and hand the
 * conversation over with T3's portable handoff.
 */
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ModelSelection,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";

import { ClaudeProviderCapabilitiesV2 } from "../../../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import { CodexProviderCapabilitiesV2 } from "../../../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "../../../orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../../../orchestration-v2/EffectWorker.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../../orchestration-v2/testkit/ProviderReplayHarness.ts";
import { CONTINUE_PROMPT } from "../../../orchestration-v2/RestartContinuation.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import { pendingContinuations } from "../moveContinuation.ts";
import * as MoveContinuation from "../moveContinuationLayer.ts";
import type { AgentDefinition } from "./catalog.ts";
import { CONTINUE_TEXT, holdId, INTERRUPTED_COMMAND_NOTE, runFallbackReactor } from "./fallback.ts";
import { makeFallbackSignals, makeRoom } from "./room.ts";
import { makeRouterAdapter } from "./router.ts";
import { makeFakeAdapter, makeFakeCalls } from "./testkit.ts";

const LASTDROP = ProviderInstanceId.make("lastdrop");
const CODEX = ProviderInstanceId.make("codex");
const CLAUDE = ProviderInstanceId.make("claudeAgent");
const ANTIGRAVITY = ProviderInstanceId.make("antigravity");
const threadId = ThreadId.make("thread:lastdrop-fallback");
const projectId = ProjectId.make("project:lastdrop-fallback");

const BUILD: AgentDefinition = {
  name: "build",
  description: "Implementation.",
  enabled: true,
  chain: [
    { provider: "codex", instanceId: CODEX, providerLabel: "Codex", model: "gpt-6.1-sol" },
    // Has room, but fails to open: the reopen goes past it, and the notice must say so.
    {
      provider: "antigravity",
      instanceId: ANTIGRAVITY,
      providerLabel: "Antigravity",
      model: "claude-sonnet-5-5",
    },
    { provider: "claude", instanceId: CLAUDE, providerLabel: "Claude", model: "sonnet" },
  ],
};
const SELECTION: ModelSelection = {
  instanceId: LASTDROP,
  model: "build",
  options: [{ id: "effort", value: "high" }],
};

describe("lastdrop fallback partway through a run", () => {
  it.live("continues on the next entry with a notice and T3's portable handoff", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("lastdrop-fallback");
        const codexCalls = yield* makeFakeCalls;
        const claudeCalls = yield* makeFakeCalls;
        const codex = makeFakeAdapter({
          instanceId: CODEX,
          driver: ProviderDriverKind.make("codex"),
          capabilities: CodexProviderCapabilitiesV2,
          calls: codexCalls,
          failedRunOrdinals: new Set([1]),
          commandAtLimit: true,
          failure: makeProviderFailure({
            message: "You've hit your usage limit.",
            class: "usage_limit",
            code: "usage_limit",
          }),
        });
        const claude = makeFakeAdapter({
          instanceId: CLAUDE,
          driver: ProviderDriverKind.make("claudeAgent"),
          capabilities: ClaudeProviderCapabilitiesV2,
          calls: claudeCalls,
        });
        const antigravity = makeFakeAdapter({
          instanceId: ANTIGRAVITY,
          driver: ProviderDriverKind.make("antigravity"),
          capabilities: ClaudeProviderCapabilitiesV2,
          calls: yield* makeFakeCalls,
          failOpen: true,
        });
        const room = makeRoom();
        const signals = makeFallbackSignals();
        const lastdrop = makeRouterAdapter({
          instanceId: LASTDROP,
          agents: () => [BUILD],
          resolveTarget: (id) =>
            Effect.succeed(
              id === CODEX
                ? codex
                : id === CLAUDE
                  ? claude
                  : id === ANTIGRAVITY
                    ? antigravity
                    : undefined,
            ),
          room,
          fallbacks: signals,
        });
        const registry = ProviderAdapterRegistry.layerFromAdapters([codex, claude, lastdrop]);

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          yield* Effect.forkScoped(runFallbackReactor(signals));
          const settled = (ordinal: number) =>
            orchestrator.streamStoredEvents.pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "run.updated" &&
                  event.payload.ordinal === ordinal &&
                  (event.payload.status === "completed" || event.payload.status === "cancelled"),
              ),
              Stream.runHead,
              Effect.andThen(worker.drain()),
            );
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create"),
            threadId,
            projectId,
            createdBy: "user",
            creationSource: "web",
            title: "Fallback",
            modelSelection: SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("first"),
            messageId: MessageId.make("first"),
            threadId,
            text: "Original request: rename the config loader",
            attachments: [],
            modelSelection: SELECTION,
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* settled(1);
          yield* settled(2);

          const projection = yield* orchestrator.getThreadProjection(threadId);
          // Run 1 stopped at the limit on Codex, held for its continuation, not failed; run 2 is
          // lastdrop's continuation of it and completed.
          assert.deepEqual(
            projection.runs.map((run) => [
              run.ordinal,
              run.status,
              run.modelSelection.model,
              run.restartContinuationOfRunId ?? null,
            ]),
            [
              [1, "cancelled", "build", null],
              [2, "completed", "build", projection.runs[0]!.id],
            ],
          );
          // No failure row for the limit: the notice says what happened.
          assert.isFalse(
            projection.turnItems.some(
              (item) => item.type === "error" && item.runId === projection.runs[0]!.id,
            ),
          );
          // The hold is let go once the continuation exists.
          const hold = yield* (yield* EffectOutbox.EffectOutboxV2).get(
            holdId(projection.runs[0]!.id),
          );
          assert.equal(Option.getOrUndefined(hold)?.status, "cancelled");
          // The switch is in the thread, not silent.
          const notices = projection.turnItems.flatMap((item) =>
            item.type === "system_notice" ? [{ run: item.runId, message: item.message }] : [],
          );
          const [run1, run2] = projection.runs;
          // Run 1 says it stops at the limit and names no entry: the reopen decides.
          assert.deepEqual(
            notices.filter((notice) => notice.run === run1!.id).map((notice) => notice.message),
            [
              "build reached a usage limit on Codex · gpt-6.1-sol. lastdrop continues on the next entry with room; the next run names it.",
            ],
          );
          // Run 2 names exactly the entry it runs on, and why the others did not.
          assert.deepEqual(
            notices.filter((notice) => notice.run === run2!.id).map((notice) => notice.message),
            [
              "build continues on Claude · sonnet: Codex · gpt-6.1-sol reached a usage limit (until " +
                notices
                  .find((notice) => notice.run === run2!.id)!
                  .message.split("(until ")[1]!
                  .split(")")[0] +
                "); Antigravity · claude-sonnet-5-5 failed to open: simulated open failure. The conversation is handed over.",
            ],
          );
          // Claude ran the continuation in a new native conversation, at the run's effort.
          const claudeTurns = yield* Ref.get(claudeCalls.turns);
          assert.equal(claudeTurns.length, 1);
          // The limit came mid-command: the next entry is told to check before redoing it.
          assert.equal(claudeTurns[0]!.text, `${CONTINUE_TEXT}\n\n${INTERRUPTED_COMMAND_NOTE}`);
          assert.deepEqual(claudeTurns[0]!.modelSelection, {
            instanceId: CLAUDE,
            model: "sonnet",
            options: [{ id: "effort", value: "high" }],
          });
          assert.equal(claudeTurns[0]!.nativeThreadId, `claudeAgent:${threadId}`);
          // T3's portable handoff delivered the earlier conversation, partial work included.
          const injected = JSON.stringify(yield* Ref.get(claudeCalls.injected));
          assert.include(injected, "Original request: rename the config loader");
          assert.include(injected, "Partial work by codex");
          assert.isTrue(
            projection.contextHandoffs.some((handoff) => handoff.delivery?.status === "injected"),
          );
          // The opened Claude session was not handed Codex's native thread.
          const claudeOpen = (yield* Ref.get(claudeCalls.opened))[0]!;
          assert.isUndefined(claudeOpen.initialNativeThreadId);
          assert.isUndefined(claudeOpen.resumeFromSession);
          // Codex is out of room now; persisted identity stays lastdrop's.
          assert.isDefined(yield* room.out(BUILD.chain[0]!));
          for (const run of projection.runs) assert.equal(run.providerInstanceId, LASTDROP);
          for (const thread of projection.providerThreads)
            assert.equal(thread.providerInstanceId, LASTDROP);
          for (const calls of [codexCalls, claudeCalls]) {
            const seen = JSON.stringify(yield* Ref.get(calls.inputs));
            assert.notInclude(seen, '"lastdrop"');
            assert.notInclude(seen, '"model":"build"');
          }
        }).pipe(
          Effect.provide(
            Layer.merge(
              ProviderReplayHarness.layerWithRegistry(
                {
                  name: "lastdrop-fallback",
                  runtimePolicyOverride: {
                    cwd,
                    approvalPolicy: "never",
                    sandboxPolicy: { type: "readOnly" },
                  },
                },
                registry,
              ),
              // The same database as the harness's (memoized), for the reactor's hold.
              EffectOutbox.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
            ),
          ),
        );
      }),
    ),
  );

  it.live("says at open which entry runs when the first has no room, and why none can", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("lastdrop-open-notice");
        const claudeCalls = yield* makeFakeCalls;
        const claude = makeFakeAdapter({
          instanceId: CLAUDE,
          driver: ProviderDriverKind.make("claudeAgent"),
          capabilities: ClaudeProviderCapabilitiesV2,
          calls: claudeCalls,
        });
        const codexOut = makeFakeAdapter({
          instanceId: CODEX,
          driver: ProviderDriverKind.make("codex"),
          capabilities: CodexProviderCapabilitiesV2,
          calls: yield* makeFakeCalls,
        });
        const room = makeRoom();
        yield* room.markOut(BUILD.chain[0]!, "2099-01-01T00:00:00.000Z");
        const lastdrop = makeRouterAdapter({
          instanceId: LASTDROP,
          agents: () => [BUILD],
          // Antigravity is not set up here; Codex is, but out of room.
          resolveTarget: (id) =>
            Effect.succeed(id === CLAUDE ? claude : id === CODEX ? codexOut : undefined),
          room,
          fallbacks: makeFallbackSignals(),
        });
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create"),
            threadId,
            projectId,
            createdBy: "user",
            creationSource: "web",
            title: "Open notice",
            modelSelection: SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("first"),
            messageId: MessageId.make("first"),
            threadId,
            text: "Hello",
            attachments: [],
            modelSelection: SELECTION,
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* orchestrator.streamStoredEvents.pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "run.updated" &&
                (event.payload.status === "completed" || event.payload.status === "failed"),
            ),
            Stream.runHead,
            Effect.andThen(worker.drain()),
          );
          const projection = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(projection.runs[0]!.status, "completed");
          assert.deepEqual(
            projection.turnItems.flatMap((item) =>
              item.type === "system_notice" ? [item.message] : [],
            ),
            [
              "build runs on Claude · sonnet: Codex · gpt-6.1-sol reached a usage limit (until 2099-01-01 00:00 UTC); Antigravity · claude-sonnet-5-5 is not set up.",
            ],
          );
          assert.equal((yield* Ref.get(claudeCalls.turns)).length, 1);

          // With Claude out too, a new thread's run fails with every entry's reason as its message: T3 shows
          // an open failure's own message, so the router's must be the reason, not the session's name.
          yield* room.markOut(BUILD.chain[2]!, "2099-01-01T00:00:00.000Z");
          const second = ThreadId.make("thread:lastdrop-no-entry");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-second"),
            threadId: second,
            projectId,
            createdBy: "user",
            creationSource: "web",
            title: "No entry",
            modelSelection: SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("second"),
            messageId: MessageId.make("second"),
            threadId: second,
            text: "Hello",
            attachments: [],
            modelSelection: SELECTION,
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* orchestrator.streamStoredEvents.pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "run.updated" &&
                event.threadId === second &&
                event.payload.status === "failed",
            ),
            Stream.runHead,
            Effect.andThen(worker.drain()),
          );
          assert.deepEqual(
            (yield* orchestrator.getThreadProjection(second)).turnItems.flatMap((item) =>
              item.type === "error" ? [item.failure.message] : [],
            ),
            [
              "No entry of build can run: Codex · gpt-6.1-sol reached a usage limit (until 2099-01-01 00:00 UTC); Antigravity · claude-sonnet-5-5 is not set up; Claude · sonnet reached a usage limit (until 2099-01-01 00:00 UTC).",
            ],
          );
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name: "lastdrop-open-notice",
                runtimePolicyOverride: {
                  cwd,
                  approvalPolicy: "never",
                  sandboxPolicy: { type: "readOnly" },
                },
              },
              ProviderAdapterRegistry.layerFromAdapters([claude, lastdrop]),
            ),
          ),
        );
      }),
    ),
  );

  it.live("continues past Antigravity when its quota notice comes as a chat message", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("lastdrop-antigravity-quota");
        const claudeCalls = yield* makeFakeCalls;
        const claude = makeFakeAdapter({
          instanceId: CLAUDE,
          driver: ProviderDriverKind.make("claudeAgent"),
          capabilities: ClaudeProviderCapabilitiesV2,
          calls: claudeCalls,
        });
        // agy's error step after the notice is no API error T3 knows, so it is a plain provider error.
        const antigravity = makeFakeAdapter({
          instanceId: ANTIGRAVITY,
          driver: ProviderDriverKind.make("antigravity"),
          capabilities: ClaudeProviderCapabilitiesV2,
          calls: yield* makeFakeCalls,
          failedRunOrdinals: new Set([1]),
          failedText:
            "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 68h47m38s.\n",
          failure: makeProviderFailure({
            message: "Antigravity stopped this turn because of an error.",
            class: "provider_error",
          }),
        });
        const room = makeRoom();
        yield* room.markOut(BUILD.chain[0]!, "2099-01-01T00:00:00.000Z");
        const signals = makeFallbackSignals();
        const lastdrop = makeRouterAdapter({
          instanceId: LASTDROP,
          agents: () => [BUILD],
          resolveTarget: (id) =>
            Effect.succeed(id === CLAUDE ? claude : id === ANTIGRAVITY ? antigravity : undefined),
          room,
          fallbacks: signals,
        });
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          yield* Effect.forkScoped(runFallbackReactor(signals));
          const settled = (ordinal: number) =>
            orchestrator.streamStoredEvents.pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "run.updated" &&
                  event.payload.ordinal === ordinal &&
                  event.payload.status !== "running",
              ),
              Stream.runHead,
              Effect.andThen(worker.drain()),
            );
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create"),
            threadId,
            projectId,
            createdBy: "user",
            creationSource: "web",
            title: "Antigravity quota",
            modelSelection: SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("first"),
            messageId: MessageId.make("first"),
            threadId,
            text: "Review this",
            attachments: [],
            modelSelection: SELECTION,
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* settled(1);
          yield* settled(2);
          const projection = yield* orchestrator.getThreadProjection(threadId);
          assert.deepEqual(
            projection.runs.map((run) => [run.ordinal, run.status]),
            [
              [1, "cancelled"],
              [2, "completed"],
            ],
          );
          assert.equal((yield* Ref.get(claudeCalls.turns)).length, 1);
          // Out until the notice's reset, about 68h from now, not the default hour.
          const until = (yield* room.out(BUILD.chain[1]!))?.match(/\(until (.+) UTC\)/)?.[1];
          const now = DateTime.toEpochMillis(yield* DateTime.now);
          assert.isAbove(Date.parse(`${until?.replace(" ", "T")}:00Z`) - now, 60 * 3_600_000);
        }).pipe(
          Effect.provide(
            Layer.merge(
              ProviderReplayHarness.layerWithRegistry(
                {
                  name: "lastdrop-antigravity-quota",
                  runtimePolicyOverride: {
                    cwd,
                    approvalPolicy: "never",
                    sandboxPolicy: { type: "readOnly" },
                  },
                },
                ProviderAdapterRegistry.layerFromAdapters([claude, antigravity, lastdrop]),
              ),
              EffectOutbox.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
            ),
          ),
        );
      }),
    ),
  );

  it.live(
    "leaves an in-pool account move to its own continuation without marking the entry out or switching providers",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const cwd = yield* checkpointWorkspace("lastdrop-pool-account-move");
          const claudeCalls = yield* makeFakeCalls;
          const codexCalls = yield* makeFakeCalls;
          const BUILD_HARD: AgentDefinition = {
            name: "build-hard",
            description: "Hard implementation.",
            enabled: true,
            chain: [
              { provider: "claude", instanceId: CLAUDE, providerLabel: "Claude", model: "opus" },
              {
                provider: "codex",
                instanceId: CODEX,
                providerLabel: "Codex",
                model: "gpt-6.2-sol",
              },
            ],
          };
          const buildHardSelection: ModelSelection = { instanceId: LASTDROP, model: "build-hard" };
          const claudeBase = makeFakeAdapter({
            instanceId: CLAUDE,
            driver: ProviderDriverKind.make("claudeAgent"),
            capabilities: ClaudeProviderCapabilitiesV2,
            calls: claudeCalls,
            failedRunOrdinals: new Set([1]),
            failure: makeProviderFailure({
              message: "Usage limit reached. Retry after 19:00 (Europe/Paris).",
              class: "usage_limit",
              code: "usage_limit",
            }),
          });
          // Mimics queryRunnerLive: when run 1 hits an account limit and another account has room,
          // it offers pendingContinuations right before the failed turn.terminal reaches the router.
          const claude: typeof claudeBase = {
            ...claudeBase,
            openSession: (openInput) =>
              claudeBase.openSession(openInput).pipe(
                Effect.map((session) => ({
                  ...session,
                  startTurn: (turnInput) => {
                    if (turnInput.runOrdinal === 1) {
                      pendingContinuations.offer({
                        threadId: turnInput.threadId,
                        provider: "claude",
                        from: "claude-2",
                        to: "main",
                        work: [],
                      });
                    }
                    return session.startTurn(turnInput);
                  },
                })),
              ),
          };
          const codex = makeFakeAdapter({
            instanceId: CODEX,
            driver: ProviderDriverKind.make("codex"),
            capabilities: CodexProviderCapabilitiesV2,
            calls: codexCalls,
          });
          let refreshes = 0;
          const now = Date.UTC(2026, 11, 9, 15, 51);
          const room = makeRoom(() => now, undefined, {
            pool: (step) =>
              step.provider === "claude"
                ? {
                    // Another account (`main`) still has room, read before the limit.
                    room: () => Effect.succeed({ full: undefined, roomReadAt: now - 60_000 }),
                    // Simulates REFRESH_EVERY_MS throttling: refresh leaves roomReadAt unchanged.
                    refresh: Effect.sync(() => {
                      refreshes += 1;
                    }),
                  }
                : undefined,
          });
          const signals = makeFallbackSignals();
          const lastdrop = makeRouterAdapter({
            instanceId: LASTDROP,
            agents: () => [BUILD_HARD],
            resolveTarget: (id) =>
              Effect.succeed(id === CLAUDE ? claude : id === CODEX ? codex : undefined),
            room,
            fallbacks: signals,
            accountMoving: (id, step) =>
              (step.provider === "claude" || step.provider === "codex") &&
              pendingContinuations.has(id, step.provider),
          });
          const registry = ProviderAdapterRegistry.layerFromAdapters([claude, codex, lastdrop]);

          yield* Effect.gen(function* () {
            yield* Layer.build(MoveContinuation.layer);
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
            yield* Effect.forkScoped(runFallbackReactor(signals));

            const runThread = (id: ThreadId, key: string) =>
              Effect.gen(function* () {
                const settled = (ordinal: number) =>
                  orchestrator.streamStoredEvents.pipe(
                    Stream.filter(
                      ({ event }) =>
                        event.type === "run.updated" &&
                        event.threadId === id &&
                        event.payload.ordinal === ordinal &&
                        (event.payload.status === "completed" ||
                          event.payload.status === "failed" ||
                          event.payload.status === "cancelled"),
                    ),
                    Stream.runHead,
                    Effect.andThen(worker.drain()),
                  );
                yield* orchestrator.dispatch({
                  type: "thread.create",
                  commandId: CommandId.make(`create:${key}`),
                  threadId: id,
                  projectId,
                  createdBy: "user",
                  creationSource: "web",
                  title: key,
                  modelSelection: buildHardSelection,
                  runtimeMode: "full-access",
                  interactionMode: "default",
                  branch: null,
                  worktreePath: null,
                });
                yield* orchestrator.dispatch({
                  type: "message.dispatch",
                  commandId: CommandId.make(`first:${key}`),
                  messageId: MessageId.make(`first:${key}`),
                  threadId: id,
                  text: "Continue the build",
                  attachments: [],
                  modelSelection: buildHardSelection,
                  dispatchMode: { type: "start_immediately" },
                  createdBy: "user",
                  creationSource: "web",
                });
                yield* settled(1);
                yield* settled(2);
                return yield* orchestrator.getThreadProjection(id);
              });

            // 1. Even with Codex available, an in-pool Claude account move stays on Claude · opus.
            const withFallback = yield* runThread(
              ThreadId.make("thread:pool-move-with-fallback"),
              "with-fallback",
            );
            assert.deepEqual(
              withFallback.runs.map((run) => [run.ordinal, run.status]),
              [
                [1, "failed"],
                [2, "completed"],
              ],
            );
            assert.isEmpty(yield* Ref.get(codexCalls.turns));
            assert.isUndefined(yield* room.out(BUILD_HARD.chain[0]!));

            // 2. With Codex out too, the immediate continuation still opens on Claude · opus without
            // needing a room refresh (the exact failure when refresh is within its 2-minute throttle).
            yield* room.markOut(BUILD_HARD.chain[1]!, "2099-01-01T00:00:00.000Z");
            const withoutFallback = yield* runThread(
              ThreadId.make("thread:pool-move-without-fallback"),
              "without-fallback",
            );
            assert.deepEqual(
              withoutFallback.runs.map((run) => [run.ordinal, run.status]),
              [
                [1, "failed"],
                [2, "completed"],
              ],
            );
            assert.equal(refreshes, 0);
            assert.isUndefined(yield* room.out(BUILD_HARD.chain[0]!));
            const claudeTurns = yield* Ref.get(claudeCalls.turns);
            assert.equal(claudeTurns.length, 4);
            assert.equal(claudeTurns[1]!.text, CONTINUE_PROMPT);
            assert.equal(claudeTurns[3]!.text, CONTINUE_PROMPT);
          }).pipe(
            Effect.provide(
              Layer.merge(
                ProviderReplayHarness.layerWithRegistry(
                  {
                    name: "lastdrop-pool-account-move",
                    runtimePolicyOverride: {
                      cwd,
                      approvalPolicy: "never",
                      sandboxPolicy: { type: "readOnly" },
                    },
                  },
                  registry,
                ),
                EffectOutbox.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
              ),
            ),
          );
        }),
      ),
  );

  it.live("continues on the next entry when Claude refuses a model as unavailable", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("lastdrop-model-unavailable");
        const claudeCalls = yield* makeFakeCalls;
        const codexCalls = yield* makeFakeCalls;
        const FABLE_AGENT: AgentDefinition = {
          name: "fable-chain",
          description: "Fable with fallback.",
          enabled: true,
          chain: [
            { provider: "claude", instanceId: CLAUDE, providerLabel: "Claude", model: "fable" },
            {
              provider: "codex",
              instanceId: CODEX,
              providerLabel: "Codex",
              model: "gpt-6.2-sol",
            },
          ],
        };
        const selection: ModelSelection = { instanceId: LASTDROP, model: "fable-chain" };
        const claude = makeFakeAdapter({
          instanceId: CLAUDE,
          driver: ProviderDriverKind.make("claudeAgent"),
          capabilities: ClaudeProviderCapabilitiesV2,
          calls: claudeCalls,
          failedRunOrdinals: new Set([1]),
          failure: makeProviderFailure({
            message:
              "Fable 5.2 requires usage credits. Switch to another model, or manage usage credits, to continue.",
            class: "provider_error",
          }),
        });
        const codex = makeFakeAdapter({
          instanceId: CODEX,
          driver: ProviderDriverKind.make("codex"),
          capabilities: CodexProviderCapabilitiesV2,
          calls: codexCalls,
        });
        const room = makeRoom();
        const signals = makeFallbackSignals();
        const lastdrop = makeRouterAdapter({
          instanceId: LASTDROP,
          agents: () => [FABLE_AGENT],
          resolveTarget: (id) =>
            Effect.succeed(id === CLAUDE ? claude : id === CODEX ? codex : undefined),
          room,
          fallbacks: signals,
        });
        const registry = ProviderAdapterRegistry.layerFromAdapters([claude, codex, lastdrop]);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          yield* Effect.forkScoped(runFallbackReactor(signals));
          const settled = (ordinal: number) =>
            orchestrator.streamStoredEvents.pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "run.updated" &&
                  event.payload.ordinal === ordinal &&
                  (event.payload.status === "completed" || event.payload.status === "cancelled"),
              ),
              Stream.runHead,
              Effect.andThen(worker.drain()),
            );
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-fable"),
            threadId,
            projectId,
            createdBy: "user",
            creationSource: "web",
            title: "Fable fallback",
            modelSelection: selection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("first-fable"),
            messageId: MessageId.make("first-fable"),
            threadId,
            text: "Audit this repo",
            attachments: [],
            modelSelection: selection,
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* settled(1);
          yield* settled(2);
          const projection = yield* orchestrator.getThreadProjection(threadId);
          assert.deepEqual(
            projection.runs.map((run) => [run.ordinal, run.status]),
            [
              [1, "cancelled"],
              [2, "completed"],
            ],
          );
          assert.equal((yield* Ref.get(codexCalls.turns)).length, 1);
        }).pipe(
          Effect.provide(
            Layer.merge(
              ProviderReplayHarness.layerWithRegistry(
                {
                  name: "lastdrop-model-unavailable",
                  runtimePolicyOverride: {
                    cwd,
                    approvalPolicy: "never",
                    sandboxPolicy: { type: "readOnly" },
                  },
                },
                registry,
              ),
              EffectOutbox.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
            ),
          ),
        );
      }),
    ),
  );
});
