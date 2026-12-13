# T3 Code + lastdrop

This is [T3 Code](https://github.com/pingdotgg/t3code) with a few additions. It follows each stable T3 Code release.

What it adds:

- **Several Claude accounts, used automatically.** Each conversation runs on the best available account (or the one you prioritize while it has room), and moves on to another account when one hits its limit.
- **Your own agents.** Set up agents on Codex, Antigravity, Z.ai or Claude, each with backups to try next if one is unavailable. They show up as models with their own icons and effort menus. Give each agent an icon and color, and its subagents are easy to tell apart in a thread; hover one to see which model it's running on, backups included.
- **Antigravity agents reach a repository's other worktrees.** An agent started in one checkout can also read the worktrees of the same repository, and work in those whose path sorts after its own, so an orchestrator can send it to the worktree of its task.
- **Antigravity sessions remember your approvals and use your MCP servers.** Global MCP servers from `~/.gemini/config/mcp_config.json` are linked into each Antigravity profile, per-profile settings are kept across launches, approval cards offer scoped "Allow for this session" and "Always allow" choices in their `...` menu, and Antigravity permission rules in `~/.gemini/antigravity-cli/settings.json` apply automatically across sessions.
- **Limits per account.** Hover over the usage icon to see what each account has left.
- **Context and cache at a glance.** A ring by the send button shows how full the context is. Under the last message, a line warns when Claude's prompt cache is about to expire, and says clearly once it has.
- **Approvals that remember.** When a tool Claude uses asks for permission and offers to remember it (computer use, for example), the card shows those choices, "Always allow" included, and the tool keeps your answer.
- **Uses your existing T3 Code data.** It opens the same projects, threads and settings as the official app (`~/.t3`) and keeps its own files in `~/.t3/lastdrop/`. Use one of the two apps at a time, and keep only one installed so sign-in links open the right one.

> [!WARNING]
> **We recommend not using Antigravity for agents or subagents.** As of November 28, 2026, Google's Antigravity terms allow a personal
> Google sign-in only for your own interactive use. Running it as a subagent, through `delegate_task` or in
> scheduled tasks is not covered, and Google may suspend the account. If you do, sign that Antigravity
> instance in with a Gemini API key or Vertex AI instead.
> [Google's answer](https://github.com/google-antigravity/antigravity-cli/issues/1493)

**Uninstalling:** first remove lastdrop's `Z.ai` and `OpenRouter` providers in Settings → Providers. They keep working in the official app only while `~/.t3/lastdrop/` exists, and nothing updates them.

Download it from [Releases](https://github.com/amontlabs/t3code/releases) (Apple Silicon Macs). The first time, open it from System Settings → Privacy & Security.

**Updates:** within a few hours of each stable T3 Code release, the fork merges it in, checks it and publishes an update, which the app offers like any other. When that gets stuck (a conflict Claude could not resolve, failing checks, a failed build), the sidebar shows a warning linking to the pull request or the failed release run. How it works: [FORK.md](./FORK.md#sync).

---

<p align="center">
  <a href="https://t3.codes">
    <img src="./assets/prod/t3-black-web-icon-192x192.png" width="80" height="80" alt="T3 Code logo" />
  </a>
</p>

<h1 align="center">T3 Code</h1>

<p align="center">The open-source control plane for coding agents.</p>

<p align="center">
  <a href="https://t3.codes/download"><strong>Download</strong></a> ·
  <a href="https://apps.apple.com/us/app/t3-code-remote-claude-more/id6787819824">iOS</a> ·
  <a href="https://play.google.com/store/apps/details?id=com.t3tools.t3code">Android</a> ·
  <a href="https://app.t3.codes">Web</a> ·
  <a href="./docs/README.md">Docs</a> ·
  <a href="https://discord.gg/jn4EGJjrvv">Discord</a>
</p>

<p align="center">
  <a href="https://t3.codes">
    <img src="./.github/readme/hero.webp" width="100%" alt="T3 Code on desktop with a finished Claude thread, next to the phone app asking to approve a command from Codex" />
  </a>
</p>

T3 Code runs the coding agents on your machine and gives them one fast interface. Start a thread at your desk, then approve the next step from your phone.

It works with Claude Code, Codex, OpenCode, Grok Build, Antigravity, Kiro, Pi, Muse Code, fx, and any [ACP](./docs/user/providers-acp.md) agent. If an agent is set up on your computer, T3 Code can control it.

## What you get

- **Your subscriptions.** T3 Code does not resell tokens. It drives the agents you are already signed in to.
- **Every agent in one place.** Change models in the middle of a thread. Let Claude hand a task to Codex.
- **Desktop, web, and phone.** One server, and every client shows the same threads. There are apps for iOS and Android.
- **Remote ready.** Run agents on any machine. Connect over your local network, Tailscale, or [T3 Connect](./docs/user/remote-access.md).
- **Git built in.** Each thread can work in its own worktree. Review the diff, then commit, push, and open a pull request with one button.
- **Fast.** Performance is a feature here. We measure it, and we treat a dropped frame as a bug.
- **Open.** Source code is MIT licensed. If you don't like something, fork it under your own branding (see [Trademarks and forks](#trademarks-and-forks)).

## Install

### Desktop app

[Download T3 Code](https://t3.codes/download) for macOS, Windows, or Linux. You can also use a package manager:

| Platform       | Command                                                              |
| -------------- | -------------------------------------------------------------------- |
| macOS          | `brew install --cask t3-code`                                        |
| Windows        | `winget install T3Tools.T3Code` or `scoop install extras/t3code`     |
| Arch Linux     | `yay -S t3code-bin`                                                  |
| Nix            | `nix profile add github:NixOS/nixpkgs/nixos-unstable#t3code`         |
| Debian, Ubuntu | `.deb` from [Releases](https://github.com/pingdotgg/t3code/releases) |

If you haven't added the Extras bucket, run `scoop bucket add extras` before installing with Scoop.

### Command line

This installs the `t3` command. Run `t3` to start the server and open the web app.

```bash
curl -fsSL https://t3.codes/install.sh | sh
```

On Windows, in PowerShell:

```powershell
irm https://t3.codes/install.ps1 | iex
```

To try it once without an install, run `npx t3@latest`.

### Phone

Get the app from the [App Store](https://apps.apple.com/us/app/t3-code-remote-claude-more/id6787819824) or [Google Play](https://play.google.com/store/apps/details?id=com.t3tools.t3code). Then follow [remote access](./docs/user/remote-access.md) to connect it to your computer.

### Sign in to an agent

T3 Code needs one agent that is installed and signed in. For example, install [Claude Code](https://claude.com/product/claude-code) and run `claude auth login`, or install [Codex CLI](https://developers.openai.com/codex/cli) and run `codex login`.

[Provider setup](./docs/user/install.md#providers) has the steps for each agent. [Install T3 Code](./docs/user/install.md) covers nightly builds, AppImage, WSL, and NixOS.

## "Wait, what are you selling me?"

Nothing. We built T3 Code because we wanted the best possible development experience with agents. We were inspired by existing solutions like the Codex desktop app, Conductor, Claude Desktop and Cursor Glass, but none met our bar.

We wanted something performant, remote-ready, and truly open. If we ever go the wrong direction, we want you to have everything you need to fork the source code and build the tool that you want, under your own name and branding.

## Documentation

- [Install and first run](./docs/user/install.md)
- [Remote access from a phone or another machine](./docs/user/remote-access.md)
- [Permission modes](./docs/user/permission-modes.md)
- [Source control](./docs/user/source-control.md)
- [Connect outside agents over MCP](./docs/user/outside-agents.md)
- [FAQ](./docs/user/faq.md)

[All docs](./docs/README.md) has the full list.

## Contributing

We have limited review capacity. Small, focused fixes are the most likely to be merged. Features need an approved discussion first.

- Read [CONTRIBUTING.md](./CONTRIBUTING.md) before you report a bug or open a pull request.
- Put feature requests in [Ideas](https://github.com/pingdotgg/t3code/discussions/categories/ideas).
- Build from source with the [development runbook](./docs/operations/00_development.md#first-checkout). The [architecture overview](./docs/internals/01_architecture.md) explains how it works.
- Get help in [Discord](https://discord.gg/jn4EGJjrvv).

## License

The source code in this repository is licensed under the [MIT License](./LICENSE).

## Trademarks and forks

The MIT license applies **only to the source code**. It does not grant any rights to T3 Tools, Inc.'s trademarks, branding, or trade dress, including the **T3 Code** name, wordmark, logos, and application icons.

If you fork, redistribute, or build on T3 Code's source code:

- **Use your own branding.** Replace the T3 Code name, wordmark, logos, and application icons in any public fork, redistributed build, website, package, or app store listing.
- **Be explicitly clear that your project is unofficial.** Do not use the T3 Code name, wordmark, logo, or branding in your own projects without making it unmistakably clear that your project is unofficial and not affiliated with or endorsed by T3 Tools, Inc.

Using our name, wordmark, logo, or branding in a way that suggests official status or affiliation is trademark infringement and unlawful. **Any project indicating or implying that it is an official version of T3 Code when it is not will be pursued to the full extent of the law.**

See [TRADEMARK.md](./TRADEMARK.md) for the full trademark and branding policy.
