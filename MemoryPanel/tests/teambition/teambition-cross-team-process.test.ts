import { fork, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const WORKER = fileURLToPath(new URL('./claim-worker.ts', import.meta.url));
const workers: ChildProcess[] = [];
const directories: string[] = [];

interface ReadyMessage {
  type: 'ready';
  taskId: string;
}

interface WorkerResponse {
  type: string;
  status?: number;
  body?: { data?: Record<string, unknown>; message?: string };
  message?: string;
  taskId?: string;
}

function nextMessage<T extends WorkerResponse>(
  child: ChildProcess,
  type: T['type'],
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(
      () => finish(new Error(`timed out waiting for worker ${type}`)),
      20_000,
    );
    const onMessage = (message: WorkerResponse) => {
      if (message.type === 'error') finish(new Error(message.message ?? 'worker failed'));
      else if (message.type === type) finish(undefined, message as T);
    };
    const onExit = (code: number | null) =>
      finish(new Error(`worker exited before ${type}: ${code ?? 'unknown'}`));
    function finish(error?: Error, value?: T) {
      clearTimeout(timeout);
      child.off('message', onMessage);
      child.off('exit', onExit);
      if (error) reject(error);
      else resolve(value!);
    }
    child.on('message', onMessage);
    child.on('exit', onExit);
  });
}

async function startWorker(input: {
  teamId: string;
  agentId: string;
  user: 'a' | 'b';
  sharedStoreDirectory: string;
}): Promise<{ child: ChildProcess; ready: ReadyMessage }> {
  const child = fork(WORKER, [], {
    execArgv: ['--import', 'tsx'],
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  workers.push(child);
  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  child.on('error', (error) => {
    stderr += error.message;
  });
  const ready = nextMessage<ReadyMessage>(child, 'ready');
  child.send({ type: 'start', ...input });
  try {
    return { child, ready: await ready };
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : String(error)}\n${stderr}`);
  }
}

async function stopWorkers(): Promise<void> {
  await Promise.all(
    workers.splice(0).map(
      (child) =>
        new Promise<void>((resolve) => {
          if (child.exitCode !== null) return resolve();
          const timeout = setTimeout(() => {
            child.kill('SIGKILL');
            resolve();
          }, 2_000);
          child.once('exit', () => {
            clearTimeout(timeout);
            resolve();
          });
          child.send({ type: 'stop' });
        }),
    ),
  );
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
}

afterEach(stopWorkers);

describe('cross-process Teambition claims', () => {
  it('allows only one of two Panel processes to claim the same TB task', async () => {
    const sharedStoreDirectory = mkdtempSync(join(tmpdir(), 'tb64-cross-process-'));
    directories.push(sharedStoreDirectory);
    const first = await startWorker({
      teamId: 'team-a',
      agentId: 'agent-a',
      user: 'a',
      sharedStoreDirectory,
    });
    const second = await startWorker({
      teamId: 'team-b',
      agentId: 'agent-b',
      user: 'b',
      sharedStoreDirectory,
    });
    expect(first.ready.taskId).not.toBe(second.ready.taskId);

    const firstClaim = nextMessage<WorkerResponse & { type: 'claim-result' }>(
      first.child,
      'claim-result',
    );
    const secondClaim = nextMessage<WorkerResponse & { type: 'claim-result' }>(
      second.child,
      'claim-result',
    );
    first.child.send({ type: 'claim', requestId: 'claim-process-first' });
    second.child.send({ type: 'claim', requestId: 'claim-process-second' });
    const [firstResult, secondResult] = await Promise.all([firstClaim, secondClaim]);
    expect([firstResult.status, secondResult.status].sort()).toEqual([200, 409]);
    const winner = firstResult.status === 200 ? firstResult : secondResult;
    const loser = firstResult.status === 200 ? secondResult : firstResult;
    expect(loser.body!.message).toBe('TB_ALREADY_CLAIMED');
    expect((loser.body!.data as { agent_id?: string }).agent_id).toBe(
      winner.body!.data!.claim!.agent_id,
    );

    const firstGet = nextMessage<WorkerResponse & { type: 'get-result' }>(
      first.child,
      'get-result',
    );
    const secondGet = nextMessage<WorkerResponse & { type: 'get-result' }>(
      second.child,
      'get-result',
    );
    first.child.send({ type: 'get' });
    second.child.send({ type: 'get' });
    for (const result of await Promise.all([firstGet, secondGet])) {
      expect(result.status).toBe(200);
      expect((result.body!.data!.claim as { agent_id: string }).agent_id).toBe(
        winner.body!.data!.claim!.agent_id,
      );
    }
  }, 30_000);
});
