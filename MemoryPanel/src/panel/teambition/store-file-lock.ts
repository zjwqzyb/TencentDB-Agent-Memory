import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  type Stats,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';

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
 * the owner's random token, so recovery and release can only remove the record of the
 * owner they read. A lock that another process published after a late stale read
 * carries a different record name and is never touched. A directory whose owner
 * cannot be read is never cleared.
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

  try {
    // The record is named after the owner we observed, so this can only remove that
    // owner's record. ENOENT means the lock changed hands after the stale read.
    unlinkSync(observed.recordPath);
  } catch (error) {
    if (isGone(error as NodeJS.ErrnoException)) return true;
    throw error;
  }
  // Only the recovery that removed the record gets here. Nothing can be published
  // into the directory while it still holds the record, so what remains is the stale
  // owner's empty directory. ENOTEMPTY means a fresh lock was published in the meantime.
  removeEmptyLockDirectory(lockPath);
  return true;
}

function removeEmptyLockDirectory(lockPath: string): void {
  try {
    rmdirSync(lockPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTEMPTY' && code !== 'EEXIST') throw error;
  }
}

function removeUnownedLockPath(lockPath: string): boolean {
  let stats: Stats;
  try {
    stats = lstatSync(lockPath);
  } catch (error) {
    if (isGone(error as NodeJS.ErrnoException)) return true;
    throw error;
  }
  if (stats.isDirectory()) {
    // An empty directory is a leftover whose record another recovery already removed.
    // A non-empty directory without a readable record cannot be proven unowned: a
    // failed read or a concurrent change of owner would otherwise let an old mtime
    // justify moving a live lock. It stays untouched and the lock stays busy.
    try {
      rmdirSync(lockPath);
      return true;
    } catch (error) {
      if (isGone(error as NodeJS.ErrnoException)) return true;
      if (isNotEmpty(error as NodeJS.ErrnoException)) return false;
      throw error;
    }
  }
  // Locks are only ever published as directories, so a file or symlink is not a lock.
  // Leave recent entries alone in case another tool is still writing them.
  if (Date.now() - stats.mtimeMs <= LOCK_STALE_MS) return false;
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
  // Remove only this owner's record. When it is no longer there the visible lock
  // belongs to someone else and must not be moved.
  try {
    unlinkSync(join(lockPath, `${token}${RECORD_SUFFIX}`));
  } catch {
    return;
  }
  try {
    rmdirSync(lockPath);
  } catch {
    // ENOTEMPTY: a new lock was published into the emptied directory.
    // ENOENT: the directory was already removed.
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
