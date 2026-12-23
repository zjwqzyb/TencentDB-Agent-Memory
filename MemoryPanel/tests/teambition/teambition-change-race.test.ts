import { fork, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { registerTeambitionChangePreviewRoutes } from '../../src/panel/http/routes/teambition-change-preview.js';
import type { PanelDeps } from '../../src/panel/panel-deps.js';
import {
  API_PREFIX,
  ORG,
  PROJECT,
  TEAM,
  createTeambitionHarness,
  taskFixture,
  type TeambitionHarness,
} from './harness.js';

const TARGET_PROJECT = 'project-race-target';
const OTHER_TEAM = 'team-race-other';
const WORKER = fileURLToPath(new URL('./change-race-worker.ts', import.meta.url));
const harnesses: TeambitionHarness[] = [];
const workers: ChildProcess[] = [];
const directories: string[] = [];

interface WorkerResponse {
  type: string;
  status?: number;
  body?: { data?: Record<string, unknown>; message?: string };
  taskId?: string;
  writeToolCount?: number;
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

async function startWriter(input: {
  configurationStorePath: string;
  sharedStoreDirectory: string;
  teamId?: string;
  deployment?: boolean;
  externalId?: string;
}): Promise<{ child: ChildProcess; taskId: string }> {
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
  const ready = nextMessage<WorkerResponse & { type: 'ready' }>(child, 'ready');
  child.send({ type: 'start', ...input });
  try {
    const message = await ready;
    if (!message.taskId) throw new Error('writer ready did not include a task id');
    return { child, taskId: message.taskId };
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : String(error)}\n${stderr}`);
  }
}

function createChangeHarness(sharedStoreDirectory: string, configurationStorePath: string) {
  const created = createTeambitionHarness({
    writeEnabled: true,
    scopes: [],
    configurationStorePath,
    sharedStoreDirectory,
    sharedTasks: [taskFixture({ id: 'task-race', projectId: PROJECT, tfsId: 'start' })],
  });
  created.projects.set(TARGET_PROJECT, {
    name: 'Race Target Project',
    isArchived: false,
    isSuspended: false,
  });
  const api = new Hono();
  const deps = {
    config: {
      auth: { sessionSecure: true },
      teambition: created.config,
    },
    instanceRegistry: created.instanceRegistry,
    auth: { resolveSession: () => null },
    teambition: created.service,
  } as unknown as PanelDeps;
  registerTeambitionChangePreviewRoutes(api, deps);
  created.app.route(API_PREFIX, api);
  harnesses.push(created);
  return created;
}

async function activatePageAssociation(created: TeambitionHarness): Promise<void> {
  const pending = await created.startCandidate('a', PROJECT, { organizationId: ORG });
  await created.callback(pending);
  const confirmed = await created.post('admin/candidates/confirm', 'a', {
    candidate_id: pending.candidateId,
    version: pending.version,
  });
  expect(confirmed.response.status).toBe(200);
  const activated = await created.post('admin/activation/activate', 'a', {
    candidate_id: pending.candidateId,
    version: pending.version,
    expected_revision: 0,
  });
  expect(activated.response.status).toBe(200);
  const connected = await created.callback(await created.start('a'));
  expect(connected.headers.get('location')).toBe('/#/?teambition=connected');
}

async function confirmationForCurrentProject(created: TeambitionHarness): Promise<string> {
  const preview = await created.post('admin/change/preview', 'a', { project_id: PROJECT });
  expect(preview.response.status).toBe(200);
  const confirmationId = preview.body.data!.confirmation!.id as string;
  const confirmed = await created.post('admin/change/confirm', 'a', {
    project_id: PROJECT,
    confirmation_id: confirmationId,
  });
  expect(confirmed.response.status).toBe(200);
  return confirmationId;
}

function pauseFinalTargetVerification(created: TeambitionHarness): {
  started: Promise<void>;
  resume: () => void;
} {
  let resumeTarget: (() => void) | undefined;
  let resolveStarted: (() => void) | undefined;
  const started = new Promise<void>((resolve) => {
    resolveStarted = resolve;
  });
  let projectQueryCount = 0;
  created.beforeTool.set('teambition.project.query', () => {
    projectQueryCount += 1;
    if (projectQueryCount === 1) {
      created.beforeTool.set('teambition.project.query', () => {
        resolveStarted?.();
        return new Promise<void>((resolve) => {
          resumeTarget = resolve;
        });
      });
      return;
    }
    resolveStarted?.();
    return new Promise<void>((resolve) => {
      resumeTarget = resolve;
    });
  });
  return {
    started,
    resume: () => resumeTarget?.(),
  };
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
  for (const created of harnesses.splice(0)) created.dispose();
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
}

afterEach(stopWorkers);

describe('Teambition source change races', () => {
  it('blocks a claim queued during final target verification without blocking another team', async () => {
    const sharedStoreDirectory = mkdtempSync(join(tmpdir(), 'tb64-change-claim-'));
    directories.push(sharedStoreDirectory);
    const configurationStorePath = join(sharedStoreDirectory, 'team-configuration.json');
    mkdirSync(sharedStoreDirectory, { recursive: true });
    const created = createChangeHarness(sharedStoreDirectory, configurationStorePath);
    await activatePageAssociation(created);
    const writer = await startWriter({
      configurationStorePath,
      sharedStoreDirectory,
    });
    const otherTeam = await startWriter({
      configurationStorePath,
      sharedStoreDirectory,
      teamId: OTHER_TEAM,
      deployment: true,
      externalId: 'task-race-other-team',
    });
    const confirmationId = await confirmationForCurrentProject(created);
    const pause = pauseFinalTargetVerification(created);

    const apply = created.post('admin/change/apply', 'a', {
      project_id: PROJECT,
      target_project_id: TARGET_PROJECT,
      confirmation_id: confirmationId,
      expected_revision: 1,
    });
    await pause.started;
    const claimResult = nextMessage<WorkerResponse & { type: 'writer-result' }>(
      writer.child,
      'writer-result',
    );
    writer.child.send({ type: 'claim', requestId: 'claim-queued-during-change' });
    await nextMessage(writer.child, 'writer-started');
    await new Promise((resolve) => setTimeout(resolve, 100));
    const otherTeamResult = nextMessage<WorkerResponse & { type: 'writer-result' }>(
      otherTeam.child,
      'writer-result',
    );
    otherTeam.child.send({ type: 'comment', requestId: 'other-team-comment' });
    const unaffectedOtherTeam = await otherTeamResult;
    expect(unaffectedOtherTeam.status).toBe(200);
    pause.resume();
    const [changed, blockedClaim] = await Promise.all([apply, claimResult]);
    expect(changed.response.status).toBe(200);
    expect(changed.body.data).toMatchObject({ default_project_id: TARGET_PROJECT });
    expect(blockedClaim.status).toBe(403);
    expect(blockedClaim.body?.message).toBe('TB_SCOPE_NOT_AUTHORIZED');

    const status = await created.post('admin/status', 'a', {});
    expect(status.body.data).toMatchObject({
      configured: true,
      default_project_id: TARGET_PROJECT,
    });
    const stored = JSON.parse(readFileSync(join(sharedStoreDirectory, 'collaboration.json'), 'utf8')) as {
      claims: Array<{ taskId: string; teamId: string }>;
      operations: Array<{ requestId: string; teamId: string }>;
    };
    expect(stored.claims.filter((claim) => claim.taskId === writer.taskId)).toEqual([]);
    expect(
      stored.operations.filter((operation) =>
        operation.requestId === 'claim-queued-during-change' && operation.teamId === TEAM
      ),
    ).toEqual([]);
  }, 30_000);

  it('blocks a queued write before it creates a pending receipt or reaches the old project', async () => {
    const sharedStoreDirectory = mkdtempSync(join(tmpdir(), 'tb64-change-write-'));
    directories.push(sharedStoreDirectory);
    const configurationStorePath = join(sharedStoreDirectory, 'team-configuration.json');
    mkdirSync(sharedStoreDirectory, { recursive: true });
    const created = createChangeHarness(sharedStoreDirectory, configurationStorePath);
    await activatePageAssociation(created);
    const writer = await startWriter({
      configurationStorePath,
      sharedStoreDirectory,
    });
    const confirmationId = await confirmationForCurrentProject(created);
    const pause = pauseFinalTargetVerification(created);

    const apply = created.post('admin/change/apply', 'a', {
      project_id: PROJECT,
      target_project_id: TARGET_PROJECT,
      confirmation_id: confirmationId,
      expected_revision: 1,
    });
    await pause.started;
    const writeResult = nextMessage<WorkerResponse & { type: 'writer-result' }>(
      writer.child,
      'writer-result',
    );
    writer.child.send({ type: 'comment', requestId: 'write-queued-during-change' });
    await nextMessage(writer.child, 'writer-started');
    await new Promise((resolve) => setTimeout(resolve, 100));
    pause.resume();
    const [changed, blockedWrite] = await Promise.all([apply, writeResult]);
    expect(changed.response.status).toBe(200);
    expect(changed.body.data).toMatchObject({ default_project_id: TARGET_PROJECT });
    expect(blockedWrite.status).toBe(403);
    expect(blockedWrite.body?.message).toBe('TB_SCOPE_NOT_AUTHORIZED');
    expect(blockedWrite.writeToolCount).toBe(0);

    const stored = JSON.parse(readFileSync(join(sharedStoreDirectory, 'collaboration.json'), 'utf8')) as {
      operations: Array<{ requestId: string; teamId: string }>;
    };
    expect(
      stored.operations.filter((operation) =>
        operation.requestId === 'write-queued-during-change' && operation.teamId === TEAM
      ),
    ).toEqual([]);
  }, 30_000);
});
