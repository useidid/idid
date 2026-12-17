import type {
  Initiator,
  Json,
  Ms,
  ParsedToolCall,
  ParsedTurn,
  SessionKind,
  ToolCategory,
  TurnStatus,
} from '../types.ts';
import { num, rec, recs, str } from './values.ts';
import type { Rec } from './values.ts';

/**
 * One rollout file. A thread is written to one file, and to a new one each time
 * it is taken back to an earlier point: the new file carries on from there and
 * the old file keeps what was abandoned.
 */
export interface CodexRollout {
  threadId: string;
  kind: SessionKind;
  /** The thread that started a subagent or a review; for a main thread, the one it was forked from. */
  parentThreadId: string | null;
  cwd: string | null;
  gitBranch: string | null;
  repoUrl: string | null;
  extra: Json;
  /**
   * Set when the history before this file is not in it: the file it continues
   * (named by thread id, or by the second id in that file's name) and the
   * ordinal it continues from.
   */
  base: { key: string; end: number } | null;
  /** Every turn started in this file, in order. A fork made by copying repeats its parent's turns. */
  turns: CodexTurn[];
}

export interface CodexTurn extends ParsedTurn {
  /** Where the turn starts in the thread's numbering of records, which a fork continues. */
  ordinal: number;
}

interface Usage {
  input: number;
  cached: number;
  cacheWrite: number;
  output: number;
}

interface Reply {
  text: string;
  phase: string | null;
}

interface Described {
  name: string;
  category: ToolCategory;
  target: string | null;
}

/**
 * One tool call, pieced together from up to three records that share its id.
 * A record can carry megabytes of output and a file thousands of such records,
 * so each is boiled down as it is read to the little that is stored.
 */
interface Call {
  id: string;
  /** The name the model called the tool by. */
  name: string | null;
  // The request the model made.
  request: (Described & { shell: boolean }) | null;
  requestedAt: Ms | null;
  // The result handed back to the model.
  output: { bytes: number; exitCode: number | null; start: string } | null;
  outputAt: Ms | null;
  // The client's own record of what it ran.
  item: (Described & { ok: boolean | null; outputBytes: number | null; errorText: string | null; ranMs: number | null }) | null;
  itemAt: Ms | null;
  /**
   * A script the model runs through `exec` gets no record of its own, and one, under a new
   * id, for each thing the script ran. Those are the calls then, and the script is left out.
   */
  wraps: boolean;
}

interface OpenTurn {
  id: string;
  ordinal: number;
  startedAt: Ms;
  firstAt: Ms;
  lastAt: Ms;
  endedAt: Ms | null;
  status: TurnStatus;
  trigger: string | null;
  parentTurnId: string | null;
  mode: string | null;
  error: string | null;
  /** What was typed, or what the parent agent sent in its place. */
  typed: string[];
  /** Messages from other agents: the input of a turn nobody typed. */
  relayed: string[];
  /** Model input with the role of the user, used when nothing else says what the turn was given. */
  given: string[];
  replies: Reply[];
  /** The same replies as the model returned them, used when the client recorded none. */
  said: Reply[];
  lastAgentMessage: string | null;
  recorded: Usage | null;
  counted: Usage | null;
  model: string | null;
  calls: Call[];
  /** The script the turn is running, between its request and its result. */
  script: Call | null;
}

// What a turn_trigger says about who started the turn. A trigger not listed here is judged
// by whether the turn has typed input.
const HUMAN_TRIGGERS = new Set([
  'composer',
  'edit_user_message',
  'queue',
  'user',
  'remote_android',
  'send_user_message_async_question',
]);
const SYSTEM_TRIGGERS = new Set([
  'goal',
  'capacity_retry_automatic',
  'capacity_retry_manual',
  'resume_interrupted_task',
  'guardian_review',
]);

const SHELL_TOOLS = new Set(['exec_command', 'write_stdin', 'shell', 'shell_command', 'local_shell']);
const AGENT_TOOLS = new Set([
  'spawn_agent',
  'send_message',
  'send_input',
  'followup_task',
  'wait_agent',
  'interrupt_agent',
  'close_agent',
  'resume_agent',
  'list_agents',
]);
const AGENT_NAMESPACES = new Set(['collaboration', 'multi_agent_v1']);
const TOOL_ITEMS = new Set([
  'CommandExecution',
  'FileChange',
  'McpToolCall',
  'WebSearch',
  'Extension',
  'SubAgentActivity',
  'CollabAgentToolCall',
  'ImageView',
]);

// Context the client puts in front of the model in the user's name.
const INJECTED = /^(?:<[a-z_]+>|# AGENTS\.md)/;

const time = (value: unknown): Ms => Date.parse(value as string);
const seconds = (value: unknown): Ms | null => (typeof value === 'number' ? value * 1000 : null);
const firstLine = (text: string | null) => text?.split('\n', 1)[0] ?? null;
const bytes = (text: string | null) => (text === null ? null : Buffer.byteLength(text));

// As much of an output as an error excerpt can be taken from.
const KEPT = 4000;
/** The start of a text, as a string of its own: a plain slice would keep the whole text in memory. */
const startOf = (text: string) =>
  text.length > KEPT ? Buffer.from(text.slice(0, KEPT)).toString() : text;
const startOrNull = (text: string | null) => (text === null ? null : startOf(text));

function parseJson(text: string | null): Rec | null {
  if (text === null) return null;
  try {
    return rec(JSON.parse(text));
  } catch {
    return null; // arguments are written by the model, and can be cut short
  }
}

const textOf = (content: unknown): string =>
  recs(content)
    .map((part) => str(part.text))
    .filter((text) => text !== null)
    .join('\n');

function usageOf(value: unknown): Usage | null {
  const usage = rec(value);
  return (
    usage && {
      input: num(usage.input_tokens),
      cached: num(usage.cached_input_tokens),
      cacheWrite: num(usage.cache_write_input_tokens),
      output: num(usage.output_tokens),
    }
  );
}

function kindOf(meta: Rec): SessionKind {
  const spawned = rec(rec(meta.source)?.subagent);
  if (meta.thread_source === 'guardian_review' || spawned?.other === 'guardian') return 'system';
  return meta.thread_source === 'subagent' || spawned ? 'subagent' : 'main';
}

function initiatorOf(kind: SessionKind, turn: OpenTurn): Initiator {
  if (kind === 'system') return 'system';
  if (turn.parentTurnId !== null) return 'agent';
  if (turn.trigger !== null && HUMAN_TRIGGERS.has(turn.trigger)) return 'human';
  if (turn.trigger !== null && SYSTEM_TRIGGERS.has(turn.trigger)) return 'system';
  if (kind === 'subagent') return 'agent';
  return turn.typed.length > 0 ? 'human' : 'system';
}

/** `command` is an argv, usually a shell with the command line as its last argument. */
function commandLine(command: unknown): string | null {
  if (typeof command === 'string') return firstLine(command);
  if (!Array.isArray(command)) return null;
  const argv = command.filter((part) => typeof part === 'string');
  return firstLine(argv.length === 3 && /^-l?c$/.test(argv[1]!) ? argv[2]! : argv.join(' '));
}

/** The exit code in the text a shell tool hands back, in the layouts Codex has used. */
function exitCodeIn(output: string | null): number | null {
  if (output === null) return null;
  const code =
    /^(?:Chunk ID: .*\n)?Wall time: .*\nProcess exited with code (-?\d+)/.exec(output) ??
    /^Exit code: (-?\d+)/.exec(output) ??
    (output.startsWith('{"output":') ? /"metadata":\{"exit_code":(-?\d+)/.exec(output.slice(-200)) : null);
  return code ? Number(code[1]) : null;
}

/**
 * A call the client recorded: it says what kind of thing ran and how it ended.
 * The names given here stand in where the model's own name for the tool is not known.
 */
function describeItem(item: Rec): NonNullable<Call['item']> {
  const status = str(item.status);
  const ok = status === 'completed' ? true : status === 'failed' || status === 'declined' ? false : null;
  const duration = rec(item.duration);
  const base = {
    ok,
    outputBytes: null,
    errorText: null,
    ranMs: duration ? num(duration.secs) * 1000 + num(duration.nanos) / 1e6 : null,
  };
  switch (item.type) {
    case 'CommandExecution': {
      const output = str(item.aggregated_output);
      return {
        ...base,
        name: 'command',
        category: 'shell',
        target: commandLine(item.command),
        outputBytes: bytes(output),
        errorText: ok === false ? startOrNull(output) : null,
      };
    }
    case 'FileChange':
      return {
        ...base,
        name: 'apply_patch',
        category: 'file_edit',
        target: Object.keys(rec(item.changes) ?? {})[0] ?? null,
        errorText: ok === false ? startOrNull(str(item.stderr) || str(item.stdout)) : null,
      };
    case 'McpToolCall':
      return {
        ...base,
        name: `mcp__${str(item.server)}__${str(item.tool)}`,
        category: 'mcp',
        target: null,
        errorText: ok === false ? startOrNull(str(rec(item.error)?.message)) : null,
      };
    case 'WebSearch': {
      const action = rec(item.action);
      return {
        ...base,
        name: 'web_search',
        category: 'web',
        target: str(item.query) || str(action?.query) || str(action?.url),
      };
    }
    case 'Extension': {
      const kind = str(item.kind) ?? 'extension';
      return {
        ...base,
        name: kind,
        category: kind.startsWith('web.') ? 'web' : 'other',
        target: str(item.query),
      };
    }
    case 'SubAgentActivity':
      return {
        ...base,
        name: `agent_${str(item.kind)}`,
        category: 'subagent',
        target: str(item.agent_path),
      };
    case 'CollabAgentToolCall':
      return { ...base, name: str(item.tool) ?? 'agent', category: 'subagent', target: null };
    default:
      // ImageView
      return { ...base, name: 'view_image', category: 'file_read', target: str(item.path) };
  }
}


/** What the model asked for: which tool, and on what. */
function describeRequest(
  name: string,
  namespace: string | null,
  args: Rec | null,
  input: string | null,
): NonNullable<Call['request']> {
  const arg = (key: string) => str(args?.[key]);
  const base = { name, shell: false };
  if (SHELL_TOOLS.has(name)) {
    return { ...base, category: 'shell', target: commandLine(args?.cmd ?? args?.command), shell: true };
  }
  if (name === 'apply_patch') {
    const file = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/m.exec(input ?? arg('input') ?? '');
    return { ...base, category: 'file_edit', target: file?.[1] ?? null };
  }
  if (name === 'view_image') return { ...base, category: 'file_read', target: arg('path') };
  if (name === 'web_search' || namespace === 'web') {
    return { ...base, category: 'web', target: arg('query') ?? arg('url') };
  }
  if (AGENT_TOOLS.has(name) || AGENT_NAMESPACES.has(namespace ?? '')) {
    return { ...base, category: 'subagent', target: arg('agent_type') ?? arg('task_name') ?? arg('target') };
  }
  if (namespace?.startsWith('mcp__')) {
    const prefix = namespace.endsWith('__') ? namespace : `${namespace}__`;
    return { ...base, name: `${prefix}${name}`, category: 'mcp', target: null };
  }
  if (name.startsWith('mcp__')) return { ...base, category: 'mcp', target: null };
  return { ...base, category: 'other', target: null };
}

function toolCall(call: Call): ParsedToolCall {
  const { item, output } = call;
  // A shell tool says in its output how the command ended.
  const exited = call.request?.shell ? (output?.exitCode ?? null) : null;
  const described = item
    ? // Only an MCP record names the tool better than the model's request does.
      { ...item, name: item.category === 'mcp' ? item.name : (call.name ?? item.name) }
    : {
        ...call.request!,
        ok: exited === null ? null : exited === 0,
        outputBytes: output?.bytes ?? null,
        errorText: exited !== null && exited !== 0 ? output!.start : null,
      };
  const ran = item?.ranMs ?? null;
  const startedAt =
    call.requestedAt ?? (call.itemAt !== null && ran !== null ? Math.round(call.itemAt - ran) : null);
  const endedAt = call.itemAt ?? call.outputAt;
  return {
    nativeId: call.id,
    name: described.name,
    category: described.category,
    target: described.target,
    ok: described.ok,
    startedAt,
    // The two records of a call are now and then written in the other order.
    endedAt: endedAt !== null && startedAt !== null ? Math.max(endedAt, startedAt) : endedAt,
    approvedBy: null,
    outputBytes: described.outputBytes,
    errorText: described.errorText,
  };
}

function finish(kind: SessionKind, turn: OpenTurn): CodexTurn {
  const replies = turn.replies.length > 0 ? turn.replies : turn.said;
  const final = replies.findLast((reply) => reply.phase === 'final_answer');
  // The reply the turn ended on: marked as the answer, or named by the turn's end, or simply the last.
  const conclusion = final?.text ?? turn.lastAgentMessage ?? replies.at(-1)?.text ?? null;
  const earlier = replies.filter((reply) => reply !== final && reply.text !== conclusion);
  const input = [turn.typed, turn.relayed, turn.given].find((texts) => texts.length > 0);
  const usage = turn.recorded ?? turn.counted;
  const extra: Json = {};
  if (turn.mode !== null && turn.mode !== 'default') extra.mode = turn.mode;
  if (turn.parentTurnId !== null) extra.parentTurnId = turn.parentTurnId;
  if (turn.error !== null) extra.error = turn.error;
  return {
    nativeId: turn.id,
    ordinal: turn.ordinal,
    startedAt: turn.startedAt,
    endedAt: turn.endedAt ?? (turn.lastAt > turn.firstAt ? Math.max(turn.lastAt, turn.startedAt) : null),
    initiator: initiatorOf(kind, turn),
    initiatorRaw: turn.trigger,
    // Codex guardian/system review sessions repeat huge review prompts; drop input text while keeping tokens and verdict.
    inputText: kind === 'system' ? null : (input?.join('\n\n') ?? null),
    conclusionText: conclusion,
    commentaryText: earlier.length > 0 ? earlier.map((reply) => reply.text).join('\n\n') : null,
    status: turn.status,
    model: turn.model,
    // Codex counts cached and cache-writing input inside input_tokens.
    inputTokens: usage && usage.input - usage.cached - usage.cacheWrite,
    outputTokens: usage && usage.output,
    cacheReadTokens: usage && usage.cached,
    cacheWriteTokens: usage && usage.cacheWrite,
    extra: Object.keys(extra).length > 0 ? extra : null,
    toolCalls: turn.calls.filter((call) => !call.wraps).map(toolCall),
  };
}

/**
 * Parses the lines of one rollout file. Turns are the stretches between
 * task_started and task_complete or turn_aborted, told apart by turn id: a
 * thread can have several running at once.
 */
export async function parseCodexRollout(
  lines: Iterable<string> | AsyncIterable<string>,
): Promise<CodexRollout> {
  let meta: Rec | null = null;
  const turns = new Map<string, OpenTurn>();
  const calls = new Map<string, Call>();
  /** Turns started and not yet ended, oldest first. A record that names no turn belongs to the newest. */
  const running: OpenTurn[] = [];

  const callOf = (id: string, turn: OpenTurn): Call => {
    let call = calls.get(id);
    if (!call) {
      call = {
        id,
        name: null,
        request: null,
        requestedAt: null,
        output: null,
        outputAt: null,
        item: null,
        itemAt: null,
        wraps: false,
      };
      calls.set(id, call);
      turn.calls.push(call);
    }
    return call;
  };

  for await (const line of lines) {
    const record = JSON.parse(line) as Rec;
    const payload = rec(record.payload) ?? {};
    const at = time(record.timestamp);

    if (record.type === 'session_meta') {
      // A second one, when present, describes the thread this one was forked from.
      meta ??= payload;
      continue;
    }

    if (record.type === 'event_msg' && payload.type === 'task_started') {
      const id = payload.turn_id as string;
      const attribution = rec(payload.turn_attribution);
      const turn: OpenTurn = {
        id,
        ordinal: record.ordinal as number,
        // A fork made by copying stamps the copied records with the time of the copy;
        // started_at keeps the real one.
        startedAt: seconds(payload.started_at) ?? at,
        firstAt: at,
        lastAt: at,
        endedAt: null,
        status: 'open',
        trigger: str(attribution?.turn_trigger),
        parentTurnId: str(attribution?.parent_turn_id),
        mode: str(payload.collaboration_mode_kind),
        error: null,
        typed: [],
        relayed: [],
        given: [],
        replies: [],
        said: [],
        lastAgentMessage: null,
        recorded: null,
        counted: null,
        model: null,
        calls: [],
        script: null,
      };
      turns.set(id, turn);
      running.push(turn);
      continue;
    }

    // What the client records names its turn; a turn this file does not know started in the
    // file it continues. What went to and from the model may carry the id of another thread's
    // turn (a review names the turn it reviews), or none: it belongs to the newest turn running.
    const turnId = str(payload.turn_id);
    const turn =
      turnId !== null
        ? turns.get(turnId)
        : (turns.get(rec(payload.internal_chat_message_metadata_passthrough)?.turn_id as string) ??
          running.at(-1));
    if (!turn) continue;
    turn.lastAt = Math.max(turn.lastAt, at);

    if (record.type === 'event_msg') {
      if (payload.type === 'task_complete' || payload.type === 'turn_aborted') {
        const error = rec(payload.error);
        turn.endedAt = seconds(payload.completed_at) ?? at;
        turn.status =
          payload.type === 'turn_aborted' ? 'interrupted' : error ? 'failed' : 'completed';
        turn.lastAgentMessage = str(payload.last_agent_message);
        if (error) {
          const info = error.codex_error_info;
          turn.error = str(info) ?? Object.keys(rec(info) ?? {})[0] ?? str(error.message);
        }
        if (running.includes(turn)) running.splice(running.indexOf(turn), 1);
      } else if (payload.type === 'item_completed') {
        const item = rec(payload.item) ?? {};
        if (item.type === 'UserMessage') {
          const text = textOf(item.content);
          if (text) turn.typed.push(text);
        } else if (item.type === 'AgentMessage') {
          turn.replies.push({ text: textOf(item.content), phase: str(item.phase) });
        } else if (TOOL_ITEMS.has(item.type as string)) {
          if (turn.script && !calls.has(item.id as string)) turn.script.wraps = true;
          const call = callOf(item.id as string, turn);
          call.item = describeItem(item);
          call.itemAt = at;
        }
      } else if (payload.type === 'token_count') {
        const last = usageOf(rec(payload.info)?.last_token_usage);
        if (last) {
          const sum = (turn.counted ??= { input: 0, cached: 0, cacheWrite: 0, output: 0 });
          sum.input += last.input;
          sum.cached += last.cached;
          sum.cacheWrite += last.cacheWrite;
          sum.output += last.output;
        }
      }
    } else if (record.type === 'token_usage_record') {
      // Each one carries the turn's running total, so the last one is the turn's usage.
      turn.recorded = usageOf(payload.turn_token_usage) ?? turn.recorded;
      turn.model = str(payload.model) ?? turn.model;
    } else if (record.type === 'turn_context') {
      turn.model ??= str(payload.model);
    } else if (record.type === 'response_item') {
      const type = payload.type as string;
      if (type === 'message') {
        const text = textOf(payload.content);
        if (payload.role === 'assistant') turn.said.push({ text, phase: str(payload.phase) });
        else if (payload.role === 'user' && text && !INJECTED.test(text)) turn.given.push(text);
      } else if (type === 'agent_message') {
        const text = textOf(payload.content);
        if (text && payload.author !== meta?.agent_path) turn.relayed.push(text);
      } else if (type.endsWith('_call')) {
        // A web search the model ran itself carries no id here; the client's record of it does.
        const id = str(payload.call_id) ?? str(payload.id);
        if (id === null) continue;
        const call = callOf(id, turn);
        call.name = str(payload.name) ?? type.slice(0, -'_call'.length);
        call.request = describeRequest(
          call.name,
          str(payload.namespace),
          parseJson(str(payload.arguments)) ?? rec(payload.action),
          str(payload.input),
        );
        call.requestedAt = at;
        if (type === 'custom_tool_call' && call.name === 'exec') turn.script = call;
      } else if (type.endsWith('_output')) {
        const call = calls.get(payload.call_id as string);
        if (!call) continue;
        const output = str(payload.output) ?? textOf(payload.output);
        call.output = { bytes: Buffer.byteLength(output), exitCode: exitCodeIn(output), start: startOf(output) };
        call.outputAt = at;
        if (turn.script === call) turn.script = null;
      }
    }
  }

  if (!meta) throw new Error('not a Codex rollout: it has no session_meta record');
  const kind = kindOf(meta);
  const spawn = rec(rec(rec(meta.source)?.subagent)?.thread_spawn);
  const git = rec(meta.git);
  const base = rec(meta.history_base);
  return {
    threadId: meta.id as string,
    kind,
    parentThreadId:
      str(meta.parent_thread_id) ?? str(spawn?.parent_thread_id) ?? str(meta.forked_from_id),
    cwd: str(meta.cwd),
    gitBranch: str(git?.branch),
    repoUrl: str(git?.repository_url),
    extra: {
      originator: meta.originator,
      cliVersion: meta.cli_version,
      threadSource: meta.thread_source ?? (typeof meta.source === 'string' ? meta.source : undefined),
      agentRole: meta.agent_role,
      agentNickname: meta.agent_nickname,
    },
    base: base && { key: base.thread_id as string, end: base.end_ordinal_exclusive as number },
    turns: [...turns.values()].map((turn) => finish(kind, turn)),
  };
}
