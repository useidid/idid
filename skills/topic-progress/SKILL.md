---
name: topic-progress
description: Build or refresh a single topic's structured progress archive (current status summary, concrete next step, and dated milestones linked to source transcripts) and conservatively sync topic completion status.
readMode: dialogue
---

# Refresh Single Topic Progress Archive

Use the connected `idid` MCP tools to create a scannable **3-second status brief** for one topic, backed by clickable transcript evidence.

## Steps

1. **Read topic detail**: Call `get_topic_detail(topicId)` using the provided `topicId` (or look it up first with `list_topics` if only a name was given).
2. **Drill down selectively**:
   - Synthesize primarily from the session titles, existing summaries, first inputs, and final conclusions returned by `get_topic_detail` to stay fast and token-efficient.
   - Only call `read_session(sessionId, mode: "dialogue")` for the 1–3 most recent or pivotal sessions if their conclusions are missing or unclear.
3. **Write structured progress**: Call `write_topic_progress` with:
   - `topicId`: target topic ID (pass `force: true` only when the prompt explicitly states the user confirmed overwriting manual progress).
   - `summary`: 2–4 crisp, plain sentences explaining current status, shipped outcomes, and key takeaways.
   - `nextStep`: 1–2 concrete, actionable next steps or current blockers (omit or pass `null` when clearly finished).
   - `milestones`: 2–6 chronological milestones, each with `date` (`YYYY-MM-DD`), short `title`, 1-sentence `detail`, and valid `sessionId` (and optional `turnId`) pointing to the source session.
4. **Conservatively sync topic status**:
   - Only adjust status when `topic.source !== "user"`.
   - Keep long-lived domains/ongoing buckets `active`.
   - Mark bounded deliverables `done` via `upsert_topic` only when session conclusions explicitly confirm delivery; mark `stalled` only when work clearly stopped mid-way without closure.
5. **Reply in 2–3 concise lines** summarizing the updated status, next step, and any status change.

## Language & Tone Rule

- Match the requested language (or the user's conversation language).
- **English**: clear, direct engineering prose — concrete outcomes and blockers, zero filler.
- **Chinese**: 自然直白的大白话，讲清做成了什么、下一步干什么，不堆空话套话。
