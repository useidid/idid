import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import { linesOf } from '../src/sync/files.ts';

test('a file is read line by line, compressed or not, however long its lines', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'idid-test-'));
  t.after(() => rmSync(dir, { recursive: true }));
  // Longer than one piece read from disk, with characters of several bytes that pieces cut through.
  const long = 'é漢🙂'.repeat(400_000);
  const lines = ['first', long, '{"a":1}', 'x'.repeat(3_000_000), 'last'];
  const content = `${lines.join('\n')}\n\n{"still being writ`;
  writeFileSync(join(dir, 'plain.jsonl'), content);
  writeFileSync(join(dir, 'packed.jsonl.zst'), zstdCompressSync(Buffer.from(content)));

  for (const name of ['plain.jsonl', 'packed.jsonl.zst']) {
    const read: string[] = [];
    for await (const line of linesOf(join(dir, name))) read.push(line);
    // The empty line is skipped, and so is the last one, which has no end yet.
    assert.equal(read.length, lines.length, name);
    assert.ok(read.every((line, i) => line === lines[i]), name);
  }

  writeFileSync(join(dir, 'broken.jsonl.zst'), 'not compressed at all');
  await assert.rejects(async () => {
    for await (const _ of linesOf(join(dir, 'broken.jsonl.zst'))) void _;
  });
});
