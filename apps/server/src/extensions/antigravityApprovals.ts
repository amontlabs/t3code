// @effect-diagnostics nodeBuiltinImport:off - permissionDisposition and approvalOptions are synchronous.
/**
 * Scoped session and persisted "Always allow" approval choices for Antigravity ACP sessions.
 * Evaluates `permissions.{allow,ask,deny}` rules and writes new allow rules to
 * `~/.gemini/antigravity-cli/settings.json` (falling back to `<profile>/antigravity-acp/settings.json`).
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type {
  OrchestrationV2ProviderThread,
  ProviderApprovalDecision,
  ProviderApprovalOption,
} from "@t3tools/contracts";
import {
  needsExactRule,
  redirects,
  shellWords,
  splitCommand,
  unwrapCommand,
} from "@t3tools/lastdrop-node";
import type { AcpAdapterV2Flavor } from "@t3tools/provider-acp/server/adapter";
import {
  acpChangedPathsOfToolCall,
  acpPermissionDisposition,
  unknownRecord,
  type AcpPermissionDisposition,
  type AcpRuntimePolicy,
} from "@t3tools/provider-acp/server/clientPolicy";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import type * as EffectAcpSchema from "effect-acp/compat";

import {
  antigravityApprovalOptions,
  isAntigravityUserInputRequest,
} from "../provider/acp/AntigravityProtocol.ts";
import {
  extractAntigravityMcpTarget,
  loadKnownMcpServers,
  mcpRuleMatches,
  parseAntigravityMcpRule,
  resolveAntigravityUserHomeForProfile,
  withAntigravityProfileSettingsLock,
  type AntigravityMcpRule,
  type AntigravityMcpTarget,
} from "./antigravityMcp.ts";

const MCP_IDENTIFIER = /^[A-Za-z0-9_.-]+$/;
const PLAIN_COMMAND_TOKEN = /^[A-Za-z0-9._-]+$/;
const PLAIN_SUBCOMMAND_TOKEN = /^[A-Za-z0-9_-]+$/;
const PLAIN_SCRIPT_TOKEN = /^[A-Za-z0-9._:@/-]+$/;

const COMMAND_TRUNCATION_MARKERS = ["\n\n[Command truncated]", "[Earlier output truncated]\n\n"];
const ANTIGRAVITY_EXTRA_PATH_KEYS = ["TargetFile", "AbsolutePath", "absolute_path"] as const;
const ANTIGRAVITY_READ_PATH_KEYS = [
  "path",
  "filePath",
  "file_path",
  "TargetFile",
  "AbsolutePath",
  "absolute_path",
] as const;

const MAX_PERSISTED_COMMAND_LENGTH = 512;
const MAX_LABEL_TARGET_LENGTH = 60;
const MAX_TRACKED_CALLS = 256;
const MAX_TRACKED_SESSIONS = 128;
const MAX_GRANTS_PER_SESSION = 256;
const MAX_FILE_LOCKS = 64;

const encodePrettyJsonObject = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown), { space: 2 }),
);

const fileLocks = new Map<string, Semaphore.Semaphore>();

const semaphoreForFile = (filePath: string): Semaphore.Semaphore => {
  const resolved = NodePath.resolve(filePath);
  const existing = fileLocks.get(resolved);
  if (existing !== undefined) return existing;
  const created = Semaphore.makeUnsafe(1);
  fileLocks.set(resolved, created);
  while (fileLocks.size > MAX_FILE_LOCKS) {
    fileLocks.delete(fileLocks.keys().next().value!);
  }
  return created;
};

const escapeRegex = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Recognizes a regex that matches only a single literal string (`^<escaped>$`), with no wildcard,
 * character class, alternation, or escape class (`\d`, `\s`, etc.).
 */
const exactRegexLiteral = (pattern: string): string | undefined => {
  if (!pattern.startsWith("^") || !pattern.endsWith("$") || pattern.length < 2) return undefined;
  const body = pattern.slice(1, -1);
  let literal = "";
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]!;
    if (ch === "\\") {
      const next = body[i + 1];
      if (next === undefined || !/[.*+?^${}()|[\]\\/-]/.test(next)) return undefined;
      literal += next;
      i += 1;
      continue;
    }
    if (/[.*+?^${}()|[\]]/.test(ch)) return undefined;
    literal += ch;
  }
  return literal;
};

export type AntigravityCommandRule =
  | { readonly kind: "any" }
  | { readonly kind: "prefix"; readonly prefix: string }
  | { readonly kind: "exact"; readonly command: string }
  | { readonly kind: "glob"; readonly pattern: string }
  | {
      readonly kind: "regex";
      readonly pattern: string;
      readonly fullRegex: RegExp;
      readonly partialRegex: RegExp;
    };

export type AntigravityFileAction = "read_file" | "write_file" | "edit_file";

export interface AntigravityFileRule {
  readonly action: AntigravityFileAction;
  readonly pattern: string;
}

export type AntigravityPermissionRule =
  | { readonly category: "mcp"; readonly rule: AntigravityMcpRule }
  | { readonly category: "command"; readonly rule: AntigravityCommandRule }
  | { readonly category: "file"; readonly rule: AntigravityFileRule };

export interface AntigravityPermissionRules {
  readonly allow: ReadonlyArray<AntigravityPermissionRule>;
  readonly ask: ReadonlyArray<AntigravityPermissionRule>;
  readonly deny: ReadonlyArray<AntigravityPermissionRule>;
}

export function parseAntigravityCommandRule(raw: string): AntigravityCommandRule | undefined {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("command(") || !trimmed.endsWith(")")) return undefined;
  const spec = trimmed.slice("command(".length, -1).trim();
  if (spec.length === 0 || spec.includes("\r") || spec.includes("\n")) return undefined;
  if (spec === "*") return { kind: "any" };
  if (spec.startsWith("regex:")) {
    const pattern = spec.slice("regex:".length);
    if (pattern.length === 0) return undefined;
    const exact = exactRegexLiteral(pattern);
    if (exact !== undefined) return { kind: "exact", command: exact };
    try {
      return {
        kind: "regex",
        pattern,
        fullRegex: new RegExp(`^(?:${pattern})$`, "su"),
        partialRegex: new RegExp(pattern, "su"),
      };
    } catch {
      return undefined;
    }
  }
  if (spec.includes("*")) {
    return { kind: "glob", pattern: spec };
  }
  return { kind: "prefix", prefix: spec };
}

const FILE_RULE_ACTIONS: ReadonlyArray<AntigravityFileAction> = [
  "read_file",
  "write_file",
  "edit_file",
];

export function parseAntigravityFileRule(raw: string): AntigravityFileRule | undefined {
  const trimmed = raw.trim();
  for (const action of FILE_RULE_ACTIONS) {
    const prefix = `${action}(`;
    if (!trimmed.startsWith(prefix) || !trimmed.endsWith(")")) continue;
    const pattern = trimmed.slice(prefix.length, -1).trim();
    if (
      pattern.length === 0 ||
      pattern.includes("\r") ||
      pattern.includes("\n") ||
      pattern.includes("\0")
    ) {
      return undefined;
    }
    return { action, pattern: pattern.replaceAll("\\", "/") };
  }
  return undefined;
}

function parseAntigravityPermissionRule(raw: string): AntigravityPermissionRule | undefined {
  const mcp = parseAntigravityMcpRule(raw);
  if (mcp !== undefined) return { category: "mcp", rule: mcp };
  const command = parseAntigravityCommandRule(raw);
  if (command !== undefined) return { category: "command", rule: command };
  const file = parseAntigravityFileRule(raw);
  if (file !== undefined) return { category: "file", rule: file };
  return undefined;
}

const parseJsonObject = (text: string): Record<string, unknown> | undefined => {
  try {
    return unknownRecord(JSON.parse(text));
  } catch {
    return undefined;
  }
};

const readJsonObjectSync = (filePath: string): Record<string, unknown> | undefined => {
  try {
    return parseJsonObject(NodeFS.readFileSync(filePath, "utf8"));
  } catch {
    return undefined;
  }
};

const appendRuleList = (target: Array<AntigravityPermissionRule>, source: unknown): void => {
  if (!Array.isArray(source)) return;
  for (const entry of source) {
    if (typeof entry !== "string") continue;
    const parsed = parseAntigravityPermissionRule(entry);
    if (parsed !== undefined) target.push(parsed);
  }
};

const collectRulesFromBlock = (
  block: Record<string, unknown> | undefined,
  allow: Array<AntigravityPermissionRule>,
  ask: Array<AntigravityPermissionRule>,
  deny: Array<AntigravityPermissionRule>,
): void => {
  if (block === undefined) return;
  appendRuleList(allow, block.allow);
  appendRuleList(ask, block.ask);
  appendRuleList(deny, block.deny);
};

export function loadAntigravityPermissionRules(input: {
  readonly profileDirectory?: string;
  readonly userHome?: string;
}): AntigravityPermissionRules {
  const allow: Array<AntigravityPermissionRule> = [];
  const ask: Array<AntigravityPermissionRule> = [];
  const deny: Array<AntigravityPermissionRule> = [];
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
  if (input.profileDirectory !== undefined) {
    readSettingsFile(NodePath.join(input.profileDirectory, "antigravity-acp", "settings.json"));
    readUserConfigFile(NodePath.join(input.profileDirectory, "config", "config.json"));
  }
  return { allow, ask, deny };
}

const matchesGlobCommand = (pattern: string, command: string): boolean => {
  let normalized = pattern;
  if (normalized.endsWith(":*")) normalized = `${normalized.slice(0, -2)} *`;
  if (normalized === "*") return true;
  const parts = normalized.split("*");
  if (parts.length === 1) return normalized === command;
  if (parts.length === 2 && normalized.endsWith(" *") && command === normalized.slice(0, -2)) {
    return true;
  }
  return new RegExp(`^${parts.map(escapeRegex).join(".*")}$`, "su").test(command);
};

const matchesPrefixCommand = (prefix: string, command: string): boolean =>
  command === prefix || command.startsWith(`${prefix} `) || command.startsWith(`${prefix}\t`);

const commandRuleMatchesPiece = (
  rule: AntigravityCommandRule,
  piece: string,
  mode: "allow" | "restrict",
): boolean => {
  switch (rule.kind) {
    case "any":
      return true;
    case "exact":
      return piece === rule.command;
    case "prefix":
      return matchesPrefixCommand(rule.prefix, piece);
    case "glob":
      return matchesGlobCommand(rule.pattern, piece);
    case "regex":
      return mode === "allow" ? rule.fullRegex.test(piece) : rule.partialRegex.test(piece);
  }
};

const looseCommandPieces = (command: string): ReadonlyArray<string> => {
  const pieces = (text: string) =>
    splitCommand(text, true)?.map((part) => unwrapCommand(part, false).text) ?? [text];
  return [
    ...new Set([command, ...pieces(command), ...pieces(command.replaceAll("\r\n", "\n"))]),
  ].filter((part) => part.length > 0);
};

const commandRestrictMatches = (
  rules: ReadonlyArray<AntigravityCommandRule>,
  command: string,
): boolean => {
  if (rules.length === 0) return false;
  const pieces = looseCommandPieces(command);
  return rules.some((rule) =>
    pieces.some((piece) => commandRuleMatchesPiece(rule, piece, "restrict")),
  );
};

const commandAllowMatches = (
  rules: ReadonlyArray<AntigravityCommandRule>,
  command: string,
): boolean => {
  if (rules.length === 0) return false;
  // Exact literal rules match only that exact command string (safe even for compound/exact commands).
  if (rules.some((rule) => rule.kind === "exact" && rule.command === command)) return true;
  if (command.includes("\r")) return false;
  const parts = splitCommand(command, false);
  if (parts === undefined || parts.length === 0) return false;
  for (const part of parts) {
    const unwrapped = unwrapCommand(part, true);
    if (unwrapped.blocked || redirects(unwrapped.text)) return false;
    const exactOnly = needsExactRule(unwrapped.text);
    const matched = rules.some((rule) =>
      exactOnly
        ? rule.kind === "exact" && rule.command === unwrapped.text
        : commandRuleMatchesPiece(rule, unwrapped.text, "allow"),
    );
    if (!matched) return false;
  }
  return true;
};

const checkablePath = (value: unknown): string | undefined => {
  if (typeof value !== "string" || value.trim().length === 0 || value.includes("\0")) {
    return undefined;
  }
  if (NodePath.isAbsolute(value)) return value;
  if (value.startsWith("~") || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(value)) return undefined;
  if (NodePath.sep === "/" && value.includes("\\")) return undefined;
  return value;
};

const resolvePermissionPath = (rawPath: string, cwd: string | null): string | undefined => {
  if (rawPath.trim().length === 0) return undefined;
  if (NodePath.isAbsolute(rawPath)) return rawPath;
  if (cwd === null || cwd.trim().length === 0) return undefined;
  return NodePath.join(cwd, rawPath);
};

const canonicalPath = (inputPath: string): string | undefined => {
  let candidate = inputPath;
  const missingSuffix: Array<string> = [];
  while (true) {
    try {
      return NodePath.resolve(NodeFS.realpathSync.native(candidate), ...missingSuffix);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
        return undefined;
      }
    }
    try {
      NodeFS.lstatSync(candidate);
      return undefined;
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
        return undefined;
      }
    }
    const parent = NodePath.dirname(candidate);
    if (parent === candidate) return undefined;
    missingSuffix.unshift(NodePath.basename(candidate));
    candidate = parent;
  }
};

const toPosixPath = (filePath: string): string => filePath.replaceAll("\\", "/");

const globToRegExp = (pattern: string): RegExp => {
  let source = "^";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          source += "(?:.*/)?";
          i += 2;
        } else {
          source += ".*";
          i += 1;
        }
      } else {
        source += "[^/]*";
      }
    } else {
      source += escapeRegex(ch);
    }
  }
  source += "$";
  return new RegExp(source, "u");
};

const isExistingDirectory = (filePath: string): boolean => {
  try {
    return NodeFS.statSync(filePath).isDirectory();
  } catch {
    return false;
  }
};

const fileActionCoversKind = (
  action: AntigravityFileAction,
  kind: "read" | "edit" | "delete" | "move",
  mode: "allow" | "restrict",
): boolean => {
  if (kind === "read") return action === "read_file";
  if (kind === "edit") return action === "edit_file" || action === "write_file";
  // delete / move: allow requires write_file; deny/ask on edit_file also protects the path.
  return mode === "allow"
    ? action === "write_file"
    : action === "write_file" || action === "edit_file";
};

const fileRuleMatchesPath = (
  rule: AntigravityFileRule,
  targetCanonical: string,
  cwd: string | null,
  mode: "allow" | "restrict",
): boolean => {
  const pattern = rule.pattern;
  if (pattern === "*" || pattern === "**") return true;
  const targetNorm = toPosixPath(targetCanonical);
  const canonicalCwd =
    typeof cwd === "string" && cwd.trim().length > 0
      ? canonicalPath(NodePath.resolve(cwd))
      : undefined;
  const relativeToCwd = (() => {
    if (canonicalCwd === undefined) return undefined;
    const rel = NodePath.relative(canonicalCwd, targetCanonical);
    if (
      rel === "" ||
      rel === ".." ||
      rel.startsWith(`..${NodePath.sep}`) ||
      NodePath.isAbsolute(rel)
    ) {
      return undefined;
    }
    return toPosixPath(rel);
  })();

  if (pattern.includes("*")) {
    const regex = globToRegExp(pattern);
    if (pattern.startsWith("/")) return regex.test(targetNorm);
    if (pattern.startsWith("**/")) {
      return regex.test(targetNorm) || (relativeToCwd !== undefined && regex.test(relativeToCwd));
    }
    return relativeToCwd !== undefined && regex.test(relativeToCwd);
  }

  const isDirPrefix = pattern.endsWith("/");
  const trimmedPattern = isDirPrefix && pattern.length > 1 ? pattern.slice(0, -1) : pattern;
  const resolved = resolvePermissionPath(trimmedPattern, canonicalCwd ?? cwd);
  if (resolved === undefined) return false;
  const ruleCanonical = canonicalPath(resolved);
  if (ruleCanonical === undefined) return false;
  const ruleNorm = toPosixPath(ruleCanonical);
  if (targetNorm === ruleNorm) return true;
  const withinDir =
    ruleNorm === "/" ? targetNorm.startsWith("/") : targetNorm.startsWith(`${ruleNorm}/`);
  if (!withinDir) return false;
  if (isDirPrefix || mode === "restrict") return true;
  return isExistingDirectory(ruleCanonical);
};

export type AntigravityPermissionTarget =
  | { readonly category: "mcp"; readonly target: AntigravityMcpTarget }
  | { readonly category: "command"; readonly command: string }
  | {
      readonly category: "file";
      readonly kind: "read" | "edit" | "delete" | "move";
      readonly defaultAction: AntigravityFileAction;
      readonly paths: ReadonlyArray<string>;
    };

const extractRawCommand = (
  request: EffectAcpSchema.RequestPermissionRequest,
): string | undefined => {
  const rawInput = unknownRecord(request.toolCall.rawInput);
  if (rawInput === undefined) return undefined;
  const raw =
    typeof rawInput.CommandLine === "string"
      ? rawInput.CommandLine
      : typeof rawInput.command_line === "string"
        ? rawInput.command_line
        : typeof rawInput.commandLine === "string"
          ? rawInput.commandLine
          : typeof rawInput.command === "string"
            ? rawInput.command
            : undefined;
  if (raw === undefined) return undefined;
  if (COMMAND_TRUNCATION_MARKERS.some((marker) => raw.includes(marker))) return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

const extractFileTarget = (
  request: EffectAcpSchema.RequestPermissionRequest,
  cwd: string | null,
): Extract<AntigravityPermissionTarget, { readonly category: "file" }> | undefined => {
  const kind = request.toolCall.kind;
  if (kind !== "read" && kind !== "edit" && kind !== "delete" && kind !== "move") {
    return undefined;
  }
  const rawPaths = new Set<string>();
  const rawInput = unknownRecord(request.toolCall.rawInput);
  if (kind === "read") {
    const locations = request.toolCall.locations;
    if (Array.isArray(locations)) {
      for (const location of locations) {
        const checked = checkablePath(unknownRecord(location)?.path);
        if (checked === undefined) return undefined;
        rawPaths.add(checked);
      }
    } else if (locations !== undefined && locations !== null) {
      return undefined;
    }
    if (rawInput !== undefined) {
      for (const key of ANTIGRAVITY_READ_PATH_KEYS) {
        const value = rawInput[key];
        if (value === undefined || value === null) continue;
        const checked = checkablePath(value);
        if (checked === undefined) return undefined;
        rawPaths.add(checked);
      }
    }
  } else {
    const changed = acpChangedPathsOfToolCall(request.toolCall);
    if (changed === "unknown") return undefined;
    for (const entry of changed) rawPaths.add(entry);
    if (rawInput !== undefined) {
      for (const key of ANTIGRAVITY_EXTRA_PATH_KEYS) {
        const value = rawInput[key];
        if (value === undefined || value === null) continue;
        const checked = checkablePath(value);
        if (checked === undefined) return undefined;
        rawPaths.add(checked);
      }
    }
  }
  if (rawPaths.size === 0) return undefined;
  const canonicalPaths = new Set<string>();
  const resolvedCwd =
    typeof cwd === "string" && cwd.trim().length > 0 ? NodePath.resolve(cwd) : null;
  for (const rawPath of rawPaths) {
    const resolved = resolvePermissionPath(rawPath, resolvedCwd);
    if (resolved === undefined) return undefined;
    const canonical = canonicalPath(resolved);
    if (canonical === undefined) return undefined;
    canonicalPaths.add(canonical);
  }
  const titleLower = request.toolCall.title?.toLowerCase() ?? "";
  const defaultAction: AntigravityFileAction =
    kind === "read"
      ? "read_file"
      : kind === "delete" || kind === "move" || titleLower.includes("write")
        ? "write_file"
        : "edit_file";
  return {
    category: "file",
    kind,
    defaultAction,
    paths: [...canonicalPaths],
  };
};

export function extractAntigravityPermissionTarget(
  request: EffectAcpSchema.RequestPermissionRequest,
  context: {
    readonly profileDirectory?: string;
    readonly userHome?: string;
    readonly cwd: string | null;
  },
): AntigravityPermissionTarget | undefined {
  if (isAntigravityUserInputRequest(request)) return undefined;
  const mcp = extractAntigravityMcpTarget(request, () =>
    loadKnownMcpServers(context.profileDirectory, context.cwd, context.userHome),
  );
  if (mcp !== undefined) {
    if (mcp.kind === "direct") {
      if (!mcp.rest.includes("_") || mcp.rest.startsWith("_") || mcp.rest.endsWith("_")) {
        return undefined;
      }
      const segments = mcp.rest.split("_");
      if (
        segments.length === 2 &&
        MCP_IDENTIFIER.test(segments[0]!) &&
        MCP_IDENTIFIER.test(segments[1]!)
      ) {
        return {
          category: "mcp",
          target: { kind: "exact", server: segments[0]!, tool: segments[1]! },
        };
      }
    }
    return { category: "mcp", target: mcp };
  }

  const command = extractRawCommand(request);
  if (
    command !== undefined &&
    (request.toolCall.kind == null || request.toolCall.kind === "execute")
  ) {
    return { category: "command", command };
  }

  return extractFileTarget(request, context.cwd);
}

/** In-memory grant active for a single ACP session. */
export type AntigravitySessionGrant =
  | { readonly category: "mcp"; readonly rule: AntigravityMcpRule }
  | { readonly category: "mcp_direct"; readonly rest: string }
  | { readonly category: "command"; readonly rule: AntigravityCommandRule }
  | { readonly category: "file"; readonly rule: AntigravityFileRule };

const sessionGrantKey = (grant: AntigravitySessionGrant): string => {
  switch (grant.category) {
    case "mcp":
      return grant.rule.kind === "any"
        ? "mcp:*"
        : grant.rule.kind === "server"
          ? `mcp:${grant.rule.server}/*`
          : `mcp:${grant.rule.server}/${grant.rule.tool}`;
    case "mcp_direct":
      return `mcp_direct:${grant.rest}`;
    case "command":
      return grant.rule.kind === "any"
        ? "cmd:*"
        : grant.rule.kind === "exact"
          ? `cmd:exact:${grant.rule.command}`
          : grant.rule.kind === "prefix"
            ? `cmd:prefix:${grant.rule.prefix}`
            : grant.rule.kind === "glob"
              ? `cmd:glob:${grant.rule.pattern}`
              : `cmd:regex:${grant.rule.pattern}`;
    case "file":
      return `file:${grant.rule.action}:${grant.rule.pattern}`;
  }
};

const SAFE_SINGLE_WORD_BINARIES = new Set([
  "ls",
  "ll",
  "la",
  "pwd",
  "cat",
  "head",
  "tail",
  "wc",
  "sort",
  "uniq",
  "cut",
  "tr",
  "diff",
  "cmp",
  "comm",
  "file",
  "stat",
  "readlink",
  "realpath",
  "basename",
  "dirname",
  "du",
  "df",
  "which",
  "whereis",
  "type",
  "uname",
  "whoami",
  "id",
  "hostname",
  "date",
  "uptime",
  "ps",
  "lsof",
  "printenv",
  "rg",
  "ripgrep",
  "ag",
  "ack",
  "grep",
  "egrep",
  "fgrep",
  "fd",
  "fdfind",
  "tree",
  "jq",
  "yq",
  "bat",
  "eza",
  "exa",
  "lsd",
  "shasum",
  "sha256sum",
  "md5",
  "md5sum",
  "cksum",
  "strings",
  "nm",
  "otool",
  "ldd",
  "echo",
  "printf",
  "true",
  "false",
  "test",
  "vitest",
  "jest",
  "pytest",
  "tsc",
  "eslint",
  "prettier",
  "oxlint",
  "oxfmt",
  "biome",
  "mypy",
  "pyright",
  "flake8",
  "black",
  "isort",
  "rustfmt",
  "golangci-lint",
]);

const SAFE_TWO_WORD_SUBCOMMANDS: Readonly<Record<string, ReadonlySet<string>>> = {
  git: new Set([
    "status",
    "diff",
    "log",
    "show",
    "branch",
    "fetch",
    "pull",
    "add",
    "commit",
    "checkout",
    "switch",
    "rev-parse",
    "ls-files",
    "grep",
    "blame",
    "stash",
    "worktree",
    "describe",
    "merge-base",
    "remote",
    "tag",
    "check-ignore",
    "shortlog",
    "ls-tree",
    "cat-file",
    "rev-list",
  ]),
  npm: new Set([
    "test",
    "build",
    "lint",
    "check",
    "typecheck",
    "install",
    "ci",
    "list",
    "ls",
    "outdated",
    "why",
    "info",
    "view",
    "pack",
    "audit",
    "version",
  ]),
  pnpm: new Set([
    "test",
    "build",
    "lint",
    "fmt",
    "format",
    "check",
    "typecheck",
    "install",
    "add",
    "list",
    "ls",
    "outdated",
    "why",
    "info",
    "view",
    "pack",
    "audit",
    "vitest",
    "tsc",
    "eslint",
    "prettier",
    "oxlint",
  ]),
  yarn: new Set([
    "test",
    "build",
    "lint",
    "format",
    "check",
    "typecheck",
    "install",
    "add",
    "list",
    "info",
    "why",
    "outdated",
    "audit",
  ]),
  bun: new Set(["test", "build", "install", "add", "pm"]),
  vp: new Set([
    "test",
    "build",
    "lint",
    "fmt",
    "format",
    "check",
    "typecheck",
    "install",
    "add",
    "info",
  ]),
  cargo: new Set([
    "build",
    "check",
    "test",
    "clippy",
    "fmt",
    "doc",
    "bench",
    "tree",
    "metadata",
    "verify-project",
    "version",
  ]),
  go: new Set(["test", "build", "vet", "fmt", "doc", "list", "mod", "version", "env"]),
  uv: new Set(["sync", "lock", "tree", "version"]),
  swift: new Set(["build", "test", "package", "format"]),
  ruff: new Set(["check", "format", "rule", "linter", "version"]),
  dotnet: new Set(["build", "test", "restore", "format", "list"]),
  bazel: new Set(["build", "test", "query", "cquery", "aquery", "info", "version"]),
  blaze: new Set(["build", "test", "query", "cquery", "aquery", "info", "version"]),
  brew: new Set(["list", "info", "search", "outdated", "deps", "leaves", "doctor", "config"]),
  docker: new Set(["ps", "images", "logs", "inspect", "stats", "top", "version", "info", "build"]),
  kubectl: new Set([
    "get",
    "describe",
    "logs",
    "top",
    "explain",
    "version",
    "cluster-info",
    "api-resources",
    "api-versions",
  ]),
  npx: new Set(["tsc", "vitest", "jest", "eslint", "prettier", "oxlint", "oxfmt", "biome"]),
  pnpx: new Set(["tsc", "vitest", "jest", "eslint", "prettier", "oxlint", "oxfmt", "biome"]),
  bunx: new Set(["tsc", "vitest", "jest", "eslint", "prettier", "oxlint", "oxfmt", "biome"]),
};

const RUN_SCRIPT_BINARIES = new Set(["npm", "pnpm", "yarn", "bun", "vp"]);
const GH_SAFE_RESOURCES = new Set([
  "pr",
  "issue",
  "run",
  "workflow",
  "repo",
  "release",
  "gist",
  "search",
  "status",
  "auth",
]);
const GH_SAFE_VERBS = new Set(["list", "view", "status", "diff", "checks", "ls", "watch"]);
const DOCKER_COMPOSE_SUBCOMMANDS = new Set(["ps", "logs", "config", "images", "top", "ls"]);

/**
 * Derives a safe token-prefix for well-known commands when the input is a single simple command
 * with no chaining, redirections, env assignments, wrappers, or variables. Returns `undefined` for
 * everything else (caller falls back to exact command matching).
 */
export function deriveSafeCommandPrefix(command: string): string | undefined {
  if (command.includes("\r") || command.includes("\n")) return undefined;
  const parts = splitCommand(command, false);
  if (parts === undefined || parts.length !== 1) return undefined;
  const part = parts[0]!;
  const unwrapped = unwrapCommand(part, true);
  if (unwrapped.blocked || unwrapped.text !== part || redirects(part) || needsExactRule(part)) {
    return undefined;
  }
  const words = shellWords(part).map((word) => word.text);
  if (words.length === 0) return undefined;
  const bin = words[0]!;
  if (!PLAIN_COMMAND_TOKEN.test(bin)) return undefined;

  if (
    RUN_SCRIPT_BINARIES.has(bin) &&
    words.length >= 3 &&
    words[1] === "run" &&
    !words[2]!.startsWith("-") &&
    PLAIN_SCRIPT_TOKEN.test(words[2]!)
  ) {
    return `${bin} run ${words[2]!}`;
  }

  if (
    bin === "gh" &&
    words.length >= 3 &&
    GH_SAFE_RESOURCES.has(words[1]!) &&
    GH_SAFE_VERBS.has(words[2]!)
  ) {
    return `gh ${words[1]!} ${words[2]!}`;
  }

  if (
    bin === "docker" &&
    words.length >= 3 &&
    words[1] === "compose" &&
    DOCKER_COMPOSE_SUBCOMMANDS.has(words[2]!)
  ) {
    return `docker compose ${words[2]!}`;
  }

  if ((bin === "make" || bin === "just") && words.length >= 2) {
    const target = words[1]!;
    if (!target.startsWith("-") && PLAIN_SUBCOMMAND_TOKEN.test(target)) {
      return `${bin} ${target}`;
    }
    return undefined;
  }

  const allowedSubcommands = SAFE_TWO_WORD_SUBCOMMANDS[bin];
  if (
    allowedSubcommands !== undefined &&
    words.length >= 2 &&
    !words[1]!.startsWith("-") &&
    PLAIN_SUBCOMMAND_TOKEN.test(words[1]!) &&
    allowedSubcommands.has(words[1]!)
  ) {
    return `${bin} ${words[1]!}`;
  }

  if (SAFE_SINGLE_WORD_BINARIES.has(bin)) {
    return bin;
  }

  return undefined;
}

const truncateLabelTarget = (text: string): string => {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= MAX_LABEL_TARGET_LENGTH) return collapsed;
  return `${collapsed.slice(0, MAX_LABEL_TARGET_LENGTH - 1).trimEnd()}…`;
};

const formatFileLabelPath = (
  canonical: string,
  cwd: string | null,
  userHome: string | undefined,
): string => {
  const canonicalCwd =
    typeof cwd === "string" && cwd.trim().length > 0
      ? canonicalPath(NodePath.resolve(cwd))
      : undefined;
  if (canonicalCwd !== undefined) {
    const rel = NodePath.relative(canonicalCwd, canonical);
    if (
      rel !== "" &&
      rel !== ".." &&
      !rel.startsWith(`..${NodePath.sep}`) &&
      !NodePath.isAbsolute(rel)
    ) {
      return truncateLabelTarget(toPosixPath(rel));
    }
  }
  const canonicalHome =
    userHome === undefined ? undefined : canonicalPath(NodePath.resolve(userHome));
  if (canonicalHome !== undefined) {
    const rel = NodePath.relative(canonicalHome, canonical);
    if (
      rel !== "" &&
      rel !== ".." &&
      !rel.startsWith(`..${NodePath.sep}`) &&
      !NodePath.isAbsolute(rel)
    ) {
      return truncateLabelTarget(`~/${toPosixPath(rel)}`);
    }
  }
  return truncateLabelTarget(toPosixPath(canonical));
};

export interface DerivedAntigravityApprovalGrant {
  readonly grant: AntigravitySessionGrant;
  readonly sessionLabel: string;
  readonly persistRule?: string;
  readonly alwaysLabel?: string;
}

export function deriveAntigravityApprovalGrant(
  target: AntigravityPermissionTarget,
  context: {
    readonly cwd: string | null;
    readonly userHome?: string;
    readonly canPersist: boolean;
  },
): DerivedAntigravityApprovalGrant | undefined {
  switch (target.category) {
    case "mcp": {
      if (target.target.kind === "exact") {
        const { server, tool } = target.target;
        const display = truncateLabelTarget(`${server}/${tool}`);
        const persistRule = `mcp(${server}/${tool})`;
        return {
          grant: { category: "mcp", rule: { kind: "tool", server, tool } },
          sessionLabel: `Allow ${display} for this session`,
          ...(context.canPersist ? { persistRule, alwaysLabel: `Always allow ${display}` } : {}),
        };
      }
      const display = truncateLabelTarget(`mcp_${target.target.rest}`);
      return {
        grant: { category: "mcp_direct", rest: target.target.rest },
        sessionLabel: `Allow ${display} for this session`,
      };
    }

    case "command": {
      const prefix = deriveSafeCommandPrefix(target.command);
      if (prefix !== undefined) {
        const display = truncateLabelTarget(prefix);
        const persistRule = `command(${prefix})`;
        return {
          grant: { category: "command", rule: { kind: "prefix", prefix } },
          sessionLabel: `Allow "${display}" for this session`,
          ...(context.canPersist ? { persistRule, alwaysLabel: `Always allow "${display}"` } : {}),
        };
      }
      const multiline = target.command.includes("\r") || target.command.includes("\n");
      const canPersistExact =
        context.canPersist && !multiline && target.command.length <= MAX_PERSISTED_COMMAND_LENGTH;
      const display = multiline ? undefined : truncateLabelTarget(target.command);
      return {
        grant: { category: "command", rule: { kind: "exact", command: target.command } },
        sessionLabel:
          display === undefined
            ? "Allow this command for this session"
            : `Allow "${display}" for this session`,
        ...(canPersistExact
          ? {
              persistRule: `command(regex:^${escapeRegex(target.command)}$)`,
              alwaysLabel: `Always allow "${display!}"`,
            }
          : {}),
      };
    }

    case "file": {
      if (target.paths.length !== 1) return undefined;
      const canonical = target.paths[0]!;
      const normalized = toPosixPath(canonical);
      const display = formatFileLabelPath(canonical, context.cwd, context.userHome);
      const verb =
        target.kind === "read" ? "reading" : target.kind === "edit" ? "editing" : "modifying";
      const persistRule = `${target.defaultAction}(${normalized})`;
      return {
        grant: {
          category: "file",
          rule: { action: target.defaultAction, pattern: normalized },
        },
        sessionLabel: `Allow ${verb} ${display} for this session`,
        ...(context.canPersist
          ? { persistRule, alwaysLabel: `Always allow ${verb} ${display}` }
          : {}),
      };
    }
  }
}

const targetMatchesRules = (
  rules: ReadonlyArray<AntigravityPermissionRule>,
  target: AntigravityPermissionTarget,
  cwd: string | null,
  mode: "allow" | "restrict",
): boolean => {
  if (rules.length === 0) return false;
  switch (target.category) {
    case "mcp":
      return rules.some(
        (entry) => entry.category === "mcp" && mcpRuleMatches(entry.rule, target.target),
      );
    case "command": {
      const commandRules = rules.flatMap((entry) =>
        entry.category === "command" ? [entry.rule] : [],
      );
      return mode === "allow"
        ? commandAllowMatches(commandRules, target.command)
        : commandRestrictMatches(commandRules, target.command);
    }
    case "file": {
      const fileRules = rules.flatMap((entry) =>
        entry.category === "file" && fileActionCoversKind(entry.rule.action, target.kind, mode)
          ? [entry.rule]
          : [],
      );
      if (fileRules.length === 0) return false;
      return mode === "allow"
        ? target.paths.every((filePath) =>
            fileRules.some((rule) => fileRuleMatchesPath(rule, filePath, cwd, "allow")),
          )
        : target.paths.some((filePath) =>
            fileRules.some((rule) => fileRuleMatchesPath(rule, filePath, cwd, "restrict")),
          );
    }
  }
};

const targetMatchesSessionGrants = (
  grants: ReadonlyMap<string, AntigravitySessionGrant> | undefined,
  target: AntigravityPermissionTarget,
  cwd: string | null,
): boolean => {
  if (grants === undefined || grants.size === 0) return false;
  switch (target.category) {
    case "mcp":
      for (const grant of grants.values()) {
        if (grant.category === "mcp" && mcpRuleMatches(grant.rule, target.target)) return true;
        if (
          grant.category === "mcp_direct" &&
          target.target.kind === "direct" &&
          grant.rest === target.target.rest
        ) {
          return true;
        }
      }
      return false;
    case "command": {
      const commandRules: Array<AntigravityCommandRule> = [];
      for (const grant of grants.values()) {
        if (grant.category === "command") commandRules.push(grant.rule);
      }
      return commandAllowMatches(commandRules, target.command);
    }
    case "file": {
      const fileRules: Array<AntigravityFileRule> = [];
      for (const grant of grants.values()) {
        if (
          grant.category === "file" &&
          fileActionCoversKind(grant.rule.action, target.kind, "allow")
        ) {
          fileRules.push(grant.rule);
        }
      }
      if (fileRules.length === 0) return false;
      return target.paths.every((filePath) =>
        fileRules.some((rule) => fileRuleMatchesPath(rule, filePath, cwd, "allow")),
      );
    }
  }
};

const sandboxForbids = (
  policy: AcpRuntimePolicy,
  request: EffectAcpSchema.RequestPermissionRequest,
): boolean =>
  policy.sandboxPolicy !== undefined &&
  acpPermissionDisposition(
    { ...policy, runtimeMode: "full-access", approvalPolicy: "never" },
    request,
  ) === "deny";

const approvalPolicyAllowsRules = (policy: AcpRuntimePolicy): boolean =>
  policy.approvalPolicy === undefined || policy.approvalPolicy === "never";

const resolveSettingsWriteTarget = (
  profileDirectory: string | undefined,
  userHomeOverride?: string,
): { readonly filePath: string; readonly profileLockKey?: string } | undefined => {
  const resolvedProfile =
    profileDirectory === undefined ? undefined : NodePath.resolve(profileDirectory);
  const userHome =
    userHomeOverride ??
    (resolvedProfile === undefined
      ? undefined
      : resolveAntigravityUserHomeForProfile(resolvedProfile));
  if (userHome !== undefined) {
    return {
      filePath: NodePath.join(userHome, ".gemini", "antigravity-cli", "settings.json"),
    };
  }
  if (resolvedProfile !== undefined) {
    return {
      filePath: NodePath.join(resolvedProfile, "antigravity-acp", "settings.json"),
      profileLockKey: resolvedProfile,
    };
  }
  return undefined;
};

/**
 * Appends `rule` to `permissions.allow` in `~/.gemini/antigravity-cli/settings.json` (or
 * `<profile>/antigravity-acp/settings.json` when no user home is known), preserving all existing
 * settings keys and deduplicating entries. Serialized per file and written atomically.
 */
export const persistAntigravityAllowRule = Effect.fn(
  "antigravityApprovals.persistAntigravityAllowRule",
)(function* (input: {
  readonly rule: string;
  readonly profileDirectory?: string;
  readonly userHome?: string;
}): Effect.fn.Return<string | undefined, never, FileSystem.FileSystem | Path.Path> {
  const target = resolveSettingsWriteTarget(input.profileDirectory, input.userHome);
  if (target === undefined) return undefined;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const writeEffect = Effect.gen(function* () {
    const exists = yield* fs.exists(target.filePath);
    let root: Record<string, unknown> = {};
    if (exists) {
      const raw = yield* fs.readFileString(target.filePath);
      const parsed = parseJsonObject(raw);
      if (parsed === undefined) {
        yield* Effect.logWarning(
          "Skipped saving Antigravity approval rule because settings.json is not a JSON object.",
          { filePath: target.filePath },
        );
        return undefined;
      }
      root = parsed;
    }
    const existingPermissions = unknownRecord(root.permissions) ?? {};
    const existingAllow = Array.isArray(existingPermissions.allow)
      ? [...existingPermissions.allow]
      : [];
    if (existingAllow.includes(input.rule)) return target.filePath;
    existingAllow.push(input.rule);
    const updated: Record<string, unknown> = {
      ...root,
      permissions: {
        ...existingPermissions,
        allow: existingAllow,
      },
    };
    yield* fs.makeDirectory(path.dirname(target.filePath), { recursive: true });
    const encoded = yield* encodePrettyJsonObject(updated);
    yield* writeFileStringAtomically({
      filePath: target.filePath,
      contents: `${encoded}\n`,
    });
    return target.filePath;
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning("Could not save Antigravity approval rule to settings.json.", {
        filePath: target.filePath,
        rule: input.rule,
        error,
      }).pipe(Effect.as(undefined)),
    ),
  );

  const locked = semaphoreForFile(target.filePath).withPermits(1)(writeEffect);
  return target.profileLockKey === undefined
    ? yield* locked
    : yield* withAntigravityProfileSettingsLock(target.profileLockKey)(locked);
});

const UPSTREAM_DISPOSITION = Symbol("antigravityApprovals.upstreamDisposition");

type PermissionDispositionFn = (
  policy: AcpRuntimePolicy,
  request: EffectAcpSchema.RequestPermissionRequest,
) => AcpPermissionDisposition;

interface TaggedPermissionDisposition extends PermissionDispositionFn {
  [UPSTREAM_DISPOSITION]?: PermissionDispositionFn;
}

const evaluateAntigravityPermission = (input: {
  readonly upstream: PermissionDispositionFn;
  readonly policy: AcpRuntimePolicy;
  readonly request: EffectAcpSchema.RequestPermissionRequest;
  readonly profileDirectory: string | undefined;
  readonly userHomeOverride?: string;
  readonly sessionGrants?: ReadonlyMap<string, AntigravitySessionGrant>;
}): {
  readonly disposition: AcpPermissionDisposition;
  readonly matchedAskRule: boolean;
} => {
  const base = input.upstream(input.policy, input.request);
  if (base !== "ask") return { disposition: base, matchedAskRule: false };
  if (isAntigravityUserInputRequest(input.request)) {
    return { disposition: "ask", matchedAskRule: false };
  }
  const resolvedProfile =
    input.profileDirectory === undefined ? undefined : NodePath.resolve(input.profileDirectory);
  const userHome =
    input.userHomeOverride ??
    (resolvedProfile === undefined
      ? undefined
      : resolveAntigravityUserHomeForProfile(resolvedProfile));
  const target = extractAntigravityPermissionTarget(input.request, {
    ...(resolvedProfile === undefined ? {} : { profileDirectory: resolvedProfile }),
    ...(userHome === undefined ? {} : { userHome }),
    cwd: input.policy.cwd,
  });
  if (target === undefined) return { disposition: "ask", matchedAskRule: false };

  const rules =
    resolvedProfile !== undefined || userHome !== undefined
      ? loadAntigravityPermissionRules({
          ...(resolvedProfile === undefined ? {} : { profileDirectory: resolvedProfile }),
          ...(userHome === undefined ? {} : { userHome }),
        })
      : { allow: [], ask: [], deny: [] };

  if (targetMatchesRules(rules.deny, target, input.policy.cwd, "restrict")) {
    return { disposition: "deny", matchedAskRule: false };
  }
  if (!approvalPolicyAllowsRules(input.policy) || sandboxForbids(input.policy, input.request)) {
    return { disposition: "ask", matchedAskRule: false };
  }
  // An explicit in-session grant chosen by the user applies even if a persisted `ask` rule prompted them.
  if (targetMatchesSessionGrants(input.sessionGrants, target, input.policy.cwd)) {
    return { disposition: "allow", matchedAskRule: false };
  }
  if (targetMatchesRules(rules.ask, target, input.policy.cwd, "restrict")) {
    return { disposition: "ask", matchedAskRule: true };
  }
  if (targetMatchesRules(rules.allow, target, input.policy.cwd, "allow")) {
    return { disposition: "allow", matchedAskRule: false };
  }
  return { disposition: "ask", matchedAskRule: false };
};

/**
 * Wraps upstream `antigravityPermissionDisposition` so persisted `mcp(...)`, `command(...)`,
 * `read_file(...)`, `write_file(...)`, and `edit_file(...)` rules apply (`deny > ask > allow`)
 * while preserving upstream sandbox denials, `approvalPolicy`, and `t3-code` handling.
 */
export const withAntigravityPermissions = (
  upstream: PermissionDispositionFn,
  profileDirectory: string | undefined,
  options?: { readonly userHome?: string },
): PermissionDispositionFn => {
  const wrapped: TaggedPermissionDisposition = (policy, request) =>
    evaluateAntigravityPermission({
      upstream,
      policy,
      request,
      profileDirectory,
      ...(options?.userHome === undefined ? {} : { userHomeOverride: options.userHome }),
    }).disposition;
  wrapped[UPSTREAM_DISPOSITION] = upstream;
  return wrapped;
};

interface CachedCallContext {
  readonly cwd: string | null;
  readonly policyRequest: EffectAcpSchema.RequestPermissionRequest;
  readonly allowScopedChoices: boolean;
  readonly matchedAskRule: boolean;
}

interface DerivedCallRecord {
  readonly sessionId: string;
  readonly derived: DerivedAntigravityApprovalGrant;
}

interface PendingApprovalEntry {
  readonly sessionId: string;
  readonly derived: DerivedAntigravityApprovalGrant;
  inFlight: boolean;
  answered: boolean;
}

const boundMap = <K, V>(map: Map<K, V>, max: number): void => {
  while (map.size > max) {
    map.delete(map.keys().next().value!);
  }
};

const callKey = (sessionId: string, toolCallId: string): string =>
  `${sessionId}\u0000${toolCallId}`;

const buildApprovalOptions = (
  baseOptions: ReadonlyArray<ProviderApprovalOption>,
  derived: DerivedAntigravityApprovalGrant,
): ReadonlyArray<ProviderApprovalOption> => {
  const warning = baseOptions.find((option) => option.decision === "acceptForSession")?.warning;
  const scoped: Array<ProviderApprovalOption> = [
    {
      decision: "acceptForSession",
      label: derived.sessionLabel,
      ...(warning === undefined ? {} : { warning }),
    },
  ];
  if (derived.persistRule !== undefined && derived.alwaysLabel !== undefined) {
    scoped.push({
      decision: "acceptAlways",
      label: derived.alwaysLabel,
      ...(warning === undefined ? {} : { warning }),
    });
  }
  const result: Array<ProviderApprovalOption> = [];
  let inserted = false;
  for (const option of baseOptions) {
    if (option.decision === "acceptForSession" || option.decision === "acceptAlways") continue;
    result.push(option);
    if (option.decision === "accept") {
      result.push(...scoped);
      inserted = true;
    }
  }
  if (!inserted) result.unshift(...scoped);
  return result;
};

type Adapter = ProviderAdapter.ProviderAdapterV2["Service"];
type AdapterEvent = ProviderAdapter.ProviderAdapterV2Event;

export interface AntigravityApprovalsServices {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly userHome?: string;
}

/**
 * Coordinates Antigravity's flavor (`permissionDisposition`, `approvalOptions`) with the adapter's
 * `openSession` / `respondToRuntimeRequest` lifecycle so scoped session and persisted "Always allow"
 * choices work even when `agy acp` omits `allow_always`.
 */
export function makeAntigravityApprovals(
  profileDirectory: string | undefined,
  services: AntigravityApprovalsServices,
) {
  const sessionGrants = new Map<string, Map<string, AntigravitySessionGrant>>();
  const contextByCall = new Map<string, CachedCallContext>();
  const derivedByCall = new Map<string, DerivedCallRecord>();

  const grantsForSession = (sessionId: string): Map<string, AntigravitySessionGrant> => {
    const existing = sessionGrants.get(sessionId);
    if (existing !== undefined) {
      sessionGrants.delete(sessionId);
      sessionGrants.set(sessionId, existing);
      return existing;
    }
    const created = new Map<string, AntigravitySessionGrant>();
    sessionGrants.set(sessionId, created);
    boundMap(sessionGrants, MAX_TRACKED_SESSIONS);
    return created;
  };

  const addSessionGrant = (
    sessionId: string,
    grant: AntigravitySessionGrant,
  ): { readonly key: string; readonly added: boolean } => {
    const grants = grantsForSession(sessionId);
    const key = sessionGrantKey(grant);
    if (grants.has(key)) return { key, added: false };
    grants.set(key, grant);
    boundMap(grants, MAX_GRANTS_PER_SESSION);
    return { key, added: true };
  };

  const wrapFlavor = (flavor: AcpAdapterV2Flavor): AcpAdapterV2Flavor => {
    const rawDisposition = flavor.permissionDisposition as TaggedPermissionDisposition | undefined;
    const upstreamDisposition: PermissionDispositionFn =
      rawDisposition?.[UPSTREAM_DISPOSITION] ?? rawDisposition ?? acpPermissionDisposition;
    const upstreamApprovalOptions = flavor.approvalOptions ?? antigravityApprovalOptions;

    return {
      ...flavor,
      permissionDisposition: (policy, request) => {
        const grants = sessionGrants.get(request.sessionId);
        const evaluated = evaluateAntigravityPermission({
          upstream: upstreamDisposition,
          policy,
          request,
          profileDirectory,
          ...(services.userHome === undefined ? {} : { userHomeOverride: services.userHome }),
          ...(grants === undefined ? {} : { sessionGrants: grants }),
        });
        if (evaluated.disposition === "ask" && !isAntigravityUserInputRequest(request)) {
          const key = callKey(request.sessionId, request.toolCall.toolCallId);
          contextByCall.delete(key);
          contextByCall.set(key, {
            cwd: policy.cwd,
            policyRequest: request,
            allowScopedChoices:
              approvalPolicyAllowsRules(policy) && !sandboxForbids(policy, request),
            matchedAskRule: evaluated.matchedAskRule,
          });
          boundMap(contextByCall, MAX_TRACKED_CALLS);
        }
        return evaluated.disposition;
      },
      approvalOptions: (request) => {
        const baseOptions = upstreamApprovalOptions(request);
        if (isAntigravityUserInputRequest(request)) return baseOptions;
        if (!baseOptions.some((option) => option.decision === "accept")) return baseOptions;
        const key = callKey(request.sessionId, request.toolCall.toolCallId);
        const cached = contextByCall.get(key);
        if (cached !== undefined && !cached.allowScopedChoices) {
          derivedByCall.delete(key);
          return baseOptions;
        }
        const resolvedProfile =
          profileDirectory === undefined ? undefined : NodePath.resolve(profileDirectory);
        const userHome =
          services.userHome ??
          (resolvedProfile === undefined
            ? undefined
            : resolveAntigravityUserHomeForProfile(resolvedProfile));
        const effectiveRequest = cached?.policyRequest ?? request;
        const cwd = cached?.cwd ?? null;
        const target = extractAntigravityPermissionTarget(effectiveRequest, {
          ...(resolvedProfile === undefined ? {} : { profileDirectory: resolvedProfile }),
          ...(userHome === undefined ? {} : { userHome }),
          cwd,
        });
        if (target === undefined) {
          derivedByCall.delete(key);
          return baseOptions;
        }
        const canPersist =
          resolveSettingsWriteTarget(profileDirectory, services.userHome) !== undefined &&
          cached?.matchedAskRule !== true;
        const derived = deriveAntigravityApprovalGrant(target, {
          cwd,
          ...(userHome === undefined ? {} : { userHome }),
          canPersist,
        });
        if (derived === undefined) {
          derivedByCall.delete(key);
          return baseOptions;
        }
        derivedByCall.delete(key);
        derivedByCall.set(key, { sessionId: request.sessionId, derived });
        boundMap(derivedByCall, MAX_TRACKED_CALLS);
        return buildApprovalOptions(baseOptions, derived);
      },
    };
  };

  const wrapAdapter = (adapter: Adapter): Adapter => ({
    ...adapter,
    openSession: Effect.fn("antigravityApprovals.openSession")(function* (openInput) {
      const runtime = yield* adapter.openSession(openInput);
      const ownedSessionGrants = new Map<string, Map<string, AntigravitySessionGrant>>();
      const threadToAcpSession = new Map<string, string>();
      const pendingByRequestId = new Map<string, PendingApprovalEntry>();

      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          pendingByRequestId.clear();
          for (const [acpSessionId, grants] of ownedSessionGrants) {
            if (sessionGrants.get(acpSessionId) === grants) {
              sessionGrants.delete(acpSessionId);
            }
          }
          ownedSessionGrants.clear();
        }),
      );

      const rememberThread = (thread: OrchestrationV2ProviderThread | undefined): void => {
        if (thread === undefined) return;
        const acpSessionId = thread.nativeThreadRef?.nativeId;
        if (typeof acpSessionId !== "string" || acpSessionId.length === 0) return;
        threadToAcpSession.set(String(thread.id), acpSessionId);
        if (!ownedSessionGrants.has(acpSessionId)) {
          ownedSessionGrants.set(acpSessionId, grantsForSession(acpSessionId));
        }
      };

      const lookupDerivedCall = (
        nativeId: string,
        preferredSessionId?: string,
      ): DerivedCallRecord | undefined => {
        if (preferredSessionId !== undefined) {
          const direct = derivedByCall.get(callKey(preferredSessionId, nativeId));
          if (direct !== undefined) return direct;
        }
        for (const acpSessionId of ownedSessionGrants.keys()) {
          const found = derivedByCall.get(callKey(acpSessionId, nativeId));
          if (found !== undefined) return found;
        }
        return undefined;
      };

      const bindPending = (
        requestId: string,
        nativeId: string | null | undefined,
        preferredSessionId?: string,
      ): void => {
        if (typeof nativeId !== "string" || pendingByRequestId.has(requestId)) return;
        const record = lookupDerivedCall(nativeId, preferredSessionId);
        if (record === undefined) return;
        if (!ownedSessionGrants.has(record.sessionId)) {
          ownedSessionGrants.set(record.sessionId, grantsForSession(record.sessionId));
        }
        pendingByRequestId.set(requestId, {
          sessionId: record.sessionId,
          derived: record.derived,
          inFlight: false,
          answered: false,
        });
        boundMap(pendingByRequestId, MAX_TRACKED_CALLS);
      };

      const clearPendingIfIdle = (requestId: string): void => {
        const entry = pendingByRequestId.get(requestId);
        if (entry !== undefined && !entry.inFlight) {
          pendingByRequestId.delete(requestId);
        }
      };

      const observeEvent = (event: AdapterEvent): AdapterEvent => {
        if (event.type === "provider_thread.updated") {
          rememberThread(event.providerThread);
          return event;
        }
        if (event.type === "runtime_request.updated") {
          const requestId = String(event.runtimeRequest.id);
          if (event.runtimeRequest.status === "pending") {
            bindPending(requestId, event.runtimeRequest.nativeRequestRef?.nativeId);
          } else {
            clearPendingIfIdle(requestId);
          }
          return event;
        }
        if (event.type === "turn_item.updated" && event.turnItem.type === "approval_request") {
          const requestId = String(event.turnItem.requestId);
          if (event.turnItem.status === "waiting") {
            const preferredSessionId =
              event.turnItem.providerThreadId === null
                ? undefined
                : threadToAcpSession.get(String(event.turnItem.providerThreadId));
            bindPending(requestId, event.turnItem.nativeItemRef?.nativeId, preferredSessionId);
          } else {
            clearPendingIfIdle(requestId);
          }
        }
        return event;
      };

      const {
        subscribeEvents,
        compactThread,
        resumeTurn,
        ensureThread,
        resumeThread,
        startTurn,
        steerTurn,
      } = runtime;

      return {
        ...runtime,
        get providerSession() {
          return runtime.providerSession;
        },
        events: Stream.map(runtime.events, observeEvent),
        ...(subscribeEvents === undefined
          ? {}
          : {
              subscribeEvents: Effect.map(subscribeEvents, (subscription) => ({
                ...subscription,
                events: Stream.map(subscription.events, observeEvent),
              })),
            }),
        ensureThread: (input) =>
          ensureThread(input).pipe(
            Effect.tap((thread) => Effect.sync(() => rememberThread(thread))),
          ),
        resumeThread: (input) =>
          Effect.sync(() => rememberThread(input.providerThread)).pipe(
            Effect.andThen(resumeThread(input)),
            Effect.tap((thread) => Effect.sync(() => rememberThread(thread))),
          ),
        startTurn: (input) =>
          Effect.sync(() => rememberThread(input.providerThread)).pipe(
            Effect.andThen(startTurn(input)),
          ),
        steerTurn: (input) =>
          Effect.sync(() => rememberThread(input.providerThread)).pipe(
            Effect.andThen(steerTurn(input)),
          ),
        ...(compactThread === undefined
          ? {}
          : {
              compactThread: (input) =>
                Effect.sync(() => rememberThread(input.providerThread)).pipe(
                  Effect.andThen(compactThread(input)),
                ),
            }),
        ...(resumeTurn === undefined
          ? {}
          : {
              resumeTurn: (input) =>
                Effect.sync(() => rememberThread(input.providerThread)).pipe(
                  Effect.andThen(resumeTurn(input)),
                ),
            }),
        respondToRuntimeRequest: Effect.fn("antigravityApprovals.respondToRuntimeRequest")(
          function* (response) {
            const requestId = String(response.requestId);
            const decision: ProviderApprovalDecision | undefined = response.decision;
            const entry = pendingByRequestId.get(requestId);

            if (entry === undefined) {
              if (decision === "acceptAlways") {
                return yield* new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                  driver: runtime.driver,
                  requestId: response.requestId,
                  cause: new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: runtime.driver,
                    detail: `Antigravity approval request ${requestId} does not support acceptAlways`,
                  }),
                });
              }
              return yield* runtime.respondToRuntimeRequest(response);
            }

            if (decision !== "acceptForSession" && decision !== "acceptAlways") {
              return yield* runtime
                .respondToRuntimeRequest(response)
                .pipe(Effect.tap(() => Effect.sync(() => pendingByRequestId.delete(requestId))));
            }

            if (decision === "acceptAlways" && entry.derived.persistRule === undefined) {
              return yield* new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                driver: runtime.driver,
                requestId: response.requestId,
                cause: new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: runtime.driver,
                  detail: `Antigravity approval request ${requestId} does not support acceptAlways`,
                }),
              });
            }

            // Always forward `accept` (`allow_once`) to the shared ACP adapter:
            // - `acceptAlways` is not handled by `packages/provider-acp` (it falls through to `reject_once`).
            // - `acceptForSession` is enforced in memory by this wrapper so `allow_always` never leaks across sessions.
            const forwarded = { ...response, decision: "accept" as const };
            if (entry.inFlight || entry.answered) {
              return yield* runtime.respondToRuntimeRequest(forwarded);
            }

            entry.inFlight = true;
            const recorded = addSessionGrant(entry.sessionId, entry.derived.grant);
            if (!ownedSessionGrants.has(entry.sessionId)) {
              ownedSessionGrants.set(entry.sessionId, grantsForSession(entry.sessionId));
            }

            yield* runtime.respondToRuntimeRequest(forwarded).pipe(
              Effect.tapError(() =>
                Effect.sync(() => {
                  entry.inFlight = false;
                  if (recorded.added) {
                    sessionGrants.get(entry.sessionId)?.delete(recorded.key);
                  }
                }),
              ),
            );

            entry.inFlight = false;
            entry.answered = true;
            pendingByRequestId.delete(requestId);

            if (decision === "acceptAlways" && entry.derived.persistRule !== undefined) {
              yield* persistAntigravityAllowRule({
                rule: entry.derived.persistRule,
                ...(profileDirectory === undefined ? {} : { profileDirectory }),
                ...(services.userHome === undefined ? {} : { userHome: services.userHome }),
              }).pipe(
                Effect.provideService(FileSystem.FileSystem, services.fileSystem),
                Effect.provideService(Path.Path, services.path),
              );
            }
          },
        ),
      };
    }),
  });

  return { wrapFlavor, wrapAdapter };
}
