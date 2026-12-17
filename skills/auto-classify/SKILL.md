---
name: auto-classify
description: Incrementally assign unclassified or newly updated AI sessions into a clean 2-level topic tree, add concise session summaries and outcomes, seed initial topic progress archives, and mark clearly completed concrete tasks as done while strictly preserving manual user edits.
readMode: overview
---

# Auto-Classify Sessions (Incremental Organization)

Use the connected `idid` MCP tools to perform a **restrained, clean, undoable** incremental classification pass.

## Steps

1. **Inspect existing structure**: Call `list_topics` first so existing top-level domains and topic names stay consistent — never create duplicate synonym categories.
2. **Read pending sessions**: If a pre-packed session list for this batch is already attached below the prompt, process those exact sessions directly **without calling `overview`** to fetch or paginate. Otherwise (for example, when running manually), call `overview` with `only: "stale"`, `analyzer: "topics"`, `limit: 45` (plus `from` / `to` if specified).
3. **Decide topic assignment**:
   - Prefer existing topics. Only call `upsert_topic` when multiple related sessions clearly form a real theme. Keep a tidy **2-level tree** (`Domain / Concrete Topic`) with short, plain names.
   - When Work/Personal separation is enabled (or `workScope` / topic `scope` is present):
     - Tag every concrete topic explicitly with `scope: "work"` or `"personal"` via `upsert_topic` — a mixed parent domain (e.g. `Dev Tooling`) may stay neutral (`scope: null`), but every child topic under it must be explicitly tagged `work` or `personal` so no subtree is left unscoped (never overwrite `source === "user"` topics).
     - Casual/personal chats (shopping comparisons, travel plans, movies, everyday chit-chat, hobby tinkering): never force them into work domains and do not create a topic for one-off casual chats — leave them unlinked (`links: []`) so they naturally fall into `personal` (hidden in Work-only view, kept in All/Personal).
     - Never assign a `personal` session into a `work` top-level domain or vice versa.
   - Leave one-off casual questions or throwaway chats unclassified — **and still include them in `link_topics` with `links: []`** (e.g. `{ sessionId, links: [] }`) so they are stamped as reviewed and never re-fetched in subsequent batches.
   - **Be extremely conservative with auto-ignore**: only pass `{ sessionId, links: [], ignore: true }` in `link_topics` for unmistakably empty/broken throwaway noise (e.g. a single 1-turn error/abort with no output, or a 10-second single-flag CLI lookup / single-word translation with zero real task value). Never ignore real work sessions or real personal chats; every auto-ignore stays undoable via `runId` and never overrides user-restored sessions.
   - Only call `read_session(mode: "dialogue")` when title + first/last inputs in the attached list or `overview` are genuinely ambiguous.
4. **Batch-write links**: Call `link_topics` with a concise one-line `reason` for every assigned link, `links: []` for intentionally skipped one-off/casual sessions, and `links: [], ignore: true` only for confirmed empty/broken 1-turn noise. Keep `source` as default `"model"` — manual user assignments and user-restored sessions are strictly preserved.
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
