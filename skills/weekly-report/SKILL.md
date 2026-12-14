---
name: weekly-report
description: Generate an evidence-backed daily, weekly, or monthly work report from exact idid stats and session history, saved with clickable transcript pointers.
readMode: dialogue
---

# Periodic Work Report (Daily / Weekly / Monthly)

Use the connected `idid` MCP tools to write a concise, grounded work report and save it to `idid`.

## Steps

1. **Determine the window**: Use the exact `from` / `to` (half-open `[from, to)`) and `kind` provided in the prompt (1 day -> `"daily"`, 2–10 days -> `"weekly"`, > 10 days -> `"monthly"`; default last 7 days -> `"weekly"`). Custom date ranges are supported — honor the exact bounds without widening or narrowing them.
2. **Check existing reports**: Call `list_insights` for the period to see prior drafts.
3. **Read authoritative numbers**: Call `stats(from, to)` to get exact focus estimate, agent time, session counts, topic/project shares, and daily rhythm. **Every number in the report must come verbatim from `stats` — never estimate.**
4. **Review progress**: Call `overview(from, to)` to map what moved forward across topics (or across repositories/projects if topics have not been organized yet); call `read_session(sessionId, mode: "dialogue")` selectively on 2–4 major sessions if key outcomes need verification.
5. **Write clean Markdown**:
   - **Executive summary**: 2–3 sentences on core achievements and where focus went (citing exact `stats` shares).
   - **Key progress by topic (or project fallback)**: Top 3–6 topics ordered by investment — what shipped, what is blocked, and what comes next (no chronological raw log dump). **Zero-classification fallback**: if `byTopic` is empty or most sessions are still unclassified, naturally organize this section by repository/project (`byProject` / `overview`) instead — never complain about, apologize for, or repeatedly mention "unclassified" / "未归类" in the report body.
   - **Time & rhythm notes**: Objective highlights comparing human focus vs. agent time, Q&A & planning share, or peak hours.
6. **Save via `write_insight`**: Pass the exact `periodStart`, `periodEnd`, `kind`, `scope` (if specified in the prompt, default `"all"`), `body`, and `spans` referencing real cited sessions so the UI renders clickable evidence pills. When a `scope` (`"work"` or `"personal"`) is requested, also pass that exact `scope` to `stats`, `overview`, and `list_insights`.

## Language & Tone Rule

- Write in the requested language (or match the user's conversation language).
- **English**: crisp, candid engineering summary — scannable bullets, concrete outcomes, zero fluff.
- **Chinese**: 自然大白话，重点突出、有数有据，不堆砌流水账和空洞套话。
