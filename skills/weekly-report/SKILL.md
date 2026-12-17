---
name: weekly-report
description: Generate an evidence-backed daily, weekly, monthly, or yearly work report from exact idid stats and session history, saved with clickable transcript pointers.
readMode: dialogue
---

# Periodic Work Report (Daily / Weekly / Monthly / Yearly)

Use the connected `idid` MCP tools to write a concise, grounded work report and save it to `idid`.

## Steps

1. **Determine the window**: Use the exact `from` / `to` (half-open `[from, to)`) and `kind` provided in the prompt (1 day -> `"daily"`, 2–10 days -> `"weekly"`, 11–180 days -> `"monthly"`, > 180 days or full calendar year -> `"yearly"`; default last 7 days -> `"weekly"`). Custom date ranges are supported — honor the exact bounds without widening or narrowing them.
2. **Check existing reports**: Call `list_insights` for the period to see prior drafts.
3. **Read authoritative numbers**: Call `stats(from, to)` (or rely on the pre-packed Layer-1 annual facts briefing when `kind` is `"yearly"`, cross-checking via `stats` only if needed) to get exact focus estimate, agent time, session counts, topic/project shares, and rhythm. **Every number in the report must come verbatim from `stats` or the pre-packed briefing — never estimate.**
4. **Review progress**:
   - For `"daily"` / `"weekly"` / `"monthly"`: call `overview(from, to)` to map what moved forward across topics (or across repositories/projects if topics have not been organized yet); call `read_session(sessionId, mode: "dialogue")` selectively on 2–4 major sessions if key outcomes need verification.
   - For `"yearly"`: **do NOT paginate hundreds of sessions across the whole year**. Start from the pre-packed **Layer-1 Annual Facts Briefing** appended below (monthly rhythm, top topics with progress milestones, fallback repos, AI partner breakdown), and selectively drill into only 3–6 representative sessions (`read_session(sessionId, mode: "dialogue")`) or `get_topic_detail` if a flagship milestone needs extra detail.
5. **Write clean Markdown**:
   - **Keep headings & bullets scannable**: The Web Reports page automatically renders real KPI cards, distribution bars, and rhythm charts alongside your Markdown. Avoid cramming repetitive raw parenthetical stats into `###` headings or prose, and keep each highlighted topic to **2–4 crisp bullets** (start bullets with `**结果**：` / `**卡点**：` / `**下一步**：` / `**关键转折**：` in Chinese, or `**Result**:` / `**Blocker**:` / `**Next**:` in English when helpful).
   - **For `"daily"` / `"weekly"` / `"monthly"`**:
     - **Executive summary**: 2–3 sentences on core achievements and where focus went (citing exact `stats` shares).
     - **Key progress by topic (or project fallback)**: Top 3–6 topics ordered by investment — what shipped, what is blocked, and what comes next (no chronological raw log dump). **Zero-classification fallback**: if `byTopic` is empty or most sessions are still unclassified, naturally organize this section by repository/project (`byProject` / `overview`) instead — never complain about, apologize for, or repeatedly mention "unclassified" / "未归类" in the report body.
     - **Time & rhythm notes**: Objective highlights comparing human focus vs. agent time, Q&A & planning share, or peak hours.
   - **For `"yearly"`**:
     - **Annual overview (年度总览)**: 3–4 crisp sentences summarizing the year's main arc, citing exact human focus time, AI execution time, active days, longest streak, peak day, token scale, and cross-machine footprint.
     - **Flagship outcomes & seasonal arc (全年主线成果与季度/月度演进)**: Group the top 4–8 topics (or top repositories/projects if unclassified — never mention "unclassified" / "未归类") by weight and highlight how priorities shifted across quarters / active months, backed by real milestones and session links.
     - **Rhythm & AI collaboration evolution (节奏与 AI 协作变化)**: Highlight monthly peaks, Q&A vs. coding share, multi-agent division of labor, and late-night / work-cadence facts objectively.
     - **Next year: keep & subtract (明年延续与减法建议)**: 3–5 concrete, grounded suggestions on what to double down on and what friction or low-leverage loops to cut next year.
6. **Save via `write_insight`**: Pass the exact `periodStart`, `periodEnd`, `kind`, `scope` (if specified in the prompt, default `"all"`), `body`, and `spans` referencing real cited sessions so the UI renders clickable evidence pills. When a `scope` (`"work"` or `"personal"`) is requested, also pass that exact `scope` to `stats`, `overview`, `list_topics`, and `list_insights`.

## Language & Tone Rule

- Write in the requested language (or match the user's conversation language).
- **English**: crisp, candid engineering summary — scannable bullets, concrete outcomes, zero fluff.
- **Chinese**: 自然大白话，重点突出、有数有据，不堆砌流水账和空洞套话。
