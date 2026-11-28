/**
 * The command judge's model call: one completion with no tools per check, on OpenRouter's Anthropic
 * Messages API with its key. Every failure is a verdict that denies, with its reason.
 */
import { clip, ENDPOINT_BASE_URLS, parseVerdict, type Verdict } from "@t3tools/lastdrop-core";

import type { FetchLike } from "./claudeUsage.ts";

/** A check that hasn't answered by then is refused. */
export const JUDGE_TIMEOUT_MS = 120_000;

/** Room for a reasoning model's thinking before its one-line verdict. */
const JUDGE_MAX_TOKENS = 4096;

const CLOSED: Verdict = { allow: false, failure: "the session closed" };
const failed = (failure: string): Verdict => ({ allow: false, failure });

const oneLine = (text: string): string => clip(text.trim().replaceAll(/\s+/g, " "), 200);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

const errorMessage = (body: unknown): string | undefined => {
  const error = isRecord(body) ? body["error"] : undefined;
  const message = isRecord(error) ? error["message"] : undefined;
  return typeof message === "string" ? message : undefined;
};

/** The verdict in a Messages API answer: its text blocks, never its thinking. */
const messageVerdict = (body: unknown): Verdict => {
  if (!isRecord(body) || !Array.isArray(body["content"]))
    return failed("unreadable answer (not a message)");
  if (body["stop_reason"] === "max_tokens") return failed("the answer was cut off");
  const text = body["content"]
    .map((block) =>
      isRecord(block) && block["type"] === "text" && typeof block["text"] === "string"
        ? block["text"]
        : "",
    )
    .join("");
  return parseVerdict(text);
};

/** Asks `model` on OpenRouter's API, the only host the key is sent to. Never throws. */
export const runOpenRouterJudge = async (
  prompt: string,
  options: {
    readonly model: string;
    readonly key: () => Promise<string | undefined>;
    readonly fetch: FetchLike;
    /** Aborted when the session that asked closes. */
    readonly signal: AbortSignal;
    readonly timeoutMs?: number;
  },
): Promise<Verdict> => {
  if (options.signal.aborted) return CLOSED;
  let key: string | undefined;
  try {
    key = await options.key();
  } catch {
    key = undefined;
  }
  if (key === undefined) return failed("no OpenRouter API key could be read");
  const secret = key;
  const redacted = (text: string) => oneLine(text.replaceAll(secret, "[key]"));
  const timeout = AbortSignal.timeout(options.timeoutMs ?? JUDGE_TIMEOUT_MS);
  let status: number;
  let text: string;
  try {
    const response = await options.fetch(`${ENDPOINT_BASE_URLS.openrouter}/v1/messages`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${secret}`,
        "content-type": "application/json",
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: options.model,
        max_tokens: JUDGE_MAX_TOKENS,
        messages: [{ role: "user", content: prompt }],
      }),
      signal: AbortSignal.any([options.signal, timeout]),
    });
    status = response.status;
    text = await response.text();
  } catch (error) {
    if (options.signal.aborted) return CLOSED;
    if (timeout.aborted) return failed("timed out");
    return failed(
      `couldn't reach OpenRouter (${redacted(error instanceof Error ? error.message : String(error))})`,
    );
  }
  const body = parseJson(text);
  const problem = errorMessage(body);
  if (status < 200 || status >= 300)
    return failed(`OpenRouter answered HTTP ${status} (${redacted(problem ?? text)})`);
  if (problem !== undefined) return failed(`OpenRouter answered an error (${redacted(problem)})`);
  return messageVerdict(body);
};

/** At most `limit` judges at once across the server; the rest wait their turn, in order. */
export const makeJudgeLimit = (limit: number) => {
  let free = limit;
  const waiting: Array<() => void> = [];
  return async <A>(task: () => Promise<A>): Promise<A> => {
    // A finishing task hands its slot straight to the next in line, so no newcomer overtakes it.
    if (free > 0) free -= 1;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next === undefined) free += 1;
      else next();
    }
  };
};
