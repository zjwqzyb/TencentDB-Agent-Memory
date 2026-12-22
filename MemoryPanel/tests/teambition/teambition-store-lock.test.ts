import { fork, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const WORKER = fileURLToPath(new URL('./store-lock-worker.ts', import.meta.url));
const workerStderr = new Map<ChildProcess, string>();

interface WorkerMessage {
  type: 'ready' | 'paused' | 'paused-after-move' | 'entered' | 'finished' | 'error';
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
      const track = (child: ChildProcess, role: string, releaseOnEntry: boolean) => {
        child.on('message', (message: WorkerMessage) => {
          if (message.type !== 'entered') return;
          entries.push(role);
          if (releaseOnEntry) writeFileSync(join(directory, `${role}.release`), '');
        });
        child.on('exit', () => {
          if (child.exitCode !== 0) entries.push(`${role}-exited-${child.exitCode}`);
        });
      };

      const late = startWorker({
        type: 'start',
        role: 'late',
        filePath,
        lockPath,
        resumePath: join(directory, 'late.resume'),
        afterResumePath: join(directory, 'late.after-move.resume'),
        releasePath: join(directory, 'late.release'),
      });
      children.push(late);
      track(late, 'late', true);
      await nextMessage(late, 'paused');

      const first = startWorker({
        type: 'start',
        role: 'first',
        filePath,
        lockPath,
        releasePath: join(directory, 'first.release'),
      });
      children.push(first);
      track(first, 'first', false);
      await nextMessage(first, 'entered');

      const third = startWorker({
        type: 'start',
        role: 'third',
        filePath,
        lockPath,
        releasePath: join(directory, 'third.release'),
      });
      children.push(third);
      track(third, 'third', true);
      await nextMessage(third, 'ready');
      const lateFinished = nextMessage(late, 'finished');
      const thirdFinished = nextMessage(third, 'finished');
      void lateFinished.catch(() => undefined);
      void thirdFinished.catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(entries).toEqual(['first']);

      writeFileSync(join(directory, 'late.resume'), '');
      await nextMessage(late, 'paused-after-move');
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(entries).toEqual(['first']);

      writeFileSync(join(directory, 'late.after-move.resume'), '');
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(entries).toEqual(['first']);

      writeFileSync(join(directory, 'first.release'), '');
      await Promise.all([lateFinished, thirdFinished]);
      expect(entries).toHaveLength(3);
      expect(new Set(entries)).toEqual(new Set(['first', 'late', 'third']));
    } finally {
      for (const child of children) {
        if (child.exitCode === null) child.kill('SIGKILL');
      }
      rmSync(directory, { recursive: true, force: true });
    }
  },
  30_000,
);
