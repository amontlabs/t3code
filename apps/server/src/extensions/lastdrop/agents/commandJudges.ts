/**
 * lastdrop's own judge, only for a provider with no auto check of its own: OpenRouter, on its API.
 * Claude's and Z.ai's entries have Claude Code's check and Codex's have its reviewer. Antigravity's
 * get none: lastdrop never runs `agy` as a judge.
 */
import {
  endpointJudge,
  makeJudgeLimit,
  runOpenRouterJudge,
  type FetchLike,
  type Verdict,
} from "@t3tools/lastdrop-node";

import type { AgentStep } from "./catalog.ts";

export interface CommandJudge {
  /** "OpenRouter · <model>", as the notice row and the log line name it. */
  readonly name: string;
  /** `signal` aborts when the session closes. A failure is a verdict that denies. */
  readonly run: (prompt: string, signal: AbortSignal) => Promise<Verdict>;
}

/** What the judge reaches OpenRouter with. */
export interface JudgeProviders {
  /** The judge model the user chose for OpenRouter, read for each request. */
  readonly openRouterSetting: () => string | undefined;
  readonly openRouterKey: () => Promise<string | undefined>;
  readonly fetch: FetchLike;
}

/** At most this many judge calls at once, across every session. */
const JUDGE_CONCURRENCY = 3;
const limit = makeJudgeLimit(JUDGE_CONCURRENCY);

export const makeCommandJudges =
  (providers: JudgeProviders) =>
  (step: AgentStep): CommandJudge | undefined => {
    if (step.provider !== "openrouter") return undefined;
    const model = endpointJudge("openrouter", step.model, providers.openRouterSetting());
    return {
      name: `${step.providerLabel} · ${model}`,
      run: (prompt, signal) =>
        limit(() =>
          runOpenRouterJudge(prompt, {
            model,
            key: providers.openRouterKey,
            fetch: providers.fetch,
            signal,
          }),
        ),
    };
  };
