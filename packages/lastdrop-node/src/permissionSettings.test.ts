// Ported from headroom Tests/LastDropTests/PermissionRulesTests.swift (loading; see lastdrop-core's
// PORTING.md).
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { loadPermissionRules } from "./permissionSettings.ts";

const folders: Array<string> = [];
const temp = (prefix: string) => {
  const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  folders.push(folder);
  return folder;
};
afterEach(() => {
  for (const folder of folders.splice(0)) NodeFS.rmSync(folder, { recursive: true, force: true });
});

const write = (path: string, object: unknown) => {
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  NodeFS.writeFileSync(path, JSON.stringify(object));
};

describe("PermissionRules loading", () => {
  it("loads user and project settings", () => {
    const home = temp("lastdrop-rules-");
    const project = NodePath.join(home, "repo/sub");
    NodeFS.mkdirSync(NodePath.join(home, "repo/.git"), { recursive: true });
    write(NodePath.join(home, ".claude/settings.json"), {
      permissions: { allow: ["Bash(git status)"], deny: ["Bash(rm *)"] },
    });
    write(NodePath.join(project, ".claude/settings.json"), {
      permissions: { allow: ["Bash(npm test *)"] },
    });
    write(NodePath.join(home, "repo/.claude/settings.local.json"), {
      permissions: { ask: ["Bash(git push *)"], allow: ["Read(x)"] },
    });
    const managed = NodePath.join(home, "managed.json");
    const rules = loadPermissionRules({ cwd: project, env: {}, home, managed });
    expect(rules.allow).toEqual(["git status", "npm test *"]);
    expect(rules.deny).toEqual(["rm *"]);
    expect(rules.ask).toEqual(["git push *"]);
    // An agent's worktree also reads the main checkout's untracked local settings.
    const worktree = NodePath.join(home, "repo/.claude/worktrees/agent-x");
    NodeFS.mkdirSync(worktree, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(worktree, ".git"),
      `gitdir: ${home}/repo/.git/worktrees/agent-x\n`,
    );
    expect(loadPermissionRules({ cwd: worktree, env: {}, home, managed }).ask).toEqual([
      "git push *",
    ]);
    // CLAUDE_CONFIG_DIR replaces ~/.claude for user settings.
    const other = loadPermissionRules({
      cwd: "/nonexistent",
      env: { CLAUDE_CONFIG_DIR: NodePath.join(home, "repo/.claude") },
      home,
      managed,
    });
    expect(other.allow).toEqual([]);
    // Managed settings count (added: Swift reads the fixed path only).
    write(managed, { permissions: { deny: ["Bash(curl *)"] } });
    expect(loadPermissionRules({ cwd: "/nonexistent", env: {}, home, managed }).deny).toEqual([
      "rm *",
      "curl *",
    ]);
  });
});
