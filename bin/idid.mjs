#!/usr/bin/env node
/**
 * Zero-dependency CLI entry for `idid` / `useidid`.
 *
 * Checks Node.js >= 22.16 BEFORE importing `dist/cli.js` (which loads `node:sqlite`),
 * so users on older Node versions see a clean upgrade guide instead of an
 * ERR_UNKNOWN_BUILTIN_MODULE crash stack.
 */
const MIN_MAJOR = 22;
const MIN_MINOR = 16;

const [major = 0, minor = 0] = (process.versions.node || '0.0').split('.').map(Number);
if (major < MIN_MAJOR || (major === MIN_MAJOR && minor < MIN_MINOR)) {
  console.error(
    [
      `idid requires Node.js >= ${MIN_MAJOR}.${MIN_MINOR} (detected v${process.versions.node}).`,
      `Node.js ${MIN_MAJOR}.${MIN_MINOR}+ provides built-in node:sqlite so idid runs with zero native compilation.`,
      '',
      'Upgrade Node.js and try again:',
      '  nvm install 22 && nvm use 22',
      '  # or on macOS: brew upgrade node',
      '  # or download: https://nodejs.org',
    ].join('\n'),
  );
  process.exit(1);
}

try {
  await import('../dist/cli.js');
} catch (err) {
  if (err && typeof err === 'object' && 'code' in err && err.code === 'ERR_MODULE_NOT_FOUND') {
    console.error('idid build artifacts are missing (dist/cli.js not found). Run "npm run build" first.');
    process.exit(1);
  }
  throw err;
}
