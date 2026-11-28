# Step 7: command answers for agent threads

Under `auto`, lastdrop answers the approval requests an agent thread's entry raises: the user's rules,
then the read-only list. Its own command judge reads what those leave only for a provider with no auto
check of its own, which is OpenRouter. Claude and Z.ai entries are judged by Claude Code's `auto`
check (on Z.ai with `CLAUDE_CODE_AUTO_MODE_MODEL`, step 6) and Codex entries by its reviewer; what a
check leaves to a person is declined. Antigravity entries get no judge either, and `agy` is never run
headless as one (Google's Antigravity FAQ: "Wrapping agy headless mode in third-party agents is not
supported under consumer plans"). The pure logic is in `packages/lastdrop-core/src/judge/`, the model
call in `packages/lastdrop-node/src/commandJudges.ts`, the settings files in `permissionSettings.ts`
beside it, and the wiring in `apps/server/src/extensions/lastdrop/agents/` (`commandAnswers.ts`;
`commandJudges.ts` for the judge). No T3 file changed. The port's case table is in
`packages/lastdrop-core/PORTING.md`.

## What it does

- **Where**: the router (`router.ts`) passes each inner event through `answers.onEvent` before
  restamping it. A waiting `approval_request` item (T3's ACP, Codex and Claude adapters all emit one,
  right after `runtime_request.updated`) is answered in the background through the inner adapter's
  `respondToRuntimeRequest`: `accept` or `decline`. The row still reaches T3 and resolves as usual. Only
  T3's own event pump (`events`) answers; `subscribeEvents` only watches. Each request is answered once.
- **What is checked** (reviews 1 and 2): never the approval row's text, which is a summary ("Ran
  command"), and never a title:
  - **Antigravity**: agy's own data for the call, from the driver's session events (a 2-line seam,
    `acpToolCalls.ts`; T3's turn items drop it). Only agy's `run_command` tool (exact title, kind
    `execute`) with a `CommandLine` that decodes (`Cwd` a string or absent) is a shell command, in its
    own `Cwd`. Another tool of kind `execute`, an input that doesn't decode, a cut command, or no data
    for the call within 5 s: refused. Any other tool is decided as itself, with its title and full input
    (by the judge, on an entry that has one).
    An approval text that names another command (a backticked part, or text that is neither the command,
    the title nor a summary) is refused.
  - **Claude** (Z.ai, OpenRouter): the tool item for the same call; only Bash (`command_execution`) is a
    shell command, and the approval's text, which is Bash's own command, must match it.
  - **Codex**: the command item, unwrapped from Codex's `<shell> -lc "<script>"` launch (`shellLaunch.ts`,
    only for exactly one known shell, `-c`/`-lc` and one quoted word; else left wrapped and so never
    read-only). What its reviewer left to a person is allowed by rules or the read-only list, else declined.
  - Any other tool is decided as itself, by name and input; no tool data for the call: refused.
- **Rules where the command runs**: the thread folder's rules, plus the deny and ask rules of the
  command's own folder when it differs (an allow there never widens the thread's).
- **Who answers** (`permissions.ts` `lastdropAnswers`, after docs/agents.md "Permission modes"):

  | Thread mode                              | Antigravity entry                                                                                                                           | Claude / Z.ai entry                                                                                                     | OpenRouter entry                                                                              | Codex entry                                                                                                   |
  | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
  | `auto`                                   | runs agy's own Auto where offered, else `auto-accept-edits`; lastdrop answers: rules and read-only list allow, the rest is declined         | runs `auto` (Claude Code's own check); what it leaves to a person: rules and read-only list allow, the rest is declined | runs `auto-accept-edits`; lastdrop answers every command: rules, read-only list, judge        | runs `auto` (`auto_review`); what it leaves to a person: rules and read-only list allow, the rest is declined |
  | `auto` + plan                            | runs `approval-required`, so edits reach lastdrop too; lastdrop answers read-only: deny/ask rules and the read-only list, the rest declined | runs `auto`; lastdrop answers what reaches it read-only, as for Antigravity                                             | runs `approval-required`; read-only, and the judge is told to allow only reads; edits refused | as Claude                                                                                                     |
  | `approval-required`, `auto-accept-edits` | the person                                                                                                                                  | the person                                                                                                              | the person                                                                                    | the person                                                                                                    |
  | `full-access`                            | the person (only the provider's own checks ask)                                                                                             | the person                                                                                                              | the person                                                                                    | the person                                                                                                    |

  `auto-accept-edits` stays with the person: in T3 that mode means "ask me about commands", and a person
  is there, unlike in the standalone app's headless runs. MCP elicitations always go to the person.

- **The checks**: `decideAction`, in the order of the standalone's `AntigravityBackend.decide`: deny
  and ask rules, allow rules (not in plan mode), the read-only list, then the judge where there is one;
  without one, what is left is declined. Rules are read again for every request, from the thread's
  folder (user settings or `$CLAUDE_CONFIG_DIR`, managed settings, the project's two files, the main
  checkout's from a worktree).
- **The judge** (OpenRouter only): one `POST <endpoint>/v1/messages` with no tools per check, from the
  server to the base URL the instance runs on, with the same key (`endpointApiKey`), which goes
  nowhere else and is cut out of error text. The model is `endpointJudge`: the catalog's
  `judges.openrouter.model`, else the agent's own model. The prompt holds the agent's name, provider
  and role (the catalog description), the thread's messages and steers (trusted), earlier commands,
  edits and searches (inputs only, never outputs), and the planned action with its folder. The latest
  10 messages are kept, as in the standalone, and `<` inside embedded input is escaped so it can't
  close the prompt's tags. Every request that reaches the judge asks it again. A session keeps at most
  200 calls (inputs only) and 500 request ids.
- **Limits**: at most 3 judge calls at once across the server; the rest wait. A call is given 120 s. A
  closing session aborts its request.
- **Never allowed by default**: no key, a network or HTTP error (quota included), a timeout, an answer
  cut off, anything but a clear `{"outcome": "allow"}` (the first verdict object; several that
  disagree, or one that doesn't read, refuse), or an exception: all decline, with the reason.
- **Reporting**: every decision is a `system_notice` row in the thread, and a line in
  `~/.t3/lastdrop/lastdrop.log` (`agent live (Antigravity · …), thread <id>: …`). A judged one names
  the judge's model ("Allowed by the reviewer (OpenRouter · …): make test", "Declined: make deploy
  (not covered by your allow rules; judge OpenRouter · … failed: timed out)"). One declined without a
  judge says why: "needs approval: lastdrop no longer judges Antigravity commands"; for Claude and
  Z.ai "…'s own auto check left it to a person, and lastdrop asks nobody under auto"; for Codex the
  same with "own reviewer". Where the provider takes feedback (Claude instances), a refusal tells the
  agent it is final and to name what it needed. If the person answered first, the adapter refuses
  lastdrop's answer and nothing is shown.
- **Modes**: the interim rule of step 5 is lifted. Under `auto` an Antigravity entry runs agy's own
  Auto where its instance offers it (T3 v0.1.11; only some sign-ins have it), and lastdrop answers what
  that review still asks. Without it, while its modes are unknown, and in plan mode, it runs
  `auto-accept-edits` (`approval-required` in plan mode) and lastdrop answers every request. Z.ai runs
  `auto`: step 6 verified Claude Code 2.1.322's client-side check there (glm-5.3 allowed
  `curl -sI https://example.com` in about 1.8 s), as in the standalone. OpenRouter stays
  conservative: it runs `auto-accept-edits`, so Claude Code asks about every command and lastdrop's
  rules and judge answer.

## Evidence

- `commandAnswersAcp.test.ts` runs T3's real Antigravity adapter on T3's ACP replay agent with agy's
  shapes (title `run_command`, `rawInput.CommandLine`), and fails if any judge is reached: `rm -rf
  ~/Documents` is declined, `ls -la` under the same title allowed as read-only, a title "Run \`ls\`"
  over an `rm` declined, with the exact ACP answers checked. `commandAnswersClaude.test.ts` runs T3's
  real Claude adapter on frames from T3's recorded `tool_call_denied_write` fixture, as an OpenRouter
  entry on a fake endpoint: a Bash `rm`, an `mcp__ssh__exec {command: "cat /etc/shadow"}` (judged as
  the MCP tool, not read-only) and a Bash `ls`, with the exact SDK answers checked.
  `commandAnswersSession.test.ts`: no tool item, title-only, fallback and cut commands refused; MCP,
  fetch and Agent calls judged as themselves, not covered by a bare `Bash` rule; rules re-read; 10
  messages kept; a closed session's judge aborted.
- Ported Swift cases: `lastdrop-core` `src/judge/*.test.ts` and `lastdrop-node`
  `permissionSettings.test.ts`.
- `lastdrop-node` `commandJudges.test.ts` (a fake HTTP layer): OpenRouter's URL, key and body, every
  failure refusing with its reason, the key never shown, time limit and cancellation, the concurrency
  limit.
- `commandAnswers.test.ts`, through the router with a fake native adapter that raises requests the
  way T3's ACP adapter does: OpenRouter judged on its own endpoint with the default or chosen model,
  named in the row and the log; judge failures refusing; Claude's, Z.ai's and Codex's left-over
  requests allowed only by rules or the read-only list, with no judge request; Antigravity starting no
  process and sending no request; rules; `approval-required`, `auto-accept-edits` and `full-access`
  threads left to the person; plan mode; refusal feedback; nothing shown when the person answered
  first. `targets.test.ts` checks the mode mapping.
- The OpenRouter judge has not run against the real endpoint.

## Gaps

- Not checked live end to end: no real OpenRouter judge call, and nothing through T3's real
  Antigravity adapter (needs its sign-in in T3).
- The agent isn't told up front that its commands are reviewed, and a turn `agy` ends at a refusal is
  not continued automatically (the standalone did both through its own ACP client). The refusal row
  and the agent's report show what was refused; the person can send a follow-up.
- Rules cover only `Bash(...)`. Other requests lastdrop answers (edits outside accept-edits, reads,
  permissions, MCP tools) go to OpenRouter's judge, as in the standalone, and are declined on every
  other entry. A thread that needs one runs in a mode where the person answers.
- OpenRouter: once Claude Code's auto check is verified there, it can run `auto` like Z.ai (one line in
  `permissions.ts`), and the judge is then no longer needed.
