import type {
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
  nativeId: string;
  startedAt: Ms;
  lastAt: Ms | null;
  inputText: string | null;
  texts: string[];
  toolCalls: ParsedToolCall[];
  model: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  hasTokens: boolean;
  stopReason: string | null;
  extra: Json;
}

export interface PiSession extends ParsedSession {
  parentSessionPath: string | null;
}

function parseTimestamp(value: unknown): Ms {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'string' && value) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function firstLine(value: string | null): string | null {
  return value ? value.split('\n', 1)[0] ?? null : null;
}

function extractText(content: unknown): string {
  if (typeof content === 'string') return content;
  return recs(content)
    .filter((b) => str(b.type) === 'text')
    .map((b) => str(b.text) ?? '')
    .filter(Boolean)
    .join('\n');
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
      return { category: 'shell', target: firstLine(field('command', 'cmd')) };
    case 'read':
    case 'read_file':
      return { category: 'file_read', target: field('path', 'file_path', 'filePath') };
    case 'edit':
    case 'write':
    case 'write_file':
    case 'patch':
      return { category: 'file_edit', target: field('path', 'file_path', 'filePath') };
    case 'grep':
    case 'find':
    case 'ls':
    case 'glob':
      return { category: 'search', target: field('pattern', 'query', 'path') };
    case 'webfetch':
    case 'web_fetch':
      return { category: 'web', target: field('url') };
    case 'websearch':
    case 'web_search':
      return { category: 'web', target: field('query') };
    default:
      return { category: 'other', target: field('path', 'command', 'url', 'query') };
  }
}

function mapStopReason(stopReason: string | null): TurnStatus {
  switch (stopReason) {
    case 'stop':
    case 'length':
    case 'end_turn':
      return 'completed';
    case 'aborted':
    case 'cancelled':
    case 'canceled':
    case 'interrupted':
      return 'interrupted';
    case 'error':
    case 'failed':
      return 'failed';
    default:
      return 'open';
  }
}

function finishTurn(turn: OpenTurn): ParsedTurn {
  const conclusionText = turn.texts.length > 0 ? turn.texts[turn.texts.length - 1]! : null;
  const commentaryText = turn.texts.length > 1 ? turn.texts.slice(0, -1).join('\n\n') : null;
  return {
    nativeId: turn.nativeId,
    startedAt: turn.startedAt,
    endedAt: turn.lastAt,
    initiator: 'human',
    initiatorRaw: 'user',
    inputText: turn.inputText,
    conclusionText,
    commentaryText,
    status: mapStopReason(turn.stopReason),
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
 * Parses a Pi (`@mariozechner/pi-coding-agent` / `badlogic/pi-mono`) JSONL session tree.
 *
 * Follows `packages/coding-agent/docs/session.md`:
 * - `session`: root header (`id`, `cwd`, `version`, optional `parentSession`)
 * - `session_info`: latest `name` sets native title
 * - `model_change`: tracks active `modelId` / `provider`
 * - `message`: `user` starts a turn (`turns.id = 'pi:' + entry.id`); `assistant` and `toolResult`
 *   attach via `parentId` tree chain so in-file branches stay attributed to their exact user turn
 * - `compaction`, `branch_summary`, `thinking_level_change`, `custom`, `custom_message`, `label`:
 *   skipped as non-human system records (never counted as user prompts)
 */
export async function parsePiSession(
  lines: Iterable<string> | AsyncIterable<string>,
  opts: { fallbackId?: string } = {},
): Promise<PiSession> {
  let sessionId = opts.fallbackId ?? '';
  let cwd: string | null = null;
  let version: number | null = null;
  let parentSessionPath: string | null = null;
  let title: string | null = null;
  let activeModel: string | null = null;

  const turns: OpenTurn[] = [];
  const seenEntryIds = new Set<string>();
  const parentOfEntry = new Map<string, string | null>();
  const entryToTurn = new Map<string, OpenTurn>();
  const toolCallsById = new Map<string, ParsedToolCall>();
  const seenToolIds = new Set<string>();

  const resolveTurn = (parentId: string | null): OpenTurn | null => {
    let cur = parentId;
    const visited = new Set<string>();
    while (cur && !visited.has(cur)) {
      visited.add(cur);
      const found = entryToTurn.get(cur);
      if (found) return found;
      cur = parentOfEntry.get(cur) ?? null;
    }
    return turns[turns.length - 1] ?? null;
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

    let entry: Rec | null;
    try {
      entry = rec(JSON.parse(trimmed));
    } catch (error) {
      throw new Error(`line ${lineNo}: ${(error as Error).message}`);
    }
    if (!entry) continue;

    const type = str(entry.type);
    if (!type) continue;

    if (type === 'session') {
      const id = str(entry.id);
      if (id) sessionId = id;
      cwd = str(entry.cwd) ?? cwd;
      if (typeof entry.version === 'number') version = entry.version;
      parentSessionPath = str(entry.parentSession) ?? parentSessionPath;
      continue;
    }

    const entryId = str(entry.id);
    const parentId = str(entry.parentId);
    if (entryId) {
      if (seenEntryIds.has(entryId)) continue;
      seenEntryIds.add(entryId);
      parentOfEntry.set(entryId, parentId);
    }

    if (type === 'session_info') {
      const name = str(entry.name)?.trim();
      if (name) title = name;
      continue;
    }

    if (type === 'model_change') {
      const modelId = str(entry.modelId);
      if (modelId) activeModel = modelId;
      continue;
    }

    // Explicitly skip non-human tree/metadata records.
    if (
      type === 'compaction' ||
      type === 'branch_summary' ||
      type === 'thinking_level_change' ||
      type === 'custom' ||
      type === 'custom_message' ||
      type === 'label'
    ) {
      continue;
    }

    if (type !== 'message') continue;
    const message = rec(entry.message);
    if (!message) continue;

    const role = str(message.role);
    const ts = parseTimestamp(entry.timestamp) || parseTimestamp(message.timestamp);

    if (role === 'user') {
      const turnId = entryId || `${sessionId || 'pi'}:turn:${turns.length + 1}`;
      const inputText = extractText(message.content).trim() || null;
      const turn: OpenTurn = {
        nativeId: turnId,
        startedAt: ts,
        lastAt: null,
        inputText,
        texts: [],
        toolCalls: [],
        model: activeModel,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        hasTokens: false,
        stopReason: null,
        extra: {},
      };
      turns.push(turn);
      if (entryId) entryToTurn.set(entryId, turn);
      continue;
    }

    if (role === 'assistant') {
      const turn = resolveTurn(parentId);
      if (!turn) continue;
      if (entryId) entryToTurn.set(entryId, turn);
      bumpEnd(turn, ts);

      const model = str(message.model) ?? activeModel;
      if (model) turn.model = model;

      const stopReason = str(message.stopReason);
      if (stopReason) turn.stopReason = stopReason;
      const errorMessage = str(message.errorMessage);
      if (errorMessage) turn.extra.error = errorMessage;

      const usage = rec(message.usage);
      if (usage) {
        const input = num(usage.input);
        const output = num(usage.output);
        const cacheRead = num(usage.cacheRead ?? usage.cache_read);
        const cacheWrite = num(usage.cacheWrite ?? usage.cache_write);
        if (input > 0 || output > 0 || cacheRead > 0 || cacheWrite > 0) {
          turn.inputTokens += input;
          turn.outputTokens += output;
          turn.cacheReadTokens += cacheRead;
          turn.cacheWriteTokens += cacheWrite;
          turn.hasTokens = true;
        }
      }

      const contentBlocks = recs(message.content);
      const stepTexts: string[] = [];
      let callIdx = 0;
      for (const block of contentBlocks) {
        const bType = str(block.type);
        if (bType === 'text') {
          const text = str(block.text)?.trim();
          if (text) stepTexts.push(text);
        } else if (bType === 'toolCall' || bType === 'tool_use') {
          callIdx += 1;
          const name = str(block.name) ?? 'tool';
          const rawId = str(block.id) ?? `${entryId || turn.nativeId}:${callIdx}`;
          const nativeId = seenToolIds.has(rawId) ? `${entryId || turn.nativeId}:${callIdx}` : rawId;
          seenToolIds.add(nativeId);
          const args = rec(block.arguments) ?? rec(block.input);
          const described = describeTool(name, args);
          const call: ParsedToolCall = {
            nativeId,
            name,
            category: described.category,
            target: described.target,
            ok: null,
            startedAt: ts > 0 ? ts : null,
            endedAt: null,
            approvedBy: null,
            outputBytes: null,
            errorText: null,
          };
          turn.toolCalls.push(call);
          toolCallsById.set(rawId, call);
        }
      }
      if (stepTexts.length > 0) {
        turn.texts.push(stepTexts.join('\n'));
      }
      continue;
    }

    if (role === 'toolResult') {
      const turn = resolveTurn(parentId);
      if (turn) {
        if (entryId) entryToTurn.set(entryId, turn);
        bumpEnd(turn, ts);
      }
      const toolCallId = str(message.toolCallId);
      if (!toolCallId) continue;
      const call = toolCallsById.get(toolCallId);
      if (!call) continue;
      const isError = message.isError === true;
      const resultText = extractText(message.content);
      call.ok = !isError;
      call.endedAt = ts > 0 ? ts : call.endedAt;
      call.outputBytes = Buffer.byteLength(resultText, 'utf8');
      call.errorText = isError ? resultText || 'tool error' : null;
      continue;
    }
  }

  if (!sessionId) throw new Error('Pi session is missing header id');

  const extra: Json = {};
  if (version !== null) extra.version = version;
  if (parentSessionPath) extra.parentSession = parentSessionPath;

  const finished = turns.map(finishTurn);
  return {
    agent: 'pi',
    nativeId: sessionId,
    kind: 'main',
    cwd,
    gitBranch: null,
    title,
    extra: Object.keys(extra).length > 0 ? extra : null,
    turns: finished,
    history: finished.map((t) => t.nativeId),
    parentSessionPath,
  };
}
