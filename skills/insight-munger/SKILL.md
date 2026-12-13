---
name: insight-munger
description: Munger Inversion × First Principles reflection — review key technical decision turning points, subtractive simplifications, and sunk-cost traps across major multi-turn sessions.
readMode: dialogue
---

# Decisions & Inversion (Munger Inversion × First Principles)

Apply Charlie Munger's inversion ("tell me where I'm going to die, so I'll never go there") and first-principles thinking to audit major technical decisions: highlight clean simplifications that paid off, spot sunk-cost loops or premature abstractions, and name one assumption worth challenging.

## Fast Two-Stage Workflow

1. **Start from the Pre-packed Layer-1 Briefing below**:
   - Exact totals, Top 10 topics/repos, active/stalled progress summaries, and multi-day / high-depth decision candidates are already pre-packed.
   - **Do NOT call `stats`, `list_topics`, or `overview` again.**
   - **Never run shell commands, `sqlite3`, or scripts** — rely strictly on `idid` MCP tools.
2. **Targeted drill-down on 4–6 sessions**:
   - Pick **4–6 highest-depth candidate `sessionId`s** (multi-day threads, major architecture designs, or tricky refactors/debug pivots).
   - Call `read_session(sessionId, mode: "dialogue", maxChars: 8000)` on those picks (total MCP read calls within **4–8 calls**) to inspect how decisions evolved and where complexity was added or removed.
3. **Save via `write_insight`**:
   - Set `kind: "insight:munger"` and pass the exact `periodStart` / `periodEnd` from the briefing.
   - Attach valid `spans` pointing to the 3–6 real sessions actually cited.

## Output Structure

- Write **3–4 focused observations**. **Never write dense multi-sentence walls of text.** Format every observation strictly as:
  - `### <Sharp decision insight — what simplification won or what trap to invert>`
  - **1 short takeaway sentence** (≤ 35 Chinese chars / ≤ 22 English words).
  - **2 short bullet examples** (`- ...`, each ≤ 40 Chinese chars / ≤ 25 English words) pointing to real architectural pivots or debugging loops you read.
  - **1 standalone action line** starting with `→ Try this:` (English) or `→ 怎么做：` (Chinese), ≤ 45 Chinese chars / ≤ 25 English words, with one concrete inversion check for future design choices.
- End with an actionable checklist:
  - English heading: `## Action Checklist`
  - Chinese heading: `## 本周期行动清单`
  - 3–5 concrete decision guardrails to apply before starting the next non-trivial task.

## Language & Tone Rule

- Write in the requested language (or match the user's conversation language).
- **English**: clear, candid, first-principles engineering prose — direct and specific, zero pseudo-philosophical fluff.
- **Chinese**: 自然短句大白话三段体，讲清真实方案取舍与反常识亮点，禁用故作高深或生硬黑话。
