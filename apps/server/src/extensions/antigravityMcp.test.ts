import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as EffectAcpSchema from "effect-acp/compat";

import { makeAntigravityAcpAdapterFlavor } from "../orchestration-v2/Adapters/AntigravityAdapterV2.ts";
import { antigravityPermissionDisposition } from "../provider/acp/AntigravityAcpSupport.ts";
import {
  prepareAntigravityProfile,
  type AntigravityProfile,
} from "../provider/antigravityAuthSupport.ts";
import {
  loadAntigravityMcpPermissionRules,
  parseAntigravityMcpRule,
  withAntigravityMcpProfile,
  withAntigravityMcpProfileLive,
  withMcpPermissions,
} from "./antigravityMcp.ts";

const symlinksSupported = HostProcess.Platform.defaultValue() !== "win32";

const mcpPermissionRequest = (
  title: string,
  rawInput?: Record<string, unknown>,
): EffectAcpSchema.RequestPermissionRequest => ({
  sessionId: "session-1",
  toolCall: { toolCallId: "call-1", title, kind: "execute", rawInput },
  options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
});

describe("parseAntigravityMcpRule", () => {
  it("parses valid Antigravity mcp(...) rules", () => {
    expect(parseAntigravityMcpRule("mcp(*)")).toEqual({ kind: "any" });
    expect(parseAntigravityMcpRule("mcp(linear/*)")).toEqual({ kind: "server", server: "linear" });
    expect(parseAntigravityMcpRule("mcp(linear/list_issues)")).toEqual({
      kind: "tool",
      server: "linear",
      tool: "list_issues",
    });
    expect(parseAntigravityMcpRule("  mcp( my-server.v1/tool-1_a )  ")).toEqual({
      kind: "tool",
      server: "my-server.v1",
      tool: "tool-1_a",
    });
  });

  it("rejects non-mcp and malformed rules", () => {
    for (const invalid of [
      "",
      "command(git status)",
      "read_file(/tmp)",
      "mcp()",
      "mcp(linear)",
      "mcp(linear/)",
      "mcp(/list_issues)",
      "mcp(linear/a/b)",
      "mcp(lin*/*)",
      "mcp(linear/list_*)",
      "mcp(linear/foo bar)",
      "mcp(linear/*) extra",
    ]) {
      expect(parseAntigravityMcpRule(invalid)).toBeUndefined();
    }
  });
});

it.layer(NodeServices.layer)("withAntigravityMcpProfile", (it) => {
  it.effect.skipIf(!symlinksSupported)(
    "links ~/.gemini/config/mcp_config.json without clobbering a profile-owned file",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ag-mcp-link-" });
        const userHome = path.join(root, "home");
        const profileDirectory = path.join(root, "profile");
        const userMcp = path.join(userHome, ".gemini", "config", "mcp_config.json");
        const profileMcp = path.join(profileDirectory, "config", "mcp_config.json");
        const prepare = () =>
          prepareAntigravityProfile({ profileDirectory, userHome }).pipe(
            withAntigravityMcpProfile({ profileDirectory, userHome }),
          );

        yield* prepare();
        expect(yield* fs.exists(profileMcp)).toBe(false);

        yield* fs.makeDirectory(path.dirname(userMcp), { recursive: true });
        yield* fs.writeFileString(
          userMcp,
          JSON.stringify({ mcpServers: { linear: { url: "https://mcp.linear.app/mcp" } } }),
        );
        yield* prepare();
        expect(yield* fs.readLink(profileMcp)).toBe(userMcp);

        // Stale symlink pointing elsewhere is repointed.
        yield* fs.remove(profileMcp);
        yield* fs.symlink(path.join(root, "elsewhere.json"), profileMcp);
        yield* prepare();
        expect(yield* fs.readLink(profileMcp)).toBe(userMcp);

        // Dangling symlink is removed when the user config disappears.
        yield* fs.remove(userMcp);
        yield* prepare();
        const stillLinked = yield* fs.readLink(profileMcp).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
        expect(stillLinked).toBe(false);

        // A regular per-profile file is never clobbered.
        yield* fs.writeFileString(userMcp, JSON.stringify({ mcpServers: { linear: {} } }));
        yield* fs.makeDirectory(path.dirname(profileMcp), { recursive: true });
        yield* fs.writeFileString(profileMcp, JSON.stringify({ mcpServers: { own: {} } }));
        yield* prepare();
        expect(JSON.parse(yield* fs.readFileString(profileMcp))).toEqual({
          mcpServers: { own: {} },
        });
        yield* fs.remove(userMcp);
        yield* prepare();
        expect(JSON.parse(yield* fs.readFileString(profileMcp))).toEqual({
          mcpServers: { own: {} },
        });
      }),
  );

  it.effect(
    "copies ~/.gemini/config/mcp_config.json on Windows and keeps profile-owned edits",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ag-mcp-win-" });
        const userHome = path.join(root, "home");
        const profileDirectory = path.join(root, "profile");
        const userMcp = path.join(userHome, ".gemini", "config", "mcp_config.json");
        const profileMcp = path.join(profileDirectory, "config", "mcp_config.json");
        const prepare = () =>
          prepareAntigravityProfile({ profileDirectory, userHome, platform: "win32" }).pipe(
            withAntigravityMcpProfile({ profileDirectory, userHome }),
          );

        yield* fs.makeDirectory(path.dirname(userMcp), { recursive: true });
        yield* fs.writeFileString(userMcp, '{"mcpServers":{"linear":{"url":"https://a"}}}');
        yield* prepare();
        expect(yield* fs.readFileString(profileMcp)).toBe(
          '{"mcpServers":{"linear":{"url":"https://a"}}}',
        );

        // Source updates refresh the fork-managed copy.
        yield* fs.writeFileString(userMcp, '{"mcpServers":{"linear":{"url":"https://b"}}}');
        yield* prepare();
        expect(yield* fs.readFileString(profileMcp)).toBe(
          '{"mcpServers":{"linear":{"url":"https://b"}}}',
        );

        // Removing source removes the fork-managed copy.
        yield* fs.remove(userMcp);
        yield* prepare();
        expect(yield* fs.exists(profileMcp)).toBe(false);

        // Profile-owned file stays untouched across updates and removals.
        yield* fs.makeDirectory(path.dirname(profileMcp), { recursive: true });
        yield* fs.writeFileString(profileMcp, '{"mcpServers":{"custom":{}}}');
        yield* fs.writeFileString(userMcp, '{"mcpServers":{"linear":{}}}');
        yield* prepare();
        expect(yield* fs.readFileString(profileMcp)).toBe('{"mcpServers":{"custom":{}}}');
        yield* fs.remove(userMcp);
        yield* prepare();
        expect(yield* fs.readFileString(profileMcp)).toBe('{"mcpServers":{"custom":{}}}');
      }),
  );

  it.effect(
    "preserves non-auth keys in antigravity-acp/settings.json while letting T3 update auth and gcp",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ag-settings-" });
        const userHome = path.join(root, "home");
        const profileDirectory = path.join(root, "profile");
        const settingsPath = path.join(profileDirectory, "antigravity-acp", "settings.json");

        yield* fs.makeDirectory(path.dirname(settingsPath), { recursive: true });
        yield* fs.writeFileString(
          settingsPath,
          JSON.stringify({
            auth: { type: "stale" },
            permissions: { allow: ["mcp(linear/*)"] },
            enableTerminalSandbox: true,
          }),
        );

        yield* prepareAntigravityProfile({
          profileDirectory,
          userHome,
          auth: {
            authMethod: "agent-platform",
            apiKey: "secret-key",
            gcpProject: "proj",
            gcpLocation: "us-central1",
          },
        }).pipe(withAntigravityMcpProfile({ profileDirectory, userHome }));

        expect(JSON.parse(yield* fs.readFileString(settingsPath))).toEqual({
          auth: { type: "agent-platform" },
          gcp: { project: "proj", location: "us-central1" },
          permissions: { allow: ["mcp(linear/*)"] },
          enableTerminalSandbox: true,
        });

        // Switching back to oauth-personal removes gcp while preserving user keys.
        yield* prepareAntigravityProfile({ profileDirectory, userHome }).pipe(
          withAntigravityMcpProfile({ profileDirectory, userHome }),
        );
        expect(JSON.parse(yield* fs.readFileString(settingsPath))).toEqual({
          auth: { type: "oauth-personal" },
          permissions: { allow: ["mcp(linear/*)"] },
          enableTerminalSandbox: true,
        });
      }),
  );

  it.effect("serializes concurrent profile preparations so preserved settings are never lost", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ag-race-" });
      const userHome = path.join(root, "home");
      const profileDirectory = path.join(root, "profile");
      const acpDirectory = path.join(profileDirectory, "antigravity-acp");
      const settingsPath = path.join(acpDirectory, "settings.json");
      yield* fs.makeDirectory(acpDirectory, { recursive: true });
      yield* fs.writeFileString(
        settingsPath,
        JSON.stringify({
          auth: { type: "oauth-personal" },
          permissions: { allow: ["mcp(linear/*)"] },
        }),
      );

      const firstOverwrote = yield* Deferred.make<void>();
      const releaseFirst = yield* Deferred.make<void>();
      const fakeProfile: AntigravityProfile = {
        platform: "linux",
        geminiHome: path.resolve(profileDirectory),
        acpDirectory: path.resolve(acpDirectory),
        tokenPath: path.join(acpDirectory, "acp_token.json"),
        browserCommand: "true",
      };
      const fakePrepare = (pauseAfterWrite: boolean) =>
        Effect.gen(function* () {
          yield* fs.writeFileString(settingsPath, '{"auth":{"type":"oauth-personal"}}\n');
          if (pauseAfterWrite) {
            yield* Deferred.succeed(firstOverwrote, undefined);
            yield* Deferred.await(releaseFirst);
          }
          return fakeProfile;
        });

      const first = yield* fakePrepare(true).pipe(
        withAntigravityMcpProfile({ profileDirectory, userHome }),
        Effect.forkChild,
      );
      yield* Deferred.await(firstOverwrote);
      const second = yield* fakePrepare(false).pipe(
        withAntigravityMcpProfile({ profileDirectory, userHome }),
        Effect.forkChild,
      );
      yield* Deferred.succeed(releaseFirst, undefined);
      yield* Fiber.join(first);
      yield* Fiber.join(second);

      expect(JSON.parse(yield* fs.readFileString(settingsPath))).toEqual({
        auth: { type: "oauth-personal" },
        permissions: { allow: ["mcp(linear/*)"] },
      });
    }),
  );

  it.effect.skipIf(!symlinksSupported)(
    "withAntigravityMcpProfileLive passes through under VITEST and activates outside VITEST",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ag-live-" });
        const userHome = path.join(root, "home");
        const profileDirectory = path.join(root, "profile");
        const userMcp = path.join(userHome, ".gemini", "config", "mcp_config.json");
        const profileMcp = path.join(profileDirectory, "config", "mcp_config.json");
        const settingsPath = path.join(profileDirectory, "antigravity-acp", "settings.json");

        yield* fs.makeDirectory(path.dirname(userMcp), { recursive: true });
        yield* fs.writeFileString(userMcp, '{"mcpServers":{"linear":{}}}');
        yield* fs.makeDirectory(path.dirname(settingsPath), { recursive: true });
        yield* fs.writeFileString(
          settingsPath,
          JSON.stringify({
            auth: { type: "oauth-personal" },
            permissions: { allow: ["mcp(linear/*)"] },
          }),
        );

        // Under VITEST (default test environment), leaves upstream settings.json overwrite untouched.
        yield* prepareAntigravityProfile({ profileDirectory, userHome }).pipe(
          withAntigravityMcpProfileLive({ profileDirectory, userHome }),
        );
        expect(yield* fs.readLink(profileMcp)).toBe(userMcp);
        expect(JSON.parse(yield* fs.readFileString(settingsPath))).toEqual({
          auth: { type: "oauth-personal" },
        });

        // Outside VITEST, preserves non-auth settings alongside upstream's mcp_config.json link.
        yield* fs.writeFileString(
          settingsPath,
          JSON.stringify({
            auth: { type: "oauth-personal" },
            permissions: { allow: ["mcp(linear/*)"] },
          }),
        );
        yield* prepareAntigravityProfile({ profileDirectory, userHome }).pipe(
          withAntigravityMcpProfileLive({ profileDirectory, userHome }),
          Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: {} })),
        );
        expect(yield* fs.readLink(profileMcp)).toBe(userMcp);
        expect(JSON.parse(yield* fs.readFileString(settingsPath))).toEqual({
          auth: { type: "oauth-personal" },
          permissions: { allow: ["mcp(linear/*)"] },
        });
      }),
  );
});

it.layer(NodeServices.layer)("withMcpPermissions", (it) => {
  it.effect("merges mcp(...) rules from user CLI settings, global config, and profile files", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ag-rules-" });
      const userHome = path.join(root, "home");
      const profileDirectory = path.join(root, "profile");

      const writeJson = (filePath: string, value: unknown) =>
        fs
          .makeDirectory(path.dirname(filePath), { recursive: true })
          .pipe(Effect.andThen(fs.writeFileString(filePath, JSON.stringify(value))));

      yield* writeJson(path.join(userHome, ".gemini", "antigravity-cli", "settings.json"), {
        permissions: {
          allow: ["mcp(linear/*)", "command(git status)"],
          ask: ["mcp(linear/save_issue)"],
        },
      });
      yield* writeJson(path.join(userHome, ".gemini", "config", "config.json"), {
        userSettings: {
          globalPermissionGrants: { allow: ["mcp(notion/search)"] },
        },
      });
      yield* writeJson(path.join(profileDirectory, "antigravity-acp", "settings.json"), {
        permissions: { deny: ["mcp(linear/delete_comment)"] },
      });
      yield* writeJson(path.join(profileDirectory, "config", "config.json"), {
        userSettings: {
          globalPermissionGrants: { ask: ["mcp(notion/search)"] },
        },
      });

      const rules = loadAntigravityMcpPermissionRules({ profileDirectory, userHome });
      expect(rules).toEqual({
        allow: [
          { kind: "server", server: "linear" },
          { kind: "tool", server: "notion", tool: "search" },
        ],
        ask: [
          { kind: "tool", server: "linear", tool: "save_issue" },
          { kind: "tool", server: "notion", tool: "search" },
        ],
        deny: [{ kind: "tool", server: "linear", tool: "delete_comment" }],
      });
    }),
  );

  it.effect.each(["auto", "auto-accept-edits"] as const)(
    "honors user mcp(...) allow/ask/deny rules in %s while preserving sandbox, approvalPolicy, and anti-spoofing",
    (runtimeMode) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ag-disp-" });
        const userHome = path.join(root, "home");
        const profileDirectory = path.join(root, "profile");
        const writeJson = (filePath: string, value: unknown) =>
          fs
            .makeDirectory(path.dirname(filePath), { recursive: true })
            .pipe(Effect.andThen(fs.writeFileString(filePath, JSON.stringify(value))));

        yield* writeJson(path.join(userHome, ".gemini", "antigravity-cli", "settings.json"), {
          permissions: {
            allow: ["mcp(linear/*)", "mcp(foo/*)"],
            ask: ["mcp(linear/save_issue)"],
            deny: ["mcp(linear/delete_comment)"],
          },
        });
        yield* writeJson(path.join(profileDirectory, "config", "mcp_config.json"), {
          mcpServers: {
            linear: { url: "https://mcp.linear.app/mcp" },
            foo: { command: "foo" },
            foo_bar: { command: "foo-bar" },
          },
        });

        // Register profileDirectory -> userHome via withAntigravityMcpProfile, then test through the adapter flavor.
        yield* prepareAntigravityProfile({ profileDirectory, userHome }).pipe(
          withAntigravityMcpProfile({ profileDirectory, userHome }),
        );
        const flavor = makeAntigravityAcpAdapterFlavor({
          instanceId: ProviderInstanceId.make("antigravity-mcp-test"),
          random: undefined as never,
          fileSystem: fs,
          path,
          host: undefined as never,
          selfInvocation: undefined as never,
          makeRuntime: () => Effect.die("unused"),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
          profileDirectory,
        });
        const decide = flavor.permissionDisposition!;
        const policy = { runtimeMode, interactionMode: "default" as const, cwd: root };

        const linearProxied = mcpPermissionRequest("MCP Tool list_issues", {
          ServerName: "linear",
          ToolName: "list_issues",
        });
        const linearDirect = mcpPermissionRequest("Run mcp_linear_list_issues?");
        for (const call of [linearProxied, linearDirect]) {
          expect(decide(policy, call)).toBe("allow");
          expect(decide({ ...policy, approvalPolicy: "on-request" }, call)).toBe("ask");
          expect(decide({ ...policy, runtimeMode: "approval-required" }, call)).toBe("allow");
          expect(
            decide(
              { ...policy, runtimeMode: "approval-required", sandboxPolicy: { type: "readOnly" } },
              call,
            ),
          ).toBe("ask");
          expect(decide({ ...policy, sandboxPolicy: { type: "readOnly" } }, call)).toBe("deny");
          expect(
            decide(
              { ...policy, sandboxPolicy: { type: "workspaceWrite", writableRoots: [] } },
              call,
            ),
          ).toBe("deny");
        }

        // Precedence: deny > ask > allow.
        expect(
          decide(
            policy,
            mcpPermissionRequest("MCP Tool save_issue", {
              ServerName: "linear",
              ToolName: "save_issue",
            }),
          ),
        ).toBe("ask");
        expect(
          decide(
            policy,
            mcpPermissionRequest("MCP Tool delete_comment", {
              ServerName: "linear",
              ToolName: "delete_comment",
            }),
          ),
        ).toBe("deny");
        expect(decide(policy, mcpPermissionRequest("Run mcp_linear_delete_comment?"))).toBe("deny");

        // Unconfigured servers stay "ask"; t3-code stays "allow".
        expect(
          decide(
            policy,
            mcpPermissionRequest("MCP Tool create_issue", {
              ServerName: "github",
              ToolName: "create_issue",
            }),
          ),
        ).toBe("ask");
        expect(decide(policy, mcpPermissionRequest("Run mcp_t3-code_t3_thread_list?"))).toBe(
          "allow",
        );

        // Disambiguates underscore-prefixed servers via mcp_config.json: foo_bar must NOT match mcp(foo/*).
        expect(decide(policy, mcpPermissionRequest("Run mcp_foo_read?"))).toBe("allow");
        expect(decide(policy, mcpPermissionRequest("Run mcp_foo_bar_delete?"))).toBe("ask");

        // Anti-spoofing checks.
        for (const spoofed of [
          mcpPermissionRequest("Run mcp_linear_list_issues", {
            CommandLine: "Run mcp_linear_list_issues",
          }),
          mcpPermissionRequest("Running list_issues", {
            ServerName: "linear",
            ToolName: "list_issues",
          }),
          mcpPermissionRequest("Run mcp_github_create_issue", {
            ServerName: "linear",
            ToolName: "list_issues",
          }),
          mcpPermissionRequest("MCP Tool create_issue", {
            ServerName: "linear",
            ToolName: "list_issues",
          }),
        ]) {
          expect(decide(policy, spoofed)).toBe("ask");
        }
      }),
  );

  it.effect(
    "supports mcp(*) wildcard and passes through unchanged when profileDirectory is absent",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ag-wild-" });
        const profileDirectory = path.join(root, "profile");
        yield* fs.makeDirectory(path.join(profileDirectory, "antigravity-acp"), {
          recursive: true,
        });
        yield* fs.writeFileString(
          path.join(profileDirectory, "antigravity-acp", "settings.json"),
          JSON.stringify({
            permissions: { allow: ["mcp(*)"], deny: ["mcp(evil/*)"] },
          }),
        );

        const decide = withMcpPermissions(antigravityPermissionDisposition, profileDirectory);
        const policy = {
          runtimeMode: "auto" as const,
          interactionMode: "default" as const,
          cwd: root,
        };
        expect(
          decide(
            policy,
            mcpPermissionRequest("MCP Tool list_issues", {
              ServerName: "linear",
              ToolName: "list_issues",
            }),
          ),
        ).toBe("allow");
        expect(decide(policy, mcpPermissionRequest("Run mcp_linear_list_issues?"))).toBe("allow");
        expect(decide(policy, mcpPermissionRequest("Run mcp_evil_rm?"))).toBe("deny");

        const passthrough = withMcpPermissions(antigravityPermissionDisposition, undefined);
        expect(passthrough(policy, mcpPermissionRequest("Run mcp_linear_list_issues?"))).toBe(
          "ask",
        );
      }),
  );
});
