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
import { num, rec, recs, str } from './values.ts';
import type { Rec } from './values.ts';

interface OpenTurn {
  turnNum: number;
  nativeId: string;
  startedAt: Ms;
  lastAt: Ms | null;
  initiator: Initiator;
  initiatorRaw: string | null;
  inputParts: string[];
  texts: string[];
  toolCalls: ParsedToolCall[];
  toolCallsById: Map<string, ParsedToolCall>;
  model: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  hasTokens: boolean;
  status: TurnStatus;
  extra: Json;
}

const IGNORED_TYPES = new Set([
  'assistant/chunk',
  'reasoning-chunks',
  'text-chunks',
  'tool-call-chunks',
  'permission/preset',
  'sandbox/mode',
  'approval/policy',
  'request/header',
  'request/context',
  'session/title-llm-request',
  'agent/inbox/spliced',
  'agent-preset/selected',
  'step/start',
  'step/end',
]);

function firstLine(value: string | null): string | null {
  return value ? value.split('\n', 1)[0] ?? null : null;
}

function parseArguments(raw: unknown): Rec | null {
  if (typeof raw === 'string') {
    try {
      return rec(JSON.parse(raw));
    } catch {
      return null;
    }
  }
  return rec(raw);
}

function describeTool(name: string, args: Rec | null): { category: ToolCategory; target: string | null } {
  const lower = name.toLowerCase();
  const field = (...keys: string[]): string | null => {
    for (const k of keys) {
      const v = str(args?.[k]);
      if (v) return v;
    }
    return null;
  };
  if (lower.startsWith('mcp') || lower.includes('__') || lower.includes(':')) {
    return { category: 'mcp', target: field('path', 'file_path', 'url', 'query') };
  }
  switch (lower) {
    case 'bash':
    case 'shell':
    case 'run_command':
      return { category: 'shell', target: firstLine(field('command', 'cmd')) };
    case 'read':
    case 'read_file':
      return { category: 'file_read', target: field('file_path', 'filePath', 'path') };
    case 'edit':
    case 'edit_file':
    case 'write':
    case 'write_file':
    case 'patch':
    case 'apply_patch':
      return { category: 'file_edit', target: field('file_path', 'filePath', 'path') };
    case 'glob':
    case 'grep':
    case 'search':
    case 'find':
    case 'list_dir':
      return { category: 'search', target: field('pattern', 'query', 'path') };
    case 'web_search':
    case 'websearch':
      return { category: 'web', target: field('query') };
    case 'web_fetch':
    case 'webfetch':
    case 'fetch':
      return { category: 'web', target: field('url') };
    case 'delegate':
    case 'subagent':
    case 'task':
      return { category: 'subagent', target: field('agent', 'role', 'description') };
    default:
      return { category: 'other', target: field('file_path', 'path', 'command', 'url', 'query') };
  }
}

function extractTextBlocks(content: unknown): string {
  if (typeof content === 'string') return content;
  return recs(content)
    .filter((b) => str(b.type) === 'text')
    .map((b) => str(b.text) ?? '')
    .filter(Boolean)
    .join('\n');
}

function mapReasonStatus(reasonKind: string | null): TurnStatus {
  switch (reasonKind) {
    case 'completed':
    case 'stop':
    case 'end_turn':
      return 'completed';
    case 'cancelled':
    case 'canceled':
    case 'aborted':
    case 'interrupted':
      return 'interrupted';
    case 'error':
    case 'failed':
      return 'failed';
    default:
      return 'open';
  }
}

function addUsage(turn: OpenTurn, usage: Rec | null): void {
  if (!usage) return;
  const input = num(usage.input ?? usage.inputTokens ?? usage.input_tokens);
  const output = num(usage.output ?? usage.outputTokens ?? usage.output_tokens);
  const cacheObj = rec(usage.cache);
  const cacheRead = num(usage.cacheRead ?? usage.cache_read ?? usage.cacheReadTokens ?? usage.cache_read_tokens ?? cacheObj?.read);
  const cacheWrite = num(
    usage.cacheWrite ?? usage.cache_write ?? usage.cacheWriteTokens ?? usage.cache_write_tokens ?? cacheObj?.write,
  );
  if (input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0) return;
  turn.inputTokens += input;
  turn.outputTokens += output;
  turn.cacheReadTokens += cacheRead;
  turn.cacheWriteTokens += cacheWrite;
  turn.hasTokens = true;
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
    status: turn.status,
    model: turn.model,
    inputTokens: turn.hasTokens ? turn.inputTokens : null,
    outputTokens: turn.hasTokens ? turn.outputTokens : null,
    cacheReadTokens: turn.hasTokens ? turn.cacheReadTokens : null,
    cacheWriteTokens: turn.hasTokens ? turn.cacheWriteTokens : null,
    extra: Object.keys(turn.extra).length > 0 ? turn.extra : null,
    toolCalls: turn.toolCalls,
  };
}

/**
 * Parses a DeepSeek Harness (`~/.dsh/sessions/.../session.jsonl[.zstd]`) event stream.
 * Streams line-by-line and discards high-frequency streaming chunk and policy events.
 */
export async function parseDshSession(
  lines: Iterable<string> | AsyncIterable<string>,
  opts: { fallbackId?: string } = {},
): Promise<ParsedSession> {
  let sessionId = opts.fallbackId ?? '';
  let cwd: string | null = null;
  let delegationDepth = 0;
  let agentPreset: string | null = null;
  let version: number | null = null;
  let preferredTitle: string | null = null;
  let fallbackTitle: string | null = null;

  const turns: OpenTurn[] = [];
  const turnsByNum = new Map<number, OpenTurn>();
  const seenToolIds = new Set<string>();

  const latestTurn = (): OpenTurn | null => turns[turns.length - 1] ?? null;

  const getOrCreateTurn = (turnNum: number, at: Ms): OpenTurn => {
    const existing = turnsByNum.get(turnNum);
    if (existing) return existing;
    const isSub = delegationDepth > 0;
    const turn: OpenTurn = {
      turnNum,
      nativeId: `${sessionId || 'session'}:${turnNum}`,
      startedAt: at,
      lastAt: null,
      initiator: isSub ? 'agent' : 'system',
      initiatorRaw: null,
      inputParts: [],
      texts: [],
      toolCalls: [],
      toolCallsById: new Map(),
      model: null,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      hasTokens: false,
      status: 'open',
      extra: {},
    };
    turns.push(turn);
    turnsByNum.set(turnNum, turn);
    return turn;
  };

  const bumpEnd = (turn: OpenTurn, at: Ms) => {
    if (at <= 0) return;
    if (turn.lastAt === null || at > turn.lastAt) turn.lastAt = at;
  };

  let lineNo = 0;
  for await (const rawLine of lines) {
    lineNo += 1;
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    // Fast-path skip top-level streaming chunk lines without running JSON.parse.
    // Use startsWith() (never includes()): DSH v4 embeds `"stream":[{"type":"text-chunks",...}]`
    // inside top-level `assistant/message` lines!
    if (
      trimmed.startsWith('{"type":"assistant/chunk"') ||
      trimmed.startsWith('{"type":"reasoning-chunks"') ||
      trimmed.startsWith('{"type":"text-chunks"') ||
      trimmed.startsWith('{"type":"tool-call-chunks"')
    ) {
      continue;
    }

    let parsed: Rec | null;
    try {
      parsed = rec(JSON.parse(trimmed));
    } catch (error) {
      throw new Error(`line ${lineNo}: ${(error as Error).message}`);
    }
    if (!parsed) continue;

    const type = str(parsed.type);
    if (!type || IGNORED_TYPES.has(type)) continue;

    const time = num(parsed.time) || num(parsed.createdAt);
    const data = rec(parsed.data);

    if (type === 'session') {
      const id = str(parsed.id);
      if (id) sessionId = id;
      cwd = str(parsed.cwd) ?? cwd;
      delegationDepth = num(parsed.delegationDepth);
      agentPreset = str(parsed.agentPreset) ?? agentPreset;
      if (typeof parsed.version === 'number') version = parsed.version;
      continue;
    }

    if (type === 'session/title' && data) {
      const title = str(data.title)?.trim();
      if (title) {
        const sourceKind = str(rec(data.source)?.kind);
        if (sourceKind && sourceKind !== 'fallback') preferredTitle = title;
        else fallbackTitle = title;
      }
      continue;
    }

    if (type === 'turn/start' && data) {
      const turnNum = num(data.turn) || turns.length + 1;
      const turn = getOrCreateTurn(turnNum, time);
      if (time > 0 && (turn.startedAt === 0 || time < turn.startedAt)) turn.startedAt = time;
      continue;
    }

    if (type === 'user/message' && data) {
      // Strictly distinguish real human prompts from injected `plugin` / `skill-catalog` user messages.
      const sourceKind = str(rec(data.source)?.kind);
      if (sourceKind !== 'user') continue;
      const text = extractTextBlocks(data.content).trim();
      const turn = latestTurn() ?? getOrCreateTurn(turns.length + 1, time);
      turn.initiator = delegationDepth > 0 ? 'agent' : 'human';
      turn.initiatorRaw = 'user';
      if (text) turn.inputParts.push(text);
      continue;
    }

    if (type === 'assistant/message' && data) {
      const turnNum = num(data.turn) || latestTurn()?.turnNum || turns.length + 1;
      const turn = getOrCreateTurn(turnNum, time);
      bumpEnd(turn, time);
      const message = rec(data.message);
      if (!message) continue;
      const source = rec(message.source);
      const model = str(source?.model) ?? str(message.model);
      if (model) turn.model = model;
      addUsage(turn, rec(message.usage) ?? rec(data.usage));
      const text = extractTextBlocks(message.content).trim();
      if (text) turn.texts.push(text);
      continue;
    }

    if (type === 'tool/call' && data) {
      const turnNum = num(data.turn) || latestTurn()?.turnNum || turns.length + 1;
      const turn = getOrCreateTurn(turnNum, time);
      bumpEnd(turn, time);
      const name = str(data.name) ?? 'tool';
      const callId = str(data.callId) ?? `${turn.nativeId}:call:${turn.toolCalls.length + 1}`;
      const nativeId = seenToolIds.has(callId) ? `${turn.nativeId}:${callId}` : callId;
      seenToolIds.add(nativeId);
      const described = describeTool(name, parseArguments(data.arguments));
      const call: ParsedToolCall = {
        nativeId,
        name,
        category: described.category,
        target: described.target,
        ok: null,
        startedAt: time > 0 ? time : null,
        endedAt: null,
        approvedBy: null,
        outputBytes: null,
        errorText: null,
      };
      turn.toolCalls.push(call);
      turn.toolCallsById.set(callId, call);
      continue;
    }

    if (type === 'tool/result' && data) {
      const turnNum = num(data.turn) || latestTurn()?.turnNum || turns.length;
      const turn = turnsByNum.get(turnNum) ?? latestTurn();
      if (!turn) continue;
      bumpEnd(turn, time);
      const message = rec(data.message);
      if (!message) continue;
      const fallbackCallId = str(rec(message.source)?.callId);
      const items = recs(message.content).filter((b) => str(b.type) === 'tool-result');
      for (const item of items) {
        const callId = str(item.toolCallId) ?? fallbackCallId;
        if (!callId) continue;
        const call = turn.toolCallsById.get(callId);
        if (!call) continue;
        const isError = item.isError === true;
        const resultText = extractTextBlocks(item.content);
        call.ok = !isError;
        call.endedAt = time > 0 ? time : call.endedAt;
        call.outputBytes = Buffer.byteLength(resultText, 'utf8');
        call.errorText = isError ? resultText || 'tool error' : null;
      }
      continue;
    }

    if (type === 'turn/end' && data) {
      const turnNum = num(data.turn) || latestTurn()?.turnNum || turns.length;
      const turn = turnsByNum.get(turnNum) ?? latestTurn();
      if (!turn) continue;
      bumpEnd(turn, time);
      const reason = rec(data.reason);
      turn.status = mapReasonStatus(str(reason?.kind));
      const errMsg = str(rec(reason?.error)?.message);
      if (errMsg) turn.extra.error = errMsg;
      continue;
    }
  }

  if (!sessionId) throw new Error('DSH session is missing header id');

  // Ensure every turn nativeId carries the final sessionId if turn/start preceded header (defensive).
  for (const t of turns) {
    t.nativeId = `${sessionId}:${t.turnNum}`;
  }

  const extra: Json = {};
  if (agentPreset) extra.agentPreset = agentPreset;
  if (delegationDepth > 0) extra.delegationDepth = delegationDepth;
  if (version !== null) extra.version = version;

  const finished = turns.map(finishTurn);
  return {
    agent: 'dsh',
    nativeId: sessionId,
    kind: delegationDepth > 0 ? 'subagent' : 'main',
    cwd,
    gitBranch: null,
    title: preferredTitle ?? fallbackTitle ?? null,
    extra: Object.keys(extra).length > 0 ? extra : null,
    turns: finished,
    history: finished.map((t) => t.nativeId),
  };
}
