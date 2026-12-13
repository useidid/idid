import type {
  Initiator,
  Json,
  Ms,
  ParsedSession,
  ParsedToolCall,
  ParsedTurn,
  ToolCategory,
  TurnStatus,
} from '../types.ts';
import { num, rec, str } from './values.ts';
import type { Rec } from './values.ts';

export interface OpenCodeSessionRow {
  id: string;
  parent_id: string | null;
  directory: string | null;
  title: string | null;
  version: string | null;
  slug: string | null;
  time_created: number;
  time_updated: number;
  time_archived: number | null;
}

export interface OpenCodeMessageRow {
  id: string;
  session_id: string;
  time_created: number;
  time_updated: number;
  data: string;
}

export interface OpenCodePartRow {
  id: string;
  message_id: string;
  session_id: string;
  time_created: number;
  time_updated: number;
  data: string;
}

interface UsageSum {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  seen: boolean;
}

interface OpenTurn {
  nativeId: string;
  startedAt: Ms;
  lastAt: Ms | null;
  initiator: Initiator;
  initiatorRaw: string | null;
  inputParts: string[];
  texts: string[];
  toolCalls: ParsedToolCall[];
  model: string | null;
  usage: UsageSum;
  lastFinish: string | null;
  lastError: Rec | null;
  lastCompleted: Ms | null;
  extra: Json;
}

// OpenCode assigns a placeholder timestamp title before the LLM names a session.
const PLACEHOLDER_TITLE = /^New session - \d{4}-\d{2}-\d{2}T/;

function parseJson(raw: string): Rec | null {
  try {
    return rec(JSON.parse(raw));
  } catch {
    return null;
  }
}

function firstLine(value: string | null): string | null {
  return value ? value.split('\n', 1)[0] ?? null : null;
}

function describeTool(name: string, input: Rec | null): { category: ToolCategory; target: string | null } {
  const lower = name.toLowerCase();
  const field = (...keys: string[]): string | null => {
    for (const k of keys) {
      const v = str(input?.[k]);
      if (v) return v;
    }
    return null;
  };
  if (lower.startsWith('mcp') || lower.includes(':')) {
    return { category: 'mcp', target: field('path', 'filePath', 'url', 'query') };
  }
  switch (lower) {
    case 'bash':
    case 'shell':
      return { category: 'shell', target: firstLine(field('command', 'cmd')) };
    case 'read':
    case 'read_file':
      return { category: 'file_read', target: field('filePath', 'file_path', 'path') };
    case 'edit':
    case 'multiedit':
    case 'write':
    case 'write_file':
    case 'patch':
    case 'apply_patch':
      return { category: 'file_edit', target: field('filePath', 'file_path', 'path') };
    case 'glob':
    case 'grep':
    case 'list':
    case 'ls':
    case 'find':
      return { category: 'search', target: field('pattern', 'query', 'path') };
    case 'webfetch':
    case 'web_fetch':
      return { category: 'web', target: field('url') };
    case 'websearch':
    case 'web_search':
      return { category: 'web', target: field('query') };
    case 'task':
    case 'subagent':
      return { category: 'subagent', target: field('subagent_type', 'description') };
    default:
      return { category: 'other', target: field('filePath', 'path', 'command', 'url', 'query') };
  }
}

function addTokens(sum: UsageSum, rawTokens: Rec | null): void {
  if (!rawTokens) return;
  const cache = rec(rawTokens.cache);
  const input = num(rawTokens.input);
  const output = num(rawTokens.output);
  const cacheRead = num(cache?.read);
  const cacheWrite = num(cache?.write);
  if (input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0) return;
  sum.input += input;
  sum.output += output;
  sum.cacheRead += cacheRead;
  sum.cacheWrite += cacheWrite;
  sum.seen = true;
}

function statusOf(turn: OpenTurn): TurnStatus {
  if (turn.lastError) {
    const errName = str(turn.lastError.name) ?? '';
    const errMsg = str(rec(turn.lastError.data)?.message) ?? str(turn.lastError.message) ?? '';
    if (/abort|cancel|interrupt/i.test(`${errName} ${errMsg}`)) return 'interrupted';
    return 'failed';
  }
  if (turn.lastFinish === 'stop' || turn.lastFinish === 'end_turn' || turn.lastFinish === 'length') {
    return 'completed';
  }
  if (turn.lastCompleted !== null && turn.lastFinish !== 'tool-calls') {
    return 'completed';
  }
  return 'open';
}

function finishTurn(turn: OpenTurn): ParsedTurn {
  const inputText = turn.inputParts.join('\n').trim() || null;
  const conclusionText = turn.texts.length > 0 ? turn.texts[turn.texts.length - 1]! : null;
  const commentaryText = turn.texts.length > 1 ? turn.texts.slice(0, -1).join('\n\n') : null;
  return {
    nativeId: turn.nativeId,
    startedAt: turn.startedAt,
    endedAt: turn.lastAt,
    initiator: turn.initiator,
    initiatorRaw: turn.initiatorRaw,
    inputText,
    conclusionText,
    commentaryText,
    status: statusOf(turn),
    model: turn.model,
    inputTokens: turn.usage.seen ? turn.usage.input : null,
    outputTokens: turn.usage.seen ? turn.usage.output : null,
    cacheReadTokens: turn.usage.seen ? turn.usage.cacheRead : null,
    cacheWriteTokens: turn.usage.seen ? turn.usage.cacheWrite : null,
    extra: Object.keys(turn.extra).length > 0 ? turn.extra : null,
    toolCalls: turn.toolCalls,
  };
}

/**
 * Parses one OpenCode session from its SQLite rows (`session`, `message`, `part`).
 * Messages and parts should be ordered chronologically by `time_created ASC, id ASC`.
 */
export function parseOpenCodeSession(input: {
  session: OpenCodeSessionRow;
  messages: OpenCodeMessageRow[];
  parts: OpenCodePartRow[];
}): ParsedSession {
  const { session, messages, parts } = input;
  const isSubagent = session.parent_id !== null && session.parent_id !== '';

  const partsByMessage = new Map<string, { row: OpenCodePartRow; data: Rec }[]>();
  for (const row of parts) {
    const data = parseJson(row.data);
    if (!data) continue;
    const list = partsByMessage.get(row.message_id) ?? [];
    list.push({ row, data });
    partsByMessage.set(row.message_id, list);
  }

  const turns: OpenTurn[] = [];
  const turnByUserMsgId = new Map<string, OpenTurn>();
  const seenToolIds = new Set<string>();

  const bumpEnd = (turn: OpenTurn, at: number | null) => {
    if (at === null || !Number.isFinite(at) || at <= 0) return;
    if (turn.lastAt === null || at > turn.lastAt) turn.lastAt = at;
  };

  for (const msgRow of messages) {
    const data = parseJson(msgRow.data);
    if (!data) continue;
    const role = str(data.role);
    const msgTime = rec(data.time);
    const createdAt = num(msgTime?.created) || msgRow.time_created;
    const completedAt = num(msgTime?.completed) || null;
    const msgParts = partsByMessage.get(msgRow.id) ?? [];

    if (role === 'user') {
      const inputParts: string[] = [];
      for (const { data: p } of msgParts) {
        if (str(p.type) === 'text') {
          const text = str(p.text);
          if (text) inputParts.push(text);
        }
      }
      const turn: OpenTurn = {
        nativeId: msgRow.id,
        startedAt: createdAt,
        lastAt: null,
        initiator: isSubagent ? 'agent' : 'human',
        initiatorRaw: str(data.agent) ?? 'user',
        inputParts,
        texts: [],
        toolCalls: [],
        model: str(rec(data.model)?.modelID) ?? null,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, seen: false },
        lastFinish: null,
        lastError: null,
        lastCompleted: null,
        extra: {},
      };
      turns.push(turn);
      turnByUserMsgId.set(msgRow.id, turn);
      continue;
    }

    if (role === 'assistant') {
      const parentId = str(data.parentID);
      let turn = (parentId ? turnByUserMsgId.get(parentId) : undefined) ?? turns[turns.length - 1];
      if (!turn) {
        turn = {
          nativeId: msgRow.id,
          startedAt: createdAt,
          lastAt: null,
          initiator: isSubagent ? 'agent' : 'system',
          initiatorRaw: str(data.agent) ?? 'assistant',
          inputParts: [],
          texts: [],
          toolCalls: [],
          model: null,
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, seen: false },
          lastFinish: null,
          lastError: null,
          lastCompleted: null,
          extra: {},
        };
        turns.push(turn);
      }

      const modelId = str(data.modelID) ?? str(rec(data.model)?.modelID);
      if (modelId) turn.model = modelId;
      bumpEnd(turn, completedAt ?? (msgRow.time_updated || createdAt));
      turn.lastFinish = str(data.finish) ?? turn.lastFinish;
      turn.lastError = rec(data.error) ?? turn.lastError;
      if (completedAt !== null) turn.lastCompleted = completedAt;

      let stepFinishHadTokens = false;
      for (const { row: pRow, data: p } of msgParts) {
        const pType = str(p.type);
        const pTime = rec(p.time);
        bumpEnd(turn, num(pTime?.end) || null);

        if (pType === 'text') {
          const text = str(p.text)?.trim();
          if (text) turn.texts.push(text);
        } else if (pType === 'step-finish') {
          const tok = rec(p.tokens);
          if (tok) {
            addTokens(turn.usage, tok);
            stepFinishHadTokens = true;
          }
        } else if (pType === 'tool') {
          const toolName = str(p.tool) ?? 'tool';
          const state = rec(p.state);
          const status = str(state?.status);
          const toolInput = rec(state?.input);
          const stateTime = rec(state?.time);
          const described = describeTool(toolName, toolInput);
          const rawCallId = str(p.callID) || pRow.id;
          const nativeId = seenToolIds.has(rawCallId) ? pRow.id : rawCallId;
          seenToolIds.add(nativeId);

          const output = str(state?.output);
          const errStr = str(state?.error);
          const ok = status === 'completed' ? true : status === 'error' ? false : null;
          const startedAt = num(stateTime?.start) || pRow.time_created || null;
          const endedAt = num(stateTime?.end) || (ok !== null ? pRow.time_updated || null : null);
          bumpEnd(turn, endedAt);

          const payload = ok === false ? (errStr ?? output) : output;
          turn.toolCalls.push({
            nativeId,
            name: toolName,
            category: described.category,
            target: described.target,
            ok,
            startedAt,
            endedAt,
            approvedBy: null,
            outputBytes: payload !== null ? Buffer.byteLength(payload, 'utf8') : null,
            errorText: ok === false ? (errStr ?? output) : null,
          });
        }
      }

      if (!stepFinishHadTokens) {
        addTokens(turn.usage, rec(data.tokens));
      }
    }
  }

  const rawTitle = session.title?.trim() || null;
  const title = rawTitle && !PLACEHOLDER_TITLE.test(rawTitle) ? rawTitle : null;

  const extra: Json = {};
  if (session.time_archived !== null) extra.archived = true;
  if (session.slug) extra.slug = session.slug;
  if (session.version) extra.version = session.version;

  const finished = turns.map(finishTurn);
  return {
    agent: 'opencode',
    nativeId: session.id,
    kind: isSubagent ? 'subagent' : 'main',
    cwd: session.directory || null,
    gitBranch: null,
    title,
    extra: Object.keys(extra).length > 0 ? extra : null,
    turns: finished,
    history: finished.map((t) => t.nativeId),
  };
}
