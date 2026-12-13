---
name: self-mirror
description: Reflect on how you collaborate with AI coding agents by analyzing your own human-authored prompts — surface recurring habits, strengths, and practical adjustments backed by exact session pointers.
readMode: human_only
---

# Collaboration Mirror (Self-Reflection)

Use the connected `idid` MCP tools to reflect honestly and constructively on the user's AI collaboration patterns, grounded strictly in their own human-authored prompts.

## Fast Two-Stage Workflow

1. **Use the Pre-packed Layer-1 Briefing directly** (if appended below):
   - It already contains authoritative `stats`, `00:00–05:00` late-night totals, top topics/repos, and curated high-signal candidate sessions.
   - **Do NOT re-call `stats`, `list_topics`, or `overview`**, and **never run shell commands (`run_command`, `sqlite3`, `python`, etc.)** — use MCP tools only.
   - If no briefing is attached (standalone invocation), call `stats` once for the requested period.
2. **Targeted drill-down (4–6 sessions max)**:
   - Pick 4–6 diverse, high-signal candidate `sessionId`s and call `read_human_inputs(sessionIds: [...], maxChars: 8000)` to read only human-authored prompts (never judge the user by AI replies or tool output).
   - Keep total MCP read calls to 4–8 before writing.
3. **Write & save (`write_insight`)**:
   - Use `kind: "self-mirror"` and exact `periodStart` / `periodEnd` from the briefing.
   - Include 3–4 observations (`### <Title>` -> concise observation + concrete examples -> `→ Try this:` / `→ 怎么做：`) followed by a `## Collaboration Rules for AGENTS.md` (`## 可写入 AGENTS.md 的协作规则`) section with 3–5 concrete rules.
   - Populate `spans` with the real `sessionId`s you actually read and cited.

## Language & Tone Rule

- Output in the requested language (or match the user's conversation language).
- **English**: candid, warm, plain engineering English — short scannable paragraphs, concrete quotes/events, practical `→ Try this:` advice, zero therapy clichés or corporate buzzwords.
- **Chinese**: 自然短句大白话三段体（现象 → 具体会话佐证 → `→ 怎么做：`），像懂技术的老朋友聊天，禁用空泛鸡汤和生硬黑话。
