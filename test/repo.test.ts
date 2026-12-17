import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canonicalRepo, isEphemeralProjectPath } from '../src/repo.ts';

test('isEphemeralProjectPath matches Codex dated dirs and OS temp dirs only', () => {
  const ephemeral = [
    'Documents/Codex/2026-11-05/dui',
    'Documents/Codex/2026-04-23-new-chat',
    'Documents/Codex/2026-07-20',
    'documents/codex/2026-07-20/sub/',
    '~/Documents/Codex/2026-07-20/d',
    'C:\\Users\\dev\\Documents\\Codex\\2026-07-20\\d',
    '/tmp',
    '/tmp/',
    '/tmp/agent-context-hub-mvp0.s7pjqD',
    '/private/tmp/foo',
    '/var/folders/xx/yy/T/bar',
    'C:\\Users\\dev\\AppData\\Local\\Temp\\baz',
    'c:/users/dev/appdata/local/temp',
  ];
  for (const path of ephemeral) {
    assert.equal(isEphemeralProjectPath(path), true, `expected ephemeral: ${path}`);
    assert.equal(canonicalRepo(null, path), null, `expected canonicalRepo null without repo_url: ${path}`);
  }

  const kept: [string | null | undefined, string | null][] = [
    ['', null],
    ['   ', null],
    [null, null],
    [undefined, null],
    ['/', null],
    ['~', null],
    ['~/Desktop', 'Desktop'],
    ['~/Downloads', 'Downloads'],
    ['~/Documents', 'Documents'],
    ['~/Documents/my-notes', 'my-notes'],
    ['Documents/Codex/my-real-project', 'my-real-project'],
    ['/workspace/acme-app', 'acme-app'],
    ['/work/daily-session', 'daily-session'],
    ['/tmp-real/app', 'app'],
    ['~/.codex/worktrees/abc/my-repo', 'my-repo'],
  ];
  for (const [path, expectedName] of kept) {
    assert.equal(isEphemeralProjectPath(path), false, `expected non-ephemeral: ${String(path)}`);
    assert.equal(canonicalRepo(null, path)?.name ?? null, expectedName, `unexpected name for: ${String(path)}`);
  }
});

test('canonicalRepo preserves repos with repo_url even when cwd is ephemeral', () => {
  const url = 'https://github.com/acme/my-repo.git';
  assert.equal(canonicalRepo(url, '/tmp/my-repo')?.name, 'my-repo');
  assert.equal(canonicalRepo(url, '~/Documents/Codex/2026-11-05/my-repo')?.name, 'my-repo');
  assert.equal(canonicalRepo(url, 'C:\\Users\\dev\\AppData\\Local\\Temp\\my-repo')?.name, 'my-repo');
});
