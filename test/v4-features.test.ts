import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { listPlugins, preparePluginRun } from '../src/core/plugins.ts';
import { dashboardOverview } from '../src/core/web.ts';
import {
  getTopicProgress,
  listLatestTopicProgress,
  setTopicLinks,
  undoRun,
  upsertTopic,
  writeAnnotation,
  writeTopicProgress,
} from '../src/core/write.ts';
import { openDatabase } from '../src/schema.ts';
import { createHttpServer } from '../src/server.ts';
import { seed, turn } from './helpers.ts';

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

async function startTestServer(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'idid-v4-'));
  const dbPath = join(dir, 'idid.db');
  const configPath = join(dir, 'config.json');
  const skillsDir = join(dir, 'skills');
  const staticDir = join(dir, 'static');

  mkdirSync(join(skillsDir, 'topic-progress'), { recursive: true });
  writeFileSync(
    join(skillsDir, 'topic-progress', 'SKILL.md'),
    `---\nname: topic-progress\ndescription: Refresh topic progress\nreadMode: dialogue\n---\n\n# Topic Progress\nSummarize progress.\n`,
  );
  mkdirSync(staticDir, { recursive: true });
  writeFileSync(join(staticDir, 'index.html'), '<!doctype html><title>idid</title>');

  const db = openDatabase(dbPath);
  const { server } = createHttpServer({
    db,
    dbPath,
    configPath,
    skillsDir,
    userPluginsDir: join(dir, 'user-plugins'),
    staticDir,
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

  return { db, dir, skillsDir, req };
}

function turnAt(id: string, startedAtMs: number, endedAtMs: number, status: 'completed' | 'interrupted' | 'failed' = 'completed') {
  return {
    ...turn(id, 0, 1, { status }),
    startedAt: startedAtMs,
    endedAt: endedAtMs,
  };
}

test('High-signal stalledTopics: filters L1, quiet completed, age bounds, dedupes parent/child, caps at 3, supports dismiss & re-trigger', async (t) => {
  const { db, req } = await startTestServer(t);
  const now = Date.now();

  // L1 domain (must NEVER appear even with interrupted session)
  const l1 = upsertTopic(db, { name: 'Engineering', source: 'user' });
  const sL1 = seed(db, 's-l1', [turnAt('t-l1', now - 3 * DAY_MS, now - 3 * DAY_MS + 60_000, 'interrupted')], {
    title: 'L1 direct interrupted',
  });

  // L2 quiet completed (5 days ago -> must NOT appear)
  const l2Quiet = upsertTopic(db, { name: 'Quiet Done Work', parentId: l1.id, source: 'model' });
  const sQuiet = seed(db, 's-quiet', [turnAt('t-quiet', now - 5 * DAY_MS, now - 5 * DAY_MS + 60_000, 'completed')], {
    title: 'Normal finished session',
  });

  // L2 interrupted < 24h ago (must NOT appear yet)
  const l2Fresh = upsertTopic(db, { name: 'Too Fresh Interrupted', parentId: l1.id, source: 'model' });
  const sFresh = seed(db, 's-fresh', [turnAt('t-fresh', now - 6 * HOUR_MS, now - 6 * HOUR_MS + 60_000, 'interrupted')], {
    title: 'Recent interrupt',
  });

  // L2 interrupted > 14d ago (must NOT appear)
  const l2TooOld = upsertTopic(db, { name: 'Ancient Interrupted', parentId: l1.id, source: 'model' });
  const sTooOld = seed(db, 's-old', [turnAt('t-old', now - 16 * DAY_MS, now - 16 * DAY_MS + 60_000, 'interrupted')], {
    title: 'Old interrupt',
  });

  // L2 interrupted 3 days ago -> QUALIFIES (interrupted)
  const l2Interrupted = upsertTopic(db, { name: 'Auth Migration', parentId: l1.id, source: 'model' });
  const sInt = seed(db, 's-int', [turnAt('t-int', now - 3 * DAY_MS, now - 3 * DAY_MS + 60_000, 'interrupted')], {
    title: 'Auth refactor cut short',
  });

  // L2 failed 2 days ago -> QUALIFIES (failed), with L3 child sharing the session (deduped to L3!)
  const l2Parent = upsertTopic(db, { name: 'Deploy Pipeline', parentId: l1.id, source: 'model' });
  const l3Child = upsertTopic(db, { name: 'Canary Rollback', parentId: l2Parent.id, source: 'model' });
  const sFail = seed(db, 's-fail', [turnAt('t-fail', now - 2 * DAY_MS, now - 2 * DAY_MS + 60_000, 'failed')], {
    title: 'Canary failed',
  });

  // L2 explicit stalled status (10 days ago) -> QUALIFIES (stalled)
  const l2Explicit = upsertTopic(db, { name: 'Billing Refactor', parentId: l1.id, status: 'stalled', source: 'user' });
  const sExp = seed(db, 's-exp', [turnAt('t-exp', now - 10 * DAY_MS, now - 10 * DAY_MS + 60_000, 'completed')], {
    title: 'Paused billing cleanup',
  });

  // L2 outcome.state = 'stalled' (4 days ago) -> QUALIFIES (stalled) -> 4th candidate tests max-3 cap
  const l2Outcome = upsertTopic(db, { name: 'Search Indexing', parentId: l1.id, source: 'model' });
  const sOut = seed(db, 's-out', [turnAt('t-out', now - 4 * DAY_MS, now - 4 * DAY_MS + 60_000, 'completed')], {
    title: 'Index stuck',
  });
  writeAnnotation(db, {
    sessionId: sOut,
    startTurnId: null,
    endTurnId: null,
    kind: 'outcome',
    value: { state: 'stalled', note: 'blocked on schema' },
    source: 'model',
    engine: 'mcp:test',
  });

  setTopicLinks(db, {
    sessions: [
      { sessionId: sL1, links: [{ topicId: l1.id }] },
      { sessionId: sQuiet, links: [{ topicId: l2Quiet.id }] },
      { sessionId: sFresh, links: [{ topicId: l2Fresh.id }] },
      { sessionId: sTooOld, links: [{ topicId: l2TooOld.id }] },
      { sessionId: sInt, links: [{ topicId: l2Interrupted.id }] },
      { sessionId: sFail, links: [{ topicId: l3Child.id }] },
      { sessionId: sExp, links: [{ topicId: l2Explicit.id }] },
      { sessionId: sOut, links: [{ topicId: l2Outcome.id }] },
    ],
    source: 'model',
    engine: 'mcp:test',
  });

  const ov1 = dashboardOverview(db, { from: now - 30 * DAY_MS, to: now + DAY_MS, timezone: 'UTC', now });
  // Max 3 items; L1, quiet, fresh, tooOld excluded; l2Parent deduped in favor of l3Child
  assert.equal(ov1.stalledTopics.length, 3);
  const ids1 = ov1.stalledTopics.map((x) => x.id);
  assert.ok(!ids1.includes(l1.id));
  assert.ok(!ids1.includes(l2Quiet.id));
  assert.ok(!ids1.includes(l2Fresh.id));
  assert.ok(!ids1.includes(l2TooOld.id));
  assert.ok(!ids1.includes(l2Parent.id));
  // Explicit stalled ranks first, then recent failed (l3Child, 2d) and interrupted (l2Interrupted, 3d)
  assert.deepEqual(ids1, [l2Explicit.id, l3Child.id, l2Interrupted.id]);
  assert.equal(ov1.stalledTopics[0]!.reason, 'stalled');
  assert.equal(ov1.stalledTopics[1]!.reason, 'failed');
  assert.equal(ov1.stalledTopics[2]!.reason, 'interrupted');

  // Dismiss l2Explicit via HTTP API -> disappears and l2Outcome promotes into slot #3
  const disRes = await req(`/api/topics/${encodeURIComponent(l2Explicit.id)}/dismiss-stalled`, { method: 'POST' });
  assert.equal(disRes.status, 200);
  assert.equal(disRes.json!.ok, true);
  assert.equal(disRes.json!.topicId, l2Explicit.id);

  const ov2 = dashboardOverview(db, { from: now - 30 * DAY_MS, to: now + DAY_MS, timezone: 'UTC', now });
  assert.deepEqual(
    ov2.stalledTopics.map((x) => x.id),
    [l3Child.id, l2Interrupted.id, l2Outcome.id],
  );

  // If l2Explicit gets a newer session later, dismissal automatically resets and it re-appears
  const sExpNew = seed(db, 's-exp-new', [turnAt('t-exp-new', now - 2 * DAY_MS, now - 2 * DAY_MS + 30_000, 'completed')], {
    title: 'Resumed and paused again',
  });
  setTopicLinks(db, {
    sessions: [{ sessionId: sExpNew, links: [{ topicId: l2Explicit.id }] }],
    source: 'model',
    engine: 'mcp:test',
  });
  const ov3 = dashboardOverview(db, { from: now - 30 * DAY_MS, to: now + DAY_MS, timezone: 'UTC', now });
  assert.ok(ov3.stalledTopics.some((x) => x.id === l2Explicit.id));
});

test('Unlock endpoints restore auto-update on topic, progress, and session link; force progress is undoable', async (t) => {
  const { db, req } = await startTestServer(t);
  const now = Date.now();
  const s1 = seed(db, 's-unlock', [turnAt('t-u1', now - HOUR_MS, now - HOUR_MS + 60_000)], { title: 'Work item' });

  // Create user-owned topic, link, and manual progress
  const topicRes = await req('/api/topics', { method: 'POST', body: JSON.stringify({ name: 'Manual Topic' }) });
  assert.equal(topicRes.status, 201);
  const topicId = (topicRes.json!.topic as { id: string }).id;
  assert.equal((topicRes.json!.topic as { source: string }).source, 'user');

  await req(`/api/sessions/${encodeURIComponent(s1)}/topic`, {
    method: 'PUT',
    body: JSON.stringify({ topicId, reason: 'manual assign' }),
  });

  // Save manual progress
  const manualProgRes = await req(`/api/topics/${encodeURIComponent(topicId)}/progress`, {
    method: 'PUT',
    body: JSON.stringify({ summary: 'Hand-written status', nextStep: 'Ship v4', milestones: [] }),
  });
  assert.equal(manualProgRes.status, 200);
  assert.equal((manualProgRes.json!.progress as { source: string }).source, 'user');

  // Normal model progress write is skipped (protected)
  const skipped = writeTopicProgress(db, {
    topicId,
    summary: 'Auto status should skip',
    nextStep: null,
    milestones: [],
    source: 'model',
    engine: 'mcp:test',
  });
  assert.ok(typeof skipped.skipped === 'string' && skipped.skipped.length > 0);
  assert.equal(getTopicProgress(db, topicId)?.summary, 'Hand-written status');

  // Forced model progress write supersedes immediately, and undoRun restores exact manual progress!
  const forced = writeTopicProgress(db, {
    topicId,
    summary: 'Fresh AI progress',
    nextStep: 'Verify E2E',
    milestones: [],
    source: 'model',
    engine: 'mcp:test',
    force: true,
  });
  assert.equal(forced.skipped, undefined);
  assert.ok(forced.runId);
  assert.equal(getTopicProgress(db, topicId)?.summary, 'Fresh AI progress');
  assert.equal(getTopicProgress(db, topicId)?.source, 'model');
  assert.equal(listLatestTopicProgress(db).get(topicId)?.summary, 'Fresh AI progress');

  const undone = undoRun(db, forced.runId!);
  assert.equal(undone.insights, 1);
  assert.equal(getTopicProgress(db, topicId)?.summary, 'Hand-written status');
  assert.equal(getTopicProgress(db, topicId)?.source, 'user');

  // Unlock topic, progress, and session link via PATCH
  const unlockTopicRes = await req(`/api/topics/${encodeURIComponent(topicId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ unlock: true }),
  });
  assert.equal(unlockTopicRes.status, 200);
  assert.equal((unlockTopicRes.json!.topic as { source: string }).source, 'model');

  const unlockProgRes = await req(`/api/topics/${encodeURIComponent(topicId)}/progress`, {
    method: 'PATCH',
    body: JSON.stringify({ unlock: true }),
  });
  assert.equal(unlockProgRes.status, 200);
  assert.equal(getTopicProgress(db, topicId)?.source, 'model');

  const unlockLinkRes = await req(`/api/sessions/${encodeURIComponent(s1)}/topic`, {
    method: 'PATCH',
    body: JSON.stringify({ unlock: true }),
  });
  assert.equal(unlockLinkRes.status, 200);
  assert.equal(unlockLinkRes.json!.unlocked, 1);
});

test('preparePluginRun and POST /api/plugins/:id/run inject lang and force directives', async (t) => {
  const { db, skillsDir, req } = await startTestServer(t);
  const topic = upsertTopic(db, { name: 'Launch Prep', source: 'user' });
  const plugins = listPlugins({ skillsDir });

  const enRun = preparePluginRun(plugins, 'topic-progress', {
    topicId: topic.id,
    lang: 'en',
    force: true,
  });
  assert.match(enRun.prompt, /concise, natural English/i);
  assert.match(enRun.prompt, /force: true/);

  const zhRun = preparePluginRun(plugins, 'topic-progress', {
    topicId: topic.id,
    lang: 'zh',
  });
  assert.match(zhRun.prompt, /自然、简洁的中文/);
  assert.doesNotMatch(zhRun.prompt, /force: true/);

  const httpRes = await req('/api/plugins/topic-progress/run', {
    method: 'POST',
    body: JSON.stringify({ topicId: topic.id, lang: 'en', force: true }),
  });
  assert.equal(httpRes.status, 200);
  assert.match(String(httpRes.json!.prompt), /concise, natural English/i);
  assert.match(String(httpRes.json!.prompt), /force: true/);
});
