---
name: auto-classify
description: Incrementally assign unclassified or newly updated AI sessions into a clean 2-level topic tree, add concise session summaries and outcomes, seed initial topic progress archives, and mark clearly completed concrete tasks as done while strictly preserving manual user edits.
readMode: overview
---

# Auto-Classify Sessions (Incremental Organization)

Use the connected `idid` MCP tools to perform a **restrained, clean, undoable** incremental classification pass.

## Steps

1. **Inspect existing structure**: Call `list_topics` first so existing top-level domains and topic names stay consistent — never create duplicate synonym categories.
2. **Fetch pending sessions**: Call `overview` with `only: "stale"`, `analyzer: "topics"` (plus `from` / `to` if specified). If more than 45 sessions are returned, prioritize the most recently active **40–45 sessions** in this batch.
3. **Decide topic assignment**:
   - Prefer existing topics. Only call `upsert_topic` when multiple related sessions clearly form a real theme. Keep a tidy **2-level tree** (`Domain / Concrete Topic`) with short, plain names.
   - Leave one-off trivial questions, single CLI lookups, or throwaway chats unclassified — **and still include them in `link_topics` with `links: []`** (e.g. `{ sessionId, links: [] }`) so they are stamped as reviewed and never re-fetched in subsequent batches.
   - Only call `read_session(mode: "dialogue")` when title + first/last inputs in `overview` are genuinely ambiguous.
4. **Batch-write links**: Call `link_topics` with a concise one-line `reason` for every assigned link, and `links: []` for intentionally skipped one-off sessions. Keep `source` as default `"model"` — manual user assignments are strictly preserved.
5. **Add concise session annotations**: For substantial multi-turn sessions, call `write_annotation` to store a 2–3 sentence `summary` (what was done and concluded) and `outcome` (`active` | `done` | `stalled`).
6. **Maintain topic status conservatively**:
   - **Long-lived domains / ongoing buckets** (e.g. `Customer Support Platform`, `Ops & On-Call`) stay `active` — never mark an entire bucket `done` just because one sub-task finished.
   - **Bounded concrete deliverables / specific incidents**: mark `status: "done"` via `upsert_topic` only when session conclusions explicitly confirm delivery or closure; when unsure, leave `active`.
   - Never alter topics with `source === "user"`.
7. **Seed initial progress for newly active topics**:
   - For newly created topics or active topics gaining major sessions without a progress archive yet (up to 1–5 key topics per batch), call `write_topic_progress` using the overview and summaries already read (no extra full-transcript rereads):
     - `summary`: 2 plain sentences on current status.
     - `nextStep`: 1 concrete next step (omit if clearly `done`).
     - `milestones`: 1–3 dated milestones with valid `sessionId` pointers.
   - Never overwrite `source === "user"` progress archives.
8. **Finish with a brief summary** (at most 3–4 lines): topics created, sessions classified, initial progress archives written, and any topics marked done or skipped.

## Language & Tone Rule

- Write all topic names, summaries, progress notes, and your final reply in the requested language (or match the user's conversation language).
- **English**: crisp, plain engineering phrasing — concise and concrete, zero buzzwords.
- **Chinese**: 简短自然的大白话，直接说做了什么、结论是什么，不用生硬简称或套话。
