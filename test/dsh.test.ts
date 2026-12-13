import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import { openDatabase } from '../src/schema.ts';
import { syncDsh } from '../src/sync/dsh.ts';
import { rows } from './helpers.ts';

function toJsonl(records: Record<string, unknown>[]): string {
  return `${records.map((r) => JSON.stringify(r)).join('\n')}\n`;
}

test('DSH sync parses .jsonl.zstd and .jsonl, filters noise & non-user messages, prefers provider title, and pairs tools', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'idid-dsh-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const t0 = 1_786_960_000_000;
  const s1Dir = join(root, 'sessions', '--work-demo--', 'session-111');
  const s2Dir = join(root, 'sessions', '--work-demo--', 'session-sub');
  mkdirSync(s1Dir, { recursive: true });
  mkdirSync(s2Dir, { recursive: true });

  const mainRecords: Record<string, unknown>[] = [
    { type: 'session', version: 0, id: 'session-111', createdAt: t0, cwd: '/work/demo', delegationDepth: 0, agentPreset: 'standard' },
    { type: 'permission/preset', seq: 1, time: t0 + 1, data: { preset: 'default' } },
    { type: 'sandbox/mode', seq: 2, time: t0 + 2, data: { mode: 'off' } },
    { type: 'turn/start', seq: 3, time: t0 + 100, data: { turn: 1 } },
    // Injected skill catalog & plugin user messages must NOT pollute human input!
    { type: 'user/message', seq: 4, time: t0 + 105, data: { source: { kind: 'skill-catalog' }, content: [{ type: 'text', text: '<skills>...</skills>' }] } },
    { type: 'user/message', seq: 5, time: t0 + 106, data: { source: { kind: 'plugin' }, content: [{ type: 'text', text: 'plugin preamble' }] } },
    { type: 'user/message', seq: 6, time: t0 + 110, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Summarize multi-agent paper' }] } },
    { type: 'session/title', seq: 7, time: t0 + 120, data: { title: 'Summarize multi-ag', source: { kind: 'fallback' } } },
    { type: 'session/title-llm-request', seq: 8, time: t0 + 125, data: { system: 'title prompt' } },
    { type: 'session/title', seq: 9, time: t0 + 200, data: { title: 'Multi-Agent Paper Summary', source: { kind: 'provider' } } },
    { type: 'assistant/chunk', seq: 10, time: t0 + 300, data: { delta: 'thinking...' } },
    { type: 'reasoning-chunks', seq: 11, time: t0 + 310, data: {} },
    {
      type: 'assistant/message',
      seq: 12,
      time: t0 + 1000,
      data: {
        turn: 1,
        step: 1,
        message: {
          role: 'assistant',
          source: { kind: 'model', provider: 'ergou', model: 'deepseek-v4-flash-free' },
          content: [
            { type: 'reasoning', text: 'Let me search first' },
            { type: 'text', text: 'Searching for the article.' },
          ],
        },
      },
    },
    { type: 'tool/call', seq: 13, time: t0 + 1010, data: { turn: 1, step: 1, callId: 'call_ws1', name: 'web_search', arguments: JSON.stringify({ query: 'anthropic multiagent' }) } },
    {
      type: 'tool/result',
      seq: 14,
      time: t0 + 1100,
      data: {
        turn: 1,
        step: 1,
        message: {
          source: { kind: 'tool', callId: 'call_ws1' },
          content: [{ type: 'tool-result', toolCallId: 'call_ws1', isError: true, content: [{ type: 'text', text: 'Error: missing API key' }] }],
        },
      },
    },
    { type: 'tool/call', seq: 15, time: t0 + 1200, data: { turn: 1, step: 2, callId: 'call_sh1', name: 'bash', arguments: JSON.stringify({ command: 'curl -sL https://example.com\necho ok' }) } },
    {
      type: 'tool/result',
      seq: 16,
      time: t0 + 1500,
      data: {
        turn: 1,
        step: 2,
        message: {
          source: { kind: 'tool', callId: 'call_sh1' },
          content: [{ type: 'tool-result', toolCallId: 'call_sh1', isError: false, content: [{ type: 'text', text: '200 OK' }] }],
        },
      },
    },
    {
      type: 'assistant/message',
      seq: 17,
      time: t0 + 2500,
      data: {
        turn: 1,
        step: 3,
        message: {
          role: 'assistant',
          source: { kind: 'model', model: 'deepseek-v4-flash-free' },
          usage: { input: 800, output: 250, cacheRead: 100, cacheWrite: 0 },
          content: [{ type: 'text', text: 'Here is the concise summary.' }],
        },
      },
    },
    { type: 'turn/end', seq: 18, time: t0 + 2600, data: { turn: 1, reason: { kind: 'completed' } } },
    // Turn 2 fails with provider error
    { type: 'turn/start', seq: 19, time: t0 + 5000, data: { turn: 2 } },
    { type: 'user/message', seq: 20, time: t0 + 5010, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Dig deeper' }] } },
    { type: 'turn/end', seq: 21, time: t0 + 5100, data: { turn: 2, reason: { kind: 'error', error: { message: 'Provider not configured' } } } },
  ];

  // Write concatenated multi-frame .jsonl.zstd (matching real DSH append-per-flush frames!)
  const splitAt = 5;
  const frame1 = zstdCompressSync(Buffer.from(toJsonl(mainRecords.slice(0, splitAt)), 'utf8'));
  const frame2 = zstdCompressSync(Buffer.from(toJsonl(mainRecords.slice(splitAt)), 'utf8'));
  writeFileSync(join(s1Dir, 'session.jsonl.zstd'), Buffer.concat([frame1, frame2]));

  // Write plain .jsonl for subagent session (delegationDepth = 1)
  const subRecords: Record<string, unknown>[] = [
    { type: 'session', version: 0, id: 'session-sub', createdAt: t0 + 200, cwd: '/work/demo', delegationDepth: 1 },
    { type: 'turn/start', seq: 1, time: t0 + 210, data: { turn: 1 } },
    { type: 'user/message', seq: 2, time: t0 + 215, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Check citations' }] } },
    { type: 'assistant/message', seq: 3, time: t0 + 400, data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'Verified.' }] } } },
    { type: 'turn/end', seq: 4, time: t0 + 410, data: { turn: 1, reason: { kind: 'completed' } } },
  ];
  writeFileSync(join(s2Dir, 'session.jsonl'), toJsonl(subRecords));

  const db = openDatabase(':memory:');
  const r1 = await syncDsh(db, { host: 'mac', root, privacy: [] });
  assert.deepEqual(r1, { scanned: 2, unchanged: 0, parsed: 2, ignored: 0, ownTurns: 3, failures: [] });

  assert.deepEqual(rows(db, 'SELECT id, kind, title, cwd FROM sessions ORDER BY id'), [
    { id: 'dsh:session-111', kind: 'main', title: 'Multi-Agent Paper Summary', cwd: '/work/demo' },
    { id: 'dsh:session-sub', kind: 'subagent', title: null, cwd: '/work/demo' },
  ]);

  assert.deepEqual(
    rows(
      db,
      "SELECT id, initiator, input_text, commentary_text, conclusion_text, status, model, input_tokens, output_tokens, cache_read_tokens FROM turns WHERE session_id = 'dsh:session-111' ORDER BY idx",
    ),
    [
      {
        id: 'dsh:session-111:1',
        initiator: 'human',
        input_text: 'Summarize multi-agent paper',
        commentary_text: 'Searching for the article.',
        conclusion_text: 'Here is the concise summary.',
        status: 'completed',
        model: 'deepseek-v4-flash-free',
        input_tokens: 800,
        output_tokens: 250,
        cache_read_tokens: 100,
      },
      {
        id: 'dsh:session-111:2',
        initiator: 'human',
        input_text: 'Dig deeper',
        commentary_text: null,
        conclusion_text: null,
        status: 'failed',
        model: null,
        input_tokens: null,
        output_tokens: null,
        cache_read_tokens: null,
      },
    ],
  );

  assert.deepEqual(rows(db, "SELECT initiator FROM turns WHERE session_id = 'dsh:session-sub'"), [{ initiator: 'agent' }]);

  assert.deepEqual(rows(db, 'SELECT id, name, category, target, ok, error_excerpt FROM tool_calls ORDER BY id'), [
    {
      id: 'dsh:call_sh1',
      name: 'bash',
      category: 'shell',
      target: 'curl -sL https://example.com',
      ok: 1,
      error_excerpt: null,
    },
    {
      id: 'dsh:call_ws1',
      name: 'web_search',
      category: 'web',
      target: 'anthropic multiagent',
      ok: 0,
      error_excerpt: 'Error: missing API key',
    },
  ]);

  // Second run skips unchanged files.
  const r2 = await syncDsh(db, { host: 'mac', root, privacy: [] });
  assert.deepEqual(r2, { scanned: 2, unchanged: 2, parsed: 0, ignored: 0, ownTurns: 0, failures: [] });
});

test('DSH v4 sync parses session.v4.jsonl.zstd and preserves assistant/message with embedded stream text-chunks', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'idid-dsh-v4-'));
  const db = openDatabase(':memory:');
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const root = join(dir, '.dsh');
  const v4Dir = join(root, 'sessions', '--C-work-demo--', 'session-v4-demo');
  mkdirSync(v4Dir, { recursive: true });
  const t0 = Date.parse('2026-12-13T18:00:00Z');
  const v4Records: Record<string, unknown>[] = [
    { type: 'session', version: 4, id: 'session-v4-demo', createdAt: t0, cwd: 'C:\\work\\demo', delegationDepth: 0 },
    { type: 'turn/start', seq: 1, time: t0 + 10, data: { turn: 1 } },
    { type: 'user/message', seq: 2, time: t0 + 20, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Verify DSH v4 format' }] } },
    {
      type: 'assistant/message',
      seq: 3,
      time: t0 + 500,
      data: {
        turn: 1,
        step: 1,
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'DSH v4 reply parsed cleanly.' }],
          source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-flash' },
        },
        usage: { inputTokens: 120, outputTokens: 24, totalTokens: 144 },
        stream: [
          { type: 'text-chunks', time0: t0 + 400, index: 0, dt: [], texts: ['DSH v4 reply parsed cleanly.'] },
        ],
      },
    },
    { type: 'turn/end', seq: 4, time: t0 + 510, data: { turn: 1, reason: { kind: 'completed' } } },
  ];
  writeFileSync(join(v4Dir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(toJsonl(v4Records), 'utf8')));

  const r = await syncDsh(db, { host: 'win', root, privacy: [] });
  assert.deepEqual(r, { scanned: 1, unchanged: 0, parsed: 1, ignored: 0, ownTurns: 1, failures: [] });
  assert.deepEqual(
    rows(db, "SELECT input_text, conclusion_text, model, input_tokens, output_tokens, status FROM turns WHERE session_id = 'dsh:session-v4-demo'"),
    [
      {
        input_text: 'Verify DSH v4 format',
        conclusion_text: 'DSH v4 reply parsed cleanly.',
        model: 'deepseek-flash',
        input_tokens: 120,
        output_tokens: 24,
        status: 'completed',
      },
    ],
  );
});
