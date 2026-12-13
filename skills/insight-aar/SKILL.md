---
name: insight-aar
description: After-Action Review × Rhythm audit — diagnose stalled, interrupted, or high-error sessions and late-night (00:00–05:00) work patterns to build practical anti-blocker habits.
readMode: dialogue
---

# Blockers & Rhythm (After-Action Review)

Run a practical engineering After-Action Review across recent sessions: diagnose why certain tasks stalled, got interrupted, or triggered repeated tool errors, and examine how your 24-hour work rhythm (especially `00:00–05:00` late-night sessions vs. daytime peaks) affects delivery quality.

## Fast Two-Stage Workflow

1. **Start from the Pre-packed Layer-1 Briefing below**:
   - Authoritative 24-hour rhythm blocks, strict `00:00–05:00` late-night totals, tool error rates, stalled topics, and AAR-ranked anomaly candidates (late-night, stalled, interrupted, failed) are already pre-packed.
   - **Do NOT call `stats`, `list_topics`, or `overview` again.**
   - **Never run shell commands, `sqlite3`, or scripts** — rely strictly on `idid` MCP tools.
   - Always cite exact `00:00–05:00` numbers and error rates verbatim from the briefing.
2. **Targeted drill-down on 4–6 sessions**:
   - Pick **4–6 highest-signal candidate `sessionId`s** (late-night `00:00–05:00` threads, stalled/interrupted sessions, or high tool-error threads, plus 1 smooth daytime benchmark if helpful).
   - Call `read_session(sessionId, mode: "dialogue", maxChars: 8000)` on those picks (total MCP read calls within **4–8 calls**) to identify root causes (environment friction, vague scope, fatigue, or missing verification probes).
3. **Save via `write_insight`**:
   - Set `kind: "insight:aar"` and pass the exact `periodStart` / `periodEnd` from the briefing.
   - Attach valid `spans` pointing to the 3–6 real sessions actually cited.

## Output Structure

- Write **3–4 focused observations**. **Never write dense multi-sentence walls of text.** Format every observation strictly as:
  - `### <Clear blocker or rhythm takeaway>`
  - **1 short takeaway sentence** (≤ 35 Chinese chars / ≤ 22 English words).
  - **2 short bullet examples** (`- ...`, each ≤ 40 Chinese chars / ≤ 25 English words) grounded in real failed/interrupted/late-night sessions and exact briefing stats.
  - **1 standalone action line** starting with `→ Try this:` (English) or `→ 怎么做：` (Chinese), ≤ 45 Chinese chars / ≤ 25 English words, with one realistic anti-blocker or schedule boundary habit.
- End with an actionable checklist:
  - English heading: `## Action Checklist`
  - Chinese heading: `## 本周期行动清单`
  - 3–5 concrete guardrails to cut friction and protect peak-clarity hours next week.

## Language & Tone Rule

- Write in the requested language (or match the user's conversation language).
- **English**: calm, honest, practical engineering prose — root causes and crisp habits, zero preachy tone or buzzwords.
- **Chinese**: 自然短句大白话三段体，客观复盘卡点与深夜节律，给出能立刻照做的防卡死习惯，禁用生硬黑话与说教感。
