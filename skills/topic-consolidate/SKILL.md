---
name: topic-consolidate
description: Audit and tidy the full topic tree — merge duplicate or synonym topics, split overly broad buckets, nest orphaned topics under clear parents, clean up empty auto-generated topics, and refresh progress archives for core active work while strictly respecting user-locked topics.
readMode: overview
---

# Organize & Consolidate Topic Tree

Use the connected `idid` MCP tools to clean up topic fragmentation across the whole workspace. Every change stays undoable via `runId`.

## Steps

1. **Inspect the full tree**: Call `list_topics` to review every topic's `id`, `parentId`, `status`, `source`, session count, and last activity.
2. **Respect user-locked items strictly**: Topics with `source === "user"` must never be renamed, deleted, or forcefully merged away without explicit user confirmation (you may still link new sessions into them or add children under them when sensible).
3. **Merge duplicates & synonyms**: Identify auto-generated (`source !== "user"`) topics covering the exact same workstream and call `merge_topics(sourceId, targetId)` to unify sessions and progress cleanly.
4. **Tidy hierarchy (max 2 levels)**:
   - Group loose concrete topics under 3–6 stable top-level domains using `upsert_topic(id, parentId)`.
   - When Work/Personal separation is enabled (or topic `scope`/`effectiveScope` is present):
     - Audit existing unscoped topics (`source !== "user"`) and backfill `scope: "work"` or `"personal"` via `upsert_topic` based on topic name, repositories, and linked sessions — do not leave leaf/child topics unscoped. For a mixed parent bucket (e.g. `Dev Tooling`), the parent may stay neutral (`scope: null`), but every child topic under it must be explicitly tagged `work` or `personal` (or moved under a clearly scoped parent). Strictly preserve `source === "user"` topics.
     - Keep casual/personal topics out of work domains; split mixed work/personal subtopics into matching top-level domains and never merge or move a `personal` topic under a `work` domain (or vice versa).
   - Split an overly broad catch-all bucket only when a distinct cluster of 3+ sessions clearly forms its own project.
5. **Clean empty noise topics**: Remove auto-generated topics (`source !== "user"`) with 0 sessions using `delete_topic`. Never delete topics that have sessions unless reassigning them cleanly via `reassignToTopicId`.
6. **Review statuses conservatively**: Mark clearly finished concrete deliverables `done`; keep ongoing domains `active`; never touch `source === "user"` statuses.
7. **Refresh progress archives**: For the top 6–10 most recently active or reorganized topics (skipping `source === "user"` progress), call `write_topic_progress(topicId, summary, nextStep, milestones)` with 2–4 crisp sentences, a concrete next step, and 2–5 dated milestones referencing valid `sessionId`s.
8. **Report concisely** (3–5 lines): counts of merges, moves, renames, deletions, and refreshed progress archives.

## Language & Tone Rule

- Match the requested language (or the user's conversation language) for all topic names, progress archives, and final summary.
- **English**: clear, direct, plain-spoken engineering phrasing with zero corporate buzzwords.
- **Chinese**: 自然大白话，命名前后一致、简洁好懂，不造生硬缩写。
