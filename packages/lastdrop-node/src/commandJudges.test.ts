// The judge's model call on a fake HTTP layer, and the concurrency limit. No live calls.
import { describe, expect, it } from "vite-plus/test";

import type { FetchLike } from "./claudeUsage.ts";
import { makeJudgeLimit, runOpenRouterJudge } from "./commandJudges.ts";

const ALLOW = `{"risk_level":"low","user_authorization":"high","outcome":"allow","rationale":"ok"}`;
const ALLOWED = { allow: true, risk: "low", authorization: "high", rationale: "ok" };

const message = (...content: ReadonlyArray<unknown>) => ({ content, stop_reason: "end_turn" });
const respond =
  (status: number, body: unknown): FetchLike =>
  async () => ({
    status,
    headers: { get: () => null },
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  });

const ask = (fetch: FetchLike, overrides: Partial<Parameters<typeof runOpenRouterJudge>[1]> = {}) =>
  runOpenRouterJudge("PROMPT", {
    model: "acme/judge",
    key: async () => "secret-key",
    fetch,
    signal: new AbortController().signal,
    ...overrides,
  });

describe("the OpenRouter judge", () => {
  it("sends one completion with the model to OpenRouter's own endpoint", async () => {
    const requests: Array<{ url: string; init: Parameters<FetchLike>[1] }> = [];
    const verdict = await ask(
      async (url, init) => {
        requests.push({ url, init });
        return respond(
          200,
          message(
            { type: "thinking", thinking: `{"outcome":"deny"}` },
            { type: "text", text: ALLOW },
          ),
        )(url, init);
      },
      { model: "the-model", key: async () => "the-key" },
    );
    expect(verdict).toEqual(ALLOWED);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe("https://openrouter.ai/api/v1/messages");
    expect(requests[0]!.init.method).toBe("POST");
    expect(requests[0]!.init.headers["authorization"]).toBe("Bearer the-key");
    expect(JSON.parse(requests[0]!.init.body!)).toEqual({
      model: "the-model",
      max_tokens: 4096,
      messages: [{ role: "user", content: "PROMPT" }],
    });
  });

  it("refuses with the reason on every failure, never showing the key", async () => {
    const cases: ReadonlyArray<readonly [FetchLike, string]> = [
      [
        async () => {
          throw new Error("getaddrinfo ENOTFOUND (Bearer secret-key)");
        },
        "couldn't reach OpenRouter (getaddrinfo ENOTFOUND (Bearer [key]))",
      ],
      [
        respond(429, { error: { message: "quota exhausted for secret-key" } }),
        "OpenRouter answered HTTP 429 (quota exhausted for [key])",
      ],
      [respond(500, "bad gateway"), "OpenRouter answered HTTP 500 (bad gateway)"],
      [
        respond(200, { error: { message: "overloaded" } }),
        "OpenRouter answered an error (overloaded)",
      ],
      [respond(200, "<html>"), "unreadable answer (not a message)"],
      [respond(200, message()), "no answer"],
      [
        respond(200, message({ type: "text", text: "Looks fine." })),
        "unreadable answer (Looks fine.)",
      ],
      [
        respond(200, { content: [{ type: "text", text: ALLOW }], stop_reason: "max_tokens" }),
        "the answer was cut off",
      ],
    ];
    for (const [fetch, failure] of cases)
      expect(await ask(fetch)).toEqual({ allow: false, failure });
  });

  it("asks nothing without a key, and stops at the time limit or when the session closes", async () => {
    let calls = 0;
    const hanging: FetchLike = (_url, init) => {
      calls += 1;
      return new Promise((_resolve, reject) => {
        const stop = () => reject(new Error("aborted"));
        if (init.signal!.aborted) stop();
        else init.signal!.addEventListener("abort", stop);
      });
    };
    for (const key of [
      async () => undefined,
      async () => {
        throw new Error("keychain locked");
      },
    ])
      expect(await ask(hanging, { key })).toEqual({
        allow: false,
        failure: "no OpenRouter API key could be read",
      });
    expect(calls).toBe(0);
    expect(await ask(hanging, { timeoutMs: 20 })).toEqual({ allow: false, failure: "timed out" });
    const closing = new AbortController();
    const pending = ask(hanging, { signal: closing.signal });
    closing.abort();
    expect(await pending).toEqual({ allow: false, failure: "the session closed" });
    expect(await ask(hanging, { signal: closing.signal })).toEqual({
      allow: false,
      failure: "the session closed",
    });
  });
});

describe("the judge limit", () => {
  it("runs at most the limit at once, in order", async () => {
    const limit = makeJudgeLimit(2);
    let running = 0;
    let most = 0;
    const started: Array<number> = [];
    const release = new Map<number, () => void>();
    const tasks = [0, 1, 2, 3].map((n) =>
      limit(async () => {
        running += 1;
        most = Math.max(most, running);
        started.push(n);
        await new Promise<void>((resolve) => release.set(n, resolve));
        running -= 1;
      }),
    );
    await expect.poll(() => started).toEqual([0, 1]);
    release.get(0)!();
    await expect.poll(() => started).toEqual([0, 1, 2]);
    release.get(1)!();
    await expect.poll(() => started).toEqual([0, 1, 2, 3]);
    release.get(2)!();
    release.get(3)!();
    await Promise.all(tasks);
    expect(most).toBe(2);
  });
});
