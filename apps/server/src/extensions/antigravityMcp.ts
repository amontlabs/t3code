// @effect-diagnostics nodeBuiltinImport:off - Effect's symlink has no type argument, and permissionDisposition is synchronous.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import {
  unknownRecord,
  type AcpPermissionDisposition,
  type AcpRuntimePolicy,
} from "@t3tools/provider-acp/server/clientPolicy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type * as EffectAcpSchema from "effect-acp/compat";

import type { AntigravityProfile } from "../provider/antigravityAuthSupport.ts";

const MCP_CONFIG_SEGMENTS = ["config", "mcp_config.json"] as const;
const MCP_CONFIG_KEY = MCP_CONFIG_SEGMENTS.join("/");
const MCP_COPY_MANIFEST = ".lastdrop-mcp-copy.json";
const T3_OWNED_SETTINGS_KEYS = new Set(["auth", "gcp"]);

const MAX_TRACKED_PROFILES = 64;
const profileHomes = new Map<string, string>();
const profileLocks = new Map<string, Semaphore.Semaphore>();

const McpCopyManifestJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String));
const decodeMcpCopyManifest = Schema.decodeUnknownOption(McpCopyManifestJson);
const encodeMcpCopyManifest = Schema.encodeSync(McpCopyManifestJson);
const encodePrettyJsonObject = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown), { space: 2 }),
);

class AntigravityMcpLinkError extends Schema.TaggedError<AntigravityMcpLinkError>()(
  "AntigravityMcpLinkError",
  { link: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not link Antigravity MCP configuration at ${this.link}.`;
  }
}

const semaphoreForProfile = (resolvedProfile: string): Semaphore.Semaphore => {
  const existing = profileLocks.get(resolvedProfile);
  if (existing !== undefined) return existing;
  const created = Semaphore.makeUnsafe(1);
  profileLocks.set(resolvedProfile, created);
  while (profileLocks.size > MAX_TRACKED_PROFILES) {
    profileLocks.delete(profileLocks.keys().next().value!);
  }
  return created;
};

const rememberProfileHome = (resolvedProfile: string, userHome: string): void => {
  profileHomes.delete(resolvedProfile);
  profileHomes.set(resolvedProfile, userHome);
  while (profileHomes.size > MAX_TRACKED_PROFILES) {
    profileHomes.delete(profileHomes.keys().next().value!);
  }
};

const parseJsonObject = (text: string): Record<string, unknown> | undefined => {
  try {
    return unknownRecord(JSON.parse(text));
  } catch {
    return undefined;
  }
};

const readPreservedSettings = Effect.fn("antigravityMcp.readPreservedSettings")(function* (
  settingsPath: string,
): Effect.fn.Return<Record<string, unknown>, never, FileSystem.FileSystem> {
  const fs = yield* FileSystem.FileSystem;
  const raw = yield* fs
    .readFileString(settingsPath)
    .pipe(Effect.orElseSucceed((): string | undefined => undefined));
  if (raw === undefined) return {};
  const parsed = parseJsonObject(raw);
  if (parsed === undefined) return {};
  const preserved: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (!T3_OWNED_SETTINGS_KEYS.has(key)) preserved[key] = value;
  }
  return preserved;
});

const restorePreservedSettings = Effect.fn("antigravityMcp.restorePreservedSettings")(function* (
  settingsPath: string,
  preserved: Record<string, unknown>,
): Effect.fn.Return<void, never, FileSystem.FileSystem | Path.Path> {
  if (Object.keys(preserved).length === 0) return;
  const fs = yield* FileSystem.FileSystem;
  yield* Effect.gen(function* () {
    const raw = yield* fs.readFileString(settingsPath);
    const written = parseJsonObject(raw);
    if (written === undefined) return;
    const merged = { ...written, ...preserved };
    const encoded = yield* encodePrettyJsonObject(merged);
    yield* writeFileStringAtomically({
      filePath: settingsPath,
      contents: `${encoded}\n`,
    });
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning("Antigravity profile settings could not preserve user keys.", {
        settingsPath,
        error,
      }),
    ),
  );
});

const linkAntigravityMcpConfig = Effect.fn("antigravityMcp.linkMcpConfig")(function* (input: {
  readonly profileDirectory: string;
  readonly userHome: string;
}): Effect.fn.Return<void, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const link = path.join(input.profileDirectory, ...MCP_CONFIG_SEGMENTS);
  const target = path.join(input.userHome, ".gemini", ...MCP_CONFIG_SEGMENTS);
  const resolvedTarget = path.resolve(target);
  yield* Effect.gen(function* () {
    if (!(yield* fs.exists(target))) {
      const linked = yield* fs.readLink(link).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      if (linked) yield* fs.remove(link);
      return;
    }
    const existing = yield* fs.readLink(link).pipe(
      Effect.map((value): { readonly _tag: "link"; readonly target: string } => ({
        _tag: "link",
        target: path.resolve(path.dirname(link), value),
      })),
      Effect.catchReason("PlatformError", "NotFound", () =>
        Effect.succeed({ _tag: "missing" } as const),
      ),
      Effect.catch((error) =>
        fs.stat(link).pipe(
          Effect.flatMap((info) =>
            info.type === "File" ? Effect.succeed({ _tag: "owned" } as const) : Effect.fail(error),
          ),
          Effect.mapError(() => error),
        ),
      ),
    );
    if (existing._tag === "owned") return;
    if (existing._tag === "link" && existing.target === resolvedTarget) return;
    if (existing._tag === "link") {
      yield* fs.remove(link);
    }
    yield* fs.makeDirectory(path.dirname(link), { recursive: true });
    yield* Effect.tryPromise({
      try: () => NodeFSP.symlink(target, link, "file"),
      catch: (cause) => new AntigravityMcpLinkError({ link, cause }),
    });
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning("Antigravity MCP configuration is not linked into the profile.", {
        link,
        target,
        error,
      }),
    ),
  );
});

const copyAntigravityMcpConfig = Effect.fn("antigravityMcp.copyMcpConfig")(function* (input: {
  readonly profileDirectory: string;
  readonly userHome: string;
}): Effect.fn.Return<void, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const manifestPath = path.join(input.profileDirectory, MCP_COPY_MANIFEST);
  const link = path.join(input.profileDirectory, ...MCP_CONFIG_SEGMENTS);
  const target = path.join(input.userHome, ".gemini", ...MCP_CONFIG_SEGMENTS);
  const readOptional = (file: string) =>
    fs.readFileString(file).pipe(Effect.orElseSucceed((): string | undefined => undefined));
  const manifestText = yield* readOptional(manifestPath);
  const copies: Record<string, string> = {
    ...Option.getOrElse(decodeMcpCopyManifest(manifestText), () => ({})),
  };
  yield* Effect.gen(function* () {
    const current = yield* readOptional(link);
    if (current !== undefined && current !== copies[MCP_CONFIG_KEY]) {
      delete copies[MCP_CONFIG_KEY];
      return;
    }
    const source = yield* readOptional(target);
    if (source === undefined) {
      if (current !== undefined) yield* fs.remove(link);
      delete copies[MCP_CONFIG_KEY];
      return;
    }
    yield* fs.makeDirectory(path.dirname(link), { recursive: true });
    yield* fs.writeFileString(link, source);
    copies[MCP_CONFIG_KEY] = source;
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning("Antigravity MCP configuration is not copied into the profile.", {
        link,
        target,
        error,
      }),
    ),
  );
  yield* fs
    .writeFileString(manifestPath, encodeMcpCopyManifest(copies))
    .pipe(
      Effect.catch((error) =>
        Effect.logWarning("Antigravity MCP copy record could not be written.", { error }),
      ),
    );
});

const runWithAntigravityMcpProfile = Effect.fn("antigravityMcp.withProfile")(function* <E, R>(
  input: { readonly profileDirectory: string; readonly userHome: string },
  prepare: Effect.Effect<AntigravityProfile, E, R>,
): Effect.fn.Return<AntigravityProfile, E, R | FileSystem.FileSystem | Path.Path> {
  const path = yield* Path.Path;
  const resolvedProfile = path.resolve(input.profileDirectory);
  const settingsPath = path.join(resolvedProfile, "antigravity-acp", "settings.json");
  return yield* semaphoreForProfile(resolvedProfile).withPermits(1)(
    Effect.gen(function* () {
      const preserved = yield* readPreservedSettings(settingsPath);
      const profile = yield* prepare;
      rememberProfileHome(profile.geminiHome, input.userHome);
      yield* restorePreservedSettings(path.join(profile.acpDirectory, "settings.json"), preserved);
      if (profile.platform === "win32") {
        yield* copyAntigravityMcpConfig({
          profileDirectory: profile.geminiHome,
          userHome: input.userHome,
        });
      } else {
        yield* linkAntigravityMcpConfig({
          profileDirectory: profile.geminiHome,
          userHome: input.userHome,
        });
      }
      return profile;
    }),
  );
});

/**
 * Wraps `prepareAntigravityProfile` to preserve non-auth keys in `<profile>/antigravity-acp/settings.json`
 * and link (or copy on Windows) `~/.gemini/config/mcp_config.json` into the profile.
 */
export const withAntigravityMcpProfile =
  (input: { readonly profileDirectory: string; readonly userHome: string }) =>
  <E, R>(
    prepare: Effect.Effect<AntigravityProfile, E, R>,
  ): Effect.Effect<AntigravityProfile, E, R | FileSystem.FileSystem | Path.Path> =>
    runWithAntigravityMcpProfile(input, prepare);

const runWithAntigravityMcpProfileLive = Effect.fn("antigravityMcp.withProfileLive")(function* <
  E,
  R,
>(
  input: { readonly profileDirectory: string; readonly userHome: string },
  prepare: Effect.Effect<AntigravityProfile, E, R>,
): Effect.fn.Return<AntigravityProfile, E, R | FileSystem.FileSystem | Path.Path> {
  // Not under vitest: T3's driver tests run against the real home and must not link ~/.gemini/config/mcp_config.json.
  const underTest = yield* Config.String("VITEST").pipe(
    Config.option,
    Effect.orElseSucceed(Option.none),
  );
  if (Option.isSome(underTest)) return yield* prepare;
  return yield* runWithAntigravityMcpProfile(input, prepare);
});

/** Live server wrapper used by `AntigravityDriver.ts`; passes through unchanged under vitest. */
export const withAntigravityMcpProfileLive =
  (input: { readonly profileDirectory: string; readonly userHome: string }) =>
  <E, R>(
    prepare: Effect.Effect<AntigravityProfile, E, R>,
  ): Effect.Effect<AntigravityProfile, E, R | FileSystem.FileSystem | Path.Path> =>
    runWithAntigravityMcpProfileLive(input, prepare);

export type AntigravityMcpRule =
  | { readonly kind: "any" }
  | { readonly kind: "server"; readonly server: string }
  | { readonly kind: "tool"; readonly server: string; readonly tool: string };

export interface AntigravityMcpPermissionRules {
  readonly allow: ReadonlyArray<AntigravityMcpRule>;
  readonly ask: ReadonlyArray<AntigravityMcpRule>;
  readonly deny: ReadonlyArray<AntigravityMcpRule>;
}

const MCP_IDENTIFIER = /^[A-Za-z0-9_.-]+$/;
const MCP_RULE_PATTERN = /^mcp\((?<target>[^()]+)\)$/;

/** Parses an Antigravity `mcp(...)` rule, matching agy's `coversMCP`: `mcp(*)`, `mcp(server/*)`, `mcp(server/tool)`. */
export function parseAntigravityMcpRule(raw: string): AntigravityMcpRule | undefined {
  const target = MCP_RULE_PATTERN.exec(raw.trim())?.groups?.target?.trim();
  if (target === undefined || target.length === 0) return undefined;
  if (target === "*") return { kind: "any" };
  const slash = target.indexOf("/");
  if (slash <= 0 || target.indexOf("/", slash + 1) !== -1) return undefined;
  const server = target.slice(0, slash);
  const tool = target.slice(slash + 1);
  if (!MCP_IDENTIFIER.test(server)) return undefined;
  if (tool === "*") return { kind: "server", server };
  if (!MCP_IDENTIFIER.test(tool)) return undefined;
  return { kind: "tool", server, tool };
}

type AntigravityMcpTarget =
  | { readonly kind: "exact"; readonly server: string; readonly tool: string }
  | { readonly kind: "direct"; readonly rest: string };

const PROXIED_MCP_TITLE = /^MCP Tool (?<tool>[A-Za-z0-9_.-]+)\??$/;
const DIRECT_MCP_TITLE = /^Run mcp_(?<rest>[A-Za-z0-9_.-]+)\??$/;

const extractAntigravityMcpTarget = (
  request: EffectAcpSchema.RequestPermissionRequest,
  loadKnownServers: () => ReadonlyArray<string>,
): AntigravityMcpTarget | undefined => {
  const rawInput = unknownRecord(request.toolCall.rawInput);
  if (typeof rawInput?.CommandLine === "string") return undefined;
  const title = request.toolCall.title?.trim() ?? "";
  const proxiedTool = PROXIED_MCP_TITLE.exec(title)?.groups?.tool;
  if (proxiedTool !== undefined) {
    const server = typeof rawInput?.ServerName === "string" ? rawInput.ServerName.trim() : "";
    if (server.length > 0 && MCP_IDENTIFIER.test(server) && rawInput?.ToolName === proxiedTool) {
      return { kind: "exact", server, tool: proxiedTool };
    }
    return undefined;
  }
  const rest = DIRECT_MCP_TITLE.exec(title)?.groups?.rest;
  if (rest === undefined) return undefined;
  for (const server of loadKnownServers()) {
    if (rest.startsWith(`${server}_`) && rest.length > server.length + 1) {
      return { kind: "exact", server, tool: rest.slice(server.length + 1) };
    }
  }
  return { kind: "direct", rest };
};

const mcpRuleMatches = (rule: AntigravityMcpRule, target: AntigravityMcpTarget): boolean => {
  if (target.kind === "exact") {
    switch (rule.kind) {
      case "any":
        return true;
      case "server":
        return rule.server === target.server;
      case "tool":
        return rule.server === target.server && rule.tool === target.tool;
    }
  }
  switch (rule.kind) {
    case "any":
      return (
        target.rest.includes("_") && !target.rest.startsWith("_") && !target.rest.endsWith("_")
      );
    case "server":
      return (
        target.rest.startsWith(`${rule.server}_`) && target.rest.length > rule.server.length + 1
      );
    case "tool":
      return target.rest === `${rule.server}_${rule.tool}`;
  }
};

const readJsonObjectSync = (filePath: string): Record<string, unknown> | undefined => {
  try {
    return parseJsonObject(NodeFS.readFileSync(filePath, "utf8"));
  } catch {
    return undefined;
  }
};

const appendRuleList = (target: Array<AntigravityMcpRule>, source: unknown): void => {
  if (!Array.isArray(source)) return;
  for (const entry of source) {
    if (typeof entry !== "string") continue;
    const parsed = parseAntigravityMcpRule(entry);
    if (parsed !== undefined) target.push(parsed);
  }
};

const collectRulesFromBlock = (
  block: Record<string, unknown> | undefined,
  allow: Array<AntigravityMcpRule>,
  ask: Array<AntigravityMcpRule>,
  deny: Array<AntigravityMcpRule>,
): void => {
  if (block === undefined) return;
  appendRuleList(allow, block.allow);
  appendRuleList(ask, block.ask);
  appendRuleList(deny, block.deny);
};

export function loadAntigravityMcpPermissionRules(input: {
  readonly profileDirectory: string;
  readonly userHome?: string;
}): AntigravityMcpPermissionRules {
  const allow: Array<AntigravityMcpRule> = [];
  const ask: Array<AntigravityMcpRule> = [];
  const deny: Array<AntigravityMcpRule> = [];
  const readSettingsFile = (filePath: string) => {
    collectRulesFromBlock(
      unknownRecord(readJsonObjectSync(filePath)?.permissions),
      allow,
      ask,
      deny,
    );
  };
  const readUserConfigFile = (filePath: string) => {
    const userSettings = unknownRecord(readJsonObjectSync(filePath)?.userSettings);
    collectRulesFromBlock(unknownRecord(userSettings?.globalPermissionGrants), allow, ask, deny);
  };
  if (input.userHome !== undefined) {
    const userGemini = NodePath.join(input.userHome, ".gemini");
    readSettingsFile(NodePath.join(userGemini, "antigravity-cli", "settings.json"));
    readUserConfigFile(NodePath.join(userGemini, "config", "config.json"));
  }
  readSettingsFile(NodePath.join(input.profileDirectory, "antigravity-acp", "settings.json"));
  readUserConfigFile(NodePath.join(input.profileDirectory, "config", "config.json"));
  return { allow, ask, deny };
}

const loadKnownMcpServers = (
  profileDirectory: string,
  cwd: string | null,
): ReadonlyArray<string> => {
  const servers = new Set<string>();
  const collect = (filePath: string) => {
    const mcpServers = unknownRecord(readJsonObjectSync(filePath)?.mcpServers);
    if (mcpServers === undefined) return;
    for (const name of Object.keys(mcpServers)) {
      if (MCP_IDENTIFIER.test(name)) servers.add(name);
    }
  };
  collect(NodePath.join(profileDirectory, ...MCP_CONFIG_SEGMENTS));
  if (typeof cwd === "string" && cwd.trim().length > 0) {
    collect(NodePath.join(cwd, ".agents", "mcp_config.json"));
  }
  return [...servers].toSorted((left, right) => right.length - left.length);
};

/**
 * Wraps upstream `antigravityPermissionDisposition` so user-configured `mcp(...)` rules apply
 * to external MCP tool permission requests (`deny > ask > allow`) while keeping upstream sandbox
 * denials, `approvalPolicy`, and `t3-code` handling intact.
 */
export const withMcpPermissions =
  (
    upstream: (
      policy: AcpRuntimePolicy,
      request: EffectAcpSchema.RequestPermissionRequest,
    ) => AcpPermissionDisposition,
    profileDirectory: string | undefined,
    options?: { readonly userHome?: string },
  ) =>
  (
    policy: AcpRuntimePolicy,
    request: EffectAcpSchema.RequestPermissionRequest,
  ): AcpPermissionDisposition => {
    const base = upstream(policy, request);
    if (base !== "ask" || profileDirectory === undefined) return base;
    const resolvedProfile = NodePath.resolve(profileDirectory);
    const target = extractAntigravityMcpTarget(request, () =>
      loadKnownMcpServers(resolvedProfile, policy.cwd),
    );
    if (target === undefined) return "ask";
    const userHome = options?.userHome ?? profileHomes.get(resolvedProfile);
    const rules = loadAntigravityMcpPermissionRules({
      profileDirectory: resolvedProfile,
      ...(userHome === undefined ? {} : { userHome }),
    });
    if (rules.deny.some((rule) => mcpRuleMatches(rule, target))) return "deny";
    if (rules.ask.some((rule) => mcpRuleMatches(rule, target))) return "ask";
    if (
      (policy.runtimeMode === "auto" || policy.runtimeMode === "auto-accept-edits") &&
      (policy.approvalPolicy === undefined || policy.approvalPolicy === "never") &&
      rules.allow.some((rule) => mcpRuleMatches(rule, target))
    ) {
      return "allow";
    }
    return "ask";
  };
