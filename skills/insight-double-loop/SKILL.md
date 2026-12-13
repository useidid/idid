---
name: insight-double-loop
description: Double-Loop Learning reflection — uncover recurring prompting and rework habits from your own human inputs and distill concrete collaboration rules ready to paste into AGENTS.md.
readMode: human_only
---

# Habits & Rules (Double-Loop Learning)

Apply Argyris's Double-Loop Learning to the user's recent AI collaboration history: look past individual tasks to find the repeatable prompting habits that either accelerate convergence or trigger avoidable rework, then distill concrete rules ready for `AGENTS.md`.

## Fast Two-Stage Workflow

1. **Start from the Pre-packed Layer-1 Briefing below**:
   - All exact numbers (focus estimate, agent time, `00:00–05:00` late-night totals, top topics/repos, and lens-ranked candidate sessions) are already computed from local SQLite.
   - **Do NOT call `stats`, `list_topics`, or `overview` again.**
   - **Never run shell commands, `sqlite3`, or scripts** — rely strictly on `idid` MCP tools.
   - Quote numbers verbatim from the briefing; never invent metrics.
2. **Targeted drill-down on 4–6 sessions**:
   - Pick **4–6 highest-signal candidate `sessionId`s** (high human turns, rework/interruptions, plus 1–2 fast clean wins for contrast).
   - Call `read_human_inputs(sessionIds: [...], maxChars: 8000)` to inspect only what the human actually typed — never psychoanalyze the user from AI outputs.
   - If 1–2 sessions need brief outcome context, call `read_session(sessionId, mode: "dialogue", maxChars: 8000)`.
   - Keep total MCP read calls within **4–8 calls**, then immediately synthesize.
3. **Save via `write_insight`**:
   - Set `kind: "insight:double-loop"` and pass the exact `periodStart` / `periodEnd` from the briefing.
   - Attach valid `spans` pointing to the 3–6 real sessions actually cited.

## Output Structure

- Write **3–4 focused observations**. **Never write dense multi-sentence walls of text.** Format every observation strictly as:
  - `### <Clear, concrete takeaway title>`
  - **1 short takeaway sentence** (≤ 35 Chinese chars / ≤ 22 English words).
  - **2 short bullet examples** (`- ...`, each ≤ 40 Chinese chars / ≤ 25 English words) citing real topics/sessions concisely.
  - **1 standalone action line** starting with `→ Try this:` (English) or `→ 怎么做：` (Chinese), ≤ 45 Chinese chars / ≤ 25 English words, giving one concrete behavioral tweak.
- End with a copy-ready action block:
  - English heading: `## Collaboration Rules for AGENTS.md`
  - Chinese heading: `## 可写入 AGENTS.md 的协作规则`
  - 3–5 crisp, imperative bullet rules that an AI agent can actually follow verbatim.

## Language & Tone Rule

- Write in the requested language (or match the user's conversation language).
- **English**: candid, crisp, plain engineering prose — concrete evidence, zero corporate buzzwords or therapy clichés.
- **Chinese**: 自然短句大白话三段体，像懂工程的同行复盘，直接说现象、例子和做法，拒绝空洞套话与生硬黑话。
