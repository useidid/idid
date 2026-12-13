import { spawn } from 'node:child_process';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

/**
 * Returns true only when auto-opening a local browser is safe and helpful:
 * loopback bind, user did not pass `--no-open`, interactive TTY, and not inside CI or SSH.
 */
export function shouldAutoOpenBrowser(opts: {
  bind: string;
  noOpen: boolean;
  isTTY?: boolean;
  env?: NodeJS.ProcessEnv;
}): boolean {
  if (opts.noOpen) return false;
  if (!LOOPBACK_HOSTS.has(opts.bind)) return false;
  const isTTY = opts.isTTY ?? Boolean(process.stdout.isTTY);
  if (!isTTY) return false;
  const env = opts.env ?? process.env;
  if (env.CI || env.SSH_CONNECTION || env.SSH_TTY || env.SSH_CLIENT) return false;
  return true;
}

/**
 * Best-effort opens `url` in the OS default browser without ever blocking or crashing the server.
 */
export function openBrowserUrl(url: string): void {
  try {
    const cmd =
      process.platform === 'darwin'
        ? 'open'
        : process.platform === 'win32'
          ? 'cmd'
          : 'xdg-open';
    const args =
      process.platform === 'win32'
        ? ['/d', '/c', 'start', '', url.replace(/&/g, '^&')]
        : [url];
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => {
      // ignore launch errors (e.g., headless Linux without xdg-open)
    });
    child.unref();
  } catch {
    // ignore synchronous spawn errors
  }
}
