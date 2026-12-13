import type { Stats } from './core/stats.ts';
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
