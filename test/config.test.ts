import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { hostsToSync, loadConfig, parseConfig } from '../src/config.ts';
import { InputError } from '../src/errors.ts';
import { privacyLevel } from '../src/privacy.ts';

test('a config names hosts and privacy rules; what is left out takes its default', () => {
  assert.deepEqual(parseConfig({}), { hosts: null, privacy: [] });
  assert.deepEqual(
    parseConfig({
      hosts: [
        { name: 'laptop' },
        { name: 'mac', ssh: 'me@mac.example', agents: ['codex', 'antigravity'], roots: { codex: '/data/codex' } },
      ],
      privacy: [
        { level: 'ignore', cwd: '/work/secret/' },
        { level: 'stats_only', repoUrl: 'https://example.com/acme/' },
      ],
    }),
    {
      hosts: [
        { name: 'laptop', ssh: null, agents: ['claude-code', 'codex', 'antigravity', 'opencode', 'dsh', 'pi'], roots: {} },
        { name: 'mac', ssh: 'me@mac.example', agents: ['codex', 'antigravity'], roots: { codex: '/data/codex' } },
      ],
      privacy: [
        { level: 'ignore', cwd: '/work/secret' },
        { level: 'stats_only', repoUrl: 'https://example.com/acme/' },
      ],
    },
  );
});

test('a config that cannot be meant is refused, saying where', () => {
  const refused = (config: unknown, message: string) =>
    assert.throws(() => parseConfig(config), (error) => error instanceof InputError && error.message === message);
  // A misspelt rule must not be taken for no rule.
  refused({ privcy: [] }, 'config.privcy: unknown setting');
  refused({ privacy: [{ level: 'stats-only', cwd: '/x' }] }, 'config.privacy[0].level: expected one of ignore, stats_only');
  refused({ privacy: [{ level: 'ignore' }] }, 'config.privacy[0]: give either cwd or repoUrl');
  refused({ privacy: [{ level: 'ignore', cwd: '/x', repoUrl: 'y' }] }, 'config.privacy[0]: give either cwd or repoUrl');
  refused({ privacy: [{ level: 'ignore', cwd: 'relative/path' }] }, 'config.privacy[0].cwd: "relative/path" is not allowed here');
  refused({ hosts: [{ name: 'mac', ssh: 'mac' }] }, 'config.hosts[0].agents: required for a host reached over ssh');
  refused(
    { hosts: [{ name: 'mac', agents: ['cursor'] }] },
    'config.hosts[0].agents[0]: expected one of claude-code, codex, antigravity, opencode, dsh, pi',
  );
  refused({ hosts: [{ name: '../up' }] }, 'config.hosts[0].name: "../up" is not allowed here');
  refused({ hosts: [{ name: 'mac', ssh: '-oProxyCommand=x', agents: [] }] }, 'config.hosts[0].ssh: "-oProxyCommand=x" is not allowed here');
  refused({ hosts: [{ name: 'a' }, { name: 'a' }] }, 'config.hosts: two hosts are named "a"');
  refused({ hosts: [{ name: 'a', roots: { cursor: '/x' } }] }, 'config.hosts[0].roots.cursor: unknown setting');
});

test('a config file given by name must be there and be JSON', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'idid-test-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const path = join(dir, 'config.json');
  assert.throws(() => loadConfig(path), (error) => error instanceof InputError && error.message === `no config file at ${path}`);
  writeFileSync(path, '{ "privacy": [ }');
  assert.throws(() => loadConfig(path), (error) => error instanceof InputError && error.message.startsWith(`${path}: `));
  writeFileSync(path, '{ "privacy": [{ "level": "ignore", "cwd": "/work/secret" }] }');
  assert.deepEqual(loadConfig(path), { hosts: null, privacy: [{ level: 'ignore', cwd: '/work/secret' }] });
});

test('a rule covers a directory and all below it, or every repository under a URL; the strictest rule wins', () => {
  const rules = parseConfig({
    privacy: [
      { level: 'stats_only', cwd: '/work/client' },
      { level: 'ignore', cwd: '/work/client/vault' },
      { level: 'stats_only', repoUrl: 'https://example.com/acme/' },
    ],
  }).privacy;
  const level = (cwd: string | null, repoUrl: string | null = null) => privacyLevel(rules, { cwd, repoUrl });
  assert.equal(level('/work/client'), 'stats_only');
  assert.equal(level('/work/client/app/src'), 'stats_only');
  assert.equal(level('/work/client/vault/keys'), 'ignore');
  // A sibling whose name only starts the same.
  assert.equal(level('/work/client-notes'), null);
  assert.equal(level('/work'), null);
  assert.equal(level(null), null);
  assert.equal(level('/elsewhere', 'https://example.com/acme/demo.git'), 'stats_only');
  assert.equal(level('/elsewhere', 'https://example.com/other/demo.git'), null);
  assert.equal(privacyLevel([{ level: 'ignore', cwd: '/' }], { cwd: '/anything', repoUrl: null }), 'ignore');
});

test('which hosts a run collects from: the configured ones, one of them, or this machine alone', () => {
  const config = parseConfig({ hosts: [{ name: 'vm' }, { name: 'mac', ssh: 'mac', agents: ['codex'] }] });
  const local = (name: string, roots = {}) => [
    { name, ssh: null, agents: ['claude-code', 'codex', 'antigravity', 'opencode', 'dsh', 'pi'], roots },
  ];
  assert.deepEqual(hostsToSync(config, { host: undefined, roots: {} }).map((each) => each.name), ['vm', 'mac']);
  assert.deepEqual(hostsToSync(config, { host: 'mac', roots: {} }).map((each) => each.ssh), ['mac']);
  assert.throws(
    () => hostsToSync(config, { host: 'nas', roots: {} }),
    (error) => error instanceof InputError && error.message === 'no host named "nas" in the config, which has vm, mac',
  );
  // As before there was a config: this machine, under the label given.
  assert.deepEqual(hostsToSync(parseConfig({}), { host: undefined, roots: {} }), local('local'));
  assert.deepEqual(hostsToSync(parseConfig({}), { host: 'laptop', roots: {} }), local('laptop'));
  // Directories given on the command line are collected as this machine's, whatever the config lists.
  assert.deepEqual(hostsToSync(config, { host: 'copy', roots: { codex: '/tmp/x' } }), local('copy', { codex: '/tmp/x' }));
});
