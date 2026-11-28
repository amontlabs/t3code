/**
 * The permission rules' I/O (headroom `PermissionRules.load`): the user's Claude Code settings files.
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { addPermissions, EMPTY_RULES, type PermissionRules } from "@t3tools/lastdrop-core";

/** The command decisions' pure half, for the server (which depends on lastdrop-node only). */
export {
  actionLabel,
  checkRules,
  decideAction,
  EMPTY_CONTEXT,
  readOnlyCommands,
  recordCall,
  sortedJson,
  unwrapShellLaunch,
  type Decision,
  type JudgeAction,
  type JudgeContext,
  type JudgePolicy,
  type PermissionRules,
  type Verdict,
} from "@t3tools/lastdrop-core";

const MANAGED_SETTINGS = "/Library/Application Support/ClaudeCode/managed-settings.json";

const gitRoot = (directory: string): string | undefined => {
  let current = NodePath.resolve(directory);
  while (current !== "/") {
    if (NodeFS.existsSync(NodePath.join(current, ".git"))) return current;
    current = NodePath.dirname(current);
  }
  return undefined;
};

/** The main checkout of a linked worktree, from its `.git` file ("gitdir: <main>/.git/worktrees/<name>"). */
const mainCheckout = (directory: string): string | undefined => {
  const root = gitRoot(directory);
  if (root === undefined) return undefined;
  let text: string;
  try {
    text = NodeFS.readFileSync(NodePath.join(root, ".git"), "utf8");
  } catch {
    return undefined;
  }
  const line = text.split("\n").find((entry) => entry.startsWith("gitdir: "));
  const gitdir = line?.slice(8);
  const at = gitdir?.indexOf("/.git/worktrees/") ?? -1;
  return gitdir === undefined || at < 0 ? undefined : gitdir.slice(0, at);
};

/** The settings files whose `Bash(...)` rules apply in `cwd`, in order. */
export const permissionSettingsFiles = (input: {
  readonly cwd: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly home?: string;
  readonly managed?: string;
}): Array<string> => {
  const env = input.env ?? process.env;
  const home = input.home ?? NodeOS.homedir();
  const config =
    env.CLAUDE_CONFIG_DIR !== undefined && env.CLAUDE_CONFIG_DIR !== ""
      ? env.CLAUDE_CONFIG_DIR
      : `${home}/.claude`;
  const files = [`${config}/settings.json`, input.managed ?? MANAGED_SETTINGS];
  const roots = [input.cwd];
  const root = gitRoot(input.cwd);
  if (root !== undefined && root !== input.cwd) roots.push(root);
  // In a linked worktree, the main checkout's untracked settings.local.json applies too.
  const main = mainCheckout(input.cwd);
  if (main !== undefined && !roots.includes(main)) roots.push(main);
  for (const each of roots)
    files.push(`${each}/.claude/settings.json`, `${each}/.claude/settings.local.json`);
  return files;
};

/**
 * User settings (`$CLAUDE_CONFIG_DIR` or `~/.claude`), managed settings, and the project's
 * `.claude/settings.json` and `.claude/settings.local.json` in `cwd`, its git root and, from a
 * worktree, the main checkout. A file that is missing or doesn't parse adds nothing.
 */
export const loadPermissionRules = (
  input: Parameters<typeof permissionSettingsFiles>[0],
): PermissionRules => {
  let rules = EMPTY_RULES;
  for (const file of permissionSettingsFiles(input)) {
    try {
      const root: unknown = JSON.parse(NodeFS.readFileSync(file, "utf8"));
      if (typeof root !== "object" || root === null || Array.isArray(root)) continue;
      rules = addPermissions(rules, (root as Record<string, unknown>).permissions ?? {});
    } catch {
      continue;
    }
  }
  return rules;
};
