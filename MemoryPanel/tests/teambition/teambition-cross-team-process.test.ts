import { fork, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { INSTANCE, ORG, PROJECT } from './harness.js';
import { teambitionClaimScopeKey } from '../../src/panel/teambition/collaboration-store.js';

const WORKER = fileURLToPath(new URL('./claim-worker.ts', import.meta.url));
const workers: ChildProcess[] = [];
const directories: string[] = [];

async function waitForPendingTeamSourceLock(storeDirectory: string): Promise<void> {
  const lockDirectory = join(storeDirectory, 'collaboration.json.source-locks');
  const startedAt = Date.now();
  while (Date.now() - startedAt < 5_000) {
    const pending = readdirSync(lockDirectory).some((name) => name.endsWith('.pending'));
    if (pending) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error('release did not queue on the shared team source lock');
}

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
  const message = new Promise<T>((resolve, reject) => {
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
  // A failed assertion can abandon a wait before afterEach kills the worker.
  // Keep that cleanup rejection from becoming a separate unhandled Vitest error.
  message.catch(() => undefined);
  return message;
}

async function startWorker(input: {
  teamId: string;
  agentId: string;
  user: 'a' | 'b';
  sharedStoreDirectory: string;
  prepare?: boolean;
  sharedExternalIds?: string[];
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

  it('rechecks a task that becomes done after the initial claim readiness read', async () => {
    const sharedStoreDirectory = mkdtempSync(join(tmpdir(), 'tb64-claim-stale-done-'));
    directories.push(sharedStoreDirectory);
    const claimant = await startWorker({
      teamId: 'team-a',
      agentId: 'agent-a',
      user: 'a',
      sharedStoreDirectory,
    });

    const paused = nextMessage(claimant.child, 'paused');
    const claimResult = nextMessage<WorkerResponse & { type: 'claim-result' }>(
      claimant.child,
      'claim-result',
    );
    claimant.child.send({
      type: 'claim',
      requestId: 'claim-after-remote-done',
      mutateAfterInitialRead: 'task_done',
    });
    await paused;
    claimant.child.send({ type: 'resume' });
    const result = await claimResult;
    expect(result.status).toBe(409);
    expect(result.body!.message).toBe('TB_NOT_READY');
    expect((result.body!.data as { reasons?: string[] }).reasons).toContain('task_done');

    const current = nextMessage<WorkerResponse & { type: 'get-result' }>(
      claimant.child,
      'get-result',
    );
    claimant.child.send({ type: 'get' });
    const getResult = await current;
    expect(getResult.status).toBe(200);
    expect((getResult.body!.data as { claim?: unknown }).claim).toBeNull();
  }, 30_000);

  it('rechecks a dependency added after the initial claim readiness read', async () => {
    const sharedStoreDirectory = mkdtempSync(join(tmpdir(), 'tb64-claim-stale-dependency-'));
    directories.push(sharedStoreDirectory);
    const claimant = await startWorker({
      teamId: 'team-a',
      agentId: 'agent-a',
      user: 'a',
      sharedStoreDirectory,
    });

    const paused = nextMessage(claimant.child, 'paused');
    const claimResult = nextMessage<WorkerResponse & { type: 'claim-result' }>(
      claimant.child,
      'claim-result',
    );
    claimant.child.send({
      type: 'claim',
      requestId: 'claim-after-remote-dependency',
      mutateAfterInitialRead: 'dependency_open',
    });
    await paused;
    claimant.child.send({ type: 'resume' });
    const result = await claimResult;
    expect(result.status).toBe(409);
    expect(result.body!.message).toBe('TB_NOT_READY');
    expect((result.body!.data as { reasons?: string[] }).reasons).toContain('blocker_open');

    const current = nextMessage<WorkerResponse & { type: 'get-result' }>(
      claimant.child,
      'get-result',
    );
    claimant.child.send({ type: 'get' });
    const getResult = await current;
    expect(getResult.status).toBe(200);
    expect((getResult.body!.data as { claim?: unknown }).claim).toBeNull();
  }, 30_000);

  it('lets only completion operate the original claim when release races from another process', async () => {
    const sharedStoreDirectory = mkdtempSync(join(tmpdir(), 'tb64-complete-release-'));
    directories.push(sharedStoreDirectory);
    const claimant = await startWorker({
      teamId: 'team-a',
      agentId: 'agent-a',
      user: 'a',
      sharedStoreDirectory,
    });
    const releaser = await startWorker({
      teamId: 'team-a',
      agentId: 'agent-b',
      user: 'b',
      sharedStoreDirectory,
      prepare: false,
    });

    const bound = nextMessage<WorkerResponse & { type: 'bind-result' }>(
      releaser.child,
      'bind-result',
    );
    releaser.child.send({ type: 'bind', externalId: 'task-cross-team-process' });
    expect((await bound).status).toBe(200);

    const claimed = nextMessage<WorkerResponse & { type: 'claim-result' }>(
      claimant.child,
      'claim-result',
    );
    claimant.child.send({ type: 'claim', requestId: 'claim-before-complete-release-race' });
    expect((await claimed).status).toBe(200);

    const paused = nextMessage(claimant.child, 'paused');
    const completed = nextMessage<WorkerResponse & { type: 'complete-result' }>(
      claimant.child,
      'complete-result',
    );
    claimant.child.send({
      type: 'complete',
      requestId: 'complete-before-release-race',
      expectedRevision: 1,
      pauseBeforeWrite: true,
    });
    await paused;

    const released = nextMessage<WorkerResponse & { type: 'release-result' }>(
      releaser.child,
      'release-result',
    );
    releaser.child.send({
      type: 'release',
      requestId: 'release-during-complete-race',
      expectedRevision: 1,
      reason: 'testing completion and release ownership',
    });
    await new Promise((resolve) => setTimeout(resolve, 50));

    claimant.child.send({ type: 'resume' });
    const completeResult = await completed;
    const releaseResult = await released;
    expect(completeResult.status).toBe(200);
    expect(completeResult.body!.data!.acceptance!.writeback.state).toBe('applied');
    expect(completeResult.body!.data!.work_item).toMatchObject({ stage: 'done' });
    expect(releaseResult.status).toBe(409);
    expect(releaseResult.body!.message).toBe('TB_NOT_CLAIMED');

    const observed = nextMessage<WorkerResponse & { type: 'get-result' }>(
      claimant.child,
      'get-result',
    );
    claimant.child.send({ type: 'get' });
    const view = (await observed).body!.data!;
    expect(view.work_item).toMatchObject({ stage: 'done' });
    expect(view.acceptance).not.toBeNull();
    expect(view.external).toMatchObject({ is_done: true });
  }, 30_000);

  it('keeps recovery of a pending completion serialized with release from another process', async () => {
    const sharedStoreDirectory = mkdtempSync(join(tmpdir(), 'tb64-recovery-release-'));
    directories.push(sharedStoreDirectory);
    const claimant = await startWorker({
      teamId: 'team-a',
      agentId: 'agent-a',
      user: 'a',
      sharedStoreDirectory,
    });
    const releaser = await startWorker({
      teamId: 'team-a',
      agentId: 'agent-b',
      user: 'b',
      sharedStoreDirectory,
      prepare: false,
    });

    const bound = nextMessage<WorkerResponse & { type: 'bind-result' }>(
      releaser.child,
      'bind-result',
    );
    releaser.child.send({ type: 'bind', externalId: 'task-cross-team-process' });
    expect((await bound).status).toBe(200);

    const claimed = nextMessage<WorkerResponse & { type: 'claim-result' }>(
      claimant.child,
      'claim-result',
    );
    claimant.child.send({ type: 'claim', requestId: 'claim-before-recovery-release-race' });
    expect((await claimed).status).toBe(200);

    const completed = nextMessage<WorkerResponse & { type: 'complete-result' }>(
      claimant.child,
      'complete-result',
    );
    claimant.child.send({
      type: 'complete',
      requestId: 'complete-before-recovery-release-race',
      expectedRevision: 1,
    });
    const originalCompletion = await completed;
    expect(originalCompletion.status).toBe(200);

    const storePath = join(sharedStoreDirectory, 'collaboration.json');
    const stored = JSON.parse(readFileSync(storePath, 'utf8')) as {
      acceptances: Array<{ taskId: string; requestId: string }>;
      claims: Array<{
        taskId: string;
        agentId: string;
        state: string;
        assigneeAgentId?: string;
        acceptance?: Array<{ text: string; done: boolean }>;
        revision?: number;
      }>;
      workItems: Array<{
        taskId: string;
        stage: string;
        assigneeAgentId: string | null;
        acceptance: Array<{ text: string; done: boolean }>;
        revision: number;
      }>;
      operations: Array<{
        requestId: string;
        state: string;
        reconciliation?: unknown;
        resultRef?: unknown;
      }>;
    };
    const requestId = 'complete-before-recovery-release-race';
    const receipt = stored.operations.find((item) => item.requestId === requestId)!;
    receipt.state = 'pending';
    delete receipt.reconciliation;
    delete receipt.resultRef;
    stored.acceptances = stored.acceptances.filter(
      (item) => item.requestId !== requestId,
    );
    const claim = stored.claims.find((item) => item.agentId === 'agent-a')!;
    claim.state = 'claimed';
    const workItem = stored.workItems.find((item) => item.taskId === claim.taskId)!;
    workItem.stage = 'todo';
    workItem.acceptance = workItem.acceptance.map((item) => ({ ...item, done: false }));
    workItem.revision = 1;
    writeFileSync(storePath, JSON.stringify(stored));

    const restarted = nextMessage(claimant.child, 'restarted');
    claimant.child.send({ type: 'restart' });
    await restarted;

    const paused = nextMessage(claimant.child, 'paused');
    const retry = nextMessage<WorkerResponse & { type: 'complete-result' }>(
      claimant.child,
      'complete-result',
    );
    claimant.child.send({
      type: 'complete',
      requestId,
      expectedRevision: 1,
      pauseBeforeReconcile: true,
    });
    await paused;

    const released = nextMessage<WorkerResponse & { type: 'release-result' }>(
      releaser.child,
      'release-result',
    );
    releaser.child.send({
      type: 'release',
      requestId: 'release-during-recovery-race',
      expectedRevision: 1,
      reason: 'testing recovery and release ordering',
    });
    await waitForPendingTeamSourceLock(sharedStoreDirectory);

    claimant.child.send({ type: 'resume' });
    const retryResult = await retry;
    const releaseResult = await released;
    expect(retryResult.status).toBe(200);
    expect(retryResult.body!.data!.acceptance!.writeback.state).toBe('applied');
    expect(retryResult.body!.data!.work_item).toMatchObject({ stage: 'done' });
    expect(releaseResult.status).toBe(409);
    expect(releaseResult.body!.message).toBe('TB_NOT_CLAIMED');

    const lateRelease = nextMessage<WorkerResponse & { type: 'release-result' }>(
      releaser.child,
      'release-result',
    );
    releaser.child.send({
      type: 'release',
      requestId: 'release-after-recovery',
      expectedRevision: 1,
      reason: 'testing a release that starts after completion',
    });
    const lateReleaseResult = await lateRelease;
    expect(lateReleaseResult.status).toBe(409);
    expect(lateReleaseResult.body!.message).toBe('TB_REVISION_CONFLICT');

    const observed = nextMessage<WorkerResponse & { type: 'get-result' }>(
      claimant.child,
      'get-result',
    );
    claimant.child.send({ type: 'get' });
    const view = (await observed).body!.data!;
    expect(view.work_item).toMatchObject({ stage: 'done' });
    expect(view.acceptance).not.toBeNull();
  }, 30_000);

  it('keeps a claim when another process commits an ordinary write from its old snapshot', async () => {
    const sharedStoreDirectory = mkdtempSync(join(tmpdir(), 'tb64-cross-process-write-'));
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

    const paused = nextMessage(second.child, 'paused');
    const commentResult = nextMessage<WorkerResponse & { type: 'comment-result' }>(
      second.child,
      'comment-result',
    );
    second.child.send({
      type: 'comment',
      requestId: 'comment-from-old-snapshot',
      pauseBeforeWrite: true,
    });
    await paused;

    const firstClaim = nextMessage<WorkerResponse & { type: 'claim-result' }>(
      first.child,
      'claim-result',
    );
    first.child.send({ type: 'claim', requestId: 'claim-before-comment-commit' });
    expect((await firstClaim).status).toBe(200);

    second.child.send({ type: 'resume' });
    const commented = await commentResult;
    expect(commented.status).toBe(200);

    const observed = nextMessage<WorkerResponse & { type: 'get-result' }>(
      second.child,
      'get-result',
    );
    second.child.send({ type: 'get' });
    const getResult = await observed;
    expect(getResult.body!.data!.claim).toMatchObject({ agent_id: 'agent-a' });

    const secondClaim = nextMessage<WorkerResponse & { type: 'claim-result' }>(
      second.child,
      'claim-result',
    );
    second.child.send({ type: 'claim', requestId: 'claim-after-comment-commit' });
    const claimResult = await secondClaim;
    expect(claimResult.status).toBe(409);
    expect(claimResult.body!.message).toBe('TB_ALREADY_CLAIMED');
  }, 30_000);

  it('serializes same-team updates with claims and preserves the claimant across revision-safe updates', async () => {
    const sharedStoreDirectory = mkdtempSync(join(tmpdir(), 'tb64-same-team-update-'));
    directories.push(sharedStoreDirectory);
    const claimant = await startWorker({
      teamId: 'team-a',
      agentId: 'agent-a',
      user: 'a',
      sharedStoreDirectory,
    });
    const updater = await startWorker({
      teamId: 'team-a',
      agentId: 'agent-b',
      user: 'b',
      sharedStoreDirectory,
      prepare: false,
    });
    const bound = nextMessage<WorkerResponse & { type: 'bind-result' }>(
      updater.child,
      'bind-result',
    );
    updater.child.send({ type: 'bind', externalId: 'task-cross-team-process' });
    expect((await bound).status).toBe(200);

    const paused = nextMessage(updater.child, 'paused');
    const commented = nextMessage<WorkerResponse & { type: 'comment-result' }>(
      updater.child,
      'comment-result',
    );
    updater.child.send({
      type: 'comment',
      requestId: 'same-team-comment-before-claim',
      pauseBeforeWrite: true,
    });
    await paused;

    const blockedClaim = nextMessage<WorkerResponse & { type: 'claim-result' }>(
      claimant.child,
      'claim-result',
    );
    claimant.child.send({ type: 'claim', requestId: 'claim-during-same-team-comment' });
    const blockedClaimResult = await blockedClaim;
    expect(blockedClaimResult.status).toBe(503);
    expect(blockedClaimResult.body!.message).toBe('TB_SOURCE_LOCK_BUSY');

    updater.child.send({ type: 'resume' });
    const commentBeforeClaim = await commented;
    expect(commentBeforeClaim.status).toBe(200);

    const claimed = nextMessage<WorkerResponse & { type: 'claim-result' }>(
      claimant.child,
      'claim-result',
    );
    claimant.child.send({
      type: 'claim',
      requestId: 'claim-after-same-team-comment',
    });
    const claimedResult = await claimed;
    expect(claimedResult.status).toBe(200);
    expect(claimedResult.body!.data!.work_item).toMatchObject({
      stage: 'todo',
      assignee_agent_id: 'agent-a',
      revision: 1,
    });

    const staleUpdate = nextMessage<WorkerResponse & { type: 'update-result' }>(
      updater.child,
      'update-result',
    );
    updater.child.send({
      type: 'update',
      requestId: 'same-team-update-from-old-revision',
      stage: 'in_progress',
      expectedRevision: 0,
    });
    const staleUpdateResult = await staleUpdate;
    expect(staleUpdateResult.status).toBe(409);
    expect(staleUpdateResult.body!.message).toBe('TB_REVISION_CONFLICT');

    const unchanged = nextMessage<WorkerResponse & { type: 'get-result' }>(
      updater.child,
      'get-result',
    );
    updater.child.send({ type: 'get' });
    const unchangedResult = await unchanged;
    expect(unchangedResult.body!.data!.work_item).toMatchObject({
      stage: 'todo',
      assignee_agent_id: 'agent-a',
      revision: 1,
    });
    expect(unchangedResult.body!.data!.claim).toMatchObject({ agent_id: 'agent-a' });

    const currentUpdate = nextMessage<WorkerResponse & { type: 'update-result' }>(
      updater.child,
      'update-result',
    );
    updater.child.send({
      type: 'update',
      requestId: 'same-team-update-from-current-revision',
      stage: 'in_progress',
      expectedRevision: 1,
    });
    const currentUpdateResult = await currentUpdate;
    expect(currentUpdateResult.status).toBe(200);
    expect(currentUpdateResult.body!.data!.work_item).toMatchObject({
      stage: 'in_progress',
      assignee_agent_id: 'agent-a',
      revision: 2,
    });
  }, 30_000);

  it('preserves two task bindings committed from stale snapshots in different Panel processes', async () => {
    const sharedStoreDirectory = mkdtempSync(join(tmpdir(), 'tb64-binding-process-'));
    directories.push(sharedStoreDirectory);
    const options = {
      sharedStoreDirectory,
      prepare: false,
      sharedExternalIds: ['binding-first', 'binding-second'],
    } as const;
    const first = await startWorker({
      ...options,
      teamId: 'team-a',
      agentId: 'agent-a',
      user: 'a',
    });
    const second = await startWorker({
      ...options,
      teamId: 'team-b',
      agentId: 'agent-b',
      user: 'b',
    });

    const firstPaused = nextMessage(first.child, 'paused');
    const secondPaused = nextMessage(second.child, 'paused');
    const firstBound = nextMessage<WorkerResponse & { type: 'bind-result' }>(
      first.child,
      'bind-result',
    );
    const secondBound = nextMessage<WorkerResponse & { type: 'bind-result' }>(
      second.child,
      'bind-result',
    );
    first.child.send({ type: 'bind', externalId: 'binding-first', pauseBeforeBind: true });
    second.child.send({ type: 'bind', externalId: 'binding-second', pauseBeforeBind: true });
    await Promise.all([firstPaused, secondPaused]);

    first.child.send({ type: 'resume' });
    expect((await firstBound).status).toBe(200);
    second.child.send({ type: 'resume' });
    expect((await secondBound).status).toBe(200);

    const firstRestarted = nextMessage(first.child, 'restarted');
    const secondRestarted = nextMessage(second.child, 'restarted');
    first.child.send({ type: 'restart' });
    second.child.send({ type: 'restart' });
    await Promise.all([firstRestarted, secondRestarted]);

    for (const worker of [first, second]) {
      const contextResult = nextMessage<WorkerResponse & { type: 'context-result' }>(
        worker.child,
        'context-result',
      );
      worker.child.send({ type: 'context' });
      const result = await contextResult;
      expect(result.status).toBe(200);
      expect(result.body!.data!.external).toMatchObject({
        project_id: PROJECT,
        external_id: worker === first ? 'binding-first' : 'binding-second',
      });
    }
  }, 30_000);

  it('recovers a dead process lock without allowing two claimants to enter', async () => {
    for (let round = 0; round < 12; round += 1) {
      const sharedStoreDirectory = mkdtempSync(join(tmpdir(), 'tb64-stale-lock-'));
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
      const scopeKey = teambitionClaimScopeKey({
        instanceId: INSTANCE,
        organizationId: ORG,
        projectId: PROJECT,
        externalId: 'task-cross-team-process',
      });
      const lockPath = join(
        sharedStoreDirectory,
        'collaboration.json.claim-locks',
        `${scopeKey}.lock`,
      );
      mkdirSync(lockPath, { recursive: true });
      writeFileSync(join(lockPath, 'owner.json'), JSON.stringify({
        pid: 2_147_483_600,
        host: hostname(),
        createdAt: new Date(Date.now() - 60_000).toISOString(),
      }));

      const firstClaim = nextMessage<WorkerResponse & { type: 'claim-result' }>(
        first.child,
        'claim-result',
      );
      const secondClaim = nextMessage<WorkerResponse & { type: 'claim-result' }>(
        second.child,
        'claim-result',
      );
      first.child.send({ type: 'claim', requestId: `stale-first-${round}` });
      second.child.send({ type: 'claim', requestId: `stale-second-${round}` });
      const results = await Promise.all([firstClaim, secondClaim]);
      expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
      expect(results.find((result) => result.status === 409)!.body!.message).toBe('TB_ALREADY_CLAIMED');
      await stopWorkers();
    }
  }, 30_000);
});
