import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildRhythmSeries,
  computeReportHighlights,
  extractBulletBadge,
  matchGroupToCardId,
  parseReportMarkdown,
  shouldFallbackToRepoGroups,
} from '../web/src/components/report-visual-utils.ts';

test('parseReportMarkdown strips top H1, extracts lead summary, strips numbering, splits stat-like H3 brackets, and ignores headings inside fences', () => {
  const md = [
    '# 2026 年度工作报告',
    '',
    '## 一、年度总览',
    '全年共推进 120 场有效协作，主线非常清晰。',
    '',
    '## 二、全年主线成果',
    '按投入权重排序如下：',
    '',
    '### 1. acme-billing 计费重构（9h 04m · 21.9% · 142 场）',
    '- **结果**：完成多币种账本切换。',
    '- **下一步**：清理 2 个老归档脚本。',
    '',
    '### 02 API 网关 (AGW)',
    '- 统一了鉴权头校验。',
    '```markdown',
    '## not a real section',
    '### not a real card',
    '```',
    '',
    '## 03 明年延续与减法建议',
    '- 【延续】先原型后实现。',
    '- 【减法】减少跨天小脚本拖尾。',
  ].join('\n');

  const doc = parseReportMarkdown(md);
  assert.equal(doc.fallbackMarkdown, null);
  assert.equal(doc.leadTitle, '年度总览');
  assert.equal(doc.leadMarkdown, '全年共推进 120 场有效协作，主线非常清晰。');
  assert.equal(doc.sections.length, 2);

  const s0 = doc.sections[0]!;
  assert.equal(s0.id, 'report-sec-0');
  assert.equal(s0.index, '01');
  assert.equal(s0.title, '全年主线成果');
  assert.equal(s0.introMarkdown, '按投入权重排序如下：');
  assert.equal(s0.cards.length, 2);

  assert.equal(s0.cards[0]!.id, 'report-sec-0-card-0');
  assert.equal(s0.cards[0]!.index, '01');
  assert.equal(s0.cards[0]!.title, 'acme-billing 计费重构');
  assert.equal(s0.cards[0]!.stat, '9h 04m · 21.9% · 142 场');

  // Non-stat acronym stays part of the card title; fenced headings are untouched
  assert.equal(s0.cards[1]!.title, 'API 网关 (AGW)');
  assert.equal(s0.cards[1]!.stat, null);
  assert.ok(s0.cards[1]!.bodyMarkdown.includes('## not a real section'));

  const s1 = doc.sections[1]!;
  assert.equal(s1.index, '02');
  assert.equal(s1.title, '明年延续与减法建议');
  assert.equal(s1.cards.length, 0);
  assert.ok(s1.bodyMarkdown.includes('【延续】'));
});

test('parseReportMarkdown handles no-H2 fallback, H3 inside overview, and empty body cleanly', () => {
  const empty = parseReportMarkdown('   \n\n  ');
  assert.equal(empty.fallbackMarkdown, '');
  assert.equal(empty.sections.length, 0);
  assert.equal(empty.leadMarkdown, null);

  const noH2 = parseReportMarkdown('# 标题\n\n这是一段没有二级标题的纯正文。\n\n- 要点 A');
  assert.equal(noH2.sections.length, 0);
  assert.equal(noH2.fallbackMarkdown, '这是一段没有二级标题的纯正文。\n\n- 要点 A');

  // First H2 named 概览 containing H3 must NOT be pulled into the lead card
  const nestedLead = parseReportMarkdown('## 概览\n\n### 子项 A\n- 内容');
  assert.equal(nestedLead.leadMarkdown, null);
  assert.equal(nestedLead.sections.length, 1);
  assert.equal(nestedLead.sections[0]!.title, '概览');
  assert.equal(nestedLead.sections[0]!.cards.length, 1);

  // First H2 with non-summary title stays a regular section
  const nonSummary = parseReportMarkdown('## 重点事项\n\n- 完成 A');
  assert.equal(nonSummary.leadMarkdown, null);
  assert.equal(nonSummary.sections.length, 1);
  assert.equal(nonSummary.sections[0]!.title, '重点事项');
});

test('extractBulletBadge matches explicit labels only and leaves plain bullets untouched', () => {
  assert.deepEqual(extractBulletBadge('**结果**：完成上线'), { label: '结果', tone: 'neutral', rest: '完成上线' });
  assert.deepEqual(extractBulletBadge('**Next**: Ship v0.2.7'), { label: 'Next', tone: 'neutral', rest: 'Ship v0.2.7' });
  assert.deepEqual(extractBulletBadge('【延续】先原型后实现'), { label: '延续', tone: 'keep', rest: '先原型后实现' });
  assert.deepEqual(extractBulletBadge('**减法**：少熬夜'), { label: '减法', tone: 'cut', rest: '少熬夜' });
  assert.equal(extractBulletBadge('普通列表项，不应套标签'), null);
  assert.equal(extractBulletBadge('**随机加粗**：不是已知标签'), null);
});

test('computeReportHighlights computes streaks, peak day/hour, total tokens, and honors annual override', () => {
  const byDay = [
    { date: '2026-11-01', focusTimeMs: 30 * 60_000, agentTimeMs: 60 * 60_000, turns: 4 },
    { date: '2026-11-02', focusTimeMs: 90 * 60_000, agentTimeMs: 120 * 60_000, turns: 8 },
    { date: '2026-11-03', focusTimeMs: 45 * 60_000, agentTimeMs: 30 * 60_000, turns: 5 },
    { date: '2026-11-04', focusTimeMs: 0, agentTimeMs: 0, turns: 0 },
    { date: '2026-11-05', focusTimeMs: 20 * 60_000, agentTimeMs: 10 * 60_000, turns: 2 },
  ];
  const byHour = [
    { hour: 9, focusTimeMs: 20 * 60_000, humanInputs: 4 },
    { hour: 14, focusTimeMs: 65 * 60_000, humanInputs: 12 },
  ];
  const hl = computeReportHighlights({
    byDay,
    byHour,
    tokens: { input: 1000, output: 500, cacheRead: 2500, cacheWrite: 100 },
  });
  assert.equal(hl.activeDays, 4);
  assert.equal(hl.longestStreakDays, 3);
  assert.deepEqual(hl.longestStreakRange, { start: '2026-11-01', end: '2026-11-03' });
  assert.deepEqual(hl.peakDay, { date: '2026-11-02', focusTimeMs: 90 * 60_000 });
  assert.deepEqual(hl.peakHour, { hour: 14, focusTimeMs: 65 * 60_000 });
  assert.equal(hl.totalTokens, 4100);
  assert.equal(hl.latestNight, null);

  const hlAnnual = computeReportHighlights({
    byDay,
    byHour,
    annual: {
      activeDays: 200,
      longestStreakDays: 19,
      peakDay: { date: '2026-11-14', focusTimeMs: 360 * 60_000 },
      totalTokens: 9_000_000,
      latestNight: { date: '2026-08-03', time: '01:42' },
    },
  });
  assert.equal(hlAnnual.activeDays, 200);
  assert.equal(hlAnnual.longestStreakDays, 19);
  assert.equal(hlAnnual.longestStreakRange, null);
  assert.deepEqual(hlAnnual.latestNight, { date: '2026-08-03', time: '01:42' });
});

test('buildRhythmSeries adapts granularity across daily, weekly, monthly, and full calendar year', () => {
  const daily = buildRhythmSeries({
    startYmd: '2026-12-17',
    endInclusiveYmd: '2026-12-17',
    days: 1,
    fullCalendarYear: null,
    byDay: [],
    byHour: [{ hour: 14, focusTimeMs: 42 * 60_000 }],
    isEn: false,
  });
  assert.equal(daily.granularity, 'hour');
  assert.equal(daily.buckets.length, 24);
  assert.equal(daily.peakIdx, 14);
  assert.equal(daily.buckets[14]!.fullLabel, '14:00–15:00');
  assert.equal(daily.buckets[0]!.label, '0');
  assert.equal(daily.buckets[6]!.label, '6');
  assert.equal(daily.buckets[12]!.label, '12');
  assert.equal(daily.buckets[18]!.label, '18');
  assert.equal(daily.buckets[7]!.label, '');

  const weekly = buildRhythmSeries({
    startYmd: '2026-12-14',
    endInclusiveYmd: '2026-12-20',
    days: 7,
    fullCalendarYear: null,
    byDay: [{ date: '2026-12-16', focusTimeMs: 120 * 60_000, agentTimeMs: 180 * 60_000 }],
    byHour: [],
    isEn: false,
  });
  assert.equal(weekly.granularity, 'day');
  assert.equal(weekly.buckets.length, 7);
  assert.equal(weekly.peakIdx, 2);
  assert.equal(weekly.buckets[0]!.label, '一');
  assert.equal(weekly.buckets[2]!.fullLabel, '12/16');

  const monthly = buildRhythmSeries({
    startYmd: '2026-12-01',
    endInclusiveYmd: '2026-12-31',
    days: 31,
    fullCalendarYear: null,
    byDay: [{ date: '2026-12-12', focusTimeMs: 260 * 60_000, agentTimeMs: 500 * 60_000 }],
    byHour: [],
    isEn: false,
  });
  assert.equal(monthly.granularity, 'day');
  assert.equal(monthly.buckets.length, 31);
  assert.equal(monthly.peakIdx, 11);
  assert.equal(monthly.buckets[0]!.label, '1');
  assert.equal(monthly.buckets[4]!.label, '5');
  assert.equal(monthly.buckets[29]!.label, '30');

  const yearly = buildRhythmSeries({
    startYmd: '2026-01-01',
    endInclusiveYmd: '2026-12-31',
    days: 365,
    fullCalendarYear: 2026,
    byDay: [{ date: '2026-11-10', focusTimeMs: 44 * 3_600_000, agentTimeMs: 118 * 3_600_000 }],
    byHour: [],
    annualByMonth: [{ month: 11, focusTimeMs: 44 * 3_600_000, sessions: 142 }],
    isEn: false,
  });
  assert.equal(yearly.granularity, 'month');
  assert.equal(yearly.buckets.length, 12);
  assert.equal(yearly.peakIdx, 10);
  assert.equal(yearly.buckets[10]!.label, '11月');
  assert.equal(yearly.buckets[10]!.fullLabel, '11 月');
  assert.equal(yearly.buckets[10]!.sessions, 142);
});

test('shouldFallbackToRepoGroups and matchGroupToCardId enforce zero-classification fallback and safe card matching', () => {
  assert.equal(shouldFallbackToRepoGroups([]), true);
  assert.equal(
    shouldFallbackToRepoGroups([
      { id: null, focusTimeMs: 100, agentTimeMs: 0, sessions: 2 },
      { id: '__adhoc__', focusTimeMs: 50, agentTimeMs: 0, sessions: 1 },
    ]),
    true,
  );
  assert.equal(
    shouldFallbackToRepoGroups([
      { id: 't-1', focusTimeMs: 100, agentTimeMs: 0, sessions: 2 },
      { id: null, focusTimeMs: 50, agentTimeMs: 0, sessions: 1 },
    ]),
    false,
  );

  const cards = [
    { id: 'c1', title: 'acme-billing 计费重构' },
    { id: 'c2', title: '可观测与线上排障' },
  ];
  assert.equal(matchGroupToCardId('acme-billing', cards), 'c1');
  assert.equal(matchGroupToCardId('可观测与线上排障', cards), 'c2');
  assert.equal(matchGroupToCardId('完全不存在的事项', cards), null);
  assert.equal(matchGroupToCardId('a', cards), null);
});
