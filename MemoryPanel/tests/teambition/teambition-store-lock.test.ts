import { fork, type ChildProcess } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  rmdirSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const WORKER = fileURLToPath(new URL('./store-lock-worker.ts', import.meta.url));
const workerStderr = new Map<ChildProcess, string>();

interface WorkerMessage {
  type: 'ready' | 'paused' | 'resumed-after-removal' | 'entered' | 'finished' | 'error';
  message?: string;
}

function nextMessage(child: ChildProcess, type: WorkerMessage['type']): Promise<void> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(
      () => finish(new Error(`timed out waiting for ${type}`)),
      15_000,
    );
    const onMessage = (message: WorkerMessage) => {
      if (message.type === 'error') finish(new Error(message.message));
      else if (message.type === type) finish(undefined);
    };
    const onExit = (code: number | null) =>
      finish(new Error(
        `worker exited before ${type}: ${code ?? 'unknown'}\n${workerStderr.get(child) ?? ''}`,
      ));
    function finish(error?: Error) {
      clearTimeout(timeout);
      child.off('message', onMessage);
      child.off('exit', onExit);
      if (error) reject(error);
      else resolve();
    }
    child.on('message', onMessage);
    child.on('exit', onExit);
  });
}

function startWorker(message: Record<string, unknown>): ChildProcess {
  const child = fork(WORKER, [], {
    execArgv: ['--import', 'tsx'],
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
    workerStderr.set(child, stderr);
  });
  child.on('error', (error) => {
    stderr += error.message;
  });
  child.send(message);
  return child;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Records which workers entered the lock and lets the test release each one. */
function trackEntries(
  child: ChildProcess,
  role: string,
  directory: string,
  entries: string[],
  releaseOnEntry: boolean,
): void {
  const onMessage = (message: WorkerMessage) => {
    if (message.type !== 'entered') return;
    entries.push(role);
    if (!releaseOnEntry) return;
    try {
      writeFileSync(join(directory, `${role}.release`), '');
    } catch (error) {
      // A queued message can arrive after the test cleaned up its directory.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  };
  const onExit = () => {
    if (child.exitCode !== null && child.exitCode !== 0) {
      entries.push(`${role}-exited-${child.exitCode}`);
    }
    child.off('message', onMessage);
  };
  child.on('message', onMessage);
  child.on('exit', onExit);
}

/** Publishes a lock owned by this test process the same way the implementation does. */
function publishLiveLock(lockPath: string, token: string): void {
  const pendingPath = `${lockPath}.${token}.pending`;
  mkdirSync(pendingPath, { mode: 0o700 });
  writeFileSync(
    join(pendingPath, `${token}.json`),
    JSON.stringify({ token, pid: process.pid, host: hostname(), createdAt: new Date().toISOString() }),
  );
  renameSync(pendingPath, lockPath);
}

/**
 * Hands the visible lock directory to a live owner in place. Removing and republishing
 * it would leave an unowned gap in which a polling contender may legitimately acquire
 * the lock, which is not the change of hands this test is about.
 */
function handLiveLockInPlace(lockPath: string, token: string): void {
  writeFileSync(
    join(lockPath, `${token}.json`),
    JSON.stringify({ token, pid: process.pid, host: hostname(), createdAt: new Date().toISOString() }),
  );
}

function removeLiveLock(lockPath: string, token: string): void {
  unlinkSync(join(lockPath, `${token}.json`));
  try {
    rmdirSync(lockPath);
  } catch (error) {
    // Like releaseLock(): a poller may publish into the emptied directory first.
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTEMPTY' && code !== 'EEXIST') throw error;
  }
}

/** Stops workers and waits for their exit so no process outlives the test directory. */
async function killChildren(children: ChildProcess[]): Promise<void> {
  const exits = children.map(
    (child) =>
      new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) return resolve();
        child.once('exit', () => resolve());
        child.kill('SIGKILL');
      }),
  );
  await Promise.race([Promise.all(exits), sleep(5_000)]);
}

const STALE_TOKEN = '0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0';

function writeStaleLock(lockPath: string, record: 'legacy owner.json' | 'token record'): void {
  mkdirSync(lockPath, { recursive: true });
  const owner = {
    pid: 2_147_483_600,
    host: 'stale-host',
    createdAt: '2020-01-01T00:00:00.000Z',
  };
  if (record === 'token record') {
    writeFileSync(
      join(lockPath, `${STALE_TOKEN}.json`),
      JSON.stringify({ token: STALE_TOKEN, ...owner }),
    );
  } else {
    writeFileSync(join(lockPath, 'owner.json'), JSON.stringify(owner));
  }
}

it.each(['legacy owner.json', 'token record'] as const)(
  'does not move a live lock when a stale recovery arrives late (%s)',
  async (record) => {
    const directory = mkdtempSync(join(tmpdir(), 'tb64-lock-recovery-'));
    const filePath = join(directory, 'collaboration.json');
    const lockPath = join(directory, 'collaboration.json.lock');
    const children: ChildProcess[] = [];
    try {
      writeStaleLock(lockPath, record);
      const entries: string[] = [];

      const late = startWorker({
        type: 'start',
        role: 'late',
        pause: 'before',
        filePath,
        lockPath,
        resumePath: join(directory, 'late.resume'),
        afterResumePath: join(directory, 'late.after-removal.resume'),
        releasePath: join(directory, 'late.release'),
      });
      children.push(late);
      trackEntries(late, 'late', directory, entries, true);
      await nextMessage(late, 'paused');

      const first = startWorker({
        type: 'start',
        role: 'first',
        filePath,
        lockPath,
        releasePath: join(directory, 'first.release'),
      });
      children.push(first);
      trackEntries(first, 'first', directory, entries, false);
      await nextMessage(first, 'entered');

      const third = startWorker({
        type: 'start',
        role: 'third',
        filePath,
        lockPath,
        releasePath: join(directory, 'third.release'),
      });
      children.push(third);
      trackEntries(third, 'third', directory, entries, true);
      await nextMessage(third, 'ready');
      const lateFinished = nextMessage(late, 'finished');
      const thirdFinished = nextMessage(third, 'finished');
      void lateFinished.catch(() => undefined);
      void thirdFinished.catch(() => undefined);
      await sleep(150);
      expect(entries).toEqual(['first']);

      writeFileSync(join(directory, 'late.resume'), '');
      await nextMessage(late, 'resumed-after-removal');
      await sleep(500);
      expect(entries).toEqual(['first']);

      writeFileSync(join(directory, 'late.after-removal.resume'), '');
      await sleep(150);
      expect(entries).toEqual(['first']);

      writeFileSync(join(directory, 'first.release'), '');
      await Promise.all([lateFinished, thirdFinished]);
      expect(entries).toHaveLength(3);
      expect(new Set(entries)).toEqual(new Set(['first', 'late', 'third']));
    } finally {
      await killChildren(children);
      rmSync(directory, { recursive: true, force: true });
    }
  },
  30_000,
);

it('leaves a non-empty directory without a readable owner in place', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'tb64-lock-unowned-'));
  const filePath = join(directory, 'collaboration.json');
  const lockPath = join(directory, 'collaboration.json.lock');
  const liveToken = '11111111-2222-3333-4444-555555555555';
  const children: ChildProcess[] = [];
  try {
    // Older than the recovery window, but nothing proves it is not another owner's lock.
    mkdirSync(lockPath);
    writeFileSync(join(lockPath, 'notes.txt'), 'unrelated');
    const past = new Date(Date.now() - 60_000);
    utimesSync(lockPath, past, past);

    const entries: string[] = [];
    const contender = startWorker({
      type: 'start',
      role: 'contender',
      filePath,
      lockPath,
      releasePath: join(directory, 'contender.release'),
    });
    children.push(contender);
    trackEntries(contender, 'contender', directory, entries, true);
    await nextMessage(contender, 'ready');
    await sleep(300);
    expect(existsSync(join(lockPath, 'notes.txt'))).toBe(true);
    expect(entries).toEqual([]);

    // The path changes hands to a live lock while the contender keeps polling.
    handLiveLockInPlace(lockPath, liveToken);
    unlinkSync(join(lockPath, 'notes.txt'));
    await sleep(300);
    expect(existsSync(join(lockPath, `${liveToken}.json`))).toBe(true);
    expect(entries).toEqual([]);

    removeLiveLock(lockPath, liveToken);
    await nextMessage(contender, 'finished');
    expect(entries).toEqual(['contender']);
  } finally {
    await killChildren(children);
    rmSync(directory, { recursive: true, force: true });
  }
}, 30_000);

it('leaves a lock published by another owner in place when the holder releases', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'tb64-lock-release-'));
  const filePath = join(directory, 'collaboration.json');
  const lockPath = join(directory, 'collaboration.json.lock');
  const secondToken = '66666666-7777-8888-9999-000000000000';
  const children: ChildProcess[] = [];
  try {
    const entries: string[] = [];
    const first = startWorker({
      type: 'start',
      role: 'holder',
      pause: 'after',
      filePath,
      lockPath,
      releasePath: join(directory, 'first.release'),
      afterResumePath: join(directory, 'first.after-removal.resume'),
    });
    children.push(first);
    trackEntries(first, 'first', directory, entries, false);
    await nextMessage(first, 'entered');

    // Simulate the visible path changing hands while first still believes it holds the lock.
    renameSync(lockPath, `${lockPath}.orphaned`);
    publishLiveLock(lockPath, secondToken);

    const third = startWorker({
      type: 'start',
      role: 'third',
      filePath,
      lockPath,
      releasePath: join(directory, 'third.release'),
    });
    children.push(third);
    trackEntries(third, 'third', directory, entries, true);
    await nextMessage(third, 'ready');

    const firstFinished = nextMessage(first, 'finished');
    void firstFinished.catch(() => undefined);
    writeFileSync(join(directory, 'first.release'), '');
    await nextMessage(first, 'resumed-after-removal');
    await sleep(300);
    expect(existsSync(join(lockPath, `${secondToken}.json`))).toBe(true);
    expect(entries).toEqual(['first']);

    writeFileSync(join(directory, 'first.after-removal.resume'), '');
    await firstFinished;
    removeLiveLock(lockPath, secondToken);
    await nextMessage(third, 'finished');
    expect(entries).toEqual(['first', 'third']);
  } finally {
    await killChildren(children);
    rmSync(directory, { recursive: true, force: true });
  }
}, 30_000);
