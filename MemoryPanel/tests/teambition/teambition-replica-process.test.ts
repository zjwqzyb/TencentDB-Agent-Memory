import { fork, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { API_PREFIX, INSTANCE, PROJECT } from './harness.js';

const WORKER = fileURLToPath(new URL('./replica-worker.ts', import.meta.url));
const TARGET_PROJECT = 'project-replica-target';
const workers: ChildProcess[] = [];
const directories: string[] = [];

interface ReadyMessage {
  type: 'ready';
  baseUrl: string;
  candidateId: string;
  candidateVersion: number;
}

interface WorkerResponse {
  type: string;
  message?: string;
}

interface PanelResponse {
  status: number;
  body: {
    data?: Record<string, unknown>;
    message?: string;
    request_id?: string;
  };
}

interface Worker {
  child: ChildProcess;
  baseUrl: string;
  candidateId: string;
  candidateVersion: number;
  label: string;
}

function nextMessage<T extends WorkerResponse>(
  child: ChildProcess,
  type: T['type'],
): Promise<T> {
  const message = new Promise<T>((resolve, reject) => {
    const timeout = setTimeout(
      () => finish(new Error(`timed out waiting for worker ${type}`)),
      30_000,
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
  message.catch(() => undefined);
  return message;
}

async function startWorker(input: {
  label: string;
  teamId: string;
  configurationStorePath: string;
  sharedStoreDirectory: string;
  externalId: string;
}): Promise<Worker> {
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

  const ready = nextMessage<WorkerResponse & ReadyMessage>(child, 'ready');
  child.send({ type: 'start', ...input });
  try {
    const message = await ready;
    return {
      child,
      baseUrl: message.baseUrl,
      candidateId: message.candidateId,
      candidateVersion: message.candidateVersion,
      label: input.label,
    };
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

async function post(
  worker: Worker,
  path: string,
  body: Record<string, unknown>,
  requestId: string,
): Promise<PanelResponse> {
  const response = await fetch(`${worker.baseUrl}${API_PREFIX}/teambition/${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Tdai-Service-Id': INSTANCE,
      'X-Tdai-User-Key': 'key-a',
      'x-request-id': requestId,
    },
    body: JSON.stringify(body),
  });
  return {
    status: response.status,
    body: await response.json() as PanelResponse['body'],
  };
}

function assertDifferentReplicas(workers: Worker[]): void {
  expect(new Set(workers.map((worker) => worker.child.pid)).size).toBe(workers.length);
  expect(new Set(workers.map((worker) => new URL(worker.baseUrl).port)).size).toBe(workers.length);
}

function readJsonFile(path: string): string {
  expect(existsSync(path), `${path} should exist`).toBe(true);
  return readFileSync(path, 'utf8');
}

afterEach(stopWorkers);

describe('Teambition multi-replica Panel processes', () => {
  it('synchronizes configuration over HTTP and keeps cross-team claims exclusive', async () => {
    const sharedStoreDirectory = mkdtempSync(join(tmpdir(), 'tb64-replica-process-'));
    directories.push(sharedStoreDirectory);
    const configurationStorePath = join(sharedStoreDirectory, 'team-configuration.json');
    const externalId = 'task-replica-shared';

    const first = await startWorker({
      label: 'P1',
      teamId: 'team-replica-a',
      configurationStorePath,
      sharedStoreDirectory,
      externalId,
    });
    const second = await startWorker({
      label: 'P2',
      teamId: 'team-replica-a',
      configurationStorePath,
      sharedStoreDirectory,
      externalId,
    });
    const otherTeam = await startWorker({
      label: 'P3',
      teamId: 'team-replica-b',
      configurationStorePath,
      sharedStoreDirectory,
      externalId,
    });
    assertDifferentReplicas([first, second, otherTeam]);

    const activateFirst = await post(first, 'admin/activation/activate', {
      candidate_id: first.candidateId,
      version: first.candidateVersion,
      expected_revision: 0,
      team_id: 'team-replica-a',
    }, 'replica-activate-team-a-p1');
    expect(activateFirst.status).toBe(200);
    expect(activateFirst.body.request_id).toBe('replica-activate-team-a-p1');
    expect(activateFirst.body.data).toMatchObject({
      configuration_revision: 1,
      default_project_id: PROJECT,
    });
    const firstConnected = nextMessage(first.child, 'connected');
    first.child.send({ type: 'connect' });
    await firstConnected;

    const publishedMapping = await post(first, 'admin/status-mapping/publish', {
      expected_revision: 0,
      request_id: 'replica-status-mapping-publish',
      status_map: {
        start: 'todo',
        done: 'done',
        cancelled: 'cancelled',
      },
      team_id: 'team-replica-a',
    }, 'replica-status-mapping-publish');
    expect(publishedMapping.status, JSON.stringify(publishedMapping.body)).toBe(200);
    expect(publishedMapping.body.data).toMatchObject({ revision: 1 });

    const secondStatus = await post(second, 'admin/status', {
      team_id: 'team-replica-a',
    }, 'replica-status-team-a-p2');
    expect(secondStatus.status).toBe(200);
    expect(secondStatus.body.data).toMatchObject({
      configured: true,
      management_source: 'page',
      configuration_revision: 1,
      default_project_id: PROJECT,
    });
    const secondConnected = nextMessage(second.child, 'connected');
    second.child.send({ type: 'connect' });
    await secondConnected;

    const target = await post(second, 'admin/change/target', {
      target_project_id: TARGET_PROJECT,
      team_id: 'team-replica-a',
    }, 'replica-change-target-p2');
    expect(target.status).toBe(200);
    const preview = await post(second, 'admin/change/preview', {
      project_id: PROJECT,
      team_id: 'team-replica-a',
    }, 'replica-change-preview-p2');
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    const confirmationId = preview.body.data!.confirmation!.id as string;
    const confirmedChange = await post(second, 'admin/change/confirm', {
      project_id: PROJECT,
      confirmation_id: confirmationId,
      team_id: 'team-replica-a',
    }, 'replica-change-confirm-p2');
    expect(confirmedChange.status).toBe(200);

    const staleChange = await post(second, 'admin/change/apply', {
      project_id: PROJECT,
      target_project_id: TARGET_PROJECT,
      confirmation_id: confirmationId,
      expected_revision: 0,
      team_id: 'team-replica-a',
    }, 'replica-change-stale-p2');
    expect(staleChange.status).toBe(409);
    expect(staleChange.body.message).toBe('TB_CONFIGURATION_CHANGED');
    expect(staleChange.body.request_id).toBe('replica-change-stale-p2');
    expect((staleChange.body.data as { current_revision?: number }).current_revision).toBe(1);

    const unchangedStatus = await post(second, 'admin/status', {
      team_id: 'team-replica-a',
    }, 'replica-status-after-stale-p2');
    expect(unchangedStatus.body.data).toMatchObject({
      configuration_revision: 1,
      default_project_id: PROJECT,
    });

    const activateOtherTeam = await post(otherTeam, 'admin/activation/activate', {
      candidate_id: otherTeam.candidateId,
      version: otherTeam.candidateVersion,
      expected_revision: 0,
      team_id: 'team-replica-b',
    }, 'replica-activate-team-b-p3');
    expect(activateOtherTeam.status).toBe(200);
    expect(activateOtherTeam.body.data).toMatchObject({
      configuration_revision: 1,
      default_project_id: PROJECT,
    });
    const otherTeamConnected = nextMessage(otherTeam.child, 'connected');
    otherTeam.child.send({ type: 'connect' });
    await otherTeamConnected;

    const prepareFirst = await post(first, 'issue', {
      operation: 'prepare',
      agent_id: 'agent-a',
      teambition: { project_id: PROJECT, external_id: externalId },
      issue: {
        kind: 'enhancement',
        triage: 'ready-for-agent',
        stage: 'todo',
        acceptance: [{ text: 'Replica acceptance', done: false }],
      },
      request_id: 'replica-prepare-team-a-p1',
      team_id: 'team-replica-a',
    }, 'replica-prepare-team-a-p1');
    expect(prepareFirst.status).toBe(200);
    const firstTaskId = prepareFirst.body.data!.task_id as string;
    expect(firstTaskId).toMatch(/^task-tb-/);

    const prepareOtherTeam = await post(otherTeam, 'issue', {
      operation: 'prepare',
      agent_id: 'agent-a',
      teambition: { project_id: PROJECT, external_id: externalId },
      issue: {
        kind: 'enhancement',
        triage: 'ready-for-agent',
        stage: 'todo',
        acceptance: [{ text: 'Replica acceptance', done: false }],
      },
      request_id: 'replica-prepare-team-b-p3',
      team_id: 'team-replica-b',
    }, 'replica-prepare-team-b-p3');
    expect(prepareOtherTeam.status).toBe(200);
    const otherTeamTaskId = prepareOtherTeam.body.data!.task_id as string;
    expect(otherTeamTaskId).toMatch(/^task-tb-/);
    expect(otherTeamTaskId).not.toBe(firstTaskId);

    const claims = await Promise.all([
      post(first, 'issue', {
        operation: 'claim',
        agent_id: 'agent-a',
        task_id: firstTaskId,
        expected_revision: 0,
        request_id: 'replica-claim-team-a-p1',
        team_id: 'team-replica-a',
      }, 'replica-claim-team-a-p1'),
      post(otherTeam, 'issue', {
        operation: 'claim',
        agent_id: 'agent-a',
        task_id: otherTeamTaskId,
        expected_revision: 0,
        request_id: 'replica-claim-team-b-p3',
        team_id: 'team-replica-b',
      }, 'replica-claim-team-b-p3'),
    ]);
    expect(
      claims.map((claim) => claim.status).sort(),
      JSON.stringify(claims.map((claim) => [claim.status, claim.body.message, claim.body.data])),
    ).toEqual([200, 409]);
    const winner = claims.find((claim) => claim.status === 200)!;
    const loser = claims.find((claim) => claim.status === 409)!;
    expect(loser.body.message).toBe('TB_ALREADY_CLAIMED');
    expect((loser.body.data as { agent_id?: string }).agent_id).toBe('agent-a');
    expect(winner.body.data).toMatchObject({ claim: { agent_id: 'agent-a' } });

    const observations = await Promise.all([
      post(first, 'issue', {
        operation: 'get',
        agent_id: 'agent-a',
        task_id: firstTaskId,
        team_id: 'team-replica-a',
      }, 'replica-get-team-a-p1'),
      post(otherTeam, 'issue', {
        operation: 'get',
        agent_id: 'agent-a',
        task_id: otherTeamTaskId,
        team_id: 'team-replica-b',
      }, 'replica-get-team-b-p3'),
    ]);
    for (const observation of observations) {
      expect(observation.status).toBe(200);
      expect(observation.body.data).toMatchObject({ claim: { agent_id: 'agent-a' } });
    }

    const configurationFile = readJsonFile(configurationStorePath);
    const failureAudits = readJsonFile(`${configurationStorePath}.failures.jsonl`);
    const collaborationFile = readJsonFile(join(sharedStoreDirectory, 'collaboration.json'));
    const evidence = `${configurationFile}\n${failureAudits}\n${collaborationFile}`;
    expect(evidence).not.toMatch(
      /access_token|refresh_token|authorization_code|client_secret|oauth_authorization_url/i,
    );
    const configuration = JSON.parse(configurationFile) as {
      audits: Array<{
        requestId: string;
        beforeRevision: number;
        afterRevision: number;
      }>;
    };
    expect(configuration.audits).toContainEqual(expect.objectContaining({
      requestId: 'replica-activate-team-a-p1',
      beforeRevision: 0,
      afterRevision: 1,
    }));
    const failureAuditLines = failureAudits.trim().split('\n').map(
      (line) => JSON.parse(line) as { requestId: string; errorCode: string },
    );
    expect(failureAuditLines).toContainEqual(expect.objectContaining({
      requestId: 'replica-change-stale-p2',
      errorCode: 'TB_CONFIGURATION_CHANGED',
    }));
  }, 60_000);
});
