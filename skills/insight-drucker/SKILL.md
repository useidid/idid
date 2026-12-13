---
name: insight-drucker
description: Drucker Time Audit × 80/20 reflection — compare human focus vs. AI agent time across topics and repositories to separate high-leverage workstreams from low-leverage busywork.
readMode: dialogue
---

# Time & Leverage (Drucker Time Audit × 80/20)

Apply Peter Drucker's *Know Thy Time* audit and the 80/20 principle to evaluate where human attention and AI agent time went, which workstreams delivered real leverage, and where scattered fragmentation or low-return chores crept in.

## Fast Two-Stage Workflow

1. **Start from the Pre-packed Layer-1 Briefing below**:
   - Authoritative focus time, agent time, leverage ratio, Top 10 topics/repos, active/stalled progress summaries, and ranked candidate sessions are already pre-packed.
   - **Do NOT call `stats`, `list_topics`, or `overview` again.**
   - **Never run shell commands, `sqlite3`, or scripts** — rely strictly on `idid` MCP tools.
   - Every percentage and duration you cite must match the briefing verbatim.
2. **Targeted drill-down on 4–6 sessions**:
   - Pick **4–6 representative `sessionId`s** covering: top mainline focus, highest AI leverage (long autonomous runs), and highest fragmentation / stalled drag.
   - Call `read_session(sessionId, mode: "dialogue", maxChars: 8000)` on those picks (keep total MCP read calls within **4–8 calls**) to verify real deliverables vs. busywork.
3. **Save via `write_insight`**:
   - Set `kind: "insight:drucker"` and pass the exact `periodStart` / `periodEnd` from the briefing.
   - Attach valid `spans` pointing to the 3–6 real sessions actually cited.

## Output Structure

- Write **3–4 focused observations**. **Never write dense multi-sentence walls of text.** Format every observation strictly as:
  - `### <Clear takeaway about focus, leverage, or fragmentation>`
  - **1 short takeaway sentence** (≤ 35 Chinese chars / ≤ 22 English words).
  - **2 short bullet examples** (`- ...`, each ≤ 40 Chinese chars / ≤ 25 English words) grounded in exact shares/hours and real sessions you inspected.
  - **1 standalone action line** starting with `→ Try this:` (English) or `→ 怎么做：` (Chinese), ≤ 45 Chinese chars / ≤ 25 English words, with one concrete delegation, focus-cap, or pruning decision.
- End with an actionable checklist:
  - English heading: `## Action Checklist`
  - Chinese heading: `## 本周期行动清单`
  - 3–5 concrete items for the next cycle (what to double down on, what to delegate to background agents, what to pause or close).

## Language & Tone Rule

- Write in the requested language (or match the user's conversation language).
- **English**: sharp, grounded, plain engineering prose — concrete evidence, zero management-consulting buzzwords.
- **Chinese**: 自然短句大白话三段体，数字直接说清、建议落到具体事情上，禁用空洞套话与生硬黑话。
