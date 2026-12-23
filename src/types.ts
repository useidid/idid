/** UTC milliseconds. Every timestamp in the database uses this. */
export type Ms = number;
export type Json = Record<string, unknown>;

export type Agent = 'claude-code' | 'codex' | 'antigravity' | 'opencode' | 'dsh' | 'pi';
export type SessionKind = 'main' | 'subagent' | 'system';
export type Initiator = 'human' | 'agent' | 'system';
export type TurnStatus = 'completed' | 'interrupted' | 'failed' | 'open';
export type ToolCategory =
  | 'shell'
  | 'file_read'
  | 'file_edit'
  | 'search'
  | 'web'
  | 'mcp'
  | 'subagent'
  | 'other';
/** Who wrote a derived row. Automatic writers never overwrite a `user` row. */
export type Source = 'rule' | 'model' | 'user';
export type TopicStatus = 'planned' | 'active' | 'done' | 'stalled' | 'archived';
export type OutcomeState = 'active' | 'done' | 'stalled';
export type WorkScope = 'work' | 'personal';
export type ScopeFilter = 'all' | WorkScope;
export type DefaultWorkScope = 'none' | WorkScope;

// ---------------------------------------------------------------------------
// Facts: written only by collection.
// Fact ids are '<agent>:<id from the source>'.
// ---------------------------------------------------------------------------

export interface Session {
  id: string;
  agent: Agent;
  nativeId: string;
  /** Label of the machine it was collected from. An attribute, not part of the id. */
  host: string;
  kind: SessionKind;
  /** subagent/system: the session that spawned it. main: the session it forked from. */
  parentId: string | null;
  cwd: string | null;
  repoUrl: string | null;
  gitBranch: string | null;
  title: string | null;
  extra: Json | null;
}

export interface Turn {
  id: string;
  /** The one session that owns the turn. Totals count a turn here and nowhere else. */
  sessionId: string;
  /** Order among the session's own turns. For sorting only; pointers use ids. */
  idx: number;
  startedAt: Ms;
  /** Time of the turn's last record. Null when nothing followed the input. */
  endedAt: Ms | null;
  initiator: Initiator;
  /** The source's own value for who/what started the turn. */
  initiatorRaw: string | null;
  inputText: string | null;
  /** The last visible reply of the turn. */
  conclusionText: string | null;
  /** Visible replies before the last one. */
  commentaryText: string | null;
  status: TurnStatus;
  model: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  extra: Json | null;
}

export interface ToolCall {
  id: string;
  turnId: string;
  name: string;
  category: ToolCategory;
  /** File path, start of the command, URL or pattern, depending on the category. */
  target: string | null;
  ok: boolean | null;
  startedAt: Ms | null;
  endedAt: Ms | null;
  approvedBy: 'human' | 'auto' | null;
  outputBytes: number | null;
  /** Short excerpt of the output, kept only when the call failed. */
  errorExcerpt: string | null;
}

/**
 * One entry of a session's full history. A session lists its own turns, and a
 * forked session also lists the turns it inherited, which other sessions own.
 */
export interface SessionTurn {
  sessionId: string;
  idx: number;
  turnId: string;
}

// ---------------------------------------------------------------------------
// Derived rows: written by analysis and by the user.
// ---------------------------------------------------------------------------

/** A stretch of one session. Both turn ids null means the whole session. */
export interface Span {
  sessionId: string;
  startTurnId: string | null;
  endTurnId: string | null;
}

export interface Topic {
  id: string;
  parentId: string | null;
  name: string;
  status: TopicStatus;
  scope: WorkScope | null;
  source: Source;
  createdAt: Ms;
}

export interface TopicLink extends Span {
  id: string;
  topicId: string;
  reason: string | null;
  source: Source;
  runId: string | null;
  createdAt: Ms;
}

export type AnnotationBody =
  | { kind: 'summary'; value: { text: string } }
  | { kind: 'outcome'; value: { state: OutcomeState; note?: string } };

export type Annotation = Span &
  AnnotationBody & {
    id: string;
    source: Source;
    runId: string | null;
    createdAt: Ms;
  };

export interface TopicProgressMilestone {
  date: string;
  title: string;
  detail: string;
  sessionId?: string | null;
  turnId?: string | null;
}

export interface TopicProgressPayload {
  summary: string;
  nextStep: string | null;
  milestones: TopicProgressMilestone[];
}

export interface TopicProgressRecord extends TopicProgressPayload {
  id: string;
  topicId: string;
  source: 'model' | 'user';
  runId: string | null;
  createdAt: Ms;
}

export interface InsightBasis {
  spans: Span[];
  stats: { timezone: string; presenceGapMinutes: number };
  /** Present on `topic-progress` insights. */
  topicId?: string;
  progress?: TopicProgressPayload;
}

export const REFLECTION_INSIGHT_KINDS = [
  'insight:double-loop',
  'insight:drucker',
  'insight:munger',
  'insight:aar',
] as const;
export type ReflectionInsightKind = (typeof REFLECTION_INSIGHT_KINDS)[number];
export const WRITABLE_INSIGHT_KINDS = [
  'daily',
  'weekly',
  'monthly',
  'yearly',
  'daily-plan',
  'self-mirror',
  ...REFLECTION_INSIGHT_KINDS,
] as const;
export type WritableInsightKind = (typeof WRITABLE_INSIGHT_KINDS)[number];
export const ALL_INSIGHT_KINDS = [...WRITABLE_INSIGHT_KINDS, 'topic-progress'] as const;
export type InsightKind = (typeof ALL_INSIGHT_KINDS)[number];

/** Append-only: regenerating or editing a report adds a row. */
export interface Insight {
  id: string;
  kind: InsightKind;
  scope: ScopeFilter;
  periodStart: Ms;
  periodEnd: Ms;
  body: string;
  basis: InsightBasis;
  source: 'model' | 'user';
  runId: string | null;
  createdAt: Ms;
}

export interface Run {
  id: string;
  analyzer: string;
  /** 'rule', or 'mcp:<client name>' when the calling agent did the reasoning. */
  engine: string;
  sessionId: string | null;
  inputFingerprint: string | null;
  createdAt: Ms;
}

export interface SyncCursor {
  host: string;
  agent: Agent;
  /** One collection unit, usually one source file. */
  unit: string;
  path: string;
  fileSize: number;
  fileMtime: Ms;
  /** Meaning is up to each source. */
  cursor: string;
  parserVersion: number;
  syncedAt: Ms;
}

// ---------------------------------------------------------------------------
// What a source parser hands to ingestion. Ids are still the source's own;
// ingestion adds the '<agent>:' prefix. Texts are whole and unredacted:
// ingestion redacts every text, and only then shortens the ones it shortens.
// ---------------------------------------------------------------------------

export interface ParsedToolCall extends Omit<ToolCall, 'id' | 'turnId' | 'errorExcerpt'> {
  nativeId: string;
  /** Whole output of a failed call. */
  errorText: string | null;
}

export interface ParsedTurn extends Omit<Turn, 'id' | 'sessionId' | 'idx'> {
  nativeId: string;
  toolCalls: ParsedToolCall[];
}

export interface ParsedSession {
  agent: Agent;
  nativeId: string;
  kind: SessionKind;
  cwd: string | null;
  gitBranch: string | null;
  title: string | null;
  extra: Json | null;
  /** The turns this session owns, in order. */
  turns: ParsedTurn[];
  /**
   * Native ids of every turn in the session's full history, in order: its own
   * turns, and turns inherited from sessions it was forked from.
   */
  history: string[];
}
