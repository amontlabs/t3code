import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  ProviderInstanceId,
  ProviderSessionId,
  ThreadId,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { ChildProcessSpawner } from "effect/process";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type * as EffectAcpSchema from "effect-acp/compat";

import { makeTurnInput } from "../orchestration-v2/Adapters/AcpAdapterV2.testkit.ts";
import {
  makeAntigravityAdapterV2,
  type AntigravityAdapterV2RuntimeInput,
} from "../orchestration-v2/Adapters/AntigravityAdapterV2.ts";
import {
  antigravityPermissionDisposition,
  makeAntigravityAcpRuntime,
} from "../provider/acp/AntigravityAcpSupport.ts";
import { prepareAntigravityProfile } from "../provider/antigravityAuthSupport.ts";
import {
  deriveAntigravityApprovalGrant,
  deriveSafeCommandPrefix,
  extractAntigravityPermissionTarget,
  loadAntigravityPermissionRules,
  parseAntigravityCommandRule,
  parseAntigravityFileRule,
  persistAntigravityAllowRule,
  withAntigravityPermissions,
} from "./antigravityApprovals.ts";
import { withAntigravityMcpProfile } from "./antigravityMcp.ts";

const layerSession = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)),
  McpProviderSessions.layer,
  TestProviderHost.layer().pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  ),
);

const ALLOW_ONCE_ONLY_OPTIONS: ReadonlyArray<EffectAcpSchema.PermissionOption> = [
  { optionId: "allow_once", name: "Allow", kind: "allow_once" },
  { optionId: "reject_once", name: "Deny", kind: "reject_once" },
];

const commandRequest = (
  commandLine: string,
  extra?: Partial<EffectAcpSchema.RequestPermissionRequest>,
): EffectAcpSchema.RequestPermissionRequest => ({
  sessionId: "session-1",
  toolCall: {
    toolCallId: "cmd-1",
    title: "Run command",
    kind: "execute",
    rawInput: { CommandLine: commandLine },
  },
  options: ALLOW_ONCE_ONLY_OPTIONS,
  ...extra,
});

const mcpRequest = (
  server: string,
  tool: string,
  extra?: Partial<EffectAcpSchema.RequestPermissionRequest>,
): EffectAcpSchema.RequestPermissionRequest => ({
  sessionId: "session-1",
  toolCall: {
    toolCallId: "mcp-1",
    title: `MCP Tool ${tool}`,
    kind: "execute",
    rawInput: { ServerName: server, ToolName: tool },
  },
  options: ALLOW_ONCE_ONLY_OPTIONS,
  ...extra,
});

describe("parseAntigravityCommandRule & parseAntigravityFileRule", () => {
  it("parses command prefix, exact regex literal, general regex, glob, and wildcard rules", () => {
    expect(parseAntigravityCommandRule("command(*)")).toEqual({ kind: "any" });
    expect(parseAntigravityCommandRule("command(git status)")).toEqual({
      kind: "prefix",
      prefix: "git status",
    });
    expect(parseAntigravityCommandRule("command(git status*)")).toEqual({
      kind: "glob",
      pattern: "git status*",
    });
    expect(parseAntigravityCommandRule("command(regex:^rm -rf \\./dist$)")).toEqual({
      kind: "exact",
      command: "rm -rf ./dist",
    });
    expect(parseAntigravityCommandRule("command(regex:^echo \\(hi\\)$)")).toEqual({
      kind: "exact",
      command: "echo (hi)",
    });
    const generalRegex = parseAntigravityCommandRule("command(regex:git diff.*)");
    expect(generalRegex?.kind).toBe("regex");
    expect(parseAntigravityCommandRule("command(regex:[invalid)")).toBeUndefined();
    expect(parseAntigravityCommandRule("command()")).toBeUndefined();
    expect(parseAntigravityCommandRule("command(a\nb)")).toBeUndefined();
  });

  it("parses read_file, write_file, and edit_file rules including paths with parentheses", () => {
    expect(parseAntigravityFileRule("read_file(src/*)")).toEqual({
      action: "read_file",
      pattern: "src/*",
    });
    expect(parseAntigravityFileRule("edit_file(/repo/app/(auth)/page.tsx)")).toEqual({
      action: "edit_file",
      pattern: "/repo/app/(auth)/page.tsx",
    });
    expect(parseAntigravityFileRule("write_file(C:\\work\\a.ts)")).toEqual({
      action: "write_file",
      pattern: "C:/work/a.ts",
    });
    expect(parseAntigravityFileRule("delete_file(/tmp/a)")).toBeUndefined();
    expect(parseAntigravityFileRule("edit_file()")).toBeUndefined();
  });
});

describe("deriveSafeCommandPrefix", () => {
  it("generalizes known safe command shapes to token prefixes", () => {
    expect(deriveSafeCommandPrefix("git status --short")).toBe("git status");
    expect(deriveSafeCommandPrefix("git diff HEAD~1")).toBe("git diff");
    expect(deriveSafeCommandPrefix("pnpm run test -- --watch")).toBe("pnpm run test");
    expect(deriveSafeCommandPrefix("npm test")).toBe("npm test");
    expect(deriveSafeCommandPrefix("vp test run apps/server/src/foo.test.ts")).toBe("vp test");
    expect(deriveSafeCommandPrefix("gh pr view 123")).toBe("gh pr view");
    expect(deriveSafeCommandPrefix("docker compose ps")).toBe("docker compose ps");
    expect(deriveSafeCommandPrefix("cargo test --workspace")).toBe("cargo test");
    expect(deriveSafeCommandPrefix("ls -la src/")).toBe("ls");
    expect(deriveSafeCommandPrefix("rg -n foo src/")).toBe("rg");
  });

  it("refuses to generalize destructive, compound, redirected, wrapped, or flag-leading commands", () => {
    for (const exactOnly of [
      "rm -rf ./dist",
      "git push --force origin main",
      "git reset --hard HEAD",
      "git -C /repo status",
      "git config core.sshCommand evil",
      "gh pr merge 123",
      "gh api repos/org/repo",
      "python3 scripts/build.py",
      "node scripts/migrate.mjs",
      "bash -c 'echo hi'",
      "bun x something",
      "git status && pnpm test",
      "git status | cat",
      "git status > out.txt",
      "FOO=bar git status",
      "env git status",
      "find . -exec rm {} +",
      "git status $(whoami)",
      "./scripts/test.sh",
      "echo one\necho two",
    ]) {
      expect(deriveSafeCommandPrefix(exactOnly)).toBeUndefined();
    }
  });
});

describe("deriveAntigravityApprovalGrant", () => {
  it("derives session + persist grants for MCP, commands, and single-file edits, and keeps multiline/ambiguous session-only", () => {
    const mcpTarget = extractAntigravityPermissionTarget(mcpRequest("linear", "list_issues"), {
      cwd: null,
    });
    expect(mcpTarget).toBeDefined();
    expect(
      deriveAntigravityApprovalGrant(mcpTarget!, { cwd: null, canPersist: true }),
    ).toMatchObject({
      sessionLabel: "Allow linear/list_issues for this session",
      alwaysLabel: "Always allow linear/list_issues",
      persistRule: "mcp(linear/list_issues)",
    });

    // Ambiguous direct MCP call with 2+ underscores and unknown server stays session-only.
    const ambiguous = extractAntigravityPermissionTarget(
      {
        sessionId: "session-1",
        toolCall: { toolCallId: "mcp-2", title: "Run mcp_unknown_a_b?", kind: "execute" },
        options: ALLOW_ONCE_ONLY_OPTIONS,
      },
      { cwd: null },
    );
    expect(deriveAntigravityApprovalGrant(ambiguous!, { cwd: null, canPersist: true })).toEqual({
      grant: { category: "mcp_direct", rest: "unknown_a_b" },
      sessionLabel: "Allow mcp_unknown_a_b for this session",
    });

    // Single-line exact command persists as exact regex literal.
    const exactCmd = extractAntigravityPermissionTarget(commandRequest("rm -rf ./dist"), {
      cwd: null,
    });
    expect(
      deriveAntigravityApprovalGrant(exactCmd!, { cwd: null, canPersist: true }),
    ).toMatchObject({
      sessionLabel: 'Allow "rm -rf ./dist" for this session',
      alwaysLabel: 'Always allow "rm -rf ./dist"',
      persistRule: "command(regex:^rm -rf \\./dist$)",
    });

    // Multiline command stays session-only (never written to settings.json).
    const multiline = extractAntigravityPermissionTarget(commandRequest("echo a\necho b"), {
      cwd: null,
    });
    expect(deriveAntigravityApprovalGrant(multiline!, { cwd: null, canPersist: true })).toEqual({
      grant: { category: "command", rule: { kind: "exact", command: "echo a\necho b" } },
      sessionLabel: "Allow this command for this session",
    });
  });
});

it.layer(NodeServices.layer)("withAntigravityPermissions & persistAntigravityAllowRule", (it) => {
  it.effect(
    "evaluates command, file, and mcp rules with deny > ask > allow and prevents command-chaining bypasses",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ag-perm-" });
        const userHome = path.join(root, "home");
        const profileDirectory = path.join(root, "profile");
        const workspace = path.join(root, "workspace");
        const externalDir = path.join(root, "external");
        const externalFile = path.join(externalDir, "notes.md");
        const secretFile = path.join(workspace, ".env");
        yield* fs.makeDirectory(workspace, { recursive: true });
        yield* fs.makeDirectory(externalDir, { recursive: true });
        yield* fs.writeFileString(externalFile, "hello");
        yield* fs.writeFileString(secretFile, "SECRET=1");

        const settingsPath = path.join(userHome, ".gemini", "antigravity-cli", "settings.json");
        yield* fs.makeDirectory(path.dirname(settingsPath), { recursive: true });
        yield* fs.writeFileString(
          settingsPath,
          JSON.stringify({
            permissions: {
              allow: [
                "command(git status)",
                "command(pnpm test)",
                "command(regex:^rm -rf \\./dist$)",
                "command(regex:git diff.*)",
                `edit_file(${externalFile})`,
                "mcp(linear/list_issues)",
              ],
              ask: ["command(git status --ignored)", "command(rm)"],
              deny: ["command(sudo)", "edit_file(**/.env*)"],
            },
          }),
        );

        const decide = withAntigravityPermissions(
          antigravityPermissionDisposition,
          profileDirectory,
          { userHome },
        );
        const supervised = {
          runtimeMode: "approval-required" as const,
          interactionMode: "default" as const,
          cwd: workspace,
        };

        // Prefix match + token boundary + compound safety.
        expect(decide(supervised, commandRequest("git status"))).toBe("allow");
        expect(decide(supervised, commandRequest("git status --short"))).toBe("allow");
        expect(decide(supervised, commandRequest("git statusx"))).toBe("ask");
        expect(decide(supervised, commandRequest("git status && pnpm test"))).toBe("allow");
        expect(decide(supervised, commandRequest("git status && rm -rf /"))).toBe("ask");
        expect(decide(supervised, commandRequest("git status > /tmp/leak"))).toBe("ask");
        expect(decide(supervised, commandRequest("git status $(whoami)"))).toBe("ask");
        expect(decide(supervised, commandRequest("FOO=1 git status"))).toBe("ask");

        // Anchored regex allow cannot match trailing injected commands or prefix garbage.
        expect(decide(supervised, commandRequest("git diff HEAD"))).toBe("allow");
        expect(decide(supervised, commandRequest("echo git diff HEAD"))).toBe("ask");
        expect(decide(supervised, commandRequest("git diff HEAD && echo hi"))).toBe("ask");

        // Deny > ask > allow precedence.
        expect(decide(supervised, commandRequest("git status --ignored"))).toBe("ask");
        expect(decide(supervised, commandRequest("rm -rf ./dist"))).toBe("ask");
        expect(decide(supervised, commandRequest("git status && sudo ls"))).toBe("deny");

        // Explicit approvalPolicy and sandboxPolicy remain enforced.
        expect(
          decide({ ...supervised, approvalPolicy: "on-request" }, commandRequest("git status")),
        ).toBe("ask");
        expect(
          decide(
            { ...supervised, sandboxPolicy: { type: "readOnly" } },
            commandRequest("git status"),
          ),
        ).toBe("ask");

        // File rules: canonical path matches exact allowed file, denies .env glob, asks on sibling.
        const editExternal: EffectAcpSchema.RequestPermissionRequest = {
          sessionId: "session-1",
          toolCall: {
            toolCallId: "edit-1",
            title: "Run edit_file?",
            kind: "edit",
            locations: [{ path: externalFile }],
          },
          options: ALLOW_ONCE_ONLY_OPTIONS,
        };
        const editSibling: EffectAcpSchema.RequestPermissionRequest = {
          sessionId: "session-1",
          toolCall: {
            toolCallId: "edit-2",
            title: "Run edit_file?",
            kind: "edit",
            locations: [{ path: path.join(externalDir, "other.md") }],
          },
          options: ALLOW_ONCE_ONLY_OPTIONS,
        };
        const editSecret: EffectAcpSchema.RequestPermissionRequest = {
          sessionId: "session-1",
          toolCall: {
            toolCallId: "edit-3",
            title: "Run edit_file?",
            kind: "edit",
            locations: [{ path: secretFile }],
          },
          options: ALLOW_ONCE_ONLY_OPTIONS,
        };
        expect(decide(supervised, editExternal)).toBe("allow");
        expect(decide(supervised, editSibling)).toBe("ask");
        expect(decide(supervised, editSecret)).toBe("deny");

        // MCP rules work in supervised mode too.
        expect(decide(supervised, mcpRequest("linear", "list_issues"))).toBe("allow");
      }),
  );

  it.effect(
    "matches git global flags, safe env prefixes, and quoted heredocs without weakening restrict or injection guards",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ag-git-perm-" });
        const userHome = path.join(root, "home");
        const profileDirectory = path.join(root, "profile");
        const workspace = path.join(root, "workspace");
        yield* fs.makeDirectory(workspace, { recursive: true });

        const settingsPath = path.join(userHome, ".gemini", "antigravity-cli", "settings.json");
        yield* fs.makeDirectory(path.dirname(settingsPath), { recursive: true });

        const decide = withAntigravityPermissions(
          antigravityPermissionDisposition,
          profileDirectory,
          { userHome },
        );
        const autoMode = {
          runtimeMode: "auto" as const,
          interactionMode: "default" as const,
          cwd: workspace,
        };

        // 1. Narrow subcommand allow + restrict rules normalize git binary paths and safe global flags.
        yield* fs.writeFileString(
          settingsPath,
          JSON.stringify({
            permissions: {
              allow: ["command(git push)", "command(git rev-parse)", "command(git status)"],
              ask: ["command(git branch -D)"],
              deny: ["command(git reset --hard)"],
            },
          }),
        );

        expect(
          decide(
            autoMode,
            commandRequest(
              "git -C /Users/polarzero/.t3/worktrees/microsandbox-workspaces/feat-verification-contr-0c99cc82e51011e6 push --force-with-lease origin fix/mvp-seam-bugs-wave2 && git -C /Users/polarzero/.t3/worktrees/microsandbox-workspaces/feat-verification-contr-0c99cc82e51011e6 rev-parse --short HEAD",
            ),
          ),
        ).toBe("allow");
        expect(
          decide(
            autoMode,
            commandRequest(
              '/opt/homebrew/bin/git -C "/path/with spaces/repo" --no-pager --no-optional-locks status --short',
            ),
          ),
        ).toBe("allow");
        expect(
          decide(autoMode, commandRequest("git --git-dir=/repo/.git --work-tree=/repo status")),
        ).toBe("allow");
        // `-c` is NOT skipped for allow rules so narrow subcommand rules cannot be hijacked via config overrides.
        expect(decide(autoMode, commandRequest("git -c core.fsmonitor=evil status"))).toBe("ask");
        // Restrict rules DO normalize global flags including `-c` and `--exec-path=` to prevent bypasses.
        expect(decide(autoMode, commandRequest("git -C /repo -c foo=bar reset --hard HEAD"))).toBe(
          "deny",
        );
        expect(decide(autoMode, commandRequest("/usr/bin/git --exec-path=/tmp reset --hard"))).toBe(
          "deny",
        );
        expect(decide(autoMode, commandRequest("git -C /repo branch -D main"))).toBe("ask");

        // 2. Broad `command(git)` + `command(cd)` allows formatted git commands, safe env prefixes, and quoted heredocs.
        yield* fs.writeFileString(
          settingsPath,
          JSON.stringify({
            permissions: {
              allow: ["command(git)", "command(cd)"],
              deny: ["command(regex:FORBIDDEN_TOKEN)"],
            },
          }),
        );

        expect(
          decide(
            autoMode,
            commandRequest("cd /repo/worktree && git -c color.ui=never push --force origin feat"),
          ),
        ).toBe("allow");
        expect(decide(autoMode, commandRequest("GIT_EDITOR=true git rebase --continue"))).toBe(
          "allow",
        );
        expect(decide(autoMode, commandRequest("GIT_PAGER=cat git -C /repo log -n 5"))).toBe(
          "allow",
        );
        expect(
          decide(
            autoMode,
            commandRequest('GIT_TERMINAL_PROMPT=0 GIT_AUTHOR_NAME="Jane Doe" git commit -m "hi"'),
          ),
        ).toBe("allow");
        expect(decide(autoMode, commandRequest("LC_ALL=C git status 2>&1"))).toBe("allow");

        // Unsafe env vars remain blocked.
        expect(decide(autoMode, commandRequest("GIT_SSH_COMMAND=evil git push"))).toBe("ask");
        expect(
          decide(autoMode, commandRequest('GIT_EDITOR="rm -rf /" git rebase --continue')),
        ).toBe("ask");
        expect(decide(autoMode, commandRequest('GIT_PAGER="sh -c evil" git log'))).toBe("ask");
        expect(decide(autoMode, commandRequest("GIT_PAGER=$EVIL git log"))).toBe("ask");
        expect(decide(autoMode, commandRequest("FOO=1 git status"))).toBe("ask");

        // Inert quoted-delimiter heredoc commit messages are allowed.
        expect(
          decide(
            autoMode,
            commandRequest(
              [
                "git -C /repo commit -m \"$(cat <<'EOF'",
                "feat: handle $(foo) and > bar",
                "",
                'Details with "quotes"',
                "EOF",
                ')" && git -C /repo push --force-with-lease origin feat/x',
              ].join("\n"),
            ),
          ),
        ).toBe("allow");
        expect(
          decide(
            autoMode,
            commandRequest(
              ["git commit -m \"$(cat <<-'EOF'", "\tindented", "\tEOF", ')"'].join("\n"),
            ),
          ),
        ).toBe("allow");
        expect(
          decide(
            autoMode,
            commandRequest(
              ["git -C /repo commit -F - <<'EOF'", "feat: stdin message", "EOF"].join("\n"),
            ),
          ),
        ).toBe("allow");
        expect(
          decide(
            autoMode,
            commandRequest(
              [
                "git -C /repo commit -F - <<'EOF' && git -C /repo push origin main",
                "feat: commit and push",
                "EOF",
              ].join("\n"),
            ),
          ),
        ).toBe("allow");

        // Unquoted heredocs, trailing injections, redirects, and deny-matched bodies remain blocked.
        expect(
          decide(
            autoMode,
            commandRequest(['git commit -m "$(cat <<EOF', "$(whoami)", "EOF", ')"'].join("\n")),
          ),
        ).toBe("ask");
        expect(
          decide(
            autoMode,
            commandRequest(
              ["git commit -m \"$(cat <<'EOF'", "msg", "EOF", '; rm -rf /)"'].join("\n"),
            ),
          ),
        ).toBe("ask");
        expect(
          decide(
            autoMode,
            commandRequest(
              ["git commit -m \"$(cat <<'EOF' && rm -rf /", "msg", "EOF", ')"'].join("\n"),
            ),
          ),
        ).toBe("ask");
        expect(
          decide(
            autoMode,
            commandRequest(
              ["git commit -m \"$(cat <<'EOF'", "msg", "EOF", ') $(whoami)"'].join("\n"),
            ),
          ),
        ).toBe("ask");
        expect(
          decide(
            autoMode,
            commandRequest(
              ["git commit -m \"$(cat <<'EOF'", "msg", "EOF", ')" > /tmp/leak'].join("\n"),
            ),
          ),
        ).toBe("ask");
        expect(
          decide(
            autoMode,
            commandRequest(["git commit -F - <<'EOF' > /tmp/leak", "msg", "EOF"].join("\n")),
          ),
        ).toBe("ask");
        expect(
          decide(
            autoMode,
            commandRequest(["git commit -F - <<'EOF'", "msg", "EOF", "rm -rf /"].join("\n")),
          ),
        ).toBe("ask");
        expect(
          decide(
            autoMode,
            commandRequest(["git commit -F - <<'EOF' && rm -rf /", "msg", "EOF"].join("\n")),
          ),
        ).toBe("ask");
        expect(
          decide(
            autoMode,
            commandRequest(
              ["git commit -m \"$(cat <<'EOF'", "contains FORBIDDEN_TOKEN", "EOF", ')"'].join("\n"),
            ),
          ),
        ).toBe("deny");
      }),
  );

  it.effect(
    "persists rules to ~/.gemini/antigravity-cli/settings.json preserving existing keys, deduplicating, and falling back to profile settings",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ag-persist-" });
        const userHome = path.join(root, "home");
        const profileDirectory = path.join(root, "profile");
        const cliSettings = path.join(userHome, ".gemini", "antigravity-cli", "settings.json");

        yield* fs.makeDirectory(path.dirname(cliSettings), { recursive: true });
        yield* fs.writeFileString(
          cliSettings,
          JSON.stringify({
            theme: "dark",
            permissions: {
              allow: ["command(ls)"],
              deny: ["command(sudo)"],
            },
          }),
        );

        const written1 = yield* persistAntigravityAllowRule({
          rule: "command(git status)",
          profileDirectory,
          userHome,
        });
        const written2 = yield* persistAntigravityAllowRule({
          rule: "command(git status)",
          profileDirectory,
          userHome,
        });
        expect(written1).toBe(cliSettings);
        expect(written2).toBe(cliSettings);
        expect(JSON.parse(yield* fs.readFileString(cliSettings))).toEqual({
          theme: "dark",
          permissions: {
            allow: ["command(ls)", "command(git status)"],
            deny: ["command(sudo)"],
          },
        });

        // Falls back to <profile>/antigravity-acp/settings.json when no userHome is registered.
        const fallbackProfile = path.join(root, "fallback-profile");
        const fallbackPath = yield* persistAntigravityAllowRule({
          rule: "mcp(linear/list_issues)",
          profileDirectory: fallbackProfile,
        });
        const expectedFallback = path.join(fallbackProfile, "antigravity-acp", "settings.json");
        expect(fallbackPath).toBe(expectedFallback);
        expect(JSON.parse(yield* fs.readFileString(expectedFallback))).toEqual({
          permissions: {
            allow: ["mcp(linear/list_issues)"],
          },
        });
        expect(loadAntigravityPermissionRules({ profileDirectory: fallbackProfile }).allow).toEqual(
          [{ category: "mcp", rule: { kind: "tool", server: "linear", tool: "list_issues" } }],
        );

        // Does not clobber malformed JSON settings files.
        const corruptHome = path.join(root, "corrupt-home");
        const corruptSettings = path.join(
          corruptHome,
          ".gemini",
          "antigravity-cli",
          "settings.json",
        );
        yield* fs.makeDirectory(path.dirname(corruptSettings), { recursive: true });
        yield* fs.writeFileString(corruptSettings, "{not valid json");
        expect(
          yield* persistAntigravityAllowRule({
            rule: "command(git status)",
            userHome: corruptHome,
          }),
        ).toBeUndefined();
        expect(yield* fs.readFileString(corruptSettings)).toBe("{not valid json");
      }),
  );
});

describe("makeAntigravityAdapterV2 scoped approval integration", () => {
  it.live(
    "offers session + always options even when agy omits allow_always, scopes session grants per session, and persists always grants to ~/.gemini/antigravity-cli/settings.json",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const crypto = yield* SecureRandom.SecureRandom;
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../scripts/acp-mock-agent.ts", import.meta.url),
        );

        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ag-approvals-int-" });
        const userHome = path.join(root, "home");
        const profileDirectory = path.join(root, "profile");
        const workspace = path.join(root, "workspace");
        const externalFile = path.join(root, "outside.txt");
        yield* fileSystem.makeDirectory(workspace, { recursive: true });
        yield* fileSystem.writeFileString(externalFile, "before\n");

        // Register profileDirectory -> userHome just like AntigravityDriver does outside VITEST.
        yield* prepareAntigravityProfile({ profileDirectory, userHome }).pipe(
          withAntigravityMcpProfile({ profileDirectory, userHome }),
        );

        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let requestPermission: Parameters<RuntimeService["handleRequestPermission"]>[0] | undefined;
        let runtimeInput: AntigravityAdapterV2RuntimeInput | undefined;
        const instanceId = ProviderInstanceId.make("antigravity-approvals-test");

        const adapter = yield* makeAntigravityAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          profileDirectory,
          makeRuntime: (input) =>
            Effect.sync(() => {
              runtimeInput = input;
            }).pipe(
              Effect.andThen(
                makeAntigravityAcpRuntime({
                  ...input,
                  childProcessSpawner,
                  spawn: {
                    command: process.execPath,
                    args: [mockAgentPath],
                    cwd: input.cwd,
                    env: {
                      T3_ACP_ANTIGRAVITY: "1",
                      T3_ACP_HANG_PROMPT_FOREVER: "1",
                    },
                  },
                }).pipe(
                  Effect.provideService(SecureRandom.SecureRandom, crypto),
                  Effect.map((runtime) => ({
                    ...runtime,
                    handleRequestPermission: (
                      handler: Parameters<RuntimeService["handleRequestPermission"]>[0],
                    ) =>
                      Effect.sync(() => {
                        requestPermission = handler;
                      }).pipe(Effect.andThen(runtime.handleRequestPermission(handler))),
                  })),
                ),
              ),
            ),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
        });

        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "approval-required",
          interactionMode: "default",
          cwd: workspace,
        });
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;

        type ApprovalItem = Extract<OrchestrationV2TurnItem, { readonly type: "approval_request" }>;

        const openTurnSession = (label: string) =>
          Effect.gen(function* () {
            const scope = yield* Scope.make();
            const threadId = ThreadId.make(`thread-${label}`);
            const session = yield* adapter
              .openSession({
                threadId,
                providerSessionId: ProviderSessionId.make(`provider-session-${label}`),
                modelSelection,
                runtimePolicy,
              })
              .pipe(Effect.provideService(Scope.Scope, scope));
            const providerThread = yield* session.ensureThread({
              threadId,
              modelSelection,
              runtimePolicy,
            });
            const acpSessionId = providerThread.nativeThreadRef?.nativeId;
            if (typeof acpSessionId !== "string") {
              return yield* Effect.die("Expected an ACP session id");
            }
            const turnInput = makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              modelSelection,
              runtimePolicy,
              now: yield* DateTime.now,
              messageText: `Turn ${label}`,
            });
            const eventQueue = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
            yield* Stream.runForEach(session.events, (event) =>
              Queue.offer(eventQueue, event),
            ).pipe(Effect.forkIn(scope));
            const turnFiber = yield* session.startTurn(turnInput).pipe(Effect.forkIn(scope));
            let providerTurnId:
              | Extract<
                  ProviderAdapter.ProviderAdapterV2Event,
                  { readonly type: "provider_turn.updated" }
                >["providerTurn"]["id"]
              | undefined;
            while (providerTurnId === undefined) {
              const event = yield* Queue.take(eventQueue);
              if (event.type === "provider_turn.updated") {
                providerTurnId = event.providerTurn.id;
              }
            }
            return {
              scope,
              session,
              providerThread,
              providerTurnId,
              acpSessionId,
              turnInput,
              eventQueue,
              turnFiber,
            };
          });

        const waitForApprovalItem = (
          eventQueue: Queue.Queue<ProviderAdapter.ProviderAdapterV2Event>,
          toolCallId: string,
        ) =>
          Effect.gen(function* () {
            while (true) {
              const event = yield* Queue.take(eventQueue);
              if (
                event.type === "turn_item.updated" &&
                event.turnItem.type === "approval_request" &&
                event.turnItem.status === "waiting" &&
                event.turnItem.nativeItemRef?.nativeId === toolCallId
              ) {
                return event.turnItem as ApprovalItem;
              }
            }
          });

        const sendAndAnswer = (input: {
          readonly session: ProviderAdapter.ProviderAdapterV2SessionRuntime;
          readonly eventQueue: Queue.Queue<ProviderAdapter.ProviderAdapterV2Event>;
          readonly scope: Scope.Closeable;
          readonly request: EffectAcpSchema.RequestPermissionRequest;
          readonly transportId: string;
          readonly decision: "accept" | "acceptForSession" | "acceptAlways" | "decline";
        }) =>
          Effect.gen(function* () {
            const waitFiber = yield* waitForApprovalItem(
              input.eventQueue,
              input.request.toolCall.toolCallId,
            ).pipe(Effect.forkIn(input.scope));
            const permFiber = yield* requestPermission!(input.request, {
              requestId: input.transportId,
              method: "session/request_permission",
            }).pipe(Effect.forkIn(input.scope));
            const approvalItem = yield* Fiber.join(waitFiber);
            const respondFiber = yield* input.session
              .respondToRuntimeRequest({
                requestId: approvalItem.requestId,
                decision: input.decision,
              })
              .pipe(Effect.forkIn(input.scope));
            const response = yield* Fiber.join(permFiber);
            yield* runtimeInput!.onOutgoingResponse!(input.transportId);
            yield* Fiber.join(respondFiber);
            return { approvalItem, response };
          });

        const s1 = yield* openTurnSession("s1");

        // 1. Command without `allow_always` still offers scoped session + always options.
        const firstGit = yield* sendAndAnswer({
          session: s1.session,
          eventQueue: s1.eventQueue,
          scope: s1.scope,
          request: commandRequest("git status --short", {
            sessionId: s1.acpSessionId,
            toolCall: {
              toolCallId: "cmd-git-1",
              title: "Run command",
              kind: "execute",
              rawInput: { CommandLine: "git status --short" },
            },
          }),
          transportId: "req-git-1",
          decision: "acceptForSession",
        });
        expect(firstGit.approvalItem.options).toEqual([
          { decision: "accept", label: "Allow once" },
          { decision: "acceptForSession", label: 'Allow "git status" for this session' },
          { decision: "acceptAlways", label: 'Always allow "git status"' },
          { decision: "decline", label: "Deny" },
          { decision: "cancel", label: "Cancel" },
        ]);
        expect(firstGit.response).toEqual({
          outcome: { outcome: "selected", optionId: "allow_once" },
        });
        const cliSettingsPath = path.join(userHome, ".gemini", "antigravity-cli", "settings.json");
        expect(yield* fileSystem.exists(cliSettingsPath)).toBe(false);

        // 2. Follow-up matching command in the same session auto-approves immediately without prompting.
        const secondGit = yield* requestPermission!(
          commandRequest("git status --porcelain", {
            sessionId: s1.acpSessionId,
            toolCall: {
              toolCallId: "cmd-git-2",
              title: "Run command",
              kind: "execute",
              rawInput: { CommandLine: "git status --porcelain" },
            },
          }),
          { requestId: "req-git-2", method: "session/request_permission" },
        );
        expect(secondGit).toEqual({
          outcome: { outcome: "selected", optionId: "allow_once" },
        });

        // 3. Chained command is NOT covered by the prefix session grant and still prompts.
        const chainedGit = yield* sendAndAnswer({
          session: s1.session,
          eventQueue: s1.eventQueue,
          scope: s1.scope,
          request: commandRequest("git status && rm -rf /", {
            sessionId: s1.acpSessionId,
            toolCall: {
              toolCallId: "cmd-git-chained",
              title: "Run command",
              kind: "execute",
              rawInput: { CommandLine: "git status && rm -rf /" },
            },
          }),
          transportId: "req-git-chained",
          decision: "decline",
        });
        expect(chainedGit.response).toEqual({
          outcome: { outcome: "selected", optionId: "reject_once" },
        });

        // 4. MCP tool with "Always allow" sends allow_once (never reject_once!) and writes ~/.gemini/antigravity-cli/settings.json.
        const firstMcp = yield* sendAndAnswer({
          session: s1.session,
          eventQueue: s1.eventQueue,
          scope: s1.scope,
          request: mcpRequest("linear", "list_issues", {
            sessionId: s1.acpSessionId,
            toolCall: {
              toolCallId: "mcp-linear-1",
              title: "MCP Tool list_issues",
              kind: "execute",
              rawInput: { ServerName: "linear", ToolName: "list_issues" },
            },
          }),
          transportId: "req-mcp-1",
          decision: "acceptAlways",
        });
        expect(firstMcp.approvalItem.options).toEqual([
          { decision: "accept", label: "Allow once" },
          { decision: "acceptForSession", label: "Allow linear/list_issues for this session" },
          { decision: "acceptAlways", label: "Always allow linear/list_issues" },
          { decision: "decline", label: "Deny" },
          { decision: "cancel", label: "Cancel" },
        ]);
        expect(firstMcp.response).toEqual({
          outcome: { outcome: "selected", optionId: "allow_once" },
        });

        // 5. External file edit with "Always allow" persists edit_file(<canonical-path>).
        const firstEdit = yield* sendAndAnswer({
          session: s1.session,
          eventQueue: s1.eventQueue,
          scope: s1.scope,
          request: {
            sessionId: s1.acpSessionId,
            toolCall: {
              toolCallId: "edit-ext-1",
              title: "Run edit_file?",
              kind: "edit",
              locations: [{ path: externalFile }],
            },
            options: ALLOW_ONCE_ONLY_OPTIONS,
          },
          transportId: "req-edit-1",
          decision: "acceptAlways",
        });
        expect(firstEdit.response).toEqual({
          outcome: { outcome: "selected", optionId: "allow_once" },
        });

        // 6. Exact command with "Always allow" persists regex literal that does not widen arguments.
        const firstExact = yield* sendAndAnswer({
          session: s1.session,
          eventQueue: s1.eventQueue,
          scope: s1.scope,
          request: commandRequest("rm -rf ./dist", {
            sessionId: s1.acpSessionId,
            toolCall: {
              toolCallId: "cmd-rm-1",
              title: "Run command",
              kind: "execute",
              rawInput: { CommandLine: "rm -rf ./dist" },
            },
          }),
          transportId: "req-rm-1",
          decision: "acceptAlways",
        });
        expect(firstExact.response).toEqual({
          outcome: { outcome: "selected", optionId: "allow_once" },
        });

        const canonicalExternal = yield* fileSystem.realPath(externalFile);
        expect(JSON.parse(yield* fileSystem.readFileString(cliSettingsPath))).toEqual({
          permissions: {
            allow: [
              "mcp(linear/list_issues)",
              `edit_file(${canonicalExternal.replaceAll("\\", "/")})`,
              "command(regex:^rm -rf \\./dist$)",
            ],
          },
        });

        // Close session 1 cleanly (triggers finalizer and clears session-only grants).
        yield* Scope.close(s1.scope, Exit.void);

        const s2 = yield* openTurnSession("s2");

        // Persisted rules auto-approve immediately in a fresh session (even in approval-required mode).
        expect(
          yield* requestPermission!(
            mcpRequest("linear", "list_issues", {
              sessionId: s2.acpSessionId,
              toolCall: {
                toolCallId: "mcp-linear-s2",
                title: "MCP Tool list_issues",
                kind: "execute",
                rawInput: { ServerName: "linear", ToolName: "list_issues" },
              },
            }),
            { requestId: "req-s2-mcp", method: "session/request_permission" },
          ),
        ).toEqual({ outcome: { outcome: "selected", optionId: "allow_once" } });

        expect(
          yield* requestPermission!(
            {
              sessionId: s2.acpSessionId,
              toolCall: {
                toolCallId: "edit-ext-s2",
                title: "Run edit_file?",
                kind: "edit",
                locations: [{ path: externalFile }],
              },
              options: ALLOW_ONCE_ONLY_OPTIONS,
            },
            { requestId: "req-s2-edit", method: "session/request_permission" },
          ),
        ).toEqual({ outcome: { outcome: "selected", optionId: "allow_once" } });

        expect(
          yield* requestPermission!(
            commandRequest("rm -rf ./dist", {
              sessionId: s2.acpSessionId,
              toolCall: {
                toolCallId: "cmd-rm-s2",
                title: "Run command",
                kind: "execute",
                rawInput: { CommandLine: "rm -rf ./dist" },
              },
            }),
            { requestId: "req-s2-rm", method: "session/request_permission" },
          ),
        ).toEqual({ outcome: { outcome: "selected", optionId: "allow_once" } });

        // Widened exact command STILL prompts in Session 2.
        const widenedRm = yield* sendAndAnswer({
          session: s2.session,
          eventQueue: s2.eventQueue,
          scope: s2.scope,
          request: commandRequest("rm -rf ./dist /", {
            sessionId: s2.acpSessionId,
            toolCall: {
              toolCallId: "cmd-rm-widened",
              title: "Run command",
              kind: "execute",
              rawInput: { CommandLine: "rm -rf ./dist /" },
            },
          }),
          transportId: "req-s2-rm-widened",
          decision: "decline",
        });
        expect(widenedRm.response).toEqual({
          outcome: { outcome: "selected", optionId: "reject_once" },
        });

        // Session-only grant from Session 1 (`git status`) did NOT leak into Session 2.
        const gitInS2 = yield* sendAndAnswer({
          session: s2.session,
          eventQueue: s2.eventQueue,
          scope: s2.scope,
          request: commandRequest("git status --short", {
            sessionId: s2.acpSessionId,
            toolCall: {
              toolCallId: "cmd-git-s2",
              title: "Run command",
              kind: "execute",
              rawInput: { CommandLine: "git status --short" },
            },
          }),
          transportId: "req-s2-git",
          decision: "decline",
        });
        expect(gitInS2.response).toEqual({
          outcome: { outcome: "selected", optionId: "reject_once" },
        });

        // Opaque tool call preserves native options (including security warning) and rejects unoffered acceptAlways.
        const opaqueReq: EffectAcpSchema.RequestPermissionRequest = {
          sessionId: s2.acpSessionId,
          toolCall: {
            toolCallId: "opaque-1",
            title: "Run custom_native_action?",
            kind: "other",
          },
          options: [
            { optionId: "allow_once", name: "Allow", kind: "allow_once" },
            {
              optionId: "allow_always",
              name: "Allow always",
              kind: "allow_always",
              _meta: {
                "agy.security.warning": {
                  message: "Review carefully before trusting.",
                },
              },
            },
            { optionId: "reject_once", name: "Deny", kind: "reject_once" },
          ],
        };
        const waitOpaque = yield* waitForApprovalItem(s2.eventQueue, "opaque-1").pipe(
          Effect.forkIn(s2.scope),
        );
        const permOpaque = yield* requestPermission!(opaqueReq, {
          requestId: "req-s2-opaque",
          method: "session/request_permission",
        }).pipe(Effect.forkIn(s2.scope));
        const opaqueItem = yield* Fiber.join(waitOpaque);
        expect(opaqueItem.options).toEqual([
          { decision: "accept", label: "Allow once" },
          {
            decision: "acceptForSession",
            label: "Allow for this thread",
            warning: "Review carefully before trusting.",
          },
          { decision: "decline", label: "Deny" },
          { decision: "cancel", label: "Cancel" },
        ]);
        const unofferedError = yield* s2.session
          .respondToRuntimeRequest({
            requestId: opaqueItem.requestId,
            decision: "acceptAlways",
          })
          .pipe(Effect.flip);
        expect(unofferedError._tag).toBe("ProviderAdapterRuntimeRequestResponseError");
        // Native acceptForSession still works and sends native allow_always.
        const respondOpaque = yield* s2.session
          .respondToRuntimeRequest({
            requestId: opaqueItem.requestId,
            decision: "acceptForSession",
          })
          .pipe(Effect.forkIn(s2.scope));
        expect(yield* Fiber.join(permOpaque)).toEqual({
          outcome: { outcome: "selected", optionId: "allow_always" },
        });
        yield* runtimeInput!.onOutgoingResponse!("req-s2-opaque");
        yield* Fiber.join(respondOpaque);

        // Preserves agy.security.warning on scoped session/always options, and suppresses Always allow when an ask rule covers the command.
        const currentCliSettings = JSON.parse(yield* fileSystem.readFileString(cliSettingsPath));
        yield* fileSystem.writeFileString(
          cliSettingsPath,
          JSON.stringify({
            ...currentCliSettings,
            permissions: {
              ...currentCliSettings.permissions,
              ask: ["command(npm test)"],
            },
          }),
        );
        const askWarned = yield* sendAndAnswer({
          session: s2.session,
          eventQueue: s2.eventQueue,
          scope: s2.scope,
          request: commandRequest("npm test -- --watch", {
            sessionId: s2.acpSessionId,
            toolCall: {
              toolCallId: "cmd-npm-ask",
              title: "Run command",
              kind: "execute",
              rawInput: { CommandLine: "npm test -- --watch" },
            },
            options: [
              { optionId: "allow_once", name: "Allow", kind: "allow_once" },
              {
                optionId: "allow_always",
                name: "Allow always",
                kind: "allow_always",
                _meta: {
                  "agy.security.warning": {
                    message: "Untrusted files could re-run this command.",
                  },
                },
              },
              { optionId: "reject_once", name: "Deny", kind: "reject_once" },
            ],
          }),
          transportId: "req-s2-npm-ask",
          decision: "acceptForSession",
        });
        expect(askWarned.approvalItem.options).toEqual([
          { decision: "accept", label: "Allow once" },
          {
            decision: "acceptForSession",
            label: 'Allow "npm test" for this session',
            warning: "Untrusted files could re-run this command.",
          },
          { decision: "decline", label: "Deny" },
          { decision: "cancel", label: "Cancel" },
        ]);
        expect(askWarned.response).toEqual({
          outcome: { outcome: "selected", optionId: "allow_once" },
        });
        // Follow-up in same session is auto-approved despite the persisted ask rule.
        expect(
          yield* requestPermission!(
            commandRequest("npm test", {
              sessionId: s2.acpSessionId,
              toolCall: {
                toolCallId: "cmd-npm-ask-2",
                title: "Run command",
                kind: "execute",
                rawInput: { CommandLine: "npm test" },
              },
            }),
            { requestId: "req-s2-npm-ask-2", method: "session/request_permission" },
          ),
        ).toEqual({ outcome: { outcome: "selected", optionId: "allow_once" } });

        yield* Scope.close(s2.scope, Exit.void);
      }).pipe(Effect.provide(layerSession)),
  );
});
