<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/icon-dark.png" />
    <img alt="idid" src="docs/assets/icon-light.png" width="84" />
  </picture>
</p>

<h1 align="center">idid</h1>

<p align="center">
  <strong>I did. AI did.</strong><br />
  A local work log &amp; review tool for all your AI coding agents.
</p>

<p align="center">
  <a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="https://useidid.github.io/idid/">Online Demo</a>
</p>

<p align="center">
  <a href="LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/license-MIT-18181B?style=flat-square" /></a>
  <img alt="Node 22.16+" src="https://img.shields.io/badge/node-22.16%2B-2563EB?style=flat-square" />
  <img alt="100% Local" src="https://img.shields.io/badge/100%25-local-169A64?style=flat-square" />
  <img alt="Zero Runtime Dependencies" src="https://img.shields.io/badge/runtime%20deps-0-52525B?style=flat-square" />
</p>

---

`idid` reads your AI coding sessions across machines and agents into a single local SQLite database. Out of the box, you get a clean Today timeline, Day/Week/Month calendar, repository breakdown, 12-week activity heatmap, full handoff context, and a built-in local MCP server. Connect any of your local CLI agents (`claude`, `codex`, `agy`, `opencode`, `pi`, or `dsh`) to unlock deterministic batched `auto-classify` (processes the full selected range in batches, persisting after each), a dedicated Reports view (daily/weekly/monthly/annual/custom, with visual layout and PDF export), and four structured review perspectives — with every conclusion linked straight back to the original transcript turns.

## Preview

### Today — Live Pulse, Focus Share & Inbox
Track today's active work, 24-hour pulse, stalled topics that need attention, and newly detected sessions waiting to be organized.

![idid Today view](docs/assets/preview-today.png)

### Calendar — Day / Week / Month Views
Switch between topic-grouped and repository-grouped timelines (with automatic worktree and cross-machine repo merging) to inspect daily rhythm, session durations, and multi-day streaks at a glance.

![idid Calendar week view](docs/assets/preview-calendar.png)

### Reports — Visual & Plain-Text Multi-Period Reports
Generate and browse daily, weekly, monthly, annual, or custom-range reports with a single-line date stepper. Real local stats automatically render KPIs, highlights, focus breakdown, and adaptive cadence bar charts (hover for details), alongside a one-click Visual / Plain-Text toggle, right-hand table-of-contents jump, inline editing, plain-text copy, and PDF export.

![idid Reports visual view](docs/assets/preview-report.png)

### Insights — 12-Week Heatmap, Active Hours & 4 Review Perspectives
Review how you collaborate with AI across four perspectives (Habits & Rules, Time & Focus, Decisions & Trade-offs, and Blockers & Habits) — every insight backed by clickable source links pointing to real turns.

![idid Insights view](docs/assets/preview-insights.png)

### Focus Share Cards — 5 Structured Style Templates
Export clean focus cards for any day, week, month, or year directly from your local stats across 5 style templates (**Light**, **Dark**, **Receipt**, **Aurora**, and **Terminal**), with one-click project-name hiding for privacy and 2× PNG copy or save.

![idid 5-style Focus Share Cards](docs/assets/preview-share-cards.png)

## Quick Start

Want to look around first with zero install? Open the **[Live Online Demo](https://useidid.github.io/idid/)** directly in your browser.

Requires **Node.js `>= 22.16`** (uses built-in `node:sqlite`, `node:test`, and native TypeScript support). Supports **macOS, Linux, and Windows** (remote SSH sync works with `rsync` or Windows built-in `ssh` + `tar`).

### 1. Install & Start

Install globally via npm and start `idid` — it opens `http://127.0.0.1:3777` in seconds (pass `--no-open` to stay headless; auto-open is skipped over SSH or CI) and indexes your local AI sessions in the background:

```bash
npm install -g useidid
idid
```

> Want to preview with synthetic demo data first (`~/.idid/idid.db` untouched)? Run `idid demo`. To try once without installing globally, you can also run `npx useidid` or `npx useidid demo`.

### 2. Experimental Desktop App (Optional)

The npm CLI (`npm install -g useidid`) remains the primary way to use `idid`. If you prefer a native window without installing Node separately, experimental desktop builds are available on **[GitHub Releases](https://github.com/useidid/idid/releases)**:

- **macOS (Apple Silicon & Intel `.dmg`)**
- **Windows (x64)**: portable `.zip` recommended (unzip anywhere and double-click `idid.exe`), plus an optional `setup.exe` installer

The desktop app bundles Node.js 22, shares the exact same `~/.idid` data directory as the CLI, runs an incremental sync on launch, and exits cleanly when you close the window. It also supports one-click in-app update checks (downloads and verifies releases from GitHub, swaps on restart, and cleans up temporary backups automatically; unsigned installers may trigger antivirus or SmartScreen warnings on Windows) and opens external links directly in your system default browser. See [desktop/README.md](desktop/README.md) for details.

> **First-launch note (unnotarized builds)**:
> - **macOS**: after dragging `idid.app` to Applications, run `xattr -cr /Applications/idid.app` once in Terminal (ad-hoc signed; no manual `codesign` needed).
> - **Windows**: if SmartScreen prompts, click **More info → Run anyway**.

### 3. Run from Source

```bash
git clone https://github.com/useidid/idid.git
cd idid
npm install
npm run demo   # synthetic demo preview
npm start      # start on your own local sessions
```

### Common CLI Commands

```bash
idid                                                       # start local HTTP API and Web UI (same as idid serve)
idid demo                                                  # launch preview with 100% synthetic demo data
idid sync                                                  # collect sessions from configured hosts
idid stats [--days <n>]                                    # print counts and time for the last n days
idid topics [--status <planned|active|done|stalled|archived>] [--json]  # list topics with counts and latest progress
idid topic <name-or-id> [--json]                           # show progress, milestones, and recent sessions
idid compact                                               # clear duplicated Codex system review prompts and vacuum DB (keeps all token & time stats)
idid mcp                                                   # serve the database to an agent over stdio
idid install-skill                                         # link/copy built-in skills into ~/.agents, ~/.claude & ~/.codex
idid schedule sync <on|off> [--minutes <n>]                # install/remove native OS sync schedule
```

### Custom Data & Database Location

By default, `idid` stores `idid.db`, `config.json`, and remote SSH mirrors in `~/.idid`:

- **Move the entire data directory** (`idid.db`, `config.json`, `mirrors/`): set `IDID_HOME`
  ```bash
  IDID_HOME=/path/to/idid-data idid
  ```
- **Override only the SQLite database file** (works with `serve`, `sync`, `stats`, `topics`, `topic`, `compact`, and `mcp`): pass `--db`
  ```bash
  idid serve --db /path/to/custom.db
  ```

## Supported Agents

All 6 agents work both as **session sources** and as **local CLI runners** for classification, reports, and review insights:

| Agent | Status | CLI Runner | Default Session Path | What's Indexed |
| --- | --- | --- | --- | --- |
| **Claude Code** | **Supported** | `claude` | `~/.claude/projects` | Main & subagent tree, fork deduplication, turns, tool calls, manual approvals, usage |
| **Codex** | **Supported** | `codex` | `~/.codex/sessions` (+ `state_5.sqlite`) | Main/subagent/system threads, turn boundaries, tool calls, repo URL, titles |
| **Antigravity** | **Supported** | `agy` | `~/.gemini/antigravity` | Conversations, subagent parent links, steps, tool calls, usage |
| **OpenCode** | **Supported** | `opencode` | `~/.local/share/opencode` | SQLite & legacy JSON sessions, message turns, tool parts, tokens |
| **DeepSeek Harness (DSH)** | **Supported** | `dsh` | `~/.dsh` / `~/.local/share/dsh` | JSONL (v1–v4 `.zstd`) sessions, human vs. tool turns, usage |
| **Pi (`pi-coding-agent`)** | **Beta** | `pi` | `~/.pi/agent/sessions` | Tree-structured JSONL sessions *(tested on Pi 0.73.1; complex session feedback welcome)* |

Want to add **Cursor**, **Windsurf**, **Cline**, or another agent? See the [6-step Agent Parser Guide in CONTRIBUTING.md](CONTRIBUTING.md#how-to-add-a-new-agent-parser).

## Built to Extend: Sources → Core → Skills

`idid` is designed as an open three-layer local framework rather than a closed dashboard:

```text
Sources (Local & SSH)          Core (Local SQLite)           Consumers (Open & Swappable)
─────────────────────          ───────────────────           ────────────────────────────
Claude Code · Codex       ──▶  sessions · turns         ──▶  16 Local MCP Tools (stdio)
Antigravity · OpenCode         tool_calls · topics           11 Built-in SKILL.md Plugins
DSH · Pi · + Your Parser       annotations · insights        Web UI · ~/.idid/plugins/*.md
```

Every built-in AI workflow — deterministic batched topic classification, topic consolidation, daily plans, daily/weekly/monthly/annual reports, and all 4 review perspectives — is simply an open Markdown `SKILL.md` powered by `idid`'s **16 local MCP tools** (including `search_sessions` for keyword search across topics, sessions, and transcript turns). You can inspect, fork, or override any built-in skill, or drop your own custom plugin into `~/.idid/plugins/` with zero code changes.

For example, save this 15-line file to `~/.idid/plugins/resume-highlights.md` to extract concrete engineering achievements from your last 30 days of sessions:

```markdown
---
name: resume-highlights
description: Distill concrete engineering achievements from the last 30 days of sessions.
readMode: dialogue
---

# Resume & Performance Highlights

Use the connected `idid` MCP tools to summarize my real engineering impact:

1. Call `stats` and `overview` for the last 30 days to rank top topics and repositories by focus time.
2. Call `read_session(sessionId, mode: "dialogue")` on the 3–5 highest-impact sessions to verify concrete outcomes and metrics.
3. Write 4–6 concise resume bullets (`Action → Technical Choice → Measurable Result`), citing each real `sessionId`.
4. Save the result with `write_insight` (or output it directly) without inventing metrics.
```

## MCP & Skills Integration

`idid` ships with a local stdio MCP server and 10 ready-to-use analysis skills (topic organization, consolidation, progress summaries, multi-period reports, and 4 review perspectives).

### Connect `idid` as an MCP Server

Install across **Antigravity, Claude Code, Claude Desktop, Codex, Cursor, OpenCode, Pi, VS Code, Windsurf** and 20+ clients in one command via [`add-mcp`](https://github.com/neon-solutions/add-mcp):

```bash
npx -y add-mcp "idid mcp" -n idid -g
```

Or add it manually to your MCP client configuration:

```json
{
  "mcpServers": {
    "idid": {
      "command": "idid",
      "args": ["mcp"]
    }
  }
}
```

If running without a global install, replace `"idid mcp"` with `"npx -y useidid mcp"` (or `node /path/to/idid/scripts/idid.mjs mcp` from a cloned repo).

### Install Built-in Skills

Install directly via `skills`:

```bash
npx skills add useidid/idid
```

Or install the built-in skills offline into `~/.agents/skills`, `~/.claude/skills`, and `~/.codex/skills`:

```bash
# If installed globally via npm install -g useidid
idid install-skill

# Or from a cloned source checkout
node scripts/idid.mjs install-skill
```

## Multi-Machine SSH, Scopes & Privacy

- **Multi-Machine Sync Without Remote Daemons**: Open **Settings → Data Sources** to add remote Linux/macOS hosts over SSH (`user@host` or `~/.ssh/config` aliases), test connectivity in one click, and mirror session logs incrementally into your local machine.
- **Work / Personal Separation (Optional)**: Off by default and toggled in **Settings**. Once enabled, the All / Work / Personal view switcher stays tucked in the Settings header bar so the main dashboard remains clean for screenshots, Focus Share Cards export without extra scope labels, and Reports & Insights are generated and stored independently per scope.
- **Optional Scheduled Reports**: Off by default and enabled in **Settings → Schedule** (daily summary after 21:00; weekly report after Friday 18:00), guarded by a zero-token dirty check that skips automatically when there are no new active sessions in the period or the latest report already exists.
- **Reversible Single-Session Ignore & Clean Project Grouping**: Mute one-off scratch or throwaway conversations from timelines, stats, and AI analysis without deleting anything — restore them anytime in Settings. Per-project stats (`byProject`) also fold Codex dated temporary folders and OS temp directories into `(unknown)` automatically while keeping the original `cwd` intact in SQLite.
- **100% Local & Private**: Everything lives in `~/.idid/idid.db` (`0700` directory permissions). The web server binds strictly to `127.0.0.1` by default, never phones home, and never uploads transcripts.
- **Automatic Secret Redaction**: API keys, bearer tokens, PEM blocks, and database passwords are stripped before storage (`src/redact.ts`).
- **Per-Project Privacy Rules**: Mark sensitive repositories or directories as `stats_only` (keep timing and counts, drop all text) or `ignore` (never index and purge existing entries).

See [SECURITY.md](SECURITY.md) for the full privacy architecture and vulnerability reporting policy.

## Development & Quality Gates

Every change is verified by a 6-layer automated pipeline:

```bash
npm run check:all
```

1. `typecheck` — strict TypeScript checks across backend (`src/`, `test/`) and frontend (`web/`).
2. `build:web` — production Vite bundle.
3. `check:privacy` — scans source, docs, skills, and assets for leaked secrets, internal domains, or personal paths.
4. `check:ui` — enforces UI invariants (zero native `<select>`, consistent iconography, clean copy).
5. `test` — built-in `node:test` unit and integration suite.
6. `test:e2e` — headless Chromium E2E suite verifying core views, modals, and layout geometry with zero JS/console/HTTP errors.

## Community

Discussed and shared with the [LINUX DO](https://linux.do) developer community — feedback, agent parser PRs, and issue reports are always welcome.

## License

[MIT](LICENSE)
