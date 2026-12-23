import type { Stats } from './core/stats.ts';
import type { TopicDetailResponse } from './core/web.ts';
import type { TopicCatalogEntry } from './core/write.ts';
import { InputError } from './errors.ts';
import { formatLocal } from './time.ts';

export function formatDuration(ms: number): string {
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`;
}

const TIME_KEY = /(At|^from|^to|^periodStart|^periodEnd)$/;

/**
 * Shapes a core result for a reader that should not do arithmetic: instants
 * become local date-times, durations ('…Ms' keys, which lose the suffix)
 * become '3h 05m', and empty fields are dropped.
 */
export function present(value: unknown, timezone: string): unknown {
  if (Array.isArray(value)) return value.map((item) => present(item, timezone));
  if (typeof value !== 'object' || value === null) return value;
  const shaped: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (item === null || item === undefined) continue;
    if (typeof item === 'number' && key.endsWith('Ms')) shaped[key.slice(0, -2)] = formatDuration(item);
    else if (typeof item === 'number' && TIME_KEY.test(key)) shaped[key] = formatLocal(item, timezone);
    else shaped[key] = present(item, timezone);
  }
  return shaped;
}

/** Rows as lines, columns padded to line up. Every column is right-aligned but the last. */
function table(header: string[], rows: string[][]): string[] {
  const all = [header, ...rows];
  const widths = header.map((_, column) => Math.max(...all.map((row) => row[column]!.length)));
  return all.map((row) =>
    `  ${row.map((cell, i) => (i === row.length - 1 ? cell : cell.padStart(widths[i]!))).join('  ')}`.trimEnd(),
  );
}

const bar = (part: number, most: number) => '█'.repeat(most === 0 ? 0 : Math.round((part / most) * 24));

/** A period's stats as plain text for a terminal. */
export function statsText(s: Stats): string {
  const count = (value: number) => value.toLocaleString('en-US');
  const when = (at: number) => formatLocal(at, s.timezone).slice(0, 16).replace('T', ' ');
  const tokens = (t: Stats['tokens']) => [t.input, t.output, t.cacheRead, t.cacheWrite].map(count);
  const tokenHeader = ['input', 'output', 'cache read', 'cache write'];
  const categories = Object.entries(s.toolCalls.byCategory).sort((a, b) => b[1] - a[1]);
  const mostFocusInDay = Math.max(0, ...s.byDay.map((day) => day.focusTimeMs));
  const mostFocusInHour = Math.max(0, ...s.byHour.map((hour) => hour.focusTimeMs));

  return [
    `${when(s.from)} to ${when(s.to)} (${s.timezone})`,
    '',
    `sessions      ${count(s.sessions.main)} main, ${count(s.sessions.subagent)} subagent, ` +
      `${count(s.sessions.system)} automatic review`,
    `turns         ${count(s.turnsBySessionKind.main)} in main sessions, of which ${count(s.humanInputs)} started by you` +
      ` (and ${count(s.turns - s.turnsBySessionKind.main)} of subagents and reviews)`,
    `tool calls    ${count(s.toolCalls.total)}, of which ${count(s.toolCalls.failed)} failed and ` +
      `${count(s.toolCalls.approvedByHuman)} approved by you`,
    `              ${categories.map(([category, calls]) => `${category} ${count(calls)}`).join(', ')}`,
    `agent time    ${formatDuration(s.agent.timeMs)}  (turns of main sessions; stretches of more than ` +
      `${s.agent.maxIdleGapMinutes} min with nothing happening are cut: ${formatDuration(s.agent.uncappedTimeMs)} without the cut)`,
    `focus time    ${formatDuration(s.focus.timeMs)}  (estimate: pauses of at most ` +
      `${s.focus.presenceGapMinutes} min between your ${count(s.focus.actions)} inputs and interrupts)`,
    '',
    'tokens',
    ...table(
      [...tokenHeader, 'turns', 'sessions', 'agent'],
      [
        ...s.byAgent.map((a) => [...tokens(a.tokens), count(a.turns), count(a.sessions), a.agent]),
        [
          ...tokens(s.tokens),
          count(s.turns),
          count(s.sessions.main + s.sessions.subagent + s.sessions.system),
          'total',
        ],
      ],
    ),
    '',
    'by project',
    ...table(
      ['focus', 'share', 'agent', 'sessions', 'turns', 'inputs', 'output tokens', 'project'],
      s.byProject.map((p) => [
        formatDuration(p.focusTimeMs),
        `${p.focusShare}%`,
        formatDuration(p.agentTimeMs),
        count(p.sessions),
        count(p.turns),
        count(p.humanInputs),
        count(p.tokens.output),
        p.project,
      ]),
    ),
    '',
    'by topic',
    ...table(
      ['focus', 'share', 'agent', 'turns', 'inputs', 'topic'],
      s.byTopic.map((t) => [
        formatDuration(t.focusTimeMs),
        `${t.focusShare}%`,
        formatDuration(t.agentTimeMs),
        count(t.turns),
        count(t.humanInputs),
        t.name ?? '(no topic)',
      ]),
    ),
    '',
    'by day',
    ...table(
      ['date', 'focus', 'agent', 'inputs', 'turns', ''],
      s.byDay.map((day) => [
        day.date,
        formatDuration(day.focusTimeMs),
        formatDuration(day.agentTimeMs),
        count(day.humanInputs),
        count(day.turns),
        bar(day.focusTimeMs, mostFocusInDay),
      ]),
    ),
    '',
    'by hour of the day',
    ...table(
      ['hour', 'focus', 'inputs', ''],
      s.byHour.map((hour) => [
        String(hour.hour).padStart(2, '0'),
        formatDuration(hour.focusTimeMs),
        count(hour.humanInputs),
        bar(hour.focusTimeMs, mostFocusInHour),
      ]),
    ),
  ].join('\n');
}

/**
 * Resolves a CLI topic argument by exact id, then exact case-insensitive name,
 * then unique case-insensitive substring match on name.
 */
export function resolveTopicMatch<T extends { id: string; name: string }>(topics: T[], query: string): T {
  const trimmed = query.trim();
  const byId = topics.find((t) => t.id === trimmed);
  if (byId) return byId;
  const lower = trimmed.toLowerCase();
  const exact = topics.filter((t) => t.name.toLowerCase() === lower);
  if (exact.length === 1) return exact[0]!;
  if (exact.length > 1) {
    throw new InputError(`multiple topics matched "${trimmed}": ${exact.map((t) => t.name).join(', ')}`);
  }
  const partial = topics.filter((t) => t.name.toLowerCase().includes(lower));
  if (partial.length === 1) return partial[0]!;
  if (partial.length > 1) {
    throw new InputError(`multiple topics matched "${trimmed}": ${partial.map((t) => t.name).join(', ')}`);
  }
  throw new InputError(`topic not found: ${trimmed}`);
}

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

/** Formats a topic catalog as indented hierarchy text for `idid topics`. */
export function topicsCatalogText(catalog: TopicCatalogEntry[], timezone: string): string {
  if (catalog.length === 0) return 'No topics found.';
  const byId = new Map(catalog.map((t) => [t.id, t]));
  const children = new Map<string, TopicCatalogEntry[]>();
  const roots: TopicCatalogEntry[] = [];
  for (const t of catalog) {
    if (t.parentId !== null && byId.has(t.parentId)) {
      let arr = children.get(t.parentId);
      if (!arr) children.set(t.parentId, (arr = []));
      arr.push(t);
    } else {
      roots.push(t);
    }
  }
  const lines: string[] = [];
  const visit = (t: TopicCatalogEntry, depth: number, seen: Set<string>) => {
    if (seen.has(t.id)) return;
    seen.add(t.id);
    const indent = '  '.repeat(depth);
    const lastDate = t.lastActiveAt !== null ? `  ${formatLocal(t.lastActiveAt, timezone).slice(0, 10)}` : '';
    const countLabel = `${t.sessions} ${t.sessions === 1 ? 'session' : 'sessions'}`;
    lines.push(`${indent}${t.name}  [${t.status}]  ${countLabel}${lastDate}`);
    if (t.progressSummary) lines.push(`${indent}  summary: ${oneLine(t.progressSummary)}`);
    if (t.nextStep) lines.push(`${indent}  next: ${oneLine(t.nextStep)}`);
    for (const child of children.get(t.id) ?? []) visit(child, depth + 1, seen);
  };
  const seen = new Set<string>();
  for (const root of roots) visit(root, 0, seen);
  return lines.join('\n');
}

/** Formats one topic's detail as readable plain text for `idid topic <name-or-id>`. */
export function topicDetailText(detail: TopicDetailResponse, timezone: string): string {
  const path = detail.breadcrumbs.map((b) => b.name).join(' / ') || detail.topic.name;
  const lastDate =
    detail.lastActiveAt !== null ? `  last active: ${formatLocal(detail.lastActiveAt, timezone).slice(0, 10)}` : '';
  const lines: string[] = [
    path,
    `status: ${detail.topic.status}  sessions: ${detail.totalSessions}  agent: ${formatDuration(detail.totalAgentTimeMs)}${lastDate}`,
  ];
  if (detail.progress) {
    lines.push('', `summary: ${oneLine(detail.progress.summary)}`);
    if (detail.progress.nextStep) lines.push(`next: ${oneLine(detail.progress.nextStep)}`);
    if (detail.progress.milestones.length > 0) {
      lines.push('milestones:');
      for (const m of detail.progress.milestones) {
        const prefix = m.date ? `${m.date} ` : '';
        const tail = m.detail ? `: ${oneLine(m.detail)}` : '';
        lines.push(`  - ${prefix}${m.title}${tail}`);
      }
    }
  }
  if (detail.children.length > 0) {
    lines.push('', 'subtopics:');
    for (const c of detail.children) {
      lines.push(`  - ${c.name} [${c.status}] (${c.totalSessions}, ${formatDuration(c.totalAgentTimeMs)})`);
    }
  }
  if (detail.sessions.length > 0) {
    lines.push('', 'recent sessions:');
    for (const s of detail.sessions.slice(0, 5)) {
      const date = formatLocal(s.lastActiveAt, timezone).slice(0, 10);
      const label = oneLine(s.title ?? s.firstInput?.split('\n')[0]?.slice(0, 60) ?? s.id);
      lines.push(`  - ${date}  ${label}  (${s.agent} · ${s.host} · ${s.id})`);
    }
  }
  return lines.join('\n');
}
