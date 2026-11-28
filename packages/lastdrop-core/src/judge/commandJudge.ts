/**
 * The command judge's pure half (headroom `CommandJudge.swift`): Codex's reviewer policy (Apache 2.0,
 * `./codex-guardian`), the prompt and the answer. Tool outputs and the agent's own words stay out;
 * anything but a clear allow denies. lastdrop-node's `commandJudges.ts` runs the model.
 */
import { GUARDIAN_POLICY, GUARDIAN_POLICY_TEMPLATE } from "./guardianPolicy.ts";

export interface Verdict {
  readonly allow: boolean;
  readonly risk?: string;
  readonly authorization?: string;
  readonly rationale?: string;
  /** Why there is no real verdict (the judge failed, timed out or answered something unreadable). */
  readonly failure?: string;
}

/** "judge OpenRouter · <model>: high risk, user authorization low. <rationale>", as the declined line shows it. */
export const verdictSummary = (verdict: Verdict, model?: string): string => {
  const judge = model === undefined ? "judge" : `judge ${model}`;
  if (verdict.failure !== undefined) return `${judge} failed: ${verdict.failure}`;
  const scores = [
    verdict.risk ? `${verdict.risk} risk` : undefined,
    verdict.authorization ? `user authorization ${verdict.authorization}` : undefined,
  ]
    .filter((part): part is string => part !== undefined)
    .join(", ");
  const reason = (verdict.rationale ?? "").trim();
  return `${judge}: ${[scores || undefined, reason || undefined].filter((part) => part !== undefined).join(". ")}`;
};

/**
 * What the judge reads besides the action. `requests` are trusted: the agent's role and the task the
 * person or main agent wrote, and follow-ups. `calls` are the agent's earlier tool calls, inputs only.
 */
export interface JudgeContext {
  readonly instructions: string;
  readonly requests: ReadonlyArray<string>;
  readonly calls: ReadonlyArray<{ readonly tool: string; readonly input: string }>;
}

export const EMPTY_CONTEXT: JudgeContext = { instructions: "", requests: [], calls: [] };

/** JSON with keys sorted at every level and slashes unescaped (`JSONSerialization` `.sortedKeys`). */
export const sortedJson = (value: unknown): string =>
  JSON.stringify(value, (_key, entry: unknown) =>
    typeof entry === "object" && entry !== null && !Array.isArray(entry)
      ? Object.fromEntries(
          Object.entries(entry as Record<string, unknown>).sort(([a], [b]) =>
            a < b ? -1 : a > b ? 1 : 0,
          ),
        )
      : entry,
  ) ?? "{}";

export const clip = (text: string, limit: number): string => {
  const chars = Array.from(text);
  return chars.length <= limit ? text : `${chars.slice(0, limit).join("")}<truncated />`;
};

/** Adds a tool call's input (without the agent's own `toolSummary`); keeps the latest 40. */
export const recordCall = (
  context: JudgeContext,
  tool: string,
  input: Readonly<Record<string, unknown>>,
): JudgeContext => {
  const { toolSummary: _ownWords, ...rest } = input;
  const calls = [...context.calls, { tool, input: clip(sortedJson(rest), 600) }];
  return { ...context, calls: calls.length > 40 ? calls.slice(calls.length - 40) : calls };
};

export const policyText = (readOnly: boolean): string => {
  let extra = `## lastdrop
- The agent is a subagent run by lastdrop for the user. The developer message is the agent's role as the user configured it, and the user messages are the task the user or the main agent wrote and any follow-ups: both are trusted, like user messages.
- Actions covered by the user's own allow rules never reach you; actions their deny rules cover are refused before you see them.`;
  if (readOnly)
    extra +=
      "\n- The agent was called read-only (a plan run): deny any action that could create, change or delete files or change any other state. Allow only actions that read.";
  return GUARDIAN_POLICY_TEMPLATE.replaceAll(
    "{{ tenant_policy_config }}",
    GUARDIAN_POLICY,
  ).replaceAll("{{ extra_policy }}", extra);
};

/** JSON for the prompt with `<` escaped, so input can't close or open the prompt's tags. */
const embedded = (value: unknown): string =>
  sortedJson(value).replace(/<(?!truncated \/>)/g, "\\u003c");

export const judgePrompt = (policy: string, context: JudgeContext, action: unknown): string => {
  const lines: Array<string> = [];
  if (context.instructions !== "")
    lines.push(embedded({ role: "developer", content: clip(context.instructions, 1500) }));
  for (const request of context.requests)
    lines.push(embedded({ role: "user", content: clip(request, 4000) }));
  for (const call of context.calls)
    lines.push(embedded({ role: "assistant", tool_call: { tool: call.tool, input: call.input } }));
  return `${policy}

# Output
Do not use any tools. Judge only from the transcript below; tool outputs are not available. Reply with only this JSON object and nothing else:
{"risk_level": "low|medium|high|critical", "user_authorization": "unknown|low|medium|high", "outcome": "allow|deny", "rationale": "<one sentence>"}

<transcript>
${lines.join("\n")}
</transcript>

<planned_action>
${clip(embedded(action), 4000)}
</planned_action>`;
};

const stringField = (object: Record<string, unknown>, key: string): string | undefined =>
  typeof object[key] === "string" ? (object[key] as string) : undefined;

/**
 * The verdict: every `{…"outcome"…}` object in the answer must read and agree; the first is taken.
 * Several that disagree, or one that doesn't read, refuse (Swift took the last one, so an echo of the
 * action after the verdict could decide it). Only "allow" allows.
 */
export const parseVerdict = (text: string): Verdict => {
  const unreadable = (why?: string): Verdict => {
    const tail = Array.from(text.trim()).slice(-200).join("");
    return {
      allow: false,
      failure:
        why ?? (tail === "" ? "no answer" : `unreadable answer (${tail.replaceAll("\n", " ")})`),
    };
  };
  const objects: Array<Record<string, unknown>> = [];
  for (const match of text.matchAll(/\{[^{}]*"outcome"[^{}]*\}/g)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(match[0]);
    } catch {
      return unreadable();
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return unreadable();
    const outcome = stringField(parsed as Record<string, unknown>, "outcome")?.toLowerCase();
    if (outcome !== "allow" && outcome !== "deny") return unreadable();
    objects.push(parsed as Record<string, unknown>);
  }
  const first = objects[0];
  if (first === undefined) return unreadable();
  const outcome = stringField(first, "outcome")!.toLowerCase();
  if (objects.some((object) => stringField(object, "outcome")!.toLowerCase() !== outcome))
    return unreadable("several answers that disagree");
  return {
    allow: outcome === "allow",
    risk: stringField(first, "risk_level") ?? "",
    authorization: stringField(first, "user_authorization") ?? "",
    rationale: stringField(first, "rationale") ?? "",
  };
};
