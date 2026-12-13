import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openDatabase } from '../src/schema.ts';
import { syncPi } from '../src/sync/pi.ts';
import { rows } from './helpers.ts';

function toJsonl(records: Record<string, unknown>[]): string {
  return `${records.map((r) => JSON.stringify(r)).join('\n')}\n`;
}

test('Pi sync parses tree-structured JSONL with branches, compaction, session_info, model_change, toolCall/toolResult, and stopReason', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'idid-pi-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const sessDir = join(root, 'sessions', '--work-pi-app--');
  mkdirSync(sessDir, { recursive: true });

  const entries: Record<string, unknown>[] = [
    { type: 'session', version: 3, id: 'pi-sess-001', timestamp: '2026-12-10T10:00:00.000Z', cwd: '/work/pi-app' },
    { type: 'model_change', id: 'e0', parentId: null, timestamp: '2026-12-10T10:00:01.000Z', provider: 'anthropic', modelId: 'claude-sonnet-4-5' },
    { type: 'session_info', id: 'e_info1', parentId: 'e0', timestamp: '2026-12-10T10:00:02.000Z', name: 'Draft Name' },
    // Non-human system entries must NEVER become turns
    { type: 'thinking_level_change', id: 'e_th', parentId: 'e_info1', timestamp: '2026-12-10T10:00:03.000Z', thinkingLevel: 'high' },
    { type: 'custom', id: 'e_cust', parentId: 'e_th', timestamp: '2026-12-10T10:00:04.000Z', customType: 'ext', data: { foo: 1 } },

    // Turn 1: user prompt -> assistant commentary + toolCall -> toolResult (ok) -> assistant conclusion
    {
      type: 'message',
      id: 'u1',
      parentId: 'e_cust',
      timestamp: '2026-12-10T10:01:00.000Z',
      message: { role: 'user', content: [{ type: 'text', text: 'Fix the flaky test' }] },
    },
    {
      type: 'message',
      id: 'a1_step1',
      parentId: 'u1',
      timestamp: '2026-12-10T10:01:05.000Z',
      message: {
        role: 'assistant',
        model: 'claude-sonnet-4-5',
        stopReason: 'toolUse',
        usage: { input: 500, output: 80, cacheRead: 200, cacheWrite: 50 },
        content: [
          { type: 'thinking', thinking: 'Let me inspect the test file.' },
          { type: 'text', text: 'Inspecting the failing test.' },
          { type: 'toolCall', id: 'tc_read_1', name: 'read', arguments: { path: '/work/pi-app/test/flaky.test.ts' } },
        ],
      },
    },
    {
      type: 'message',
      id: 'tr_1',
      parentId: 'a1_step1',
      timestamp: '2026-12-10T10:01:06.000Z',
      message: {
        role: 'toolResult',
        toolCallId: 'tc_read_1',
        toolName: 'read',
        isError: false,
        content: [{ type: 'text', text: 'assert.equal(1, 1);' }],
      },
    },
    {
      type: 'message',
      id: 'a1_step2',
      parentId: 'tr_1',
      timestamp: '2026-12-10T10:01:12.000Z',
      message: {
        role: 'assistant',
        model: 'claude-sonnet-4-5',
        stopReason: 'stop',
        usage: { input: 600, output: 120, cacheRead: 400, cacheWrite: 0 },
        content: [{ type: 'text', text: 'Replaced fixed sleep with deterministic wait.' }],
      },
    },

    // Compaction + branch summary must NOT become turns
    { type: 'compaction', id: 'c1', parentId: 'a1_step2', timestamp: '2026-12-10T10:02:00.000Z', summary: 'Compacted context', firstKeptEntryId: 'u1', tokensBefore: 50000 },
    { type: 'branch_summary', id: 'b1', parentId: 'c1', timestamp: '2026-12-10T10:02:01.000Z', summary: 'Branch summary' },

    // In-file branch: Turn 2 branches off a1_step2, fails a bash tool, and is aborted by user
    {
      type: 'message',
      id: 'u2',
      parentId: 'a1_step2',
      timestamp: '2026-12-10T10:03:00.000Z',
      message: { role: 'user', content: 'Run full benchmark suite' },
    },
    // Duplicate entry id (defensive check: naturally deduped)
    {
      type: 'message',
      id: 'u2',
      parentId: 'a1_step2',
      timestamp: '2026-12-10T10:03:00.000Z',
      message: { role: 'user', content: 'Duplicate ignored' },
    },
    {
      type: 'message',
      id: 'a2_step1',
      parentId: 'u2',
      timestamp: '2026-12-10T10:03:05.000Z',
      message: {
        role: 'assistant',
        stopReason: 'toolUse',
        content: [{ type: 'toolCall', id: 'tc_bash_2', name: 'bash', arguments: { command: 'npm run bench' } }],
      },
    },
    {
      type: 'message',
      id: 'tr_2',
      parentId: 'a2_step1',
      timestamp: '2026-12-10T10:03:09.000Z',
      message: {
        role: 'toolResult',
        toolCallId: 'tc_bash_2',
        toolName: 'bash',
        isError: true,
        content: [{ type: 'text', text: 'SIGINT received' }],
      },
    },
    {
      type: 'message',
      id: 'a2_abort',
      parentId: 'tr_2',
      timestamp: '2026-12-10T10:03:10.000Z',
      message: {
        role: 'assistant',
        stopReason: 'aborted',
        content: [],
      },
    },
    // Latest session_info overrides earlier title
    { type: 'session_info', id: 'e_info2', parentId: 'a2_abort', timestamp: '2026-12-10T10:03:15.000Z', name: 'Flaky Test Fix' },
  ];

  writeFileSync(join(sessDir, '2026-12-10T10-00-00_pi-sess-001.jsonl'), toJsonl(entries));

  const db = openDatabase(':memory:');
  const r1 = await syncPi(db, { host: 'mac', root, privacy: [] });
  assert.deepEqual(r1, { scanned: 1, unchanged: 0, parsed: 1, ignored: 0, ownTurns: 2, failures: [] });

  assert.deepEqual(rows(db, 'SELECT id, kind, title, cwd FROM sessions'), [
    { id: 'pi:pi-sess-001', kind: 'main', title: 'Flaky Test Fix', cwd: '/work/pi-app' },
  ]);

  assert.deepEqual(
    rows(
      db,
      "SELECT id, initiator, input_text, commentary_text, conclusion_text, status, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens FROM turns ORDER BY idx",
    ),
    [
      {
        id: 'pi:u1',
        initiator: 'human',
        input_text: 'Fix the flaky test',
        commentary_text: 'Inspecting the failing test.',
        conclusion_text: 'Replaced fixed sleep with deterministic wait.',
        status: 'completed',
        model: 'claude-sonnet-4-5',
        input_tokens: 1100,
        output_tokens: 200,
        cache_read_tokens: 600,
        cache_write_tokens: 50,
      },
      {
        id: 'pi:u2',
        initiator: 'human',
        input_text: 'Run full benchmark suite',
        commentary_text: null,
        conclusion_text: null,
        status: 'interrupted',
        model: 'claude-sonnet-4-5',
        input_tokens: null,
        output_tokens: null,
        cache_read_tokens: null,
        cache_write_tokens: null,
      },
    ],
  );

  assert.deepEqual(rows(db, 'SELECT id, turn_id, name, category, target, ok, error_excerpt FROM tool_calls ORDER BY id'), [
    {
      id: 'pi:tc_bash_2',
      turn_id: 'pi:u2',
      name: 'bash',
      category: 'shell',
      target: 'npm run bench',
      ok: 0,
      error_excerpt: 'SIGINT received',
    },
    {
      id: 'pi:tc_read_1',
      turn_id: 'pi:u1',
      name: 'read',
      category: 'file_read',
      target: '/work/pi-app/test/flaky.test.ts',
      ok: 1,
      error_excerpt: null,
    },
  ]);

  // Also works when root points directly at a flat PI_CODING_AGENT_SESSION_DIR + respects stats_only privacy.
  const db2 = openDatabase(':memory:');
  const rFlat = await syncPi(db2, {
    host: 'local',
    root: sessDir,
    privacy: [{ level: 'stats_only', cwd: '/work/pi-app' }],
  });
  assert.deepEqual(rFlat, { scanned: 1, unchanged: 0, parsed: 1, ignored: 0, ownTurns: 2, failures: [] });
  assert.deepEqual(rows(db2, 'SELECT input_text, conclusion_text FROM turns'), [
    { input_text: null, conclusion_text: null },
    { input_text: null, conclusion_text: null },
  ]);
});
