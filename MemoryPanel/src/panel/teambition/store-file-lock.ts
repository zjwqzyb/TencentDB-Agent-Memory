import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  type Stats,
  writeFileSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { basename, dirname, join } from 'node:path';

const LOCK_STALE_MS = 30_000;
const LOCK_TIMEOUT_MS = 10_000;
const LOCK_POLL_MS = 10;
const LEGACY_OWNER_FILE = 'owner.json';
const RECORD_SUFFIX = '.json';

interface LockOwner {
  token: string;
  pid: number;
  host: string;
  createdAt: string;
}

interface ObservedLock {
  /** The file inside the lock directory that names the owner we read. */
  recordPath: string;
  token: string | undefined;
  owner: Partial<LockOwner>;
}

interface ActiveLock {
  filePath: string;
  lockPath: string;
}

const activeLock = new AsyncLocalStorage<ActiveLock>();

export class TeambitionStoreLockError extends Error {
  constructor() {
    super('Teambition store lock busy');
    this.name = 'TeambitionStoreLockError';
  }
}

/**
 * Serializes replacement of one JSON store between Panel processes on a host.
 * Calls nested in the same asynchronous context reuse the held lock.
 *
 * A lock is a directory published by one atomic rename. Its owner record is named after
 * the owner's random token, so a stale recovery can only move the record it observed.
 * A lock that another process published after a late stale read carries a different
 * record name and is never touched.
 */
export async function withStoreFileLock<T>(
  filePath: string,
  lockPath: string,
  update: () => T | Promise<T>,
): Promise<T> {
  if (activeLock.getStore()?.lockPath === lockPath) return update();

  const owner: LockOwner = {
    token: randomUUID(),
    pid: process.pid,
    host: hostname(),
    createdAt: new Date().toISOString(),
  };
  const recordName = `${owner.token}${RECORD_SUFFIX}`;
  const pendingPath = `${lockPath}.${owner.token}.pending`;
  mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
  mkdirSync(pendingPath, { mode: 0o700 });
  try {
    writeFileSync(join(pendingPath, recordName), JSON.stringify(owner), {
      encoding: 'utf8',
      mode: 0o600,
    });
    const startedAt = Date.now();
    while (true) {
      try {
        // Replaces an empty leftover directory and fails with ENOTEMPTY while any
        // lock directory that still holds a record is in place.
        renameSync(pendingPath, lockPath);
        break;
      } catch (error) {
        if (!isLockOccupied(error as NodeJS.ErrnoException)) throw error;
        if (recoverStaleLock(lockPath)) continue;
        if (Date.now() - startedAt >= LOCK_TIMEOUT_MS) throw new TeambitionStoreLockError();
        await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_MS));
      }
    }
  } finally {
    rmSync(pendingPath, { recursive: true, force: true });
  }

  if (readLockOwner(lockPath)?.token !== owner.token) throw new TeambitionStoreLockError();
  try {
    return await activeLock.run({ filePath, lockPath }, update);
  } finally {
    releaseLock(lockPath, owner.token);
  }
}

function isLockOccupied(error: NodeJS.ErrnoException): boolean {
  return ['EEXIST', 'ENOTEMPTY', 'ENOTDIR', 'EPERM'].includes(error.code ?? '');
}

function isGone(error: NodeJS.ErrnoException): boolean {
  return error.code === 'ENOENT';
}

function isNotEmpty(error: NodeJS.ErrnoException): boolean {
  return error.code === 'ENOTEMPTY' || error.code === 'EEXIST';
}

function recoverStaleLock(lockPath: string): boolean {
  const observed = readLockOwner(lockPath);
  if (!observed) return removeUnownedLockPath(lockPath);
  if (!lockIsStale(lockPath, observed.owner)) return false;

  const retiredPath = `${lockPath}.${randomUUID()}.stale`;
  mkdirSync(retiredPath, { mode: 0o700 });
  try {
    try {
      renameSync(observed.recordPath, join(retiredPath, basename(observed.recordPath)));
    } catch (error) {
      // The record is gone, so the lock changed hands after the stale read. Leave it alone.
      if (isGone(error as NodeJS.ErrnoException)) return true;
      throw error;
    }
    // Only the recovery that moved the record gets here. Nothing was published into
    // the directory while it still held the record, so removing the empty leftover is
    // safe. ENOTEMPTY means another process published a fresh lock in the meantime.
    try {
      rmdirSync(lockPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTEMPTY' && code !== 'EEXIST') throw error;
    }
    return true;
  } finally {
    rmSync(retiredPath, { recursive: true, force: true });
  }
}

function removeUnownedLockPath(lockPath: string): boolean {
  let stats: Stats;
  try {
    stats = statSync(lockPath);
  } catch (error) {
    if (isGone(error as NodeJS.ErrnoException)) return true;
    throw error;
  }
  if (stats.isDirectory()) {
    // Left empty by a recovery that already moved the record out.
    try {
      rmdirSync(lockPath);
      return true;
    } catch (error) {
      if (isGone(error as NodeJS.ErrnoException)) return true;
      if (!isNotEmpty(error as NodeJS.ErrnoException)) throw error;
    }
  }
  if (Date.now() - stats.mtimeMs <= LOCK_STALE_MS) return false;
  // Without a record this cannot be a live lock, so clear it once it has aged out.
  const retiredPath = `${lockPath}.${randomUUID()}.stale`;
  try {
    renameSync(lockPath, retiredPath);
  } catch (error) {
    if (isGone(error as NodeJS.ErrnoException)) return true;
    throw error;
  }
  rmSync(retiredPath, { recursive: true, force: true });
  return true;
}

function releaseLock(lockPath: string, token: string): void {
  const retiredPath = `${lockPath}.${token}.released`;
  try {
    renameSync(lockPath, retiredPath);
  } catch {
    return;
  }
  if (readLockOwner(retiredPath)?.token === token) {
    rmSync(retiredPath, { recursive: true, force: true });
    return;
  }
  try {
    renameSync(retiredPath, lockPath);
  } catch {
    // Another writer already owns the visible path. Never delete its replacement.
  }
}

function lockIsStale(lockPath: string, owner: Partial<LockOwner> | null): boolean {
  if (owner?.host === hostname() && Number.isInteger(owner.pid)) {
    try {
      process.kill(owner.pid!, 0);
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ESRCH';
    }
  }
  const createdAt = Date.parse(owner?.createdAt ?? '');
  if (Number.isFinite(createdAt)) return Date.now() - createdAt > LOCK_STALE_MS;
  try {
    return Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS;
  } catch {
    return false;
  }
}

function readLockOwner(lockPath: string): ObservedLock | null {
  let entries: string[];
  try {
    entries = readdirSync(lockPath);
  } catch {
    return null;
  }
  // Locks written before token records existed keep their owner in owner.json.
  const record = entries.find(
    (entry) => entry !== LEGACY_OWNER_FILE && entry.endsWith(RECORD_SUFFIX),
  );
  const recordPath = join(lockPath, record ?? LEGACY_OWNER_FILE);
  try {
    const owner = JSON.parse(readFileSync(recordPath, 'utf8')) as Partial<LockOwner>;
    if (!owner || typeof owner !== 'object') return null;
    return {
      recordPath,
      token: record ? record.slice(0, -RECORD_SUFFIX.length) : owner.token,
      owner,
    };
  } catch {
    return null;
  }
}
