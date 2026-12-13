import { execFileSync } from 'node:child_process';
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { pipeline } from 'node:stream';
import type { Readable } from 'node:stream';
import { createZstdDecompress, zstdDecompressSync } from 'node:zlib';
import type { Agent } from '../types.ts';

export interface SyncReport {
  scanned: number;
  unchanged: number;
  parsed: number;
  /** Of the parsed, those a privacy rule kept out of the database. */
  ignored: number;
  ownTurns: number;
  failures: { path: string; error: unknown }[];
}

export const emptyReport = (): SyncReport => ({
  scanned: 0,
  unchanged: 0,
  parsed: 0,
  ignored: 0,
  ownTurns: 0,
  failures: [],
});

/** One source file as last seen on disk. `unit` is its cursor key. */
export interface FileState {
  unit: string;
  path: string;
  size: number;
  mtime: number;
}

export function fileState(path: string, unit: string): FileState {
  const stat = statSync(path);
  return { unit, path, size: stat.size, mtime: Math.trunc(stat.mtimeMs) };
}

// Buffer.indexOf cannot start past 2^31 - 1, and a transcript can be longer than that once
// decompressed, so the search goes window by window.
const WINDOW = 2 ** 30;

function newlineFrom(buffer: Buffer, from: number): number {
  for (let at = from; at < buffer.length; at += WINDOW) {
    const found = buffer.subarray(at, at + WINDOW).indexOf(0x0a);
    if (found !== -1) return at + found;
  }
  return -1;
}

/** Yields complete lines only: the last line may still be being written. */
export function* completeLines(buffer: Buffer): Generator<string> {
  let start = 0;
  for (;;) {
    const end = newlineFrom(buffer, start);
    if (end === -1) return;
    if (end > start) yield buffer.toString('utf8', start, end);
    start = end + 1;
  }
}

/**
 * Walks one RFC 8878 zstd frame (standard or skippable) starting at `start` and returns
 * its exact exclusive end byte offset, or -1 if truncated/malformed. Needed because Node's
 * built-in zstd decoder stops after the first frame of a concatenated multi-frame stream.
 */
function nextZstdFrameEnd(buf: Buffer, start: number): number {
  if (start + 4 > buf.length) return -1;
  const magic = buf.readUInt32LE(start);
  if (magic >= 0x184d2a50 && magic <= 0x184d2a5f) {
    if (start + 8 > buf.length) return -1;
    const end = start + 8 + buf.readUInt32LE(start + 4);
    return end <= buf.length ? end : -1;
  }
  if (magic !== 0xfd2fb528 || start + 5 > buf.length) return -1;
  const fhd = buf[start + 4]!;
  const fcsFlag = (fhd >> 6) & 3;
  const singleSegment = (fhd >> 5) & 1;
  const checksum = (fhd >> 2) & 1;
  const dictFlag = fhd & 3;
  let off = start + 5;
  if (!singleSegment) off += 1;
  off += [0, 1, 2, 4][dictFlag]!;
  off += fcsFlag === 0 ? (singleSegment ? 1 : 0) : [0, 2, 4, 8][fcsFlag]!;
  for (;;) {
    if (off + 3 > buf.length) return -1;
    const bh = buf[off]! | (buf[off + 1]! << 8) | (buf[off + 2]! << 16);
    off += 3;
    const last = bh & 1;
    const type = (bh >> 1) & 3;
    const size = bh >>> 3;
    off += type === 1 ? 1 : size;
    if (off > buf.length) return -1;
    if (last) break;
  }
  if (checksum) off += 4;
  return off <= buf.length ? off : -1;
}

function* zstdFrameChunks(path: string): Generator<Buffer> {
  const buf = readFileSync(path);
  let pos = 0;
  while (pos < buf.length) {
    const end = nextZstdFrameEnd(buf, pos);
    if (end <= pos) break; // Ignore an incomplete trailing frame still being written.
    const magic = buf.readUInt32LE(pos);
    if (magic === 0xfd2fb528) {
      yield zstdDecompressSync(buf.subarray(pos, end));
    }
    pos = end;
  }
}

/**
 * The complete lines of a file, read piece by piece, so that a file far larger
 * than memory can be gone through. A name ending in .zst streams through zstd
 * decompression; .zstd iterates concatenated RFC 8878 multi-frame zstd streams.
 * As above, a last line without its newline is left out.
 */
export async function* linesOf(path: string): AsyncGenerator<string> {
  const chunks: Iterable<Buffer> | AsyncIterable<Buffer> = path.endsWith('.zstd')
    ? zstdFrameChunks(path)
    : path.endsWith('.zst')
      ? (pipeline(createReadStream(path, { highWaterMark: 1 << 20 }), createZstdDecompress(), () => {}) as Readable)
      : createReadStream(path, { highWaterMark: 1 << 20 });
  // The pieces of the line being read. They are joined once, when its end is found.
  let pending: Buffer[] = [];
  for await (const chunk of chunks) {
    let from = 0;
    for (let end = chunk.indexOf(0x0a); end !== -1; end = chunk.indexOf(0x0a, from)) {
      pending.push(chunk.subarray(from, end));
      const line = Buffer.concat(pending).toString('utf8');
      pending = [];
      from = end + 1;
      if (line) yield line;
    }
    pending.push(chunk.subarray(from));
  }
}

/** Remote URLs can carry credentials; keep them out of the database. */
export const withoutCredentials = (url: string) => url.replace(/^(https?:\/\/)[^/@]+@/, '$1');

export function repoUrlOf(cwd: string): string | null {
  if (!existsSync(cwd)) return null;
  try {
    const url = execFileSync('git', ['-C', cwd, 'remote', 'get-url', 'origin'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    }).trim();
    const cleaned = withoutCredentials(url);
    if (cleaned) return cleaned;
  } catch {
    // No remote named origin: fall through to resolve main repo root from worktree common git dir.
  }
  try {
    const commonDir = execFileSync('git', ['-C', cwd, 'rev-parse', '--git-common-dir'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    }).trim();
    if (!commonDir) return null;
    const absCommon = resolve(cwd, commonDir);
    if (absCommon.endsWith('/.git') || absCommon.endsWith('\\.git')) {
      const mainRoot = dirname(absCommon);
      if (mainRoot && mainRoot !== resolve(cwd)) return mainRoot;
    }
  } catch {
    // not a git repository
  }
  return null;
}

/**
 * Remembers which files were collected. A file whose size and mtime are
 * unchanged is not read again; `parserVersion` is bumped when a parser changes
 * what it extracts, so that every file is.
 */
export function cursorStore(db: DatabaseSync, host: string, agent: Agent, parserVersion: number) {
  const read = db.prepare(
    `SELECT file_size, file_mtime, parser_version, cursor FROM sync_cursors
      WHERE host = ? AND agent = ? AND unit = ?`,
  );
  const write = db.prepare(
    `INSERT INTO sync_cursors
       (host, agent, unit, path, file_size, file_mtime, cursor, parser_version, synced_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(host, agent, unit) DO UPDATE SET
       path = excluded.path, file_size = excluded.file_size, file_mtime = excluded.file_mtime,
       cursor = excluded.cursor, parser_version = excluded.parser_version, synced_at = excluded.synced_at`,
  );
  return {
    /** What was saved with the file when it was collected, if it has not changed since. */
    unchanged(file: FileState): string | undefined {
      const seen = read.get(host, agent, file.unit);
      return seen?.file_size === file.size &&
        seen.file_mtime === file.mtime &&
        seen.parser_version === parserVersion
        ? (seen.cursor as string)
        : undefined;
    },
    /** `cursor` is whatever the source wants back next time; its meaning is up to the source. */
    save(file: FileState, cursor = ''): void {
      write.run(host, agent, file.unit, file.path, file.size, file.mtime, cursor, parserVersion, Date.now());
    },
  };
}
