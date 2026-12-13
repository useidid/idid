// Builders for synthetic Claude Code transcript records. Nothing here comes from real sessions.

import type { DatabaseSync } from 'node:sqlite';
import { ingestSession } from '../src/ingest.ts';
import type { Agent, ParsedToolCall, ParsedTurn, SessionKind, ToolCategory } from '../src/types.ts';

type Rec = Record<string, unknown>;

/** Query results as plain objects, so they compare equal to object literals. */
export const rows = (db: DatabaseSync, sql: string): Rec[] =>
  db.prepare(sql).all().map((row) => ({ ...row }));

/** Seconds after an arbitrary fixed instant, as the ISO string the source writes. */
export const at = (seconds: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)).toISOString();
export const ms = (seconds: number) => Date.UTC(2026, 0, 1, 0, 0, seconds);

export function human(uuid: string, seconds: number, text: string, extra: Rec = {}): Rec {
  return {
    type: 'user',
    uuid,
    timestamp: at(seconds),
    cwd: '/work/demo',
    gitBranch: 'main',
    origin: { kind: 'human' },
    promptSource: 'typed',
    message: { role: 'user', content: text },
    ...extra,
  };
}

export function assistant(
  uuid: string,
  seconds: number,
  messageId: string,
  content: Rec[],
  stopReason: string | null,
  extra: Rec = {},
): Rec {
  return {
    type: 'assistant',
    uuid,
    timestamp: at(seconds),
    message: {
      id: messageId,
      role: 'assistant',
      model: 'model-x',
      content,
      stop_reason: stopReason,
      usage: {
        input_tokens: 10,
        output_tokens: 20,
        cache_read_input_tokens: 300,
        cache_creation_input_tokens: 4,
      },
    },
    ...extra,
  };
}

export const text = (value: string): Rec => ({ type: 'text', text: value });

export const toolUse = (id: string, name: string, input: Rec): Rec => ({
  type: 'tool_use',
  id,
  name,
  input,
});

export function toolResult(
  uuid: string,
  seconds: number,
  toolUseId: string,
  opts: { error?: boolean; output?: string; source?: string } = {},
): Rec {
  return {
    type: 'user',
    uuid,
    timestamp: at(seconds),
    permissionDecision: { decision: 'accept', source: opts.source ?? 'config' },
    message: {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: toolUseId,
          content: opts.output ?? 'ok',
          is_error: opts.error ?? false,
        },
      ],
    },
  };
}

/** One complete turn: an input, one tool call, a closing reply. */
export function completedTurn(id: string, seconds: number, input: string): Rec[] {
  return [
    human(`${id}-in`, seconds, input),
    assistant(`${id}-a1`, seconds + 1, `${id}-m1`, [toolUse(`${id}-tool`, 'Read', { file_path: '/work/demo/a.ts' })], 'tool_use'),
    toolResult(`${id}-r1`, seconds + 2, `${id}-tool`),
    assistant(`${id}-a2`, seconds + 3, `${id}-m2`, [text(`done ${id}`)], 'end_turn'),
  ];
}

export const jsonl = (records: Rec[]) => records.map((record) => JSON.stringify(record));

/** Nothing has been stored by another session: every record is the file's own. */
export const nothingInherited = () => null;

// Builders for parsed sessions, for tests that start from stored facts.

/** A turn the person started, running from `start` to `end` seconds. */
export function turn(
  nativeId: string,
  start: number,
  end: number | null,
  over: Partial<ParsedTurn> = {},
): ParsedTurn {
  return {
    nativeId,
    startedAt: ms(start),
    endedAt: end === null ? null : ms(end),
    initiator: 'human',
    initiatorRaw: null,
    inputText: `ask ${nativeId}`,
    conclusionText: `answer ${nativeId}`,
    commentaryText: null,
    status: 'completed',
    model: 'model-x',
    inputTokens: 1,
    outputTokens: 10,
    cacheReadTokens: 100,
    cacheWriteTokens: 1000,
    extra: null,
    toolCalls: [],
    ...over,
  };
}

export function call(
  nativeId: string,
  category: ToolCategory,
  over: Partial<ParsedToolCall> = {},
): ParsedToolCall {
  return {
    nativeId,
    name: category,
    category,
    target: `target of ${nativeId}`,
    ok: true,
    startedAt: null,
    endedAt: null,
    approvedBy: 'auto',
    outputBytes: null,
    errorText: null,
    ...over,
  };
}

/** Stores a session that owns `turns`. `history` lists inherited turns too. Returns its id. */
export function seed(
  db: DatabaseSync,
  nativeId: string,
  turns: ParsedTurn[],
  opts: {
    history?: string[];
    kind?: SessionKind;
    parentId?: string;
    cwd?: string;
    repoUrl?: string;
    agent?: Agent;
    host?: string;
    title?: string;
    statsOnly?: boolean;
  } = {},
): string {
  return ingestSession(db, {
    host: opts.host ?? 'local',
    session: {
      agent: opts.agent ?? 'claude-code',
      nativeId,
      kind: opts.kind ?? 'main',
      cwd: opts.cwd ?? '/work/demo',
      gitBranch: 'main',
      title: opts.title ?? null,
      extra: null,
      turns,
      history: opts.history ?? turns.map((each) => each.nativeId),
    },
    parentId: opts.parentId ?? null,
    repoUrl: opts.repoUrl ?? null,
    statsOnly: opts.statsOnly ?? false,
  }).sessionId;
}
