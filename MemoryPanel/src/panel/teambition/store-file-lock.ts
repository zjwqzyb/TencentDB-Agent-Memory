import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname } from 'node:path';

const LOCK_STALE_MS = 30_000;
const LOCK_TIMEOUT_MS = 10_000;
const LOCK_POLL_MS = 10;

interface LockOwner {
  token: string;
  pid: number;
  host: string;
  createdAt: string;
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
  mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
  const startedAt = Date.now();
  while (true) {
    try {
      mkdirSync(lockPath, { mode: 0o700 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (recoverStaleLock(lockPath)) continue;
      if (Date.now() - startedAt >= LOCK_TIMEOUT_MS) throw new TeambitionStoreLockError();
      await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_MS));
    }
  }

  try {
    writeFileSync(`${lockPath}/owner.json`, JSON.stringify(owner), {
      encoding: 'utf8',
      mode: 0o600,
    });
    const current = readLockOwner(lockPath);
    if (current?.token !== owner.token) throw new TeambitionStoreLockError();
    return await activeLock.run({ filePath, lockPath }, update);
  } finally {
    releaseLock(lockPath, owner.token);
  }
}

function recoverStaleLock(lockPath: string): boolean {
  const observed = readLockOwner(lockPath);
  if (!lockIsStale(lockPath, observed)) return false;
  const retiredPath = `${lockPath}.${randomUUID()}.stale`;
  try {
    // Move the observed directory before deleting it. A different owner token
    // means another process acquired a replacement after our stale read.
    renameSync(lockPath, retiredPath);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
  const moved = readLockOwner(retiredPath);
  if (moved?.token === observed?.token) {
    rmSync(retiredPath, { recursive: true, force: true });
    return true;
  }
  try {
    renameSync(retiredPath, lockPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      // Keep an unidentified directory. It must never be deleted as stale data.
      throw error;
    }
  }
  return false;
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

function readLockOwner(lockPath: string): Partial<LockOwner> | null {
  try {
    const owner = JSON.parse(readFileSync(`${lockPath}/owner.json`, 'utf8')) as Partial<LockOwner>;
    return owner && typeof owner === 'object' ? owner : null;
  } catch {
    return null;
  }
}
