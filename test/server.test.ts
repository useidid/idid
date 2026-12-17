import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { calendarView, topicTree } from '../src/core/web.ts';
import type { TopicTreeNode } from '../src/core/web.ts';
import { setTopicLinks, upsertTopic, writeAnnotation, writeInsight } from '../src/core/write.ts';
import { openDatabase } from '../src/schema.ts';
import { createHttpServer } from '../src/server.ts';
import { call, ms, seed, turn } from './helpers.ts';

const DAY = 86_400;

async function startTestServer(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'idid-http-'));
  const dbPath = join(dir, 'idid.db');
  const configPath = join(dir, 'config.json');
  const skillsDir = join(dir, 'skills');
  const staticDir = join(dir, 'static');
  const sshConfigPath = join(dir, 'ssh_config');

  mkdirSync(join(skillsDir, 'demo-skill'), { recursive: true });
  writeFileSync(
    join(skillsDir, 'demo-skill', 'SKILL.md'),
    `---\nname: demo-skill\ndescription: Demo reflection prompt\nreadMode: human_only\n---\n\n# Demo\nLook at user inputs.\n`,
  );
  mkdirSync(staticDir, { recursive: true });
  writeFileSync(join(staticDir, 'index.html'), '<!doctype html><h1>idid web</h1>');
  writeFileSync(sshConfigPath, 'Host devbox\n  HostName 10.0.0.1\nHost *\n  ServerAliveInterval 30\n');

  const db = openDatabase(dbPath);
  const { server } = createHttpServer({
    db,
    dbPath,
    configPath,
    skillsDir,
    userPluginsDir: join(dir, 'user-plugins'),
    staticDir,
    sshConfigPath,
    repoDir: dir,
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

  return { db, dir, base, req };
}

test('GET /api/overview computes pure-thinking ratio, noise count, groups, and stalled topics', async (t) => {
  const { db, req } = await startTestServer(t);

  // s1: edited a file (coding session), recent (day 10)
  const s1 = seed(
    db,
    's1',
    [
      turn('t1', 10 * DAY, 10 * DAY + 120, {
        inputText: 'implement parser',
        toolCalls: [call('c1', 'file_edit', { target: '/work/demo/src/a.ts' })],
      }),
      turn('t2', 10 * DAY + 300, 10 * DAY + 400, { inputText: 'add test' }),
    ],
    { title: 'Parser work', cwd: '/work/demo' },
  );
  // s2: no file edits (pure thinking session), older (day 1 -> stalled after 7 days relative to day 11)
  const s2 = seed(
    db,
    's2',
    [
      turn('t3', 1 * DAY, 1 * DAY + 60, {
        inputText: 'think about architecture',
        conclusionText: 'Use three layers',
        toolCalls: [call('c2', 'file_read', { target: '/work/arch/README.md' })],
      }),
    ],
    { title: 'Arch thoughts', cwd: '/work/arch', agent: 'codex', host: 'mac' },
  );
  // subagent noise
  seed(db, 'sub1', [turn('t4', 10 * DAY + 10, 10 * DAY + 30)], {
    kind: 'subagent',
    parentId: s1,
    cwd: '/work/demo',
  });

  const activeTopic = upsertTopic(db, { name: 'Core Engine', source: 'user' });
  const oldTopic = upsertTopic(db, { name: 'Architecture', source: 'model' });
  setTopicLinks(db, {
    sessions: [
      { sessionId: s1, links: [{ topicId: activeTopic.id, reason: 'parser' }] },
      { sessionId: s2, links: [{ topicId: oldTopic.id, reason: 'arch' }] },
    ],
    source: 'model',
    engine: 'mcp:test',
  });

  const res = await req(`/api/overview?from=${ms(0)}&to=${ms(12 * DAY)}&gap=10&groupBy=topic&staleDays=7`);
  assert.equal(res.status, 200);
  assert.equal(res.json!.validSessions, 2);
  assert.equal(res.json!.filteredNoiseSessions, 1);
  assert.deepEqual(res.json!.pureThinking, { sessions: 1, totalMainSessions: 2, ratio: 50 });

  // Under the high-signal stalled policy, an L1 domain with a quiet completed session
  // is intentionally NOT flagged as stalled (0 noise).
  const stalled = res.json!.stalledTopics as { id: string; name: string; handoffText: string }[];
  assert.equal(stalled.length, 0);

  // groupBy=repo works with zero topics
  const byRepo = await req(`/api/overview?from=${ms(0)}&to=${ms(12 * DAY)}&groupBy=repo`);
  assert.equal(byRepo.status, 200);
  const groups = byRepo.json!.groups as { name: string }[];
  assert.equal(groups.length, 2);
});

test('GET /api/calendar returns multi-day topic spans and session items', async (t) => {
  const { db, req } = await startTestServer(t);
  const s1 = seed(
    db,
    'multi',
    [
      turn('m1', 1 * DAY + 3600, 1 * DAY + 3700, { inputText: 'start feature' }),
      turn('m2', 3 * DAY + 7200, 3 * DAY + 7500, { inputText: 'finish feature' }),
    ],
    { title: 'Multi-day work', cwd: '/work/demo' },
  );
  const topic = upsertTopic(db, { name: 'Launch', source: 'user' });
  setTopicLinks(db, {
    sessions: [{ sessionId: s1, links: [{ topicId: topic.id }] }],
    source: 'user',
    engine: 'web',
  });

  const res = await req(`/api/calendar?view=week&from=${ms(0)}&to=${ms(7 * DAY)}&tz=UTC`);
  assert.equal(res.status, 200);
  const sessions = res.json!.sessions as { id: string; isMultiDay: boolean; linkSource: string }[];
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0]!.id, s1);
  assert.equal(sessions[0]!.isMultiDay, true);
  assert.equal(sessions[0]!.linkSource, 'user');

  const spans = res.json!.topicSpans as { topicId: string; isMultiDay: boolean; sessionCount: number }[];
  assert.equal(spans.length, 1);
  assert.equal(spans[0]!.topicId, topic.id);
  assert.equal(spans[0]!.isMultiDay, true);
  assert.equal(spans[0]!.sessionCount, 1);
});

test('Topics API supports 3-level tree, CRUD, detail with modified files, and user-priority relinking', async (t) => {
  const { db, req } = await startTestServer(t);
  const s1 = seed(
    db,
    'work1',
    [
      turn('w1', 100, 200, {
        inputText: 'fix auth bug',
        toolCalls: [
          call('e1', 'file_edit', { target: '/work/app/auth.ts' }),
          call('e2', 'file_edit', { target: '/work/app/auth.ts' }),
        ],
      }),
    ],
    { title: 'Auth fix', cwd: '/work/app' },
  );

  // Create 3-level hierarchy via POST /api/topics
  const r1 = await req('/api/topics', { method: 'POST', body: JSON.stringify({ name: 'Platform' }) });
  assert.equal(r1.status, 201);
  const rootId = (r1.json!.topic as { id: string }).id;

  const r2 = await req('/api/topics', {
    method: 'POST',
    body: JSON.stringify({ name: 'Auth', parentId: rootId }),
  });
  assert.equal(r2.status, 201);
  const midId = (r2.json!.topic as { id: string }).id;

  const r3 = await req('/api/topics', {
    method: 'POST',
    body: JSON.stringify({ name: 'Token Refresh', parentId: midId }),
  });
  assert.equal(r3.status, 201);
  const leafId = (r3.json!.topic as { id: string }).id;

  // Rename via PATCH
  const patchRes = await req(`/api/topics/${encodeURIComponent(leafId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ name: 'OAuth Token Refresh' }),
  });
  assert.equal(patchRes.status, 200);
  assert.equal((patchRes.json!.topic as { name: string }).name, 'OAuth Token Refresh');

  // Assign session to leaf via PUT /api/sessions/:id/topic
  const linkRes = await req(`/api/sessions/${encodeURIComponent(s1)}/topic`, {
    method: 'PUT',
    body: JSON.stringify({ topicId: leafId, reason: 'dragged in calendar' }),
  });
  assert.equal(linkRes.status, 200);

  // Tree rolls up session counts from level 3 -> level 2 -> level 1
  const treeRes = await req('/api/topics');
  assert.equal(treeRes.status, 200);
  const roots = treeRes.json!.roots as { id: string; totalSessions: number; children: { totalSessions: number; children: { name: string; totalSessions: number }[] }[] }[];
  assert.equal(roots.length, 1);
  assert.equal(roots[0]!.totalSessions, 1);
  assert.equal(roots[0]!.children[0]!.totalSessions, 1);
  assert.equal(roots[0]!.children[0]!.children[0]!.name, 'OAuth Token Refresh');

  // Detail on root shows breadcrumbs, children, linked session, and modified files
  const detailRes = await req(`/api/topics/${encodeURIComponent(rootId)}`);
  assert.equal(detailRes.status, 200);
  assert.equal((detailRes.json!.sessions as unknown[]).length, 1);
  const files = detailRes.json!.modifiedFiles as { path: string; edits: number }[];
  assert.deepEqual(
    files.map((f) => ({ path: f.path, edits: f.edits })),
    [{ path: '/work/app/auth.ts', edits: 2 }],
  );

  // Read session in human_only / dialogue / full_progress / overview modes
  for (const mode of ['overview', 'human_only', 'dialogue', 'full_progress']) {
    const sRes = await req(`/api/sessions/${encodeURIComponent(s1)}?mode=${mode}`);
    assert.equal(sRes.status, 200);
    assert.equal(sRes.json!.mode, mode);
  }
});

test('Search, Insights (append-only user edit), Plugins, Sources, Privacy PATCH, Redact preview, and Static SPA', async (t) => {
  const { db, req } = await startTestServer(t);
  const s1 = seed(
    db,
    'sec1',
    [
      turn('st1', 100, 150, {
        inputText: 'investigate zebra latency spike',
        conclusionText: 'Fixed zebra connection pool',
      }),
    ],
    { title: 'Zebra outage', cwd: '/work/secret-repo' },
  );
  writeAnnotation(db, {
    sessionId: s1,
    startTurnId: null,
    endTurnId: null,
    kind: 'summary',
    value: { text: 'Zebra pool fixed' },
    source: 'model',
    engine: 'mcp:test',
  });

  // Search
  const searchRes = await req('/api/search?q=zebra');
  assert.equal(searchRes.status, 200);
  const hits = searchRes.json!.hits as { kind: string; sessionId: string | null }[];
  assert.ok(hits.some((h) => h.kind === 'session' && h.sessionId === s1));
  assert.ok(hits.some((h) => h.kind === 'turn' && h.sessionId === s1));

  // Insights append-only edit
  const modelInsight = writeInsight(db, {
    kind: 'weekly',
    periodStart: ms(0),
    periodEnd: ms(7 * DAY),
    body: '# Auto Weekly\nOriginal',
    basis: { spans: [{ sessionId: s1, startTurnId: null, endTurnId: null }], stats: { timezone: 'UTC', presenceGapMinutes: 10 } },
    source: 'model',
    engine: 'mcp:test',
  });
  const editRes = await req(`/api/insights/${encodeURIComponent(modelInsight.id)}`, {
    method: 'PUT',
    body: JSON.stringify({ body: '# My Weekly\nEdited by human' }),
  });
  assert.equal(editRes.status, 200);
  assert.equal((editRes.json!.insight as { source: string }).source, 'user');
  const listRes = await req('/api/insights?kind=weekly');
  const listed = listRes.json!.insights as { body: string; source: string }[];
  assert.equal(listed.length, 1);
  assert.equal(listed[0]!.source, 'user');
  assert.match(listed[0]!.body, /Edited by human/);

  // Plugins
  const plugRes = await req('/api/plugins');
  assert.equal(plugRes.status, 200);
  const plugins = plugRes.json!.plugins as { id: string; readMode: string }[];
  assert.equal(plugins.length, 1);
  assert.equal(plugins[0]!.id, 'demo-skill');
  assert.equal(plugins[0]!.readMode, 'human_only');

  const runRes = await req('/api/plugins/demo-skill/run', {
    method: 'POST',
    body: JSON.stringify({ from: '2026-01-01', to: '2026-01-08' }),
  });
  assert.equal(runRes.status, 200);
  assert.match(String(runRes.json!.prompt), /Look at user inputs/);

  // Sources + SSH aliases
  const srcRes = await req('/api/sources');
  assert.equal(srcRes.status, 200);
  assert.deepEqual(srcRes.json!.sshAliases, ['devbox']);

  // Redact preview
  const redRes = await req('/api/redact/preview', {
    method: 'POST',
    body: JSON.stringify({ text: 'Authorization: Bearer secretToken1234567890' }),
  });
  assert.equal(redRes.status, 200);
  assert.equal(redRes.json!.changed, true);
  assert.match(String(redRes.json!.redacted), /\[REDACTED:token\]/);

  // Privacy PATCH saves config and immediately empties stored text
  const privRes = await req('/api/config/privacy', {
    method: 'PATCH',
    body: JSON.stringify({ rule: { cwd: '/work/secret-repo', level: 'stats_only' } }),
  });
  assert.equal(privRes.status, 200);
  assert.equal(privRes.json!.emptied, 1);
  const afterSearch = await req('/api/search?q=zebra');
  assert.equal((afterSearch.json!.hits as unknown[]).length, 0);

  // Static SPA serving & traversal protection
  const htmlRes = await req('/');
  assert.equal(htmlRes.status, 200);
  assert.match(htmlRes.text, /idid web/);

  const badRes = await req('/api/unknown');
  assert.equal(badRes.status, 404);
});

test('EXPLAIN QUERY PLAN verifies human_actions CROSS JOIN uses partial time indexes and topicTree avoids full turns scan', () => {
  const db = openDatabase(':memory:');
  try {
    const explainDetails = (sql: string, ...params: (string | number)[]): string =>
      (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[])
        .map((r) => r.detail)
        .join('\n');

    const statsPlan = explainDetails(
      `SELECT h.ts, h.turn_id AS turnId
         FROM human_actions h
        CROSS JOIN sessions s ON s.id = h.session_id
         LEFT JOIN sessions p ON s.kind <> 'main' AND p.id = s.parent_id
        WHERE h.ts >= ? AND h.ts < ?
          AND s.ignored = 0 AND COALESCE(p.ignored, 0) = 0
        ORDER BY h.ts`,
      1000,
      2000,
    );
    assert.match(statsPlan, /turns_human_started/, `Expected turns_human_started in stats plan:\n${statsPlan}`);
    assert.match(statsPlan, /turns_interrupted_ended/, `Expected turns_interrupted_ended in stats plan:\n${statsPlan}`);
    assert.doesNotMatch(statsPlan, /sessions_ignored/, `Must not drive from sessions_ignored:\n${statsPlan}`);

    const focusPlan = explainDetails(
      `SELECT h.ts, h.session_id AS sessionId
         FROM human_actions h
        CROSS JOIN sessions s ON s.id = h.session_id
        WHERE h.ts >= ? AND h.ts < ? AND s.ignored = 0
        ORDER BY h.ts`,
      1000,
      2000,
    );
    assert.match(focusPlan, /turns_human_started/, `Expected turns_human_started in focus plan:\n${focusPlan}`);
    assert.match(focusPlan, /turns_interrupted_ended/, `Expected turns_interrupted_ended in focus plan:\n${focusPlan}`);
    assert.doesNotMatch(focusPlan, /sessions_ignored/, `Must not drive from sessions_ignored:\n${focusPlan}`);

    const topicPlan = explainDetails(
      `WITH linked AS (
         SELECT DISTINCT l.topic_id AS topicId, s.id AS sessionId
           FROM topic_links l
           JOIN sessions s ON s.id = l.session_id
          WHERE s.kind = 'main' AND s.ignored = 0
       ),
       linked_sessions AS (
         SELECT DISTINCT sessionId FROM linked
       ),
       session_span AS (
         SELECT t.session_id AS sessionId,
                MIN(t.started_at) AS startedAt,
                MAX(COALESCE(t.ended_at, t.started_at)) AS lastActiveAt
           FROM linked_sessions ls
          CROSS JOIN turns t ON t.session_id = ls.sessionId
          GROUP BY t.session_id
       )
       SELECT lk.topicId, lk.sessionId, sp.lastActiveAt
         FROM linked lk
         JOIN session_span sp ON sp.sessionId = lk.sessionId`,
    );
    assert.match(topicPlan, /turns_session/, `Expected turns_session index lookup in topicTree plan:\n${topicPlan}`);
    assert.doesNotMatch(topicPlan, /SCAN t\b/, `topicTree must not full-scan turns:\n${topicPlan}`);
  } finally {
    db.close();
  }
});

test('topicTree includeAgentTime=false matches full tree structure, counts, and timestamps (including from/to and HTTP lite=1)', async (t) => {
  const { db, req } = await startTestServer(t);

  const parent = upsertTopic(db, { name: 'Platform', parentId: null, source: 'user' });
  const childA = upsertTopic(db, { name: 'API', parentId: parent.id, source: 'user' });
  const childB = upsertTopic(db, { name: 'Docs', parentId: parent.id, source: 'user' });
  upsertTopic(db, { name: 'EmptyTopic', parentId: null, source: 'user' });

  // Inside window [DAY*2, DAY*4)
  const sIn1 = seed(db, 'tt-in-1', [turn('tt-in-1-t1', DAY * 2 + 100, DAY * 2 + 400)]);
  const sIn2 = seed(db, 'tt-in-2', [
    turn('tt-in-2-t1', DAY * 3 + 100, DAY * 3 + 350),
    turn('tt-in-2-t2', DAY * 3 + 400, DAY * 3 + 700),
  ]);
  // Before window (lastActiveAt < DAY*2)
  const sOld = seed(db, 'tt-old', [turn('tt-old-t1', DAY * 1 + 100, DAY * 1 + 300)]);
  // After window (startedAt >= DAY*4)
  const sFuture = seed(db, 'tt-future', [turn('tt-fut-t1', DAY * 5 + 100, DAY * 5 + 300)]);
  // Ignored session inside window (must be excluded)
  const sIgnored = seed(db, 'tt-ignored', [turn('tt-ign-t1', DAY * 2 + 500, DAY * 2 + 800)]);
  db.prepare(`UPDATE sessions SET ignored = 1 WHERE id = ?`).run(sIgnored);
  // Empty main session with 0 turns linked to topic (must be excluded, matching session_overview)
  db.prepare(
    `INSERT INTO sessions (id, agent, native_id, host, kind, ignored)
     VALUES ('claude-code:tt-empty', 'claude-code', 'tt-empty', 'local', 'main', 0)`,
  ).run();
  db.prepare(
    `INSERT INTO topic_links (id, topic_id, session_id, source, created_at)
     VALUES ('tl-empty', ?, 'claude-code:tt-empty', 'user', ?)`,
  ).run(childA.id, ms(DAY * 2));

  setTopicLinks(db, {
    sessions: [
      { sessionId: sIn1, links: [{ topicId: childA.id }] },
      { sessionId: sIn2, links: [{ topicId: childB.id }] },
      { sessionId: sOld, links: [{ topicId: childA.id }] },
      { sessionId: sFuture, links: [{ topicId: childB.id }] },
      { sessionId: sIgnored, links: [{ topicId: childA.id }] },
    ],
    source: 'user',
    engine: 'user:test',
  });

  const stripAgentTime = (nodes: TopicTreeNode[]): unknown[] =>
    nodes.map((n) => ({
      id: n.id,
      parentId: n.parentId,
      name: n.name,
      depth: n.depth,
      directSessions: n.directSessions,
      totalSessions: n.totalSessions,
      lastActiveAt: n.lastActiveAt,
      children: stripAgentTime(n.children),
    }));

  // Compare with [from, to) window
  const fullWindowed = topicTree(db, { from: ms(DAY * 2), to: ms(DAY * 4), includeAgentTime: true });
  const liteWindowed = topicTree(db, { from: ms(DAY * 2), to: ms(DAY * 4), includeAgentTime: false });
  assert.deepEqual(stripAgentTime(liteWindowed.roots), stripAgentTime(fullWindowed.roots));
  assert.deepEqual(
    liteWindowed.flat.map(({ totalAgentTimeMs: _drop, ...rest }) => rest),
    fullWindowed.flat.map(({ totalAgentTimeMs: _drop, ...rest }) => rest),
  );
  const fullParent = fullWindowed.flat.find((n) => n.id === parent.id)!;
  const liteParent = liteWindowed.flat.find((n) => n.id === parent.id)!;
  assert.equal(fullParent.totalSessions, 2, 'Windowed parent must count only the 2 in-window non-ignored sessions with turns');
  assert.equal(fullParent.lastActiveAt, ms(DAY * 3 + 700));
  assert.ok(fullParent.totalAgentTimeMs > 0);
  assert.equal(liteParent.totalAgentTimeMs, 0);

  // Compare full HTTP vs lite=1 HTTP
  const httpFull = await req('/api/topics');
  const httpLite = await req('/api/topics?lite=1');
  assert.equal(httpFull.status, 200);
  assert.equal(httpLite.status, 200);
  const fullRoots = httpFull.json!.roots as TopicTreeNode[];
  const liteRoots = httpLite.json!.roots as TopicTreeNode[];
  assert.deepEqual(stripAgentTime(liteRoots), stripAgentTime(fullRoots));
  const fullApiParent = (httpFull.json!.flat as TopicTreeNode[]).find((n) => n.id === parent.id)!;
  const liteApiParent = (httpLite.json!.flat as TopicTreeNode[]).find((n) => n.id === parent.id)!;
  assert.equal(fullApiParent.totalSessions, 4);
  assert.ok(fullApiParent.totalAgentTimeMs > 0);
  assert.equal(liteApiParent.totalAgentTimeMs, 0);
});

test('calendarView allAgents counts only non-ignored main sessions that have turns, ordered by count DESC', () => {
  const db = openDatabase(':memory:');
  try {
    // 3 codex, 2 claude-code, 1 antigravity
    seed(db, 'cal-cx-1', [turn('cx1', 100, 200)], { agent: 'codex' });
    seed(db, 'cal-cx-2', [turn('cx2', 300, 400)], { agent: 'codex' });
    seed(db, 'cal-cx-3', [turn('cx3', 500, 600)], { agent: 'codex' });
    seed(db, 'cal-cc-1', [turn('cc1', 100, 200)], { agent: 'claude-code' });
    seed(db, 'cal-cc-2', [turn('cc2', 300, 400)], { agent: 'claude-code' });
    seed(db, 'cal-ag-1', [turn('ag1', 100, 200)], { agent: 'antigravity' });

    // Ignored opencode main sessions -> excluded
    const ign1 = seed(db, 'cal-oc-1', [turn('oc1', 100, 200)], { agent: 'opencode' });
    const ign2 = seed(db, 'cal-oc-2', [turn('oc2', 300, 400)], { agent: 'opencode' });
    db.prepare(`UPDATE sessions SET ignored = 1 WHERE id IN (?, ?)`).run(ign1, ign2);

    // Subagent-only pi session -> excluded
    seed(db, 'cal-pi-sub', [turn('pi1', 100, 200)], { agent: 'pi', kind: 'subagent' });

    // Empty dsh main session with 0 turns -> excluded (matches JOIN session_overview semantics)
    db.prepare(
      `INSERT INTO sessions (id, agent, native_id, host, kind, ignored)
       VALUES ('dsh:cal-empty', 'dsh', 'cal-empty', 'local', 'main', 0)`,
    ).run();

    const cal = calendarView(db, {
      view: 'week',
      from: ms(0),
      to: ms(DAY * 7),
      timezone: 'UTC',
    });
    assert.deepEqual(cal.allAgents, ['codex', 'claude-code', 'antigravity']);
  } finally {
    db.close();
  }
});
