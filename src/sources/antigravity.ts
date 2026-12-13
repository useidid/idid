import type {
  Initiator,
  Ms,
  ParsedSession,
  ParsedToolCall,
  ParsedTurn,
  ToolCategory,
  TurnStatus,
} from '../types.ts';
import { rec, recs, str } from './values.ts';
import type { Rec } from './values.ts';

interface OpenTurn {
  nativeId: string;
  startedAt: Ms;
  lastAt: Ms | null;
  initiator: Initiator;
  initiatorRaw: string | null;
  inputText: string | null;
  /** Texts of the planner's responses; `final` when the response asked for no tool. */
  replies: { text: string; final: boolean }[];
  tokens: { input: number; output: number; cacheRead: number } | null;
  model: string | null;
  toolCalls: ParsedToolCall[];
  /** Calls of the latest planner response whose result steps have not come yet, in order. */
  awaiting: ParsedToolCall[];
  lastPlanner: { canceled: boolean; calls: number } | null;
  lastType: string | null;
}

const firstLine = (text: string | null) => text?.split('\n', 1)[0] ?? null;

/**
 * Strips Antigravity's outer XML prompt wrappers (`<USER_REQUEST>...</USER_REQUEST>`
 * and trailing `<ADDITIONAL_METADATA>...</ADDITIONAL_METADATA>`) while preserving
 * the actual user message inside.
 */
export function cleanAntigravityUserInput(raw: string | null): string | null {
  if (raw === null) return null;
  let text = raw.replace(/\r\n/g, '\n').trim();
  if (!text) return null;
  const fullMatch = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(text);
  if (fullMatch) {
    text = fullMatch[1]!.trim();
  } else if (/^<USER_REQUEST>/i.test(text)) {
    text = text
      .replace(/^<USER_REQUEST>\s*/i, '')
      .replace(/\s*<\/USER_REQUEST>[\s\S]*$/i, '')
      .replace(/\s*<ADDITIONAL_METADATA>[\s\S]*$/i, '')
      .trim();
  } else {
    text = text.replace(/\s*<ADDITIONAL_METADATA>[\s\S]*?(?:<\/ADDITIONAL_METADATA>|$)/gi, '').trim();
  }
  return text || null;
}

function describeTool(
  name: string,
  args: Rec | null,
): { name: string; category: ToolCategory; target: string | null } {
  const arg = (key: string) => str(args?.[key]);
  switch (name) {
    case 'run_command':
      return { name, category: 'shell', target: firstLine(arg('CommandLine')) };
    case 'read_file':
      return { name, category: 'file_read', target: arg('Path') };
    case 'edit_file':
    case 'write_file':
      return { name, category: 'file_edit', target: arg('Path') };
    case 'search_web':
      return { name, category: 'web', target: arg('query') };
    case 'webview_browser':
      return { name, category: 'web', target: Array.isArray(args?.urls) ? str(args.urls[0]) : null };
    case 'call_mcp_tool':
      return { name: `mcp__${arg('ServerName')}__${arg('ToolName')}`, category: 'mcp', target: null };
    case 'invoke_subagent':
      return { name, category: 'subagent', target: arg('TypeName') ?? arg('Role') };
    case 'manage_subagents':
      return { name, category: 'subagent', target: arg('Action') };
    case 'send_message':
      return { name, category: 'subagent', target: arg('Recipient') };
    default:
      return { name, category: 'other', target: null };
  }
}

function statusOf(turn: OpenTurn, followedByInput: boolean): TurnStatus {
  if (turn.lastType === 'ERROR_MESSAGE') return 'failed';
  if (turn.lastPlanner?.canceled) return 'interrupted';
  if (turn.lastPlanner?.calls === 0) return 'completed';
  // The planner was still using tools, or had not answered at all.
  return followedByInput ? 'interrupted' : 'open';
}

function finish(turn: OpenTurn, followedByInput: boolean): ParsedTurn {
  const conclusion = turn.replies.findLast((reply) => reply.final);
  const earlier = turn.replies.filter((reply) => reply !== conclusion);
  return {
    nativeId: turn.nativeId,
    startedAt: turn.startedAt,
    endedAt: turn.lastAt,
    initiator: turn.initiator,
    initiatorRaw: turn.initiatorRaw,
    inputText: turn.inputText,
    conclusionText: conclusion?.text ?? null,
    commentaryText: earlier.length > 0 ? earlier.map((reply) => reply.text).join('\n\n') : null,
    status: statusOf(turn, followedByInput),
    model: turn.model,
    // cache_read_tokens is counted apart from input_tokens, not inside it.
    inputTokens: turn.tokens && turn.tokens.input,
    outputTokens: turn.tokens && turn.tokens.output,
    cacheReadTokens: turn.tokens && turn.tokens.cacheRead,
    cacheWriteTokens: null,
    extra: null,
    toolCalls: turn.toolCalls,
  };
}

/**
 * Parses the step log of one Antigravity conversation. A turn runs from one
 * USER_INPUT step to the next; steps before the first one (a subagent is given
 * its task without one) make a turn of their own.
 *
 * Ids are built from step numbers, as the source has none: '<conversation>:<step>'
 * for a turn and '<conversation>:<step>:<n>' for the n-th tool call of a step.
 * Taking a conversation back to an earlier step reuses step numbers, so a
 * number seen again gets '#2', '#3' appended.
 */
export function parseAntigravityTranscript(
  lines: Iterable<string>,
  opts: { nativeId: string; subagent: boolean },
): ParsedSession {
  const turns: ParsedTurn[] = [];
  const used = new Map<string, number>();
  const unique = (id: string) => {
    const times = (used.get(id) ?? 0) + 1;
    used.set(id, times);
    return times === 1 ? id : `${id}#${times}`;
  };
  let firstStep: number | null = null;
  let turn: OpenTurn | null = null;

  const open = (
    step: Rec,
    at: Ms,
    initiator: Initiator,
    inputText: string | null,
  ): OpenTurn => ({
    nativeId: unique(`${opts.nativeId}:${step.step_index}`),
    startedAt: at,
    lastAt: null,
    initiator,
    initiatorRaw: str(step.source),
    inputText,
    replies: [],
    tokens: null,
    model: null,
    toolCalls: [],
    awaiting: [],
    lastPlanner: null,
    lastType: null,
  });

  for (const line of lines) {
    const step = JSON.parse(line) as Rec;
    const at = Date.parse(step.created_at as string);
    const content = str(step.content);
    firstStep ??= step.step_index as number;

    if (step.type === 'USER_INPUT') {
      if (turn) turns.push(finish(turn, true));
      const cleaned = cleanAntigravityUserInput(content);
      turn = open(step, at, step.source === 'USER_EXPLICIT' ? 'human' : 'system', cleaned);
      continue;
    }
    if (!turn) {
      turn = open(
        step,
        at,
        opts.subagent ? 'agent' : 'system',
        step.type === 'SYSTEM_MESSAGE' ? content : null,
      );
    }
    turn.lastAt = Math.max(turn.lastAt ?? at, at);
    turn.lastType = step.type as string;
    if (typeof step.input_tokens === 'number') {
      turn.tokens ??= { input: 0, output: 0, cacheRead: 0 };
      turn.tokens.input += step.input_tokens;
      turn.tokens.output += step.output_tokens as number;
      turn.tokens.cacheRead += step.cache_read_tokens as number;
    }

    if (step.type === 'PLANNER_RESPONSE') {
      const calls = recs(step.tool_calls);
      turn.model = str(step.model) ?? turn.model;
      turn.lastPlanner = { canceled: step.status === 'CANCELED', calls: calls.length };
      if (content) turn.replies.push({ text: content, final: calls.length === 0 });
      turn.awaiting = calls.map((call, i) => ({
        nativeId: unique(`${opts.nativeId}:${step.step_index}:${i}`),
        ...describeTool(call.name as string, rec(call.args)),
        ok: null,
        startedAt: at,
        endedAt: null,
        approvedBy: null,
        outputBytes: null,
        errorText: null,
      }));
      turn.toolCalls.push(...turn.awaiting);
    } else if (step.type === 'GENERIC') {
      // The steps after a planner response hold the results of its tool calls, one each, in order.
      const call = turn.awaiting.shift();
      if (!call) continue;
      call.startedAt = at;
      call.ok = step.status === 'DONE' ? true : step.status === 'ERROR' || step.status === 'INVALID' ? false : null;
      call.outputBytes = content === null ? null : Buffer.byteLength(content);
      call.errorText = call.ok === false ? (str(step.error) ?? content) : null;
    }
  }
  if (turn) turns.push(finish(turn, false));

  return {
    agent: 'antigravity',
    nativeId: opts.nativeId,
    kind: opts.subagent ? 'subagent' : 'main',
    cwd: null,
    gitBranch: null,
    title: null,
    // A conversation branched off another starts at the step it left from, and its file does
    // not say which conversation that was.
    extra: firstStep !== null && firstStep > 0 ? { firstStepIndex: firstStep } : null,
    turns,
    history: turns.map((each) => each.nativeId),
  };
}
