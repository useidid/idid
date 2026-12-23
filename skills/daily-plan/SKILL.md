---
name: daily-plan
description: Draft 3 to 5 concrete daily work priorities by combining yesterday's closing sessions with active, stalled, and planned topics, saved as an interactive Markdown checklist.
readMode: dialogue
---

# Daily Plan

Use the connected `idid` MCP tools to create a crisp, actionable work plan for today and save it to `idid`.

## Steps

1. **Read today's context**: Start from the pre-packed **Daily Plan Context Briefing** appended below (yesterday's closing sessions, active/stalled/planned topics with their `nextStep`, and stalled reminders). Only call `overview` or `list_topics(includeCatalog: true)` if no briefing is attached, and call `read_session(sessionId, mode: "dialogue")` on at most 1–2 sessions when a crucial next step is missing.
2. **Pick 3–5 concrete priorities for today**:
   - Lead with unfinished threads from yesterday's closing turns and high-priority `active` topics.
   - Include at most one `stalled` topic if a short decision (finish or archive) will clear lingering drag.
   - Pull in a `planned` topic only when there is clear room after active priorities.
   - Keep every item concrete and doable today — name the exact file, test, fix, or decision instead of vague goals.
3. **Format as a clean Markdown checklist**:
   - Write 3–5 lines using exact GitHub task-list syntax so checkboxes toggle directly in the UI:
     `- [ ] **Action item** — one concise sentence explaining why today, grounded in yesterday's ending or topic progress.`
   - Include the topic name naturally inside each line (e.g., `「Topic Name」` in Chinese or `"Topic Name"` in English) so related topics link cleanly.
   - Keep the plan focused and scannable — no long intro paragraphs, no filler disclaimers.
4. **Save via `write_insight`**:
   - Pass exact `kind: "daily-plan"`, `periodStart` (today `YYYY-MM-DD`), `periodEnd` (tomorrow `YYYY-MM-DD`), `scope` (from prompt, default `"all"`), `body`, and `spans` listing the real `sessionId`s you grounded the plan on.
   - When a non-`all` `scope` (`"work"` or `"personal"`) is specified, keep all items strictly within that scope.
5. **Reply in 2–3 concise lines** summarizing today's top priorities.

## Language & Tone Rule

- Write in the requested language (or match the user's conversation language).
- **English**: direct, crisp engineering task list — concrete actions, grounded reasons, zero fluff.
- **Chinese**: 自然大白话，每条直奔今天要做的动作和依据，不写空泛口号。
