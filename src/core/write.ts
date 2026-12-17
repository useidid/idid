import { randomUUID } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { AGENTS } from '../config.ts';
import { removeSession } from '../privacy.ts';
import { all, get, transaction } from '../schema.ts';
import type {
  Agent,
  AnnotationBody,
  Insight,
  InsightBasis,
  Ms,
  ScopeFilter,
  Source,
  Span,
  Topic,
  TopicProgressMilestone,
  TopicProgressPayload,
  TopicProgressRecord,
  TopicStatus,
  WorkScope,
} from '../types.ts';
import { InputError } from '../errors.ts';
import { spanBounds } from './read.ts';

// What the user wrote always stands. A writer with source 'rule' or 'model'
// replaces only rows that are not the user's, and its writes carry a run id so
// that they can be taken back. A write with source 'user' carries none.

const TOPIC_COLUMNS = 'id, parent_id AS parentId, name, status, scope, source, created_at AS createdAt';
const MAX_TOPIC_DEPTH = 3;

function topicAncestorDepth(db: DatabaseSync, parentId: string | null): number {
  let depth = 0;
  let cur = parentId;
  const seen = new Set<string>();
  while (cur !== null && !seen.has(cur)) {
    seen.add(cur);
    const row = get<{ parentId: string | null }>(db, 'SELECT parent_id AS parentId FROM topics WHERE id = ?', cur);
    if (!row) break;
    depth += 1;
    cur = row.parentId;
  }
  return depth;
}

function topicSubtreeHeight(db: DatabaseSync, rootId: string): number {
  const row = get<{ maxDepth: number }>(
    db,
    `WITH RECURSIVE tree(id, lvl) AS (
       SELECT id, 1 FROM topics WHERE id = ?
       UNION ALL
       SELECT t.id, tree.lvl + 1 FROM topics t JOIN tree ON t.parent_id = tree.id
     )
     SELECT MAX(lvl) AS maxDepth FROM tree`,
    rootId,
  );
  return Number(row?.maxDepth ?? 1);
}

interface SavedTopicLinkRow {
  id: string;
  topicId: string;
  sessionId: string;
  startTurnId: string | null;
  endTurnId: string | null;
  reason: string | null;
  source: Source;
  runId: string | null;
  createdAt: Ms;
}

type RunUndoSnapshot =
  | {
      kind: 'topic-delete' | 'topic-merge';
      deletedTopics: Topic[];
      reparentedChildren: { id: string; prevParentId: string | null }[];
      removedLinks: SavedTopicLinkRow[];
      movedLinks: { id: string; prevTopicId: string; prevRunId: string | null }[];
      promotedUserLinks: { id: string; prevSource: Source; prevRunId: string | null }[];
    }
  | {
      kind: 'topic-update';
      topicId: string;
      prev: { parentId: string | null; name: string; status: TopicStatus; scope?: WorkScope | null; source: Source };
    };

export interface RunMeta {
  undo?: RunUndoSnapshot;
  tokenUsage?: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    totalTokens: number;
    costUsd?: number | null;
  };
}

/**
 * Records that an analyzer looked at a session as it is now. The fingerprint
 * is what later tells whether the session changed since. A session whose last
 * turn is still running gets none: it is not in a state worth remembering.
 */
export function recordRun(
  db: DatabaseSync,
  run: { analyzer: string; engine: string; sessionId: string | null; meta?: RunMeta | null },
): string {
  const id = randomUUID();
  const session =
    run.sessionId === null
      ? undefined
      : get<{ fingerprint: string; lastStatus: string }>(
          db,
          'SELECT fingerprint, last_status AS lastStatus FROM session_overview WHERE session_id = ?',
          run.sessionId,
        );
  if (run.sessionId !== null && !session) throw new InputError(`session not found: ${run.sessionId}`);
  db.prepare(
    `INSERT INTO runs (id, analyzer, engine, session_id, input_fingerprint, created_at, meta)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    run.analyzer,
    run.engine,
    run.sessionId,
    session && session.lastStatus !== 'open' ? session.fingerprint : null,
    Date.now(),
    run.meta ? JSON.stringify(run.meta) : null,
  );
  return id;
}

export function setRunMeta(db: DatabaseSync, runId: string, patch: Partial<RunMeta>): void {
  const row = get<{ meta: string | null }>(db, 'SELECT meta FROM runs WHERE id = ?', runId);
  if (!row) return;
  let existing: RunMeta = {};
  if (row.meta) {
    try {
      existing = JSON.parse(row.meta) as RunMeta;
    } catch {
      existing = {};
    }
  }
  const merged: RunMeta = { ...existing, ...patch };
  db.prepare('UPDATE runs SET meta = ? WHERE id = ?').run(JSON.stringify(merged), runId);
}

// ---------------------------------------------------------------------------
// Topics
// ---------------------------------------------------------------------------

export interface TopicInput {
  /** Given: change this topic. Omitted: find the topic with this name under this parent, or create it. */
  id?: string;
  /** Optional deterministic id used only when creating a brand-new topic (e.g. demo seeding). */
  createId?: string;
  name?: string;
  parentId?: string | null;
  status?: TopicStatus;
  scope?: WorkScope | null;
  source: Source;
  /** Optional engine tag so automatic updates record an undoable run snapshot. */
  engine?: string;
}

export function upsertTopic(db: DatabaseSync, input: TopicInput): Topic {
  return transaction(db, () => {
    const byId = (id: string) =>
      get<Topic>(db, `SELECT ${TOPIC_COLUMNS} FROM topics WHERE id = ?`, id);
    const sibling = (parentId: string | null, name: string) =>
      get<Topic>(
        db,
        `SELECT ${TOPIC_COLUMNS} FROM topics WHERE COALESCE(parent_id, '') = ? AND name = ?`,
        parentId ?? '',
        name,
      );
    if (input.parentId != null && !byId(input.parentId)) {
      throw new InputError(`parent topic not found: ${input.parentId}`);
    }

    if (input.id === undefined) {
      if (!input.name) throw new InputError('a new topic needs a name');
      const existing = sibling(input.parentId ?? null, input.name);
      if (existing) return existing;
      const parentDepth = topicAncestorDepth(db, input.parentId ?? null);
      if (parentDepth + 1 > MAX_TOPIC_DEPTH) {
        throw new InputError(`topics can be nested at most ${MAX_TOPIC_DEPTH} levels deep`);
      }
      const id = input.createId ?? randomUUID();
      db.prepare(
        'INSERT INTO topics (id, parent_id, name, status, scope, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run(
        id,
        input.parentId ?? null,
        input.name,
        input.status ?? 'active',
        input.scope ?? null,
        input.source,
        Date.now(),
      );
      return byId(id)!;
    }

    const topic = byId(input.id);
    if (!topic) throw new InputError(`topic not found: ${input.id}`);
    if (topic.source === 'user' && input.source !== 'user') {
      throw new InputError(`topic "${topic.name}" was set by the user and can only be changed by them`);
    }
    const parentId = input.parentId === undefined ? topic.parentId : input.parentId;
    const name = input.name ?? topic.name;
    for (let above = parentId; above !== null; above = byId(above)!.parentId) {
      if (above === topic.id) throw new InputError('a topic cannot be placed under itself');
    }
    const nextTotalDepth = topicAncestorDepth(db, parentId) + topicSubtreeHeight(db, topic.id);
    if (nextTotalDepth > MAX_TOPIC_DEPTH) {
      throw new InputError(`topics can be nested at most ${MAX_TOPIC_DEPTH} levels deep`);
    }
    const taken = sibling(parentId, name);
    if (taken && taken.id !== topic.id) {
      throw new InputError(`a topic named "${name}" already exists there: ${taken.id}`);
    }
    const nextStatus = input.status ?? topic.status;
    const nextScope = input.scope === undefined ? topic.scope : input.scope;
    const changed =
      parentId !== topic.parentId ||
      name !== topic.name ||
      nextStatus !== topic.status ||
      nextScope !== topic.scope ||
      input.source !== topic.source;
    if (changed && input.source !== 'user' && input.engine) {
      recordRun(db, {
        analyzer: 'topic-update',
        engine: input.engine,
        sessionId: null,
        meta: {
          undo: {
            kind: 'topic-update',
            topicId: topic.id,
            prev: {
              parentId: topic.parentId,
              name: topic.name,
              status: topic.status,
              scope: topic.scope,
              source: topic.source,
            },
          },
        },
      });
    }
    db.prepare('UPDATE topics SET parent_id = ?, name = ?, status = ?, scope = ?, source = ? WHERE id = ?').run(
      parentId,
      name,
      nextStatus,
      nextScope,
      input.source,
      topic.id,
    );
    return byId(topic.id)!;
  });
}

/** Sets or clears a manual work/personal override on a single session. */
export function setSessionManualScope(
  db: DatabaseSync,
  sessionId: string,
  scope: WorkScope | null,
): { sessionId: string; manualScope: WorkScope | null } {
  const existing = get<{ id: string }>(db, 'SELECT id FROM sessions WHERE id = ?', sessionId);
  if (!existing) throw new InputError(`session not found: ${sessionId}`);
  db.prepare('UPDATE sessions SET manual_scope = ? WHERE id = ?').run(scope, sessionId);
  return { sessionId, manualScope: scope };
}

export interface IgnoredSessionItem {
  id: string;
  title: string | null;
  agent: Agent;
  host: string;
  project: string | null;
  startedAt: Ms;
  lastActiveAt: Ms;
  ownTurns: number;
  firstInput: string | null;
  ignoredSource: Source | null;
  ignoredAt: Ms | null;
}

export interface SetSessionIgnoredResult {
  sessionId: string;
  ignored: boolean;
  ignoredSource: Source | null;
  ignoredAt: Ms | null;
  runId: string | null;
  skipped?: string;
}

/**
 * Mutes or restores a single session without deleting raw data.
 * User actions (`source: 'user'`) always persist `ignored_source = 'user'` — even when restoring
 * (`ignored: false`) — so later automatic AI passes never re-ignore a session the user restored.
 */
export function setSessionIgnored(
  db: DatabaseSync,
  sessionId: string,
  opts: { ignored: boolean; source: Source; engine?: string },
): SetSessionIgnoredResult {
  return transaction(db, () => {
    const existing = get<{ id: string; ignored: number; ignoredSource: Source | null; ignoredAt: Ms | null }>(
      db,
      'SELECT id, ignored, ignored_source AS ignoredSource, ignored_at AS ignoredAt FROM sessions WHERE id = ?',
      sessionId,
    );
    if (!existing) throw new InputError(`session not found: ${sessionId}`);

    const byUser = opts.source === 'user';
    if (!byUser && existing.ignoredSource === 'user') {
      return {
        sessionId,
        ignored: existing.ignored === 1,
        ignoredSource: existing.ignoredSource,
        ignoredAt: existing.ignoredAt,
        runId: null,
        skipped: 'the user already decided ignore state for this session',
      };
    }

    if (opts.ignored) {
      const runId = byUser
        ? null
        : recordRun(db, { analyzer: 'ignore', engine: opts.engine ?? 'model', sessionId });
      const now = Date.now();
      db.prepare(
        `UPDATE sessions
            SET ignored = 1, ignored_source = ?, ignored_at = ?, ignored_run_id = ?
          WHERE id = ?`,
      ).run(opts.source, now, runId, sessionId);
      return {
        sessionId,
        ignored: true,
        ignoredSource: opts.source,
        ignoredAt: now,
        runId,
      };
    }

    const nextSource: Source | null = byUser ? 'user' : null;
    db.prepare(
      `UPDATE sessions
          SET ignored = 0, ignored_source = ?, ignored_at = NULL, ignored_run_id = NULL
        WHERE id = ?`,
    ).run(nextSource, sessionId);
    return {
      sessionId,
      ignored: false,
      ignoredSource: nextSource,
      ignoredAt: null,
      runId: null,
    };
  });
}

export function listIgnoredSessions(db: DatabaseSync, limit = 200): IgnoredSessionItem[] {
  return all<IgnoredSessionItem>(
    db,
    `WITH ignored_sessions AS (
       SELECT id, title, agent, host, COALESCE(repo_url, cwd) AS project,
              ignored_source AS ignoredSource, ignored_at AS ignoredAt
         FROM sessions
        WHERE kind = 'main' AND ignored = 1
     ),
     turn_agg AS (
       SELECT t.session_id AS sessionId,
              MIN(t.started_at) AS startedAt,
              MAX(COALESCE(t.ended_at, t.started_at)) AS lastActiveAt,
              COUNT(*) AS ownTurns
         FROM ignored_sessions ig
        CROSS JOIN turns t ON t.session_id = ig.id
        GROUP BY t.session_id
     )
     SELECT ig.id, ig.title, ig.agent, ig.host, ig.project,
            COALESCE(ta.startedAt, 0) AS startedAt,
            COALESCE(ta.lastActiveAt, 0) AS lastActiveAt,
            COALESCE(ta.ownTurns, 0) AS ownTurns,
            SUBSTR((SELECT input_text FROM turns WHERE session_id = ig.id AND initiator = 'human' ORDER BY idx ASC LIMIT 1), 1, 120) AS firstInput,
            ig.ignoredSource,
            ig.ignoredAt
       FROM ignored_sessions ig
       LEFT JOIN turn_agg ta ON ta.sessionId = ig.id
      ORDER BY COALESCE(ig.ignoredAt, 0) DESC, COALESCE(ta.lastActiveAt, 0) DESC, ig.id
      LIMIT ?`,
    limit,
  );
}

/** Releases manual protection on a topic so future automatic runs may maintain it again. */
export function unlockTopic(db: DatabaseSync, id: string): Topic {
  return transaction(db, () => {
    const topic = get<Topic>(db, `SELECT ${TOPIC_COLUMNS} FROM topics WHERE id = ?`, id);
    if (!topic) throw new InputError(`topic not found: ${id}`);
    if (topic.source === 'user') {
      db.prepare(`UPDATE topics SET source = 'model' WHERE id = ?`).run(id);
    }
    return get<Topic>(db, `SELECT ${TOPIC_COLUMNS} FROM topics WHERE id = ?`, id)!;
  });
}

/** Releases manual protection on a session's topic links so future automatic runs may reclassify it. */
export function unlockSessionTopicLinks(db: DatabaseSync, sessionId: string): { sessionId: string; unlocked: number } {
  return transaction(db, () => {
    if (!get(db, 'SELECT 1 FROM sessions WHERE id = ?', sessionId)) {
      throw new InputError(`session not found: ${sessionId}`);
    }
    const { changes } = db
      .prepare(`UPDATE topic_links SET source = 'model' WHERE session_id = ? AND source = 'user'`)
      .run(sessionId);
    return { sessionId, unlocked: Number(changes) };
  });
}

/**
 * Dismisses a topic from the "stalled" reminder until a newer main-session turn
 * occurs under this topic or any of its descendants.
 */
export function dismissStalledTopic(
  db: DatabaseSync,
  topicId: string,
): { topicId: string; dismissedLastActiveAt: Ms } {
  return transaction(db, () => {
    if (!get(db, 'SELECT 1 FROM topics WHERE id = ?', topicId)) {
      throw new InputError(`topic not found: ${topicId}`);
    }
    const latest = get<{ lastActiveAt: Ms | null }>(
      db,
      `WITH RECURSIVE descendants(id) AS (
         SELECT id FROM topics WHERE id = ?
         UNION ALL
         SELECT t.id FROM topics t JOIN descendants d ON t.parent_id = d.id
       )
       SELECT MAX(COALESCE(tn.ended_at, tn.started_at)) AS lastActiveAt
         FROM descendants d
         JOIN topic_links l ON l.topic_id = d.id
         JOIN sessions s ON s.id = l.session_id AND s.kind = 'main' AND s.ignored = 0
         JOIN turns tn ON tn.session_id = s.id`,
      topicId,
    );
    const now = Date.now();
    const dismissedLastActiveAt = latest?.lastActiveAt ?? now;
    db.prepare(
      `INSERT INTO stalled_dismissals (topic_id, dismissed_last_active_at, dismissed_at)
       VALUES (?, ?, ?)
       ON CONFLICT(topic_id) DO UPDATE SET
         dismissed_last_active_at = excluded.dismissed_last_active_at,
         dismissed_at = excluded.dismissed_at`,
    ).run(topicId, dismissedLastActiveAt, now);
    return { topicId, dismissedLastActiveAt };
  });
}

export interface MergeTopicsResult {
  sourceTopicId: string;
  targetTopicId: string;
  movedLinks: number;
  deduplicatedLinks: number;
  movedChildren: number;
  runId: string | null;
}

/**
 * Merges `sourceTopicId` into `targetTopicId`:
 * - Migrates `topic_links` deduplicating by `(session_id, start_turn_id, end_turn_id)` and preserving `source = 'user'`.
 * - Reparents direct child topics under `targetTopicId` (merging same-named children, rejecting cycles and depth > 3).
 * - Deletes the merged `sourceTopicId` row.
 */
export function mergeTopics(
  db: DatabaseSync,
  input: { sourceTopicId: string; targetTopicId: string; source: Source; engine: string },
): MergeTopicsResult {
  return transaction(db, () => {
    const byId = (id: string) =>
      get<Topic>(db, `SELECT ${TOPIC_COLUMNS} FROM topics WHERE id = ?`, id);
    if (input.sourceTopicId === input.targetTopicId) {
      throw new InputError('cannot merge a topic into itself');
    }
    const src = byId(input.sourceTopicId);
    if (!src) throw new InputError(`source topic not found: ${input.sourceTopicId}`);
    const tgt = byId(input.targetTopicId);
    if (!tgt) throw new InputError(`target topic not found: ${input.targetTopicId}`);
    if (src.source === 'user' && input.source !== 'user') {
      throw new InputError(`topic "${src.name}" was set by the user and cannot be merged automatically`);
    }

    // Disallow merging an ancestor into one of its descendants (would create a cycle).
    for (let above: string | null = tgt.parentId; above !== null; above = byId(above)?.parentId ?? null) {
      if (above === src.id) {
        throw new InputError('cannot merge a topic into one of its subtopics');
      }
    }

    // Verify resulting depth when src's children move under tgt.
    const directChildren = all<Topic>(
      db,
      `SELECT ${TOPIC_COLUMNS} FROM topics WHERE parent_id = ? ORDER BY name, id`,
      src.id,
    );
    const targetDepth = topicAncestorDepth(db, tgt.id);
    for (const child of directChildren) {
      const childHeight = topicSubtreeHeight(db, child.id);
      if (targetDepth + childHeight > MAX_TOPIC_DEPTH) {
        throw new InputError(
          `merging "${src.name}" into "${tgt.name}" would exceed the maximum ${MAX_TOPIC_DEPTH}-level depth`,
        );
      }
    }

    const runId =
      input.source === 'user'
        ? null
        : recordRun(db, { analyzer: 'topic-merge', engine: input.engine, sessionId: null });

    let movedLinks = 0;
    let deduplicatedLinks = 0;
    let movedChildren = 0;

    const deletedTopics: Topic[] = [];
    const reparentedChildren: { id: string; prevParentId: string | null }[] = [];
    const removedLinks: SavedTopicLinkRow[] = [];
    const movedLinkUndo: { id: string; prevTopicId: string; prevRunId: string | null }[] = [];
    const promotedUserLinks: { id: string; prevSource: Source; prevRunId: string | null }[] = [];

    const migrateLinksBetween = (fromId: string, toId: string) => {
      const srcLinks = all<SavedTopicLinkRow>(
        db,
        `SELECT id, topic_id AS topicId, session_id AS sessionId, start_turn_id AS startTurnId,
                end_turn_id AS endTurnId, reason, source, run_id AS runId, created_at AS createdAt
           FROM topic_links WHERE topic_id = ?`,
        fromId,
      );
      for (const link of srcLinks) {
        const existing = get<{ id: string; source: Source; runId: string | null }>(
          db,
          `SELECT id, source, run_id AS runId FROM topic_links
            WHERE topic_id = ? AND session_id = ? AND start_turn_id IS ? AND end_turn_id IS ?
            LIMIT 1`,
          toId,
          link.sessionId,
          link.startTurnId,
          link.endTurnId,
        );
        if (existing) {
          if (link.source === 'user' && existing.source !== 'user') {
            promotedUserLinks.push({ id: existing.id, prevSource: existing.source, prevRunId: existing.runId });
            db.prepare(`UPDATE topic_links SET source = 'user', run_id = NULL WHERE id = ?`).run(existing.id);
          }
          removedLinks.push(link);
          db.prepare('DELETE FROM topic_links WHERE id = ?').run(link.id);
          deduplicatedLinks += 1;
        } else {
          movedLinkUndo.push({ id: link.id, prevTopicId: fromId, prevRunId: link.runId });
          if (link.source === 'user') {
            db.prepare('UPDATE topic_links SET topic_id = ? WHERE id = ?').run(toId, link.id);
          } else {
            db.prepare('UPDATE topic_links SET topic_id = ?, run_id = COALESCE(?, run_id) WHERE id = ?').run(
              toId,
              runId,
              link.id,
            );
          }
          movedLinks += 1;
        }
      }
    };

    const mergeSubtree = (fromId: string, toId: string) => {
      const fromTopic = byId(fromId);
      if (fromTopic) deletedTopics.push(fromTopic);
      migrateLinksBetween(fromId, toId);
      const kids = all<Topic>(
        db,
        `SELECT ${TOPIC_COLUMNS} FROM topics WHERE parent_id = ? ORDER BY name, id`,
        fromId,
      );
      for (const kid of kids) {
        const clash = get<Topic>(
          db,
          `SELECT ${TOPIC_COLUMNS} FROM topics WHERE parent_id = ? AND name = ?`,
          toId,
          kid.name,
        );
        if (clash && clash.id !== kid.id) {
          if (kid.source === 'user' && input.source !== 'user') {
            throw new InputError(`subtopic "${kid.name}" was set by the user and conflicts under "${tgt.name}"`);
          }
          mergeSubtree(kid.id, clash.id);
        } else {
          reparentedChildren.push({ id: kid.id, prevParentId: fromId });
          db.prepare('UPDATE topics SET parent_id = ? WHERE id = ?').run(toId, kid.id);
          movedChildren += 1;
        }
      }
      db.prepare('DELETE FROM topics WHERE id = ?').run(fromId);
    };

    mergeSubtree(src.id, tgt.id);

    if (runId) {
      setRunMeta(db, runId, {
        undo: {
          kind: 'topic-merge',
          deletedTopics,
          reparentedChildren,
          removedLinks,
          movedLinks: movedLinkUndo,
          promotedUserLinks,
        },
      });
    }

    return {
      sourceTopicId: src.id,
      targetTopicId: tgt.id,
      movedLinks,
      deduplicatedLinks,
      movedChildren,
      runId,
    };
  });
}

export function deleteTopic(
  db: DatabaseSync,
  input: {
    id: string;
    forceUnlink?: boolean;
    reassignToTopicId?: string | null;
    source?: Source;
    engine?: string;
  },
): {
  id: string;
  unlinkedSessions: number;
  reassignedSessions: number;
  reparentedChildren: number;
  runId: string | null;
} {
  return transaction(db, () => {
    const topic = get<Topic>(db, `SELECT ${TOPIC_COLUMNS} FROM topics WHERE id = ?`, input.id);
    if (!topic) throw new InputError(`topic not found: ${input.id}`);
    const effectiveSource: Source = input.source ?? 'user';
    if (effectiveSource !== 'user' && topic.source === 'user') {
      throw new InputError(`topic "${topic.name}" was set by the user and cannot be deleted automatically`);
    }

    const reassignTargetId = input.reassignToTopicId?.trim() || null;
    if (reassignTargetId) {
      if (reassignTargetId === topic.id) {
        throw new InputError('cannot reassign sessions to the topic being deleted');
      }
      const target = get<Topic>(db, `SELECT ${TOPIC_COLUMNS} FROM topics WHERE id = ?`, reassignTargetId);
      if (!target) throw new InputError(`reassign target topic not found: ${reassignTargetId}`);
    }

    const existingLinks = all<SavedTopicLinkRow>(
      db,
      `SELECT id, topic_id AS topicId, session_id AS sessionId, start_turn_id AS startTurnId,
              end_turn_id AS endTurnId, reason, source, run_id AS runId, created_at AS createdAt
         FROM topic_links WHERE topic_id = ?`,
      topic.id,
    );
    const children = all<Topic>(
      db,
      `SELECT ${TOPIC_COLUMNS} FROM topics WHERE parent_id = ?`,
      topic.id,
    );

    if (effectiveSource !== 'user' && !reassignTargetId && existingLinks.some((l) => l.source === 'user')) {
      throw new InputError(
        `topic "${topic.name}" has sessions linked by the user; pass reassignToTopicId or let the user delete it`,
      );
    }

    if (!input.forceUnlink && ((!reassignTargetId && existingLinks.length > 0) || children.length > 0)) {
      throw new InputError(
        `topic "${topic.name}" still has ${existingLinks.length} linked sessions and ${children.length} subtopics; pass forceUnlink or reassignToTopicId to confirm deletion`,
      );
    }

    const runId =
      effectiveSource === 'user'
        ? null
        : recordRun(db, { analyzer: 'topic-delete', engine: input.engine ?? 'model', sessionId: null });

    let reparentedChildren = 0;
    const reparentedUndo: { id: string; prevParentId: string | null }[] = [];
    for (const child of children) {
      const clash = get<{ id: string }>(
        db,
        `SELECT id FROM topics WHERE COALESCE(parent_id, '') = ? AND name = ? AND id <> ?`,
        topic.parentId ?? '',
        child.name,
        child.id,
      );
      if (clash) {
        throw new InputError(`cannot promote subtopic "${child.name}" because a sibling with the same name already exists`);
      }
      reparentedUndo.push({ id: child.id, prevParentId: topic.id });
      db.prepare('UPDATE topics SET parent_id = ? WHERE id = ?').run(topic.parentId, child.id);
      reparentedChildren += 1;
    }

    let unlinkedSessions = 0;
    let reassignedSessions = 0;
    const removedLinks: SavedTopicLinkRow[] = [];
    const movedLinkUndo: { id: string; prevTopicId: string; prevRunId: string | null }[] = [];
    const promotedUserLinks: { id: string; prevSource: Source; prevRunId: string | null }[] = [];

    if (reassignTargetId) {
      for (const link of existingLinks) {
        const clash = get<{ id: string; source: Source; runId: string | null }>(
          db,
          `SELECT id, source, run_id AS runId FROM topic_links
            WHERE topic_id = ? AND session_id = ? AND start_turn_id IS ? AND end_turn_id IS ?
            LIMIT 1`,
          reassignTargetId,
          link.sessionId,
          link.startTurnId,
          link.endTurnId,
        );
        if (clash) {
          if (link.source === 'user' && clash.source !== 'user') {
            promotedUserLinks.push({ id: clash.id, prevSource: clash.source, prevRunId: clash.runId });
            db.prepare(`UPDATE topic_links SET source = 'user', run_id = NULL WHERE id = ?`).run(clash.id);
          }
          removedLinks.push(link);
          db.prepare('DELETE FROM topic_links WHERE id = ?').run(link.id);
          reassignedSessions += 1;
        } else {
          movedLinkUndo.push({ id: link.id, prevTopicId: topic.id, prevRunId: link.runId });
          if (link.source === 'user') {
            db.prepare('UPDATE topic_links SET topic_id = ? WHERE id = ?').run(reassignTargetId, link.id);
          } else {
            db.prepare('UPDATE topic_links SET topic_id = ?, run_id = COALESCE(?, run_id) WHERE id = ?').run(
              reassignTargetId,
              runId,
              link.id,
            );
          }
          reassignedSessions += 1;
        }
      }
    } else if (existingLinks.length > 0) {
      removedLinks.push(...existingLinks);
      const unlinked = db.prepare('DELETE FROM topic_links WHERE topic_id = ?').run(topic.id);
      unlinkedSessions = Number(unlinked.changes);
    }

    db.prepare('DELETE FROM topics WHERE id = ?').run(topic.id);

    if (runId) {
      setRunMeta(db, runId, {
        undo: {
          kind: 'topic-delete',
          deletedTopics: [topic],
          reparentedChildren: reparentedUndo,
          removedLinks,
          movedLinks: movedLinkUndo,
          promotedUserLinks,
        },
      });
    }

    return {
      id: topic.id,
      unlinkedSessions,
      reassignedSessions,
      reparentedChildren,
      runId,
    };
  });
}

export interface TopicCatalogEntry extends Topic {
  sessions: number;
  lastActiveAt: Ms | null;
  progressSummary: string | null;
  nextStep: string | null;
  recentSessions: {
    id: string;
    title: string | null;
    summary: string | null;
    lastActiveAt: Ms;
  }[];
}

export function listTopicsCatalog(
  db: DatabaseSync,
  opts: { status?: TopicStatus; recentLimit?: number } = {},
): TopicCatalogEntry[] {
  const base = listTopics(db, { status: opts.status });
  const recentLimit = opts.recentLimit ?? 8;
  const progressMap = listLatestTopicProgress(
    db,
    base.map((t) => t.id),
  );

  type CatalogSessionRow = {
    topicId: string;
    id: string;
    title: string | null;
    lastActiveAt: Ms;
    rawSummary: string | null;
    firstInput: string | null;
  };
  const rowsByTopic = new Map<string, CatalogSessionRow[]>();
  if (base.length > 0 && recentLimit > 0) {
    const allRows = all<CatalogSessionRow>(
      db,
      `WITH topic_sessions AS (
         SELECT DISTINCT l.topic_id AS topicId, s.id AS sessionId, s.title
           FROM topic_links l
           JOIN sessions s ON s.id = l.session_id AND s.kind = 'main' AND s.ignored = 0
          WHERE l.topic_id IN (SELECT value FROM json_each(?))
       ),
       linked_ids AS (
         SELECT DISTINCT sessionId FROM topic_sessions
       ),
       session_last AS (
         SELECT t.session_id AS sessionId, MAX(COALESCE(t.ended_at, t.started_at)) AS lastActiveAt
           FROM linked_ids li
          CROSS JOIN turns t ON t.session_id = li.sessionId
          GROUP BY t.session_id
       ),
       ranked AS (
         SELECT ts.topicId, ts.sessionId, ts.title, sl.lastActiveAt,
                ROW_NUMBER() OVER (PARTITION BY ts.topicId ORDER BY sl.lastActiveAt DESC, ts.sessionId) AS rn
           FROM topic_sessions ts
           JOIN session_last sl ON sl.sessionId = ts.sessionId
       )
       SELECT r.topicId, r.sessionId AS id, r.title, r.lastActiveAt,
              (SELECT a.value FROM annotations a
                WHERE a.session_id = r.sessionId AND a.kind = 'summary' AND a.start_turn_id IS NULL AND a.end_turn_id IS NULL
                ORDER BY a.source = 'user' DESC, a.created_at DESC, a.rowid DESC LIMIT 1) AS rawSummary,
              SUBSTR((SELECT input_text FROM turns WHERE session_id = r.sessionId AND initiator = 'human' ORDER BY idx ASC LIMIT 1), 1, 90) AS firstInput
         FROM ranked r
        WHERE r.rn <= ?
        ORDER BY r.topicId, r.rn`,
      JSON.stringify(base.map((t) => t.id)),
      recentLimit,
    );
    for (const row of allRows) {
      let list = rowsByTopic.get(row.topicId);
      if (!list) rowsByTopic.set(row.topicId, (list = []));
      list.push(row);
    }
  }

  return base.map((t) => {
    const rows = rowsByTopic.get(t.id) ?? [];
    const prog = progressMap.get(t.id);
    return {
      ...t,
      lastActiveAt: rows[0]?.lastActiveAt ?? null,
      progressSummary: prog?.summary ?? null,
      nextStep: prog?.nextStep ?? null,
      recentSessions: rows.map((r) => {
        let summary: string | null = null;
        if (r.rawSummary) {
          try {
            summary = (JSON.parse(r.rawSummary) as { text?: string }).text ?? null;
          } catch {
            summary = null;
          }
        }
        return {
          id: r.id,
          title: r.title ?? r.firstInput,
          summary,
          lastActiveAt: r.lastActiveAt,
        };
      }),
    };
  });
}

export function listTopics(
  db: DatabaseSync,
  opts: { status?: TopicStatus } = {},
): (Topic & { sessions: number })[] {
  return all(
    db,
    `SELECT ${TOPIC_COLUMNS},
            (SELECT COUNT(DISTINCT l.session_id)
               FROM topic_links l
               JOIN sessions s ON s.id = l.session_id
              WHERE l.topic_id = topics.id AND s.ignored = 0) AS sessions
       FROM topics WHERE ? IS NULL OR status = ? ORDER BY name, id`,
    opts.status ?? null,
    opts.status ?? null,
  );
}

// ---------------------------------------------------------------------------
// Topic links
// ---------------------------------------------------------------------------

export interface LinksInput {
  /** For each session, the complete set of links it should have. An empty set unlinks it. */
  sessions: {
    sessionId: string;
    links: { topicId: string; startTurnId?: string | null; endTurnId?: string | null; reason?: string }[];
    /** Optional: mute an unmistakably empty/broken throwaway noise session (undoable via runId; respects user lock). */
    ignore?: boolean;
  }[];
  source: Source;
  /** Who did the reasoning, for the run record. Unused when the source is 'user'. */
  engine: string;
}

export interface LinksResult {
  sessionId: string;
  runId: string | null;
  written: number;
  ignored?: boolean;
  /** Why nothing was written. */
  skipped?: string;
}

/**
 * Sets the topic links of each session given. The user's links replace
 * everything. Automatic links replace earlier automatic ones, and are not
 * written at all for a session the user has linked by hand.
 */
export function setTopicLinks(db: DatabaseSync, input: LinksInput): LinksResult[] {
  return transaction(db, () => {
    const topicExists = db.prepare('SELECT 1 FROM topics WHERE id = ?');
    const insert = db.prepare(
      `INSERT INTO topic_links
         (id, topic_id, session_id, start_turn_id, end_turn_id, reason, source, run_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    return input.sessions.map(({ sessionId, links, ignore }): LinksResult => {
      if (ignore === true) {
        const sess = get<{ id: string; ignoredSource: Source | null }>(
          db,
          'SELECT id, ignored_source AS ignoredSource FROM sessions WHERE id = ?',
          sessionId,
        );
        if (!sess) throw new InputError(`session not found: ${sessionId}`);
        const byUser = input.source === 'user';
        const runId = byUser ? null : recordRun(db, { analyzer: 'topics', engine: input.engine, sessionId });
        if (
          !byUser &&
          (sess.ignoredSource === 'user' ||
            get(db, `SELECT 1 FROM topic_links WHERE session_id = ? AND source = 'user'`, sessionId))
        ) {
          return { sessionId, runId, written: 0, skipped: 'the user protected or linked this session by hand' };
        }
        db.prepare(`DELETE FROM topic_links WHERE session_id = ? ${byUser ? '' : "AND source <> 'user'"}`).run(
          sessionId,
        );
        db.prepare(
          `UPDATE sessions
              SET ignored = 1, ignored_source = ?, ignored_at = ?, ignored_run_id = ?
            WHERE id = ?`,
        ).run(input.source, Date.now(), runId, sessionId);
        return { sessionId, runId, written: 0, ignored: true };
      }

      const spans = links.map((link) => {
        if (!topicExists.get(link.topicId)) throw new InputError(`topic not found: ${link.topicId}`);
        const span = { sessionId, startTurnId: link.startTurnId ?? null, endTurnId: link.endTurnId ?? null };
        spanBounds(db, span);
        return span;
      });
      const byUser = input.source === 'user';
      const runId = byUser ? null : recordRun(db, { analyzer: 'topics', engine: input.engine, sessionId });
      if (!byUser && get(db, `SELECT 1 FROM topic_links WHERE session_id = ? AND source = 'user'`, sessionId)) {
        return { sessionId, runId, written: 0, skipped: 'the user linked this session by hand' };
      }
      db.prepare(
        `DELETE FROM topic_links WHERE session_id = ? ${byUser ? '' : "AND source <> 'user'"}`,
      ).run(sessionId);
      links.forEach((link, i) => {
        insert.run(
          randomUUID(),
          link.topicId,
          sessionId,
          spans[i]!.startTurnId,
          spans[i]!.endTurnId,
          link.reason ?? null,
          input.source,
          runId,
          Date.now(),
        );
      });
      return { sessionId, runId, written: links.length };
    });
  });
}

// ---------------------------------------------------------------------------
// Annotations
// ---------------------------------------------------------------------------

export type AnnotationInput = Span & AnnotationBody & { source: Source; engine: string };

/**
 * Writes the summary or the outcome of a span. There is one per kind and span:
 * the new one replaces it, unless the one there is the user's and this is not.
 */
export function writeAnnotation(
  db: DatabaseSync,
  input: AnnotationInput,
): { id: string | null; runId: string | null; skipped?: string } {
  return transaction(db, () => {
    spanBounds(db, input);
    const target = [input.kind, input.sessionId, input.startTurnId, input.endTurnId] as const;
    const onTarget = 'kind = ? AND session_id = ? AND start_turn_id IS ? AND end_turn_id IS ?';
    const byUser = input.source === 'user';
    const runId = byUser
      ? null
      : recordRun(db, { analyzer: input.kind, engine: input.engine, sessionId: input.sessionId });
    if (!byUser && get(db, `SELECT 1 FROM annotations WHERE ${onTarget} AND source = 'user'`, ...target)) {
      return { id: null, runId, skipped: 'the user wrote this one by hand' };
    }
    db.prepare(`DELETE FROM annotations WHERE ${onTarget}`).run(...target);
    const id = randomUUID();
    db.prepare(
      `INSERT INTO annotations
         (id, kind, session_id, start_turn_id, end_turn_id, value, source, run_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, ...target, JSON.stringify(input.value), input.source, runId, Date.now());
    return { id, runId };
  });
}

// ---------------------------------------------------------------------------
// Insights
// ---------------------------------------------------------------------------

export interface InsightInput {
  id?: string;
  kind: Insight['kind'];
  scope?: ScopeFilter;
  periodStart: Ms;
  periodEnd: Ms;
  body: string;
  basis: InsightBasis;
  source: 'model' | 'user';
  engine: string;
}

/** Adds a report. Reports are never changed: writing one for the same period adds another. */
export function writeInsight(db: DatabaseSync, input: InsightInput): { id: string; runId: string | null } {
  return transaction(db, () => {
    for (const span of input.basis.spans) spanBounds(db, span);
    const runId =
      input.source === 'user'
        ? null
        : recordRun(db, { analyzer: input.kind, engine: input.engine, sessionId: null });
    const id = input.id ?? randomUUID();
    const scope: ScopeFilter = input.scope ?? 'all';
    db.prepare(
      `INSERT INTO insights (id, kind, scope, period_start, period_end, body, basis, source, run_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      input.kind,
      scope,
      input.periodStart,
      input.periodEnd,
      input.body,
      JSON.stringify(input.basis),
      input.source,
      runId,
      Date.now(),
    );
    return { id, runId };
  });
}

/**
 * The report to show for each period, newest period first: the user's latest
 * version if they wrote one, otherwise the latest.
 */
export function listInsights(
  db: DatabaseSync,
  opts: { kind?: Insight['kind']; scope?: ScopeFilter; exactScope?: boolean; from?: Ms; to?: Ms; limit?: number } = {},
): Insight[] {
  const scopeFilter =
    opts.scope && (opts.exactScope || opts.scope !== 'all') ? opts.scope : null;
  const rows = all<Omit<Insight, 'basis'> & { basis: string }>(
    db,
    `SELECT id, kind, COALESCE(scope, 'all') AS scope, period_start AS periodStart, period_end AS periodEnd, body, basis, source,
            run_id AS runId, created_at AS createdAt
       FROM insights i
      WHERE (? IS NULL OR kind = ?)
        AND (? IS NULL OR COALESCE(scope, 'all') = ?)
        AND (? IS NULL OR period_end > ?)
        AND (? IS NULL OR period_start < ?)
        AND id = (SELECT id FROM insights v
                   WHERE v.kind = i.kind
                     AND COALESCE(v.scope, 'all') = COALESCE(i.scope, 'all')
                     AND v.period_start = i.period_start
                     AND v.period_end = i.period_end
                     AND COALESCE(json_extract(v.basis, '$.topicId'), '') = COALESCE(json_extract(i.basis, '$.topicId'), '')
                   ORDER BY v.source = 'user' DESC, v.created_at DESC, v.rowid DESC LIMIT 1)
      ORDER BY period_start DESC, kind, created_at DESC LIMIT ?`,
    opts.kind ?? null,
    opts.kind ?? null,
    scopeFilter,
    scopeFilter,
    opts.from ?? null,
    opts.from ?? null,
    opts.to ?? null,
    opts.to ?? null,
    opts.limit ?? -1,
  );
  return rows.map((row) => ({ ...row, basis: JSON.parse(row.basis) as InsightBasis }));
}

// ---------------------------------------------------------------------------
// Topic Progress Archive (stored in `insights` with kind = 'topic-progress')
// ---------------------------------------------------------------------------

function formatProgressBody(payload: TopicProgressPayload): string {
  const lines: string[] = [payload.summary.trim()];
  if (payload.nextStep && payload.nextStep.trim()) {
    lines.push('', `下一步：${payload.nextStep.trim()}`);
  }
  if (payload.milestones.length > 0) {
    lines.push('', '阶段脉络：');
    for (const m of payload.milestones) {
      lines.push(`- ${m.date} ${m.title}：${m.detail}`);
    }
  }
  return lines.join('\n').trim();
}

function parseProgressRow(row: {
  id: string;
  body: string;
  basis: string;
  source: 'model' | 'user';
  runId: string | null;
  createdAt: Ms;
}): TopicProgressRecord | null {
  try {
    const basis = JSON.parse(row.basis) as InsightBasis;
    if (!basis.topicId) return null;
    const progress = basis.progress;
    return {
      id: row.id,
      topicId: basis.topicId,
      summary: progress?.summary ?? row.body,
      nextStep: progress?.nextStep ?? null,
      milestones: Array.isArray(progress?.milestones) ? progress.milestones : [],
      source: row.source,
      runId: row.runId,
      createdAt: row.createdAt,
    };
  } catch {
    return null;
  }
}

export function writeTopicProgress(
  db: DatabaseSync,
  input: {
    id?: string;
    topicId: string;
    summary: string;
    nextStep?: string | null;
    milestones?: TopicProgressMilestone[];
    source: 'model' | 'user';
    engine: string;
    timezone?: string;
    force?: boolean;
  },
): { id: string; runId: string | null; skipped?: string } {
  return transaction(db, () => {
    const topic = get<Topic>(db, `SELECT ${TOPIC_COLUMNS} FROM topics WHERE id = ?`, input.topicId);
    if (!topic) throw new InputError(`topic not found: ${input.topicId}`);
    const summary = input.summary.trim();
    if (!summary) throw new InputError('summary is required');
    const nextStep = input.nextStep?.trim() ? input.nextStep.trim() : null;

    const cleanMilestones: TopicProgressMilestone[] = [];
    const spans: Span[] = [];
    const seenSpanKeys = new Set<string>();
    for (const raw of input.milestones ?? []) {
      const title = raw.title?.trim();
      const detail = raw.detail?.trim() ?? '';
      const date = raw.date?.trim() ?? '';
      if (!title) continue;
      let validSessionId: string | null = null;
      let validTurnId: string | null = null;
      if (raw.sessionId) {
        try {
          spanBounds(db, {
            sessionId: raw.sessionId,
            startTurnId: raw.turnId ?? null,
            endTurnId: raw.turnId ?? null,
          });
          validSessionId = raw.sessionId;
          validTurnId = raw.turnId ?? null;
        } catch {
          // If turnId was slightly off, verify at least sessionId exists before attaching
          try {
            spanBounds(db, { sessionId: raw.sessionId, startTurnId: null, endTurnId: null });
            validSessionId = raw.sessionId;
          } catch {
            validSessionId = null;
          }
        }
      }
      if (validSessionId) {
        const key = `${validSessionId}|${validTurnId ?? ''}`;
        if (!seenSpanKeys.has(key)) {
          seenSpanKeys.add(key);
          spans.push({ sessionId: validSessionId, startTurnId: validTurnId, endTurnId: validTurnId });
        }
      }
      cleanMilestones.push({
        date,
        title,
        detail,
        ...(validSessionId ? { sessionId: validSessionId } : {}),
        ...(validTurnId ? { turnId: validTurnId } : {}),
      });
    }

    // If the currently active progress archive was written manually by the user,
    // automatic model runs skip unless the user explicitly requested a forced refresh (still undoable).
    if (input.source !== 'user' && !input.force) {
      const current = getTopicProgress(db, input.topicId);
      if (current?.source === 'user') {
        return { id: '', runId: null, skipped: 'the user wrote this topic progress by hand' };
      }
    }

    const payload: TopicProgressPayload = { summary, nextStep, milestones: cleanMilestones };
    const basis: InsightBasis = {
      spans,
      stats: {
        timezone: input.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
        presenceGapMinutes: 10,
      },
      topicId: input.topicId,
      progress: payload,
    };

    const now = Date.now();
    const runId =
      input.source === 'user'
        ? null
        : recordRun(db, { analyzer: 'topic-progress', engine: input.engine, sessionId: null });
    const id = input.id ?? randomUUID();
    db.prepare(
      `INSERT INTO insights (id, kind, period_start, period_end, body, basis, source, run_id, created_at)
       VALUES (?, 'topic-progress', ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, now, now, formatProgressBody(payload), JSON.stringify(basis), input.source, runId, now);

    return { id, runId };
  });
}

export function unlockTopicProgress(
  db: DatabaseSync,
  topicId: string,
): { unlocked: boolean; progress: TopicProgressRecord | null } {
  return transaction(db, () => {
    if (!get(db, 'SELECT 1 FROM topics WHERE id = ?', topicId)) {
      throw new InputError(`topic not found: ${topicId}`);
    }
    const { changes } = db
      .prepare(
        `UPDATE insights SET source = 'model'
          WHERE kind = 'topic-progress'
            AND json_extract(basis, '$.topicId') = ?
            AND source = 'user'`,
      )
      .run(topicId);
    return { unlocked: Number(changes) > 0, progress: getTopicProgress(db, topicId) };
  });
}

export function getTopicProgress(db: DatabaseSync, topicId: string): TopicProgressRecord | null {
  const row = get<{
    id: string;
    body: string;
    basis: string;
    source: 'model' | 'user';
    runId: string | null;
    createdAt: Ms;
  }>(
    db,
    `SELECT id, body, basis, source, run_id AS runId, created_at AS createdAt
       FROM insights
      WHERE kind = 'topic-progress' AND json_extract(basis, '$.topicId') = ?
      ORDER BY created_at DESC, rowid DESC
      LIMIT 1`,
    topicId,
  );
  return row ? parseProgressRow(row) : null;
}

export function listLatestTopicProgress(
  db: DatabaseSync,
  topicIds?: string[],
): Map<string, TopicProgressRecord> {
  const rows =
    topicIds && topicIds.length > 0
      ? all<{
          id: string;
          body: string;
          basis: string;
          source: 'model' | 'user';
          runId: string | null;
          createdAt: Ms;
        }>(
          db,
          `SELECT id, body, basis, source, run_id AS runId, created_at AS createdAt
             FROM insights
            WHERE kind = 'topic-progress'
              AND json_extract(basis, '$.topicId') IN (SELECT value FROM json_each(?))
            ORDER BY created_at ASC, rowid ASC`,
          JSON.stringify(topicIds),
        )
      : all<{
          id: string;
          body: string;
          basis: string;
          source: 'model' | 'user';
          runId: string | null;
          createdAt: Ms;
        }>(
          db,
          `SELECT id, body, basis, source, run_id AS runId, created_at AS createdAt
             FROM insights
            WHERE kind = 'topic-progress'
            ORDER BY created_at ASC, rowid ASC`,
        );

  const map = new Map<string, TopicProgressRecord>();
  for (const r of rows) {
    const parsed = parseProgressRow(r);
    if (parsed) map.set(parsed.topicId, parsed);
  }
  return map;
}

// ---------------------------------------------------------------------------
// Undo
// ---------------------------------------------------------------------------

/**
 * Takes back what a run wrote. Rows the run replaced do not come back, and the
 * session counts as not analysed again. Topics are kept: they carry no run.
 */
export function undoRun(
  db: DatabaseSync,
  runId: string,
): { topicLinks: number; annotations: number; insights: number } {
  return transaction(db, () => {
    const runRow = get<{ id: string; meta: string | null }>(
      db,
      'SELECT id, meta FROM runs WHERE id = ?',
      runId,
    );
    if (!runRow) throw new InputError(`run not found: ${runId}`);

    let undoMeta: RunUndoSnapshot | undefined;
    if (runRow.meta) {
      try {
        undoMeta = (JSON.parse(runRow.meta) as RunMeta).undo;
      } catch {
        undoMeta = undefined;
      }
    }

    const safeRunRef = (candidate: string | null): string | null => {
      if (!candidate || candidate === runId) return null;
      return get(db, 'SELECT 1 FROM runs WHERE id = ?', candidate) ? candidate : null;
    };

    if (undoMeta && (undoMeta.kind === 'topic-delete' || undoMeta.kind === 'topic-merge')) {
      const insertTopic = db.prepare(
        `INSERT OR IGNORE INTO topics (id, parent_id, name, status, scope, source, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const t of undoMeta.deletedTopics) {
        const parentExists = t.parentId === null || Boolean(get(db, 'SELECT 1 FROM topics WHERE id = ?', t.parentId));
        insertTopic.run(t.id, parentExists ? t.parentId : null, t.name, t.status, t.scope ?? null, t.source, t.createdAt);
      }

      for (const ch of undoMeta.reparentedChildren) {
        const parentExists =
          ch.prevParentId === null || Boolean(get(db, 'SELECT 1 FROM topics WHERE id = ?', ch.prevParentId));
        if (parentExists) {
          db.prepare('UPDATE topics SET parent_id = ? WHERE id = ?').run(ch.prevParentId, ch.id);
        }
      }

      let restoredLinks = 0;
      for (const mv of undoMeta.movedLinks) {
        if (!get(db, 'SELECT 1 FROM topics WHERE id = ?', mv.prevTopicId)) continue;
        const { changes } = db
          .prepare('UPDATE topic_links SET topic_id = ?, run_id = ? WHERE id = ?')
          .run(mv.prevTopicId, safeRunRef(mv.prevRunId), mv.id);
        restoredLinks += Number(changes);
      }

      for (const pr of undoMeta.promotedUserLinks) {
        db.prepare('UPDATE topic_links SET source = ?, run_id = ? WHERE id = ?').run(
          pr.prevSource,
          safeRunRef(pr.prevRunId),
          pr.id,
        );
      }

      const insertLink = db.prepare(
        `INSERT OR IGNORE INTO topic_links
           (id, topic_id, session_id, start_turn_id, end_turn_id, reason, source, run_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const lk of undoMeta.removedLinks) {
        if (!get(db, 'SELECT 1 FROM topics WHERE id = ?', lk.topicId)) continue;
        if (!get(db, 'SELECT 1 FROM sessions WHERE id = ?', lk.sessionId)) continue;
        const { changes } = insertLink.run(
          lk.id,
          lk.topicId,
          lk.sessionId,
          lk.startTurnId,
          lk.endTurnId,
          lk.reason,
          lk.source,
          safeRunRef(lk.runId),
          lk.createdAt,
        );
        restoredLinks += Number(changes);
      }

      // Clear any lingering run_id pointers before deleting the run row.
      db.prepare('UPDATE topic_links SET run_id = NULL WHERE run_id = ?').run(runId);
      db.prepare('UPDATE annotations SET run_id = NULL WHERE run_id = ?').run(runId);
      db.prepare('UPDATE insights SET run_id = NULL WHERE run_id = ?').run(runId);
      db.prepare('DELETE FROM runs WHERE id = ?').run(runId);
      return { topicLinks: restoredLinks, annotations: 0, insights: 0 };
    }

    if (undoMeta && undoMeta.kind === 'topic-update') {
      const cur = get<Topic>(db, `SELECT ${TOPIC_COLUMNS} FROM topics WHERE id = ?`, undoMeta.topicId);
      if (cur && cur.source !== 'user') {
        const parentExists =
          undoMeta.prev.parentId === null ||
          Boolean(get(db, 'SELECT 1 FROM topics WHERE id = ?', undoMeta.prev.parentId));
        const targetParent = parentExists ? undoMeta.prev.parentId : cur.parentId;
        const clash = get<{ id: string }>(
          db,
          `SELECT id FROM topics WHERE COALESCE(parent_id, '') = ? AND name = ? AND id <> ?`,
          targetParent ?? '',
          undoMeta.prev.name,
          cur.id,
        );
        if (!clash) {
          db.prepare('UPDATE topics SET parent_id = ?, name = ?, status = ?, scope = ?, source = ? WHERE id = ?').run(
            targetParent,
            undoMeta.prev.name,
            undoMeta.prev.status,
            undoMeta.prev.scope ?? null,
            undoMeta.prev.source,
            cur.id,
          );
        }
      }
      db.prepare('DELETE FROM runs WHERE id = ?').run(runId);
      return { topicLinks: 0, annotations: 0, insights: 0 };
    }

    const removed = (table: string) => {
      const { changes } = db.prepare(`DELETE FROM ${table} WHERE run_id = ? AND source <> 'user'`).run(runId);
      // A row the user has since made theirs stays, and no longer points at the run.
      db.prepare(`UPDATE ${table} SET run_id = NULL WHERE run_id = ?`).run(runId);
      return Number(changes);
    };
    const result = {
      topicLinks: removed('topic_links'),
      annotations: removed('annotations'),
      insights: removed('insights'),
    };
    db.prepare(
      `UPDATE sessions
          SET ignored = 0, ignored_source = NULL, ignored_at = NULL, ignored_run_id = NULL
        WHERE ignored_run_id = ? AND COALESCE(ignored_source, '') <> 'user'`,
    ).run(runId);
    db.prepare(`UPDATE sessions SET ignored_run_id = NULL WHERE ignored_run_id = ?`).run(runId);
    db.prepare('DELETE FROM runs WHERE id = ?').run(runId);
    return result;
  });
}

// ---------------------------------------------------------------------------
// Clear local index data for one (host, agent) without touching source apps
// ---------------------------------------------------------------------------

const SAFE_HOST_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export interface ClearHostAgentResult {
  removedSessions: number;
  removedTurns: number;
  removedCursors: number;
  removedMirror: boolean;
}

/**
 * Purges all sessions, turns, tool calls, topic links, annotations, and sync
 * cursors stored in idid's local SQLite for `(host, agent)`, plus any cached
 * remote mirror directory under `mirrorsDir/<host>/<agent>`.
 * Never reads, modifies, or deletes files in the source agent's own directories.
 */
export function clearHostAgent(
  db: DatabaseSync,
  opts: { host: string; agent: Agent; mirrorsDir?: string },
): ClearHostAgentResult {
  const host = opts.host.trim();
  if (!host) throw new InputError('host is required');
  if (!AGENTS.includes(opts.agent)) {
    throw new InputError(`unknown agent: ${String(opts.agent)}`);
  }

  const dbDone = transaction(db, () => {
    const sessions = all<{ id: string }>(
      db,
      'SELECT id FROM sessions WHERE host = ? AND agent = ?',
      host,
      opts.agent,
    );
    const turnCount = Number(
      get<{ n: number }>(
        db,
        `SELECT COUNT(*) AS n
           FROM turns t
           JOIN sessions s ON s.id = t.session_id
          WHERE s.host = ? AND s.agent = ?`,
        host,
        opts.agent,
      )?.n ?? 0,
    );
    for (const s of sessions) {
      removeSession(db, s.id);
    }
    const cursorChanges = Number(
      db.prepare('DELETE FROM sync_cursors WHERE host = ? AND agent = ?').run(host, opts.agent).changes,
    );
    return {
      removedSessions: sessions.length,
      removedTurns: turnCount,
      removedCursors: cursorChanges,
    };
  });

  if (dbDone.removedSessions > 0) {
    db.exec('VACUUM; PRAGMA wal_checkpoint(TRUNCATE);');
  }

  let removedMirror = false;
  if (opts.mirrorsDir && SAFE_HOST_NAME.test(host)) {
    const base = resolve(opts.mirrorsDir);
    const target = resolve(base, host, opts.agent);
    if (target.startsWith(`${base}${sep}`) && existsSync(target)) {
      rmSync(target, { recursive: true, force: true });
      removedMirror = true;
    }
  }

  return { ...dbDone, removedMirror };
}

export interface CompactDatabaseResult {
  clearedTurns: number;
  clearedTextBytes: number;
}

function isSqliteBusy(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { errcode?: unknown; errstr?: unknown; code?: unknown; message?: unknown };
  const primary = typeof e.errcode === 'number' ? e.errcode & 0xff : null;
  if (primary === 5 || primary === 6) return true;
  const text = `${String(e.errstr ?? '')} ${String(e.code ?? '')} ${String(e.message ?? '')}`;
  return /SQLITE_BUSY|SQLITE_LOCKED|database (is |schema is )?locked|database table is locked/i.test(text);
}

/**
 * Clears stored `input_text` on Codex `kind = 'system'` (guardian review) turns
 * while preserving turn rows, conclusions, tool calls, and token counts, then
 * checkpoints WAL and runs VACUUM to reclaim disk space. Manual CLI command only.
 */
export function compactDatabase(db: DatabaseSync): CompactDatabaseResult {
  try {
    const stats = get<{ count: number; bytes: number }>(
      db,
      `SELECT COUNT(*) AS count, COALESCE(SUM(LENGTH(CAST(input_text AS BLOB))), 0) AS bytes
         FROM turns
        WHERE input_text IS NOT NULL
          AND session_id IN (SELECT id FROM sessions WHERE agent = 'codex' AND kind = 'system')`,
    );
    const clearedTurns = Number(stats?.count ?? 0);
    const clearedTextBytes = Number(stats?.bytes ?? 0);
    if (clearedTurns > 0) {
      transaction(db, () => {
        db.exec(
          `UPDATE turns
              SET input_text = NULL
            WHERE input_text IS NOT NULL
              AND session_id IN (SELECT id FROM sessions WHERE agent = 'codex' AND kind = 'system')`,
        );
      });
    }
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    db.exec('VACUUM;');
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    return { clearedTurns, clearedTextBytes };
  } catch (err) {
    if (isSqliteBusy(err)) {
      throw new InputError('database is busy — stop any running idid server or sync and retry `idid compact`');
    }
    throw err;
  }
}
