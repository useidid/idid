import { createInterface } from 'node:readline';
import type { DatabaseSync } from 'node:sqlite';
import type { Readable, Writable } from 'node:stream';
import pkg from '../package.json' with { type: 'json' };
import { humanInputs, overview, readSession } from './core/read.ts';
import { stats } from './core/stats.ts';
import {
  deleteTopic,
  listInsights,
  listTopics,
  listTopicsCatalog,
  mergeTopics,
  setTopicLinks,
  undoRun,
  upsertTopic,
  writeAnnotation,
  writeInsight,
  writeTopicProgress,
} from './core/write.ts';
import { searchMemory, topicDetail } from './core/web.ts';
import { loadConfig, resolvedScopeConfig } from './config.ts';
import type { ScopeConfig } from './config.ts';
import { InputError } from './errors.ts';
import { present } from './present.ts';
import { createScopeResolver } from './scope.ts';
import { parseTime, utcOffset } from './time.ts';
import { ALL_INSIGHT_KINDS, WRITABLE_INSIGHT_KINDS } from './types.ts';
import type { ScopeFilter } from './types.ts';

// A Model Context Protocol server over stdio, tools only. It wraps the core
// functions and adds nothing of its own beyond argument checks, defaults that
// keep answers short, and the shaping of results for a reader.
//
// Two generations of the protocol are served. Revision 2026-07-28 is stateless:
// every request names its revision in `_meta`, and `server/discover` describes
// the server. Earlier revisions open with an `initialize` handshake.

const MODERN_VERSION = '2026-07-28';
const LEGACY_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const META = 'io.modelcontextprotocol/';
const SERVER = { name: 'idid', version: pkg.version };
const DAY = 86_400_000;
const INSTRUCTIONS =
  'idid holds the sessions the user had with AI coding agents, collected on their machine. ' +
  'Find sessions with overview, read one with read_session at the depth you need, and take ' +
  'every count, duration and share from stats instead of working it out. Topics, links, ' +
  'summaries and reports you write are kept apart from what the user wrote by hand, which ' +
  'always wins; undo_run takes your writes back.';

type Json = Record<string, unknown>;
type JsonType = 'string' | 'number' | 'integer' | 'boolean' | 'array' | 'object' | 'null';

interface Schema {
  type?: JsonType | JsonType[];
  description?: string;
  enum?: readonly unknown[];
  properties?: Record<string, Schema>;
  required?: readonly string[];
  items?: Schema;
  additionalProperties?: false;
}

interface Context {
  db: DatabaseSync;
  timezone: string;
  /** Who is calling, for run records. */
  engine: string;
  scopeConfig: ScopeConfig;
}

interface Tool {
  name: string;
  description: string;
  inputSchema: Schema;
  // Arguments have been checked against inputSchema by the time this runs.
  run(args: Record<string, any>, context: Context): unknown;
}

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function isType(type: JsonType, value: unknown): boolean {
  if (type === 'null') return value === null;
  if (type === 'array') return Array.isArray(value);
  if (type === 'object') return isObject(value);
  if (type === 'integer') return Number.isInteger(value);
  return typeof value === type;
}

/** Checks tool arguments against the schema the tool advertises. */
function check(schema: Schema, value: unknown, path: string): void {
  const types = schema.type === undefined ? [] : [schema.type].flat();
  if (types.length > 0 && !types.some((type) => isType(type, value))) {
    throw new InputError(`${path}: expected ${types.join(' or ')}`);
  }
  if (schema.enum && !schema.enum.includes(value)) {
    throw new InputError(`${path}: expected one of ${schema.enum.join(', ')}`);
  }
  if (schema.properties && isObject(value)) {
    for (const key of schema.required ?? []) {
      if (value[key] === undefined) throw new InputError(`${path}.${key}: required`);
    }
    for (const [key, item] of Object.entries(value)) {
      const property = schema.properties[key];
      if (!property) throw new InputError(`${path}.${key}: unknown argument`);
      check(property, item, `${path}.${key}`);
    }
  }
  if (schema.items && Array.isArray(value)) {
    value.forEach((item, i) => check(schema.items!, item, `${path}[${i}]`));
  }
}

const object = (properties: Record<string, Schema>, required: string[] = []): Schema => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});
const string = (description: string): Schema => ({ type: 'string', description });
const integer = (description: string): Schema => ({ type: 'integer', description });
const oneOf = (values: readonly string[], description: string): Schema => ({
  type: 'string',
  enum: values,
  description,
});

const SCOPE_FILTER = oneOf(
  ['all', 'work', 'personal'],
  'Optional work/personal scope filter. Default: all.',
);
const TZ = string('IANA time zone for reading and showing times. Default: the zone of this machine.');
const FILTER = {
  from: string('Start of the period: a date (2026-03-01) or a date-time.'),
  to: string('End of the period, not included. Default: now.'),
  agent: string('Only this agent, e.g. claude-code.'),
  host: string('Only this machine.'),
  project: string('Only sessions whose repository URL or working directory contains this text.'),
  topicId: string('Only what is linked to this topic or one of its subtopics.'),
  scope: SCOPE_FILTER,
  tz: TZ,
};
const SPAN = {
  startTurnId: string('First turn of the span. Default: the start of the session.'),
  endTurnId: string('Last turn of the span, included. Default: the end of the session.'),
};
const SOURCE = oneOf(
  ['model', 'user'],
  "Who decided this. 'user' only when the person asked for exactly this change: it then stands " +
    'against anything automatic. Default: model.',
);
// Keep single MCP replies compact enough to stay inline inside CLI harnesses without spilling to disk.
const MAX_CHARS = integer('Stop after about this many characters (keeps replies inline without CLI spill-to-file). Default 8000, at most 14000.');
const budgetOf = (args: Record<string, any>) => Math.max(1, Math.min(args.maxChars ?? 8000, 14_000));

function filterOf(args: Record<string, any>, timezone: string, db: DatabaseSync, scopeConfig: ScopeConfig) {
  const scope: ScopeFilter = args.scope === 'work' || args.scope === 'personal' ? args.scope : 'all';
  const sessionIds = scope !== 'all' ? createScopeResolver(db, scopeConfig).matchingSessionIds(scope) : undefined;
  return {
    from: args.from === undefined ? undefined : parseTime(args.from, timezone),
    to: args.to === undefined ? undefined : parseTime(args.to, timezone),
    agent: args.agent,
    host: args.host,
    project: args.project,
    topicId: args.topicId,
    ...(sessionIds !== undefined ? { sessionIds } : {}),
  };
}

/** The offset to continue from, or null when the page reached the end. */
const nextOffset = (offset: number, returned: number, total: number) =>
  offset + returned < total ? offset + returned : null;

const TOOLS: Tool[] = [
  {
    name: 'overview',
    description:
      'Lists sessions, most recently active first: title, project, times, turn counts, tokens, ' +
      'first and last input, last reply, topics, summary and outcome. Start here.',
    inputSchema: object({
      ...FILTER,
      only: oneOf(
        ['unlinked', 'stale'],
        'unlinked: sessions with no topic. stale: sessions that changed since they were last analysed, or never were.',
      ),
      analyzer: oneOf(['topics', 'summary', 'outcome'], "With only=stale: stale for this kind of analysis."),
      kind: oneOf(['main', 'subagent'], 'Default: main sessions.'),
      limit: integer('Sessions per page. Default 20, at most 50.'),
      offset: integer('Where the page starts: a nextOffset from the previous page.'),
      textLimit: integer('Longest excerpt of an input or reply. Default 100.'),
    }),
    run(args, { db, timezone, scopeConfig }) {
      const offset = args.offset ?? 0;
      const resolver = createScopeResolver(db, scopeConfig);
      const { total, sessions } = overview(db, {
        ...filterOf(args, timezone, db, scopeConfig),
        only: args.only,
        analyzer: args.analyzer,
        kind: args.kind,
        limit: Math.min(args.limit ?? 20, 50),
        offset,
        textLimit: args.textLimit ?? 100,
      });
      const enriched = resolver.hasScopeConfig
        ? sessions.map((s) => {
            const resolved = resolver.resolveSession(s.id);
            return resolved.scope ? { ...s, workScope: resolved.scope } : s;
          })
        : sessions;
      return { total, nextOffset: nextOffset(offset, sessions.length, total), sessions: enriched };
    },
  },
  {
    name: 'search_sessions',
    description:
      'Searches topics (name), sessions (title, project, branch), and turns (input and closing reply) ' +
      'by keyword. Returns matching hits with excerpts, sessionId, and turnId so you can drill in with read_session.',
    inputSchema: object(
      {
        q: string('Keyword to search for (required, non-empty).'),
        limit: integer('Maximum hits to return. Default 20, at most 100.'),
        agent: FILTER.agent,
        host: FILTER.host,
        scope: SCOPE_FILTER,
      },
      ['q'],
    ),
    run(args, { db, scopeConfig }) {
      const q = String(args.q ?? '').trim();
      if (!q) throw new InputError('q must not be empty');
      const limit = Math.max(1, Math.min(args.limit ?? 20, 100));
      const scope: ScopeFilter = args.scope === 'work' || args.scope === 'personal' ? args.scope : 'all';
      return searchMemory(db, {
        q,
        limit,
        agent: args.agent,
        host: args.host,
        scope,
        scopeConfig,
      });
    },
  },
  {
    name: 'read_session',
    description:
      'Reads one session, including the history it inherited if it was forked (own=false). ' +
      'human_only: what the person typed. dialogue: that plus the closing reply of each turn. ' +
      'full_progress: every turn with intermediate replies and tool calls. ' +
      'When nextTurnId is set, call again with it as startTurnId.',
    inputSchema: object(
      {
        sessionId: string('A session id from overview.'),
        mode: oneOf(['human_only', 'dialogue', 'full_progress'], 'How much of each turn to return.'),
        ...SPAN,
        ownOnly: { type: 'boolean', description: 'Leave out inherited turns. Default false.' },
        maxChars: MAX_CHARS,
        textLimit: integer('Longest text returned for one field. Default 1200.'),
        toolLimit: integer('full_progress: most tool calls listed per turn; the counts always cover all. Default 8.'),
        tz: TZ,
      },
      ['sessionId', 'mode'],
    ),
    run(args, { db }) {
      return readSession(db, {
        sessionId: args.sessionId,
        mode: args.mode,
        startTurnId: args.startTurnId,
        endTurnId: args.endTurnId,
        ownOnly: args.ownOnly,
        textLimit: args.textLimit ?? 1200,
        budget: budgetOf(args),
        toolLimit: args.toolLimit ?? 8,
      });
    },
  },
  {
    name: 'read_human_inputs',
    description:
      'What the person typed in a period (or within specific sessionIds), oldest first, grouped by session. Each input is ' +
      'listed once even when forked sessions share it. Pass sessionId/sessionIds to drill directly into targeted sessions without paginating the whole database.',
    inputSchema: object({
      ...FILTER,
      sessionId: string('Optional single session ID to filter to.'),
      sessionIds: {
        type: 'array',
        description: 'Optional list of specific session IDs to read human inputs from (ideal for targeted drill-down).',
        items: string('A session id.'),
      },
      offset: integer('Where the page starts: a nextOffset from the previous page.'),
      maxChars: MAX_CHARS,
      textLimit: integer('Longest input returned. Default 280.'),
    }),
    run(args, { db, timezone, scopeConfig }) {
      const offset = args.offset ?? 0;
      const targetIds = [
        ...(typeof args.sessionId === 'string' && args.sessionId.trim() ? [args.sessionId.trim()] : []),
        ...(Array.isArray(args.sessionIds) ? (args.sessionIds as string[]).filter((s) => typeof s === 'string' && s.trim()) : []),
      ];
      const baseFilter = filterOf(args, timezone, db, scopeConfig);
      let finalSessionIds = baseFilter.sessionIds;
      if (targetIds.length > 0) {
        const uniqueTargets = [...new Set(targetIds)];
        if (finalSessionIds !== undefined) {
          const allowed = new Set(finalSessionIds);
          finalSessionIds = uniqueTargets.filter((id) => allowed.has(id));
        } else {
          finalSessionIds = uniqueTargets;
        }
      }
      const { total, inputs } = humanInputs(db, {
        ...baseFilter,
        ...(finalSessionIds !== undefined ? { sessionIds: finalSessionIds } : {}),
        offset,
        textLimit: args.textLimit ?? 280,
        budget: budgetOf(args),
      });
      return {
        total,
        nextOffset: nextOffset(offset, inputs.length, total),
        sessions: [...Map.groupBy(inputs, (input) => input.sessionId)].map(([sessionId, typed]) => ({
          sessionId,
          title: typed[0]!.title,
          project: typed[0]!.project,
          inputs: typed.map(({ turnId, startedAt, input }) => ({ turnId, startedAt, input })),
        })),
      };
    },
  },
  {
    name: 'stats',
    description:
      'Counts, tokens and time for a period, computed exactly: sessions, turns, inputs, tool ' +
      'calls by category, agent time, an estimate of the person\'s focus time, activity by day ' +
      'and by hour, and shares by project and by topic. Quote these numbers as they are.',
    inputSchema: object({
      ...FILTER,
      days: integer('Without from: the period is the last this many days. Default 30.'),
      presenceGapMinutes: integer(
        'Longest pause between two actions of the person that still counts as focus time. Default 10.',
      ),
      maxIdleGapMinutes: integer(
        'Longest stretch inside a turn with nothing happening (no tool call or subagent step starting or ' +
          'ending) that still counts as agent time. Default 10.',
      ),
    }),
    run(args, { db, timezone, scopeConfig }) {
      const filter = filterOf(args, timezone, db, scopeConfig);
      const to = filter.to ?? Date.now();
      return stats(db, {
        ...filter,
        from: filter.from ?? to - (args.days ?? 30) * DAY,
        to,
        timezone,
        presenceGapMinutes: args.presenceGapMinutes,
        maxIdleGapMinutes: args.maxIdleGapMinutes,
      });
    },
  },
  {
    name: 'list_topics',
    description:
      'All topics with their parent, status, who set them, and how many sessions they hold. ' +
      'Pass includeCatalog=true for a token-efficient overview including lastActiveAt, existing progress summary, and recent session titles.',
    inputSchema: object({
      status: oneOf(['planned', 'active', 'done', 'stalled', 'archived'], 'Only topics in this status.'),
      scope: SCOPE_FILTER,
      includeCatalog: {
        type: 'boolean',
        description: 'Include lastActiveAt, existing progress summary/nextStep, and recent session titles. Default false.',
      },
      recentLimit: integer('When includeCatalog=true, max recent sessions per topic. Default 8, at most 15.'),
      tz: TZ,
    }),
    run(args, { db, scopeConfig }) {
      const resolver = createScopeResolver(db, scopeConfig);
      const scopeFilter: ScopeFilter = args.scope === 'work' || args.scope === 'personal' ? args.scope : 'all';
      const rawTopics = args.includeCatalog
        ? listTopicsCatalog(db, {
            status: args.status,
            recentLimit: Math.min(Math.max(args.recentLimit ?? 8, 1), 15),
          })
        : listTopics(db, { status: args.status });
      const filtered = rawTopics
        .filter((t) => {
          if (scopeFilter === 'all') return true;
          const eff = resolver.resolveTopic(t.id).effectiveScope;
          return eff === null || eff === scopeFilter;
        })
        .map((t) => {
          const eff = resolver.resolveTopic(t.id).effectiveScope;
          return eff ? { ...t, effectiveScope: eff } : t;
        });
      return { topics: filtered };
    },
  },
  {
    name: 'get_topic_detail',
    description:
      'Returns one topic with breadcrumbs, subtopics, existing progress archive, and its linked sessions (titles, summaries, latest conclusions) without reading full raw transcripts.',
    inputSchema: object(
      {
        topicId: string('Topic id from list_topics.'),
        sessionLimit: integer('Max linked sessions to return. Default 20, at most 50.'),
        tz: TZ,
      },
      ['topicId'],
    ),
    run(args, { db }) {
      const detail = topicDetail(db, args.topicId);
      const lim = Math.min(Math.max(args.sessionLimit ?? 20, 1), 50);
      return {
        topic: detail.topic,
        breadcrumbs: detail.breadcrumbs,
        children: detail.children,
        progress: detail.progress,
        totalSessions: detail.totalSessions,
        totalAgentTimeMs: detail.totalAgentTimeMs,
        lastActiveAt: detail.lastActiveAt,
        sessions: detail.sessions.slice(0, lim).map((s) => ({
          id: s.id,
          title: s.title,
          agent: s.agent,
          host: s.host,
          project: s.project,
          startedAt: s.startedAt,
          lastActiveAt: s.lastActiveAt,
          summary: s.summary,
          outcome: s.outcome,
          firstInput: s.firstInput,
          lastConclusion: s.lastConclusion,
        })),
      };
    },
  },
  {
    name: 'list_insights',
    description:
      'Daily, weekly, monthly reports, self-mirror observations, or topic-progress archives, newest first. For each period/topic the version to ' +
      "show is returned: the user's if they wrote one, otherwise the latest.",
    inputSchema: object({
      kind: oneOf([...ALL_INSIGHT_KINDS], 'Only reports or reflections of this kind.'),
      scope: SCOPE_FILTER,
      from: FILTER.from,
      to: FILTER.to,
      limit: integer('Reports returned. Default 5, at most 50.'),
      textLimit: integer('Longest report body returned. Default 2000.'),
      tz: TZ,
    }),
    run(args, { db, timezone }) {
      const limit = args.textLimit ?? 2000;
      const insights = listInsights(db, {
        kind: args.kind,
        scope: args.scope,
        from: args.from === undefined ? undefined : parseTime(args.from, timezone),
        to: args.to === undefined ? undefined : parseTime(args.to, timezone),
        limit: Math.min(args.limit ?? 5, 50),
      });
      return {
        insights: insights.map(({ basis, body, ...insight }) => ({
          ...insight,
          ...(basis.topicId ? { topicId: basis.topicId } : {}),
          body: body.length > limit ? `${body.slice(0, limit)}… [+${body.length - limit} chars]` : body,
          evidenceSpans: basis.spans.length,
        })),
      };
    },
  },
  {
    name: 'upsert_topic',
    description:
      'Creates a topic, or changes one (at most 3 nesting levels). Without id: returns the topic with this name under this ' +
      'parent, creating it if there is none. With id: renames it, moves it, changes its status, or sets its work/personal scope ' +
      '(never modifies a user-locked source="user" topic unless source="user").',
    inputSchema: object({
      id: string('The topic to change.'),
      name: string('Topic name.'),
      parentId: { type: ['string', 'null'], description: 'Parent topic id. null: top level.' },
      status: oneOf(['planned', 'active', 'done', 'stalled', 'archived'], 'Default for a new topic: active.'),
      scope: {
        type: ['string', 'null'],
        enum: ['work', 'personal', null],
        description:
          'Work/personal scope for this topic ("work" | "personal" | null; child topics inherit from ancestors). ' +
          'When Work/Personal separation is enabled, set this on clear top-level work or personal domains and leave unset when ambiguous.',
      },
      source: SOURCE,
    }),
    run(args, { db, engine }) {
      return upsertTopic(db, {
        id: args.id,
        name: args.name,
        parentId: args.parentId,
        status: args.status,
        ...(args.scope !== undefined ? { scope: args.scope } : {}),
        source: args.source ?? 'model',
        engine,
      });
    },
  },
  {
    name: 'merge_topics',
    description:
      'Merges a duplicate/redundant source topic into a target topic: migrates all session links (deduplicated, preserving user links) ' +
      'and child topics (enforcing <= 3 levels & no cycles), then removes the old empty source topic. Never merges a user-set source topic unless source="user".',
    inputSchema: object(
      {
        sourceTopicId: string('The duplicate topic to merge and remove.'),
        targetTopicId: string('The destination topic to keep.'),
        source: SOURCE,
      },
      ['sourceTopicId', 'targetTopicId'],
    ),
    run(args, { db, engine }) {
      return mergeTopics(db, {
        sourceTopicId: args.sourceTopicId,
        targetTopicId: args.targetTopicId,
        source: args.source ?? 'model',
        engine,
      });
    },
  },
  {
    name: 'delete_topic',
    description:
      'Deletes a topic without ever touching raw sessions. Optionally pass reassignToTopicId to move its linked sessions to another topic before deleting, or forceUnlink=true to unlink them back to unclassified and promote subtopics. Never deletes a user-set topic automatically. Returns a runId for undo_run.',
    inputSchema: object(
      {
        id: string('The topic id to delete.'),
        reassignToTopicId: {
          type: ['string', 'null'],
          description: 'Optional destination topic id to reassign linked sessions before deleting.',
        },
        forceUnlink: {
          type: 'boolean',
          description: 'Unlink sessions (returning them to unclassified) and promote subtopics before deleting. Default false.',
        },
        source: SOURCE,
      },
      ['id'],
    ),
    run(args, { db, engine }) {
      return deleteTopic(db, {
        id: args.id,
        reassignToTopicId: args.reassignToTopicId ?? null,
        forceUnlink: Boolean(args.forceUnlink),
        source: args.source ?? 'model',
        engine,
      });
    },
  },
  {
    name: 'write_topic_progress',
    description:
      'Writes or refreshes a structured progress archive for one topic: concise current status summary, optional nextStep, and chronological milestones with evidence session/turn links. ' +
      'Stored as an undoable insight; never overwrites a user-written progress archive.',
    inputSchema: object(
      {
        topicId: string('Topic id.'),
        summary: string('2-4 plain sentences summarizing current status and key conclusions.'),
        nextStep: { type: ['string', 'null'], description: 'Concrete next step or blocker. Null/empty if completed.' },
        milestones: {
          type: 'array',
          description: 'Key chronological milestones with optional evidence pointers.',
          items: object(
            {
              date: string('Local date YYYY-MM-DD.'),
              title: string('Short milestone heading.'),
              detail: string('Concise progress sentence.'),
              sessionId: { type: ['string', 'null'], description: 'Supporting session id.' },
              turnId: { type: ['string', 'null'], description: 'Optional supporting turn id.' },
            },
            ['date', 'title', 'detail'],
          ),
        },
        force: {
          type: 'boolean',
          description:
            'Only set true when the user explicitly confirmed replacing a manually edited progress archive. Default false.',
        },
        source: SOURCE,
        tz: TZ,
      },
      ['topicId', 'summary'],
    ),
    run(args, { db, timezone, engine }) {
      return writeTopicProgress(db, {
        topicId: args.topicId,
        summary: args.summary,
        nextStep: args.nextStep ?? null,
        milestones: args.milestones ?? [],
        source: args.source ?? 'model',
        engine,
        timezone,
        force: Boolean(args.force),
      });
    },
  },
  {
    name: 'link_topics',
    description:
      'Sets which topics sessions belong to. For each session give its complete set of links: ' +
      'earlier automatic links of that session are replaced. A session the user linked by hand ' +
      'is left alone. Pass ignore=true (with links=[]) ONLY for unmistakably empty/broken 1-turn noise ' +
      'or 10-second throwaway lookups — reversible via undo_run and never overrides user-restored sessions. Returns a runId per session for undo_run.',
    inputSchema: object(
      {
        sessions: {
          type: 'array',
          description: 'One entry per session.',
          items: object(
            {
              sessionId: string('A session id from overview.'),
              links: {
                type: 'array',
                description: 'The topics of this session. Empty: no topic.',
                items: object(
                  { topicId: string('A topic id.'), ...SPAN, reason: string('Why, in a sentence.') },
                  ['topicId'],
                ),
              },
              ignore: {
                type: 'boolean',
                description:
                  'Set true ONLY for unmistakably empty/broken 1-turn noise or 10-second throwaway lookups. Never ignore real work or personal chats.',
              },
            },
            ['sessionId', 'links'],
          ),
        },
        source: SOURCE,
      },
      ['sessions'],
    ),
    run(args, { db, engine }) {
      return {
        results: setTopicLinks(db, { sessions: args.sessions, source: args.source ?? 'model', engine }),
      };
    },
  },
  {
    name: 'write_annotation',
    description:
      'Writes the summary or the outcome of a session, or of a span of its turns. It replaces ' +
      'the earlier one for the same span, unless that one is the user\'s. Returns a runId for undo_run.',
    inputSchema: object(
      {
        kind: oneOf(['summary', 'outcome'], 'summary needs text. outcome needs state.'),
        sessionId: string('A session id from overview.'),
        ...SPAN,
        text: string('The summary.'),
        state: oneOf(['active', 'done', 'stalled'], 'Where the work stands.'),
        note: string('A sentence on why the work is in that state.'),
        source: SOURCE,
      },
      ['kind', 'sessionId'],
    ),
    run(args, { db, engine }) {
      if (args.kind === 'summary' && args.text === undefined) throw new InputError('a summary needs text');
      if (args.kind === 'outcome' && args.state === undefined) throw new InputError('an outcome needs state');
      return writeAnnotation(db, {
        sessionId: args.sessionId,
        startTurnId: args.startTurnId ?? null,
        endTurnId: args.endTurnId ?? null,
        ...(args.kind === 'summary'
          ? { kind: 'summary', value: { text: args.text } }
          : { kind: 'outcome', value: { state: args.state, ...(args.note ? { note: args.note } : {}) } }),
        source: args.source ?? 'model',
        engine,
      });
    },
  },
  {
    name: 'write_insight',
    description:
      'Saves a daily, weekly, monthly, or yearly report (or reflection insight). Reports are never overwritten: saving one for a ' +
      'period that has one adds a new version. Give the spans the report rests on as evidence.',
    inputSchema: object(
      {
        kind: oneOf([...WRITABLE_INSIGHT_KINDS], 'What period or reflection lens the insight covers.'),
        scope: oneOf(['all', 'work', 'personal'], 'Which scope this report/insight covers. Default: all.'),
        periodStart: string('Start of the period: a date or a date-time.'),
        periodEnd: string('End of the period, not included.'),
        body: string('The report, in Markdown.'),
        spans: {
          type: 'array',
          description: 'The sessions, or stretches of them, the report rests on.',
          items: object({ sessionId: string('A session id.'), ...SPAN }, ['sessionId']),
        },
        presenceGapMinutes: integer('The gap used for the focus-time figures quoted. Default 10.'),
        source: SOURCE,
        tz: TZ,
      },
      ['kind', 'periodStart', 'periodEnd', 'body'],
    ),
    run(args, { db, timezone, engine }) {
      return writeInsight(db, {
        kind: args.kind,
        scope: args.scope ?? 'all',
        periodStart: parseTime(args.periodStart, timezone),
        periodEnd: parseTime(args.periodEnd, timezone),
        body: args.body,
        basis: {
          spans: (args.spans ?? []).map((span: Record<string, string | undefined>) => ({
            sessionId: span.sessionId,
            startTurnId: span.startTurnId ?? null,
            endTurnId: span.endTurnId ?? null,
          })),
          stats: { timezone, presenceGapMinutes: args.presenceGapMinutes ?? 10 },
        },
        source: args.source ?? 'model',
        engine,
      });
    },
  },
  {
    name: 'undo_run',
    description:
      'Takes back what earlier writes did, by their runId. Rows written by the user are never ' +
      'removed, and what a run replaced does not come back.',
    inputSchema: object(
      { runIds: { type: 'array', description: 'Run ids returned by write tools.', items: { type: 'string' } } },
      ['runIds'],
    ),
    run(args, { db }) {
      return { undone: args.runIds.map((runId: string) => ({ runId, ...undoRun(db, runId) })) };
    },
  },
];

export interface McpServer {
  /** Answers one JSON-RPC message. Null when the message calls for no answer. */
  handle(message: unknown): Json | null;
}

export function createMcpServer(
  db: DatabaseSync,
  opts: { timezone: string; configPath?: string; scopeConfig?: ScopeConfig },
): McpServer {
  /** Set by `initialize`: the connection then speaks a legacy revision. */
  let legacyClient: { name: unknown } | null = null;
  const readLiveScopeConfig = (): ScopeConfig => {
    if (opts.scopeConfig) return opts.scopeConfig;
    try {
      return resolvedScopeConfig(loadConfig(opts.configPath));
    } catch {
      return { defaultScope: 'none', rules: [] };
    }
  };

  return {
    handle(message) {
      if (!isObject(message) || message.jsonrpc !== '2.0') {
        return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } };
      }
      // Notifications and stray responses are not answered.
      if (typeof message.method !== 'string' || message.id === undefined) return null;
      const { id, method } = message;
      const params = isObject(message.params) ? message.params : {};
      const reply = (result: Json): Json => ({ jsonrpc: '2.0', id, result });
      const fail = (code: number, text: string, data?: Json): Json => ({
        jsonrpc: '2.0',
        id,
        error: { code, message: text, ...(data ? { data } : {}) },
      });

      if (method === 'initialize') {
        legacyClient = { name: isObject(params.clientInfo) ? params.clientInfo.name : undefined };
        const requested = params.protocolVersion;
        return reply({
          protocolVersion:
            typeof requested === 'string' && LEGACY_VERSIONS.includes(requested)
              ? requested
              : LEGACY_VERSIONS[0],
          capabilities: { tools: {} },
          serverInfo: SERVER,
          instructions: INSTRUCTIONS,
        });
      }
      if (method === 'ping') return reply({});

      // A request that names its revision is served on its own, whatever came before.
      const meta = isObject(params._meta) ? params._meta : {};
      const version = meta[`${META}protocolVersion`];
      let client = legacyClient?.name;
      if (version !== undefined) {
        if (version !== MODERN_VERSION) {
          return fail(-32022, 'Unsupported protocol version', {
            supported: [MODERN_VERSION],
            requested: version,
          });
        }
        if (!isObject(meta[`${META}clientCapabilities`])) {
          return fail(-32602, `_meta is missing ${META}clientCapabilities`);
        }
        const info = meta[`${META}clientInfo`];
        client = isObject(info) ? info.name : undefined;
      } else if (!legacyClient) {
        return fail(-32602, `_meta is missing ${META}protocolVersion`);
      }

      if (method === 'server/discover') {
        return reply({
          resultType: 'complete',
          supportedVersions: [MODERN_VERSION],
          capabilities: { tools: {} },
          _meta: { [`${META}serverInfo`]: SERVER },
          instructions: INSTRUCTIONS,
          ttlMs: DAY,
          cacheScope: 'public',
        });
      }
      if (method === 'tools/list') {
        return reply({
          resultType: 'complete',
          tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
          ttlMs: DAY,
          cacheScope: 'public',
        });
      }
      if (method === 'tools/call') {
        const tool = TOOLS.find((candidate) => candidate.name === params.name);
        if (!tool) return fail(-32602, `Unknown tool: ${String(params.name)}`);
        const args = params.arguments ?? {};
        // What the caller got wrong goes back as a tool error it can read and correct.
        // Anything else is a bug here, and is left to the transport to report.
        try {
          check(tool.inputSchema, args, 'arguments');
          const timezone = (args as Json).tz === undefined ? opts.timezone : String((args as Json).tz);
          utcOffset(0, timezone);
          const result = tool.run(args as Json, {
            db,
            timezone,
            engine: `mcp:${typeof client === 'string' ? client : 'unknown'}`,
            scopeConfig: readLiveScopeConfig(),
          });
          return reply({
            resultType: 'complete',
            content: [{ type: 'text', text: JSON.stringify(present(result, timezone)) }],
            isError: false,
          });
        } catch (error) {
          if (!(error instanceof InputError)) throw error;
          return reply({
            resultType: 'complete',
            content: [{ type: 'text', text: error.message }],
            isError: true,
          });
        }
      }
      return fail(-32601, `Method not found: ${method}`);
    },
  };
}

/** Serves messages from `input`, one JSON document per line, until it closes. */
export function serveStdio(
  server: McpServer,
  input: Readable = process.stdin,
  output: Writable = process.stdout,
): void {
  const send = (message: Json) => output.write(`${JSON.stringify(message)}\n`);
  createInterface({ input, crlfDelay: Infinity }).on('line', (line) => {
    if (line.trim() === '') return;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    try {
      const response = server.handle(message);
      if (response) send(response);
    } catch (error) {
      console.error(error);
      const id = isObject(message) && message.id !== undefined ? message.id : null;
      send({ jsonrpc: '2.0', id, error: { code: -32603, message: 'Internal error' } });
    }
  });
}
