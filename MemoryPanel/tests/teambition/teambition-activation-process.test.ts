import { fork, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { PROJECT } from './harness.js';

const WORKER = fileURLToPath(new URL('./activation-native-write-worker.ts', import.meta.url));
const workers: ChildProcess[] = [];
const directories: string[] = [];

interface WorkerResponse {
  type: string;
  status?: number;
  body?: { data?: Record<string, unknown>; message?: string };
  message?: string;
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
  role: 'activation' | 'native';
  configurationStorePath: string;
}): Promise<ChildProcess> {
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
  const ready = nextMessage(child, 'ready');
  child.send({ type: 'start', ...input });
  try {
    await ready;
    return child;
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

describe('cross-process Teambition activation and native writes', () => {
  it('blocks a native write that starts while another process commits activation', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'tb64-activation-process-'));
    directories.push(directory);
    const configurationStorePath = join(directory, 'team-configuration.json');
    const activation = await startWorker({ role: 'activation', configurationStorePath });
    const native = await startWorker({ role: 'native', configurationStorePath });

    const normalWrite = nextMessage<
      WorkerResponse & { type: 'native-write-result' }
    >(native, 'native-write-result');
    native.send({ type: 'native-write', title: 'native before activation' });
    expect((await normalWrite).status).toBe(200);

    const paused = nextMessage(activation, 'activation-paused');
    const activationResult = nextMessage<
      WorkerResponse & { type: 'activation-result' }
    >(activation, 'activation-result');
    activation.send({ type: 'activate' });
    await paused;

    const nativeStarted = nextMessage(native, 'native-write-started');
    const blockedWrite = nextMessage<
      WorkerResponse & { type: 'native-write-result' }
    >(native, 'native-write-result');
    native.send({ type: 'native-write', title: 'native during activation' });
    await nativeStarted;
    await new Promise((resolve) => setTimeout(resolve, 100));
    activation.send({ type: 'resume' });

    const [activated, rejectedWrite] = await Promise.all([activationResult, blockedWrite]);
    expect(activated.status).toBe(200);
    expect(activated.body?.data).toMatchObject({ configuration_revision: 1 });
    expect(rejectedWrite.status).toBe(409);
    expect(rejectedWrite.body?.message).toContain('TB_NATIVE_WRITE_REJECTED');

    const activationStatus = nextMessage(activation, 'status-result');
    activation.send({ type: 'status' });
    const observed = await activationStatus;
    expect(observed.status).toBe(200);
    expect(observed.body?.data).toMatchObject({
      configured: true,
      default_project_id: PROJECT,
    });
  }, 30_000);
});
