import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { listPlugins, preparePluginRun } from '../src/core/plugins.ts';
import { calendarView, dashboardOverview, todayPulse, topicDetail } from '../src/core/web.ts';
import { setTopicLinks, upsertTopic, writeAnnotation, writeTopicProgress } from '../src/core/write.ts';
import { createMcpServer } from '../src/mcp.ts';
import { openDatabase } from '../src/schema.ts';
import { createHttpServer } from '../src/server.ts';
import { REFLECTION_INSIGHT_KINDS } from '../src/types.ts';
import { assignDistinctSlots, colorSlot, isUnknownRepo } from '../web/src/api.ts';
import { buildSessionHandoff, buildTopicHandoff, clipAtBoundary } from '../web/src/handoff.ts';
import { call, seed, turn } from './helpers.ts';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

async function startTestServer(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'idid-v6-'));
  const dbPath = join(dir, 'idid.db');
  const configPath = join(dir, 'config.json');
  const staticDir = join(dir, 'static');
  mkdirSync(staticDir, { recursive: true });
  writeFileSync(join(staticDir, 'index.html'), '<!doctype html><title>idid</title>');

  const db = openDatabase(dbPath);
  const { server } = createHttpServer({
    db,
    dbPath,
    configPath,
    skillsDir: join(REPO_ROOT, 'skills'),
    userPluginsDir: join(dir, 'user-plugins'),
    staticDir,
    repoDir: REPO_ROOT,
    timezone: 'UTC',
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const base = `http://127.0.0.1:${port}`;

  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const req = async (path: string, init?: RequestInit) => {
    const res = await fetch(`${base}${path}`, {
      ...init,
      headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
    });
    const text = await res.text();
    let json: Record<string, unknown> | null = null;
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      json = null;
    }
    return { status: res.status, text, json };
  };

  return { db, dir, req };
}

function turnAt(
  id: string,
  startedAtMs: number,
  endedAtMs: number,
  over: Parameters<typeof turn>[3] = {},
) {
  return {
    ...turn(id, 0, 1, over),
    startedAt: startedAtMs,
    endedAt: endedAtMs,
  };
}

test('Insights 2.0: 4 built-in reflection skills discovered and accepted by MCP and HTTP APIs', async (t) => {
  const { db, req } = await startTestServer(t);
  const plugins = listPlugins({ skillsDir: join(REPO_ROOT, 'skills'), userPluginsDir: join(REPO_ROOT, '.missing') });
  const ids = new Set(plugins.map((p) => p.id));
  for (const expected of ['insight-double-loop', 'insight-drucker', 'insight-munger', 'insight-aar']) {
    assert.ok(ids.has(expected), `expected built-in skill ${expected}`);
    const prepared = preparePluginRun(plugins, expected, { from: '2026-01-01', to: '2026-01-31', lang: 'zh' });
    assert.ok(prepared.prompt.includes('write_insight'));
  }

  const now = Date.now();
  const sid = seed(db, 'ins-s1', [turnAt('ins-t1', now - 2 * DAY_MS, now - 2 * DAY_MS + 60_000)]);

  // Test MCP write_insight & list_insights for all 4 reflection kinds
  const mcp = createMcpServer(db, { timezone: 'UTC' });
  let reqId = 1;
  const callTool = (name: string, args: Record<string, unknown>) => {
    const res = mcp.handle({
      jsonrpc: '2.0',
      id: reqId++,
      method: 'tools/call',
      params: {
        name,
        arguments: args,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': {},
          'io.modelcontextprotocol/clientInfo': { name: 'test-client', version: '1.0' },
        },
      },
    }) as { result: { isError: boolean; content: { text: string }[] } };
    assert.equal(res.result.isError, false, `MCP ${name} failed: ${res.result.content[0]?.text}`);
    return JSON.parse(res.result.content[0]!.text) as Record<string, unknown>;
  };

  for (const kind of REFLECTION_INSIGHT_KINDS) {
    const written = callTool('write_insight', {
      kind,
      periodStart: '2026-01-01',
      periodEnd: '2026-01-31',
      body: `## 核心观察\n\n### ${kind} 发现\n基于真实原话的观察。\n\n## 可执行规则\n1. 先对齐再开写。`,
      spans: [{ sessionId: sid }],
    });
    assert.ok(written.id, `write_insight should succeed for ${kind}`);

    const listed = callTool('list_insights', { kind });
    const items = listed.insights as { kind: string }[];
    assert.equal(items.length, 1);
    assert.equal(items[0]!.kind, kind);

    // HTTP GET by kind
    const httpGet = await req(`/api/insights?kind=${encodeURIComponent(kind)}`);
    assert.equal(httpGet.status, 200);
    const httpItems = (httpGet.json as { insights: { kind: string }[] }).insights;
    assert.equal(httpItems.length, 1);
    assert.equal(httpItems[0]!.kind, kind);
  }

  // HTTP POST for an insight kind and reject unknown kind
  const httpPost = await req('/api/insights', {
    method: 'POST',
    body: JSON.stringify({
      kind: 'insight:aar',
      periodStart: now - 7 * DAY_MS,
      periodEnd: now,
      body: '## Key Observations\n\n### Blocker\nAAR note.',
      spans: [{ sessionId: sid }],
    }),
  });
  assert.equal(httpPost.status, 201);

  const badKind = await req('/api/insights?kind=insight:unknown');
  assert.equal(badKind.status, 400);
});

test('Overview supports from=all across multi-month history', async (t) => {
  const { db, req } = await startTestServer(t);
  const now = Date.now();
  seed(db, 'old-s', [turnAt('old-t1', now - 150 * DAY_MS, now - 150 * DAY_MS + 120_000)], { host: 'mac' });
  seed(db, 'new-s', [turnAt('new-t1', now - 2 * HOUR_MS, now - 2 * HOUR_MS + 120_000)], { host: 'linux' });

  const allRes = await req(`/api/overview?from=all&to=${now + DAY_MS}&gap=10&groupBy=topic&tz=UTC&compact=1`);
  assert.equal(allRes.status, 200);
  const ov = allRes.json as { validSessions: number; activeHosts: number };
  assert.equal(ov.validSessions, 2);
  assert.equal(ov.activeHosts, 2);

  const recentRes = await req(
    `/api/overview?from=${now - 7 * DAY_MS}&to=${now + DAY_MS}&gap=10&groupBy=topic&tz=UTC&compact=1`,
  );
  assert.equal(recentRes.status, 200);
  assert.equal((recentRes.json as { validSessions: number }).validSessions, 1);
});

test('todayPulse returns todayHosts and todayAgents isolated strictly to today', async (t) => {
  const { db, req } = await startTestServer(t);
  const now = Date.now();
  const utcDayStart = Date.UTC(
    new Date(now).getUTCFullYear(),
    new Date(now).getUTCMonth(),
    new Date(now).getUTCDate(),
  );

  // Yesterday session on host "old-host" with agent "pi"
  seed(db, 'yest-1', [turnAt('yt-1', utcDayStart - 3 * HOUR_MS, utcDayStart - 2 * HOUR_MS)], {
    host: 'old-host',
    agent: 'pi',
  });
  // Today sessions on "mac" (claude-code) and "workbox" (codex)
  seed(db, 'today-1', [turnAt('tt-1', utcDayStart + HOUR_MS, utcDayStart + HOUR_MS + 300_000)], {
    host: 'mac',
    agent: 'claude-code',
  });
  seed(db, 'today-2', [turnAt('tt-2', utcDayStart + 2 * HOUR_MS, utcDayStart + 2 * HOUR_MS + 180_000)], {
    host: 'workbox',
    agent: 'codex',
  });

  const pulse = todayPulse(db, { timezone: 'UTC', presenceGapMinutes: 10, now: utcDayStart + 4 * HOUR_MS });
  assert.deepEqual([...pulse.todayHosts].sort(), ['mac', 'workbox']);
  assert.equal(pulse.todayHosts.includes('old-host'), false);
  assert.deepEqual(
    pulse.todayAgents.map((a) => a.agent).sort(),
    ['claude-code', 'codex'],
  );
  assert.equal(
    pulse.todayAgents.some((a) => a.agent === 'pi'),
    false,
  );

  const httpRes = await req('/api/today-pulse?gap=10&tz=UTC');
  assert.equal(httpRes.status, 200);
  const json = httpRes.json as { todayHosts: string[]; todayAgents: { agent: string }[] };
  assert.ok(Array.isArray(json.todayHosts));
  assert.ok(Array.isArray(json.todayAgents));
});

test('assignDistinctSlots guarantees non-colliding adjacent hues across 6-color palette', () => {
  // Craft 6 keys that deliberately collide on the exact same colorSlot hash
  const targetSlot = colorSlot('topic-seed-0');
  const colliding: string[] = [];
  for (let i = 0; colliding.length < 6 && i < 500; i += 1) {
    const key = `topic-seed-${i}`;
    if (colorSlot(key) === targetSlot) colliding.push(key);
  }
  assert.equal(colliding.length, 6);

  const assigned = assignDistinctSlots(colliding, (k) => k);
  assert.equal(new Set(assigned).size, 6, `expected 6 distinct slots, got ${assigned.join(',')}`);
  for (let i = 1; i < assigned.length; i += 1) {
    assert.notEqual(assigned[i], assigned[i - 1], 'adjacent slots must never match');
  }
});

test('Complete Copy Handoff: SessionDrawer, TopicDetail, and StalledTopics preserve structure with zero 140/320 truncation', async (t) => {
  const { db, req } = await startTestServer(t);
  const now = Date.now();

  const domain = upsertTopic(db, { name: 'Core Platform', source: 'user' });
  const topic = upsertTopic(db, { name: 'Auth Migration', parentId: domain.id, source: 'user' });

  const longConclusion = [
    '## Migration Checklist',
    '',
    '1. Replaced legacy session cookies with short-lived JWT tokens and rotating refresh tokens across all gateway routes.',
    '2. Verified backward compatibility for existing mobile clients during the 14-day dual-validation rollout window.',
    '3. Added comprehensive integration tests covering token expiry, revocation, clock skew, and concurrent refresh races.',
    '',
    '```ts',
    'export async function verifySession(token: string) {',
    '  return verifyJwt(token, { clockToleranceSec: 5 });',
    '}',
    '```',
    '',
    'Remaining blocker: staging load-balancer still strips the custom `X-Refresh-Token` header on WebSocket upgrade requests.',
  ].join('\n');
  assert.ok(longConclusion.length > 420);

  const s1 = seed(
    db,
    'auth-s1',
    [
      turnAt('auth-t1', now - 3 * DAY_MS, now - 3 * DAY_MS + 180_000, {
        inputText: 'Plan and implement the JWT migration for our API gateway without breaking mobile clients.',
        conclusionText: 'Drafted the dual-validation rollout plan and updated token middleware.',
        toolCalls: [
          call('tc-1', 'file_edit', { name: 'Edit', target: 'src/auth/jwt.ts' }),
          call('tc-2', 'file_edit', { name: 'Edit', target: 'src/auth/jwt.ts' }),
          call('tc-3', 'file_edit', { name: 'Write', target: 'test/auth-migration.test.ts' }),
        ],
      }),
      turnAt('auth-t2', now - 2 * DAY_MS, now - 2 * DAY_MS + 240_000, {
        inputText: 'Run the gateway integration tests and verify WebSocket upgrades on staging.',
        conclusionText: longConclusion,
        status: 'interrupted',
        toolCalls: [call('tc-4', 'file_edit', { name: 'Edit', target: 'src/gateway/ws-upgrade.ts' })],
      }),
    ],
    {
      host: 'macbook',
      agent: 'claude-code',
      repoUrl: 'https://github.com/acme/auth-gateway',
      title: 'JWT Gateway Migration',
    },
  );

  setTopicLinks(db, {
    sessions: [{ sessionId: s1, links: [{ topicId: topic.id, reason: 'Core auth migration session' }] }],
    source: 'user',
    engine: 'manual',
  });
  writeAnnotation(db, {
    kind: 'summary',
    sessionId: s1,
    startTurnId: null,
    endTurnId: null,
    value: { text: 'Completed dual-validation JWT middleware and tests; blocked on staging LB stripping WS header.' },
    source: 'model',
    engine: 'mcp:test',
  });
  writeTopicProgress(db, {
    topicId: topic.id,
    summary:
      'Dual-validation JWT middleware and unit/integration tests are complete and passing locally. Staging rollout is paused because the load balancer strips X-Refresh-Token during WebSocket upgrade.',
    nextStep: 'Update staging ingress proxy config to forward X-Refresh-Token and re-run WebSocket smoke test.',
    milestones: [
      {
        date: '2026-04-01',
        title: 'Dual-validation middleware shipped',
        detail: 'Supports both legacy cookies and JWT tokens safely.',
        sessionId: s1,
      },
      {
        date: '2026-04-02',
        title: 'Staging WS header issue isolated',
        detail: 'Confirmed proxy strips X-Refresh-Token on HTTP 101 upgrade.',
        sessionId: s1,
      },
    ],
    source: 'model',
    engine: 'mcp:test',
  });

  // 1. GET /api/sessions/:id?mode=dialogue returns modifiedFiles + SessionDrawer handoff is complete
  const sessRes = await req(`/api/sessions/${encodeURIComponent(s1)}?mode=dialogue`);
  assert.equal(sessRes.status, 200);
  const sessData = sessRes.json as unknown as Parameters<typeof buildSessionHandoff>[0];
  assert.ok(Array.isArray(sessData.modifiedFiles) && sessData.modifiedFiles.length >= 2);
  assert.equal(sessData.modifiedFiles![0]!.path, 'src/auth/jwt.ts');
  assert.equal(sessData.modifiedFiles![0]!.edits, 2);

  const sessHandoffZh = buildSessionHandoff(sessData, { lang: 'zh' });
  assert.ok(sessHandoffZh.includes('# 交接：继续对话「JWT Gateway Migration」'));
  assert.ok(sessHandoffZh.includes('## 本场小结'));
  assert.ok(sessHandoffZh.includes('## 原始目标'));
  assert.ok(sessHandoffZh.includes('## 最新进展与结论'));
  assert.ok(sessHandoffZh.includes('## Migration Checklist'), 'must preserve Markdown headings');
  assert.ok(sessHandoffZh.includes('```ts'), 'must preserve fenced code blocks');
  assert.ok(sessHandoffZh.includes('X-Refresh-Token'), 'must not truncate at 320 chars');
  assert.ok(sessHandoffZh.includes('## 涉及改动文件'));
  assert.ok(sessHandoffZh.includes('src/auth/jwt.ts'));
  assert.ok(sessHandoffZh.includes(`read_session("${s1}"`));

  const sessHandoffEn = buildSessionHandoff(sessData, { lang: 'en' });
  assert.ok(sessHandoffEn.includes('# Handoff: Continue Session "JWT Gateway Migration"'));
  assert.ok(sessHandoffEn.includes('## Edited Files'));

  // 2. TopicDetail handoff includes full progress, milestones, files, recent sessions, and MCP hint
  const detail = topicDetail(db, topic.id);
  const topicHandoff = buildTopicHandoff(detail as unknown as Parameters<typeof buildTopicHandoff>[0], {
    lang: 'zh',
    statusText: '进行中',
  });
  assert.ok(topicHandoff.includes('# 交接：继续推进「Auth Migration」'));
  assert.ok(topicHandoff.includes('## 当前进展'));
  assert.ok(topicHandoff.includes('Dual-validation JWT middleware'));
  assert.ok(topicHandoff.includes('**下一步建议：** Update staging ingress proxy config'));
  assert.ok(topicHandoff.includes('### 关键阶段节点'));
  assert.ok(topicHandoff.includes('Staging WS header issue isolated'));
  assert.ok(topicHandoff.includes('## 高频改动文件'));
  assert.ok(topicHandoff.includes('src/auth/jwt.ts'));
  assert.ok(topicHandoff.includes('## 最近相关对话'));
  assert.ok(topicHandoff.includes(`get_topic_detail("${topic.id}")`));

  // 3. Stalled topic handoff from backend dashboardOverview is equally complete
  const ov = dashboardOverview(db, {
    from: now - 7 * DAY_MS,
    to: now + DAY_MS,
    timezone: 'UTC',
    presenceGapMinutes: 10,
    groupBy: 'topic',
  });
  assert.equal(ov.stalledTopics.length, 1);
  const stalledHandoff = ov.stalledTopics[0]!.handoffText;
  assert.ok(stalledHandoff.includes('# 交接：继续推进「Auth Migration」'));
  assert.ok(stalledHandoff.includes('## 关键阶段脉络'));
  assert.ok(stalledHandoff.includes('Staging WS header issue isolated'));
  assert.ok(stalledHandoff.includes('## 关键改动文件'));
  assert.ok(stalledHandoff.includes('src/auth/jwt.ts'));
  assert.ok(stalledHandoff.includes(`get_topic_detail("${topic.id}")`));
  assert.ok(stalledHandoff.length > 400);

  // 4. Boundary clip never chops mid-sentence when a sentence boundary exists
  const clipped = clipAtBoundary(
    'First sentence finishes cleanly here. Second sentence is quite long and pushes right past our soft boundary limit for testing.',
    55,
  );
  assert.equal(clipped, 'First sentence finishes cleanly here.…');
});

test('Calendar repoSpans, dynamic allAgents, and unknown repo normalization', async (t) => {
  const { db, req } = await startTestServer(t);
  const now = Date.now();
  const baseDay = Date.UTC(2026, 3, 10, 10, 0, 0); // 2026-04-10

  // Two sessions on repo A across 3 days, one session with no repo/cwd at all
  seed(
    db,
    'repo-s1',
    [turnAt('rt-1', baseDay - 2 * DAY_MS, baseDay - 2 * DAY_MS + 120_000)],
    { agent: 'codex', repoUrl: 'https://github.com/acme/alpha', cwd: '/work/alpha' },
  );
  seed(
    db,
    'repo-s2',
    [turnAt('rt-2', baseDay, baseDay + 180_000)],
    { agent: 'opencode', repoUrl: 'https://github.com/acme/alpha', cwd: '/work/alpha' },
  );
  // Session with truly null cwd & repoUrl
  seed(db, 'norepo-s1', [turnAt('rt-3', baseDay - DAY_MS, baseDay - DAY_MS + 60_000)], {
    agent: 'codex',
    cwd: '',
    repoUrl: undefined,
  });
  db.prepare(`UPDATE sessions SET cwd = NULL, repo_url = NULL WHERE native_id = 'norepo-s1'`).run();

  const cal = calendarView(db, {
    view: 'month',
    from: baseDay - 5 * DAY_MS,
    to: baseDay + 5 * DAY_MS,
    timezone: 'UTC',
    groupBy: 'repo',
  });

  // repoSpans contains named repo first (spanning 3 days) and missing repo second with repoKey = null
  assert.equal(cal.repoSpans.length, 2);
  assert.equal(cal.repoSpans[0]!.repoKey, 'https://github.com/acme/alpha');
  assert.equal(cal.repoSpans[0]!.sessionCount, 2);
  assert.equal(cal.repoSpans[0]!.startDate, '2026-04-08');
  assert.equal(cal.repoSpans[0]!.endDate, '2026-04-10');
  assert.equal(cal.repoSpans[0]!.isMultiDay, true);
  assert.equal(cal.repoSpans[1]!.repoKey, null);
  assert.equal(cal.repoSpans[1]!.name, '(no project)');

  // allAgents strictly lists only agents with real sessions (codex first with 2, opencode second with 1; NO pi/dsh)
  assert.deepEqual(cal.allAgents, ['codex', 'opencode']);

  // Overview with groupBy=repo must normalize '(unknown)' -> id: null, name: '(no project)' (never '(unknown)')
  const ov = dashboardOverview(db, {
    from: baseDay - 5 * DAY_MS,
    to: baseDay + 5 * DAY_MS,
    timezone: 'UTC',
    groupBy: 'repo',
    now,
  });
  assert.equal(
    ov.groups.some((g) => g.name === '(unknown)'),
    false,
    'overview repo groups must never leak raw (unknown)',
  );
  assert.ok(ov.groups.some((g) => g.id === null && g.name === '(no project)'));

  // HTTP /api/calendar returns repoSpans & allAgents cleanly
  const httpCal = await req(
    `/api/calendar?view=month&from=${baseDay - 5 * DAY_MS}&to=${baseDay + 5 * DAY_MS}&gap=10&groupBy=repo&tz=UTC`,
  );
  assert.equal(httpCal.status, 200);
  assert.equal((httpCal.json as { repoSpans: unknown[] }).repoSpans.length, 2);
  assert.deepEqual((httpCal.json as { allAgents: string[] }).allAgents, ['codex', 'opencode']);

  assert.equal(isUnknownRepo(null), true);
  assert.equal(isUnknownRepo('(unknown)'), true);
  assert.equal(isUnknownRepo('(no project)'), true);
  assert.equal(isUnknownRepo('https://github.com/acme/alpha'), false);
});
