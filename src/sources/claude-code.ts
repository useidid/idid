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
import { num, rec, recs as blocksOf, str } from './values.ts';
import type { Rec } from './values.ts';


interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

interface OpenTurn {
  nativeId: string;
  startedAt: Ms;
  lastAt: Ms | null;
  initiator: Initiator;
  initiatorRaw: string | null;
  inputText: string | null;
  texts: string[];
  /** Keyed by API message id: one reply is split over several records that repeat its usage. */
  usage: Map<string, Usage>;
  model: string | null;
  interrupted: boolean;
  apiError: boolean;
  stopReason: string | null;
  toolCalls: ParsedToolCall[];
  extra: Json;
}

/** What the parser returns: a session, plus what is needed to recognise its records in other files. */
export interface ClaudeCodeTranscript extends ParsedSession {
  /** Each record that went into one of this session's own turns: [record uuid, turn native id]. */
  records: [string, string][];
}

const INTERRUPT_MARKER = '[Request interrupted by user';
// Context the client adds around what was typed. It is not part of the input.
const SYSTEM_REMINDER = /<system-reminder>[\s\S]*?<\/system-reminder>/g;

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  return blocksOf(content)
    .filter((block) => block.type === 'text')
    .map((block) => str(block.text) ?? '')
    .join('\n');
}

function describeTool(
  name: string,
  input: Rec | null,
): { category: ToolCategory; target: string | null } {
  const field = (key: string) => str(input?.[key]);
  if (name.startsWith('mcp__')) return { category: 'mcp', target: null };
  switch (name) {
    case 'Bash':
      return { category: 'shell', target: field('command')?.split('\n', 1)[0] ?? null };
    case 'Read':
      return { category: 'file_read', target: field('file_path') };
    case 'Edit':
    case 'MultiEdit':
    case 'Write':
      return { category: 'file_edit', target: field('file_path') };
    case 'NotebookEdit':
      return { category: 'file_edit', target: field('notebook_path') };
    case 'Glob':
    case 'Grep':
      return { category: 'search', target: field('pattern') };
    case 'WebFetch':
      return { category: 'web', target: field('url') };
    case 'WebSearch':
      return { category: 'web', target: field('query') };
    case 'Agent':
    case 'Task':
      return { category: 'subagent', target: field('subagent_type') };
    default:
      return { category: 'other', target: null };
  }
}

function approverOf(decision: unknown): 'human' | 'auto' | null {
  const source = str(rec(decision)?.source);
  if (source === null) return null;
  if (source.startsWith('user')) return 'human';
  return source === 'config' ? 'auto' : null;
}

function newTurn(
  nativeId: string,
  startedAt: Ms,
  initiator: Initiator,
  initiatorRaw: string | null,
  inputText: string | null,
): OpenTurn {
  return {
    nativeId,
    startedAt,
    lastAt: null,
    initiator,
    initiatorRaw,
    inputText,
    texts: [],
    usage: new Map(),
    model: null,
    interrupted: false,
    apiError: false,
    stopReason: null,
    toolCalls: [],
    extra: {},
  };
}

/** `superseded`: the file moved on to another turn before this one reached an end marker. */
function finish(turn: OpenTurn, superseded: boolean): ParsedTurn {
  let status: TurnStatus;
  if (turn.interrupted) status = 'interrupted';
  else if (turn.apiError) status = 'failed';
  else if (turn.stopReason === 'end_turn' || turn.stopReason === 'stop_sequence')
    status = 'completed';
  else if (superseded) {
    status = 'interrupted';
    turn.extra.superseded = true;
  } else status = 'open';

  const usage = [...turn.usage.values()];
  const total = (pick: (u: Usage) => number) =>
    usage.length === 0 ? null : usage.reduce((sum, u) => sum + pick(u), 0);

  return {
    nativeId: turn.nativeId,
    startedAt: turn.startedAt,
    endedAt: turn.lastAt,
    initiator: turn.initiator,
    initiatorRaw: turn.initiatorRaw,
    inputText: turn.inputText,
    conclusionText: turn.texts.at(-1) ?? null,
    commentaryText: turn.texts.length > 1 ? turn.texts.slice(0, -1).join('\n\n') : null,
    status,
    model: turn.model,
    inputTokens: total((u) => u.input),
    outputTokens: total((u) => u.output),
    cacheReadTokens: total((u) => u.cacheRead),
    cacheWriteTokens: total((u) => u.cacheWrite),
    extra: Object.keys(turn.extra).length > 0 ? turn.extra : null,
    toolCalls: turn.toolCalls,
  };
}

/**
 * Parses one Claude Code transcript (a session file, or a subagent file).
 *
 * A forked or resumed session starts as a copy of another file's records.
 * `inheritedTurnOf` tells the copies apart: for a record another session has
 * already stored it returns the native id of the turn it went into there, and
 * null otherwise. Copied records only add that turn to this session's history.
 * When the file carries on inside an inherited turn, without a new input, what
 * it adds becomes a turn of its own, started by `agent` with raw value
 * `continuation`.
 */
export function parseClaudeCodeTranscript(
  lines: Iterable<string>,
  opts: {
    nativeId: string;
    subagent: boolean;
    inheritedTurnOf: (recordUuid: string) => string | null;
  },
): ClaudeCodeTranscript {
  const turns: ParsedTurn[] = [];
  const history: string[] = [];
  const listed = new Set<string>();
  const records: [string, string][] = [];
  const pendingCalls = new Map<string, ParsedToolCall>();
  const derivedFrom: Json[] = [];
  let current: OpenTurn | null = null;
  /** The inherited turn the file was last in. Reset when a turn of its own starts. */
  let inherited: string | null = null;
  const list = (turnId: string) => {
    if (listed.has(turnId)) return;
    listed.add(turnId);
    history.push(turnId);
  };
  let cwd: string | null = null;
  let gitBranch: string | null = null;
  let title: string | null = null;
  let version: string | null = null;
  let entrypoint: string | null = null;
  let lineNo = 0;

  for (const line of lines) {
    lineNo += 1;
    let record: Rec | null;
    try {
      record = rec(JSON.parse(line));
    } catch (cause) {
      throw new Error(`line ${lineNo}: invalid JSON`, { cause });
    }
    if (!record) throw new Error(`line ${lineNo}: expected a JSON object`);

    const type = record.type;
    if (type === 'ai-title') {
      title = str(record.aiTitle) ?? title;
      continue;
    }
    if (type === 'derived-from') {
      for (const source of blocksOf(record.sessions)) {
        if (source.id !== opts.nativeId) derivedFrom.push({ id: source.id, via: source.via });
      }
      continue;
    }
    if (type !== 'user' && type !== 'assistant' && type !== 'system') continue;
    // Old versions wrote subagent records inline; subagents have their own files now.
    if (!opts.subagent && record.isSidechain === true) continue;

    if (type === 'system') {
      if (record.subtype === 'turn_duration' && current && typeof record.durationMs === 'number') {
        current.extra.turnDurationMs = record.durationMs;
      }
      continue;
    }

    const at = Date.parse(str(record.timestamp) ?? '');
    if (Number.isNaN(at)) throw new Error(`line ${lineNo}: ${type} record has no valid timestamp`);
    const uuid = str(record.uuid);
    if (!uuid) throw new Error(`line ${lineNo}: ${type} record has no uuid`);
    cwd ??= str(record.cwd);
    gitBranch ??= str(record.gitBranch);
    version ??= str(record.version);
    entrypoint ??= str(record.entrypoint);
    const message = rec(record.message) ?? {};

    const inheritedTurn = opts.inheritedTurnOf(uuid);
    if (inheritedTurn !== null) {
      if (current) {
        turns.push(finish(current, true));
        current = null;
      }
      inherited = inheritedTurn;
      list(inheritedTurn);
      continue;
    }

    if (type === 'user') {
      const results = blocksOf(message.content).filter((block) => block.type === 'tool_result');
      if (results.length > 0) {
        const approvedBy = approverOf(record.permissionDecision);
        for (const result of results) {
          const id = str(result.tool_use_id) ?? '';
          const call = pendingCalls.get(id);
          if (!call) continue; // the call is not this session's: before a compaction, or inherited
          const failed = result.is_error === true;
          const body =
            typeof result.content === 'string'
              ? result.content
              : JSON.stringify(result.content ?? '');
          call.ok = !failed;
          call.endedAt = at;
          call.approvedBy = approvedBy;
          call.outputBytes = Buffer.byteLength(body);
          call.errorText = failed ? textOf(result.content) || null : null;
          pendingCalls.delete(id);
        }
        if (current) {
          current.lastAt = at;
          records.push([uuid, current.nativeId]);
        }
        continue;
      }

      const raw = textOf(message.content);
      const text = raw.replace(SYSTEM_REMINDER, '').trim();
      if (text.startsWith(INTERRUPT_MARKER)) {
        if (current) {
          current.interrupted = true;
          current.lastAt = at;
          records.push([uuid, current.nativeId]);
        }
        continue;
      }
      if (record.isMeta === true || record.isCompactSummary === true) continue;

      const origin = rec(record.origin);
      const originKind = origin ? str(origin.kind) : str(record.origin);
      let initiator: Initiator;
      let initiatorRaw: string | null;
      if (originKind === 'human') {
        initiator = 'human';
        initiatorRaw = str(record.promptSource);
      } else if (opts.subagent) {
        initiator = 'agent';
        initiatorRaw = originKind;
      } else if (originKind !== null) {
        initiator = 'system';
        initiatorRaw = originKind;
      } else if (text === '' ? raw !== '' : text.startsWith('<')) {
        continue; // injected context, not something that starts a turn
      } else {
        // No origin recorded: treat plain text as typed by the person.
        initiator = 'human';
        initiatorRaw = null;
      }

      if (current) turns.push(finish(current, true));
      current = newTurn(uuid, at, initiator, initiatorRaw, text === '' ? null : text);
      inherited = null;
      list(uuid);
      records.push([uuid, uuid]);
      const permissionMode = str(record.permissionMode);
      if (permissionMode) current.extra.permissionMode = permissionMode;
      continue;
    }

    // assistant
    if (!current) {
      current =
        inherited !== null
          ? newTurn(uuid, at, 'agent', 'continuation', null)
          : newTurn(uuid, at, opts.subagent ? 'agent' : 'system', 'no-input', null);
      inherited = null;
      list(uuid);
    }
    records.push([uuid, current.nativeId]);
    const model = str(message.model);
    if (model && model !== '<synthetic>') current.model = model;
    const messageId = str(message.id);
    const usage = rec(message.usage);
    if (messageId && usage) {
      current.usage.set(messageId, {
        input: num(usage.input_tokens),
        output: num(usage.output_tokens),
        cacheRead: num(usage.cache_read_input_tokens),
        cacheWrite: num(usage.cache_creation_input_tokens),
      });
    }
    for (const block of blocksOf(message.content)) {
      if (block.type === 'text') {
        const text = str(block.text)?.trim();
        if (text) current.texts.push(text);
      } else if (block.type === 'tool_use') {
        const id = str(block.id);
        const name = str(block.name);
        if (!id || !name) throw new Error(`line ${lineNo}: tool_use block without id or name`);
        const call: ParsedToolCall = {
          nativeId: id,
          name,
          ...describeTool(name, rec(block.input)),
          ok: null,
          startedAt: at,
          endedAt: null,
          approvedBy: null,
          outputBytes: null,
          errorText: null,
        };
        current.toolCalls.push(call);
        pendingCalls.set(id, call);
      }
    }
    current.stopReason = str(message.stop_reason);
    current.apiError = record.isApiErrorMessage === true;
    current.lastAt = at;
  }
  if (current) turns.push(finish(current, false));

  const extra: Json = {};
  if (version) extra.version = version;
  if (entrypoint) extra.entrypoint = entrypoint;
  if (derivedFrom.length > 0) extra.derivedFrom = derivedFrom;

  return {
    agent: 'claude-code',
    nativeId: opts.nativeId,
    kind: opts.subagent ? 'subagent' : 'main',
    cwd,
    gitBranch,
    title,
    extra: Object.keys(extra).length > 0 ? extra : null,
    turns,
    history,
    records,
  };
}
