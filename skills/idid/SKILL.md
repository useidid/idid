---
name: idid
description: Review past AI coding sessions across machines and agents (Claude Code, Codex, Antigravity, OpenCode, DeepSeek Harness, Pi) via idid MCP tools — classify topics, write summaries, inspect exact time and token stats, and generate daily/weekly/monthly reports.
readMode: overview
---

# idid — AI Session Review & Analytics

`idid` collects your historical AI coding sessions across machines and agents into a local SQLite database and exposes them via MCP. The division of labor is simple: **idid calculates exact numbers; you write classifications, summaries, progress notes, and reports.**

## Before You Start

- Make sure the `idid` MCP server is connected (`overview`, `stats`, `read_session`, `list_topics`, `link_topics`, etc.). If missing, tell the user to register `node <idid-repo>/src/cli.ts mcp`.
- Data reflects everything up to the last `idid sync`. `idid` reviews completed and historical work rather than live in-progress streaming agents.

## Common Workflows

1. **"What have I been working on / where did my time go?"**
   - Call `stats` for the requested window (`from` / `to`, default last 7 days) and `overview` to inspect active topics and sessions.
   - Always quote exact numbers returned by `stats` (focus estimate, agent time, session/turn counts, shares) — never invent or hand-estimate totals.
2. **"Organize / classify my recent sessions"**
   - Call `list_topics` first to keep existing topic hierarchy stable.
   - Call `overview(only: "stale", analyzer: "topics")` to fetch unclassified or updated sessions.
   - Use `upsert_topic` sparingly (prefer a clean 2-level hierarchy: Domain -> Concrete Topic), then batch-write with `link_topics` (default `source: "model"` never overwrites manual user edits).
   - Optionally enrich important multi-turn sessions via `write_annotation` (`summary` and `outcome`).
3. **"Write a daily / weekly / monthly report"**
   - Check `list_insights`, call `stats` + `overview` for the period, drill into 3–5 key sessions with `read_session(mode: "dialogue")` if needed, and save via `write_insight` with valid clickable `spans`.

## Language & Tone Rule

- Reply and write stored records in the requested language (or match the user's conversation language).
- **English**: crisp, candid, plain engineering prose — short scannable bullets, concrete evidence, zero corporate buzzwords.
- **Chinese**: 自然短句大白话，观点直白、证据具体，避免空泛套话与生硬黑话。
