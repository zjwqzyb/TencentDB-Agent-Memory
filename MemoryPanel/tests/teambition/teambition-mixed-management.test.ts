import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ORG,
  PROJECT,
  TEAM,
  createTeambitionHarness,
  taskFixture,
  type HarnessUser,
  type TeambitionHarness,
} from './harness.js';

const harnesses: TeambitionHarness[] = [];
const sharedDirectories: string[] = [];

const DEPLOYMENT_MAPPING = {
  start: 'todo',
  dev: 'in_progress',
  joint: 'in_progress',
  review: 'in_progress',
  done: 'done',
  cancelled: 'cancelled',
};

const SHARED_MAPPING = {
  start: 'todo',
  joint: 'in_progress',
  review: 'in_progress',
  done: 'done',
  cancelled: 'cancelled',
};

let requestCounter = 0;
function requestId(prefix: string): string {
  requestCounter += 1;
  return `${prefix}-${requestCounter}`;
}

function agentFor(user: HarnessUser): string {
  return user === 'a' ? 'agent-a' : 'agent-b';
}

async function connect(h: TeambitionHarness, user: HarnessUser): Promise<void> {
  const response = await h.callback(await h.start(user));
  expect(response.headers.get('location')).toBe('/#/?teambition=connected');
}

async function prepareExternal(
  h: TeambitionHarness,
  user: HarnessUser,
  externalId: string,
): Promise<Record<string, any>> {
  const result = await h.post('issue', user, {
    operation: 'prepare',
    agent_id: agentFor(user),
    teambition: { project_id: PROJECT, external_id: externalId },
    issue: {
      kind: 'enhancement',
      triage: 'ready-for-agent',
      stage: 'todo',
      acceptance: [{ text: 'A', done: false }],
    },
    request_id: requestId('prepare'),
  });
  expect(result.response.status).toBe(200);
  return result.body.data!;
}

async function claimExternal(
  h: TeambitionHarness,
  user: HarnessUser,
  externalId: string,
): Promise<{ response: Response; body: { data?: Record<string, any>; message?: string } }> {
  const prepared = await prepareExternal(h, user, externalId);
  return h.post('issue', user, {
    operation: 'claim',
    agent_id: agentFor(user),
    task_id: prepared.task_id,
    expected_revision: prepared.work_item.revision,
    request_id: requestId('claim'),
  });
}

async function updateStage(
  h: TeambitionHarness,
  user: HarnessUser,
  externalId: string,
  issue: Record<string, unknown>,
): Promise<{ response: Response; body: { data?: Record<string, any>; message?: string } }> {
  const current = await prepareExternal(h, user, externalId);
  return h.post('issue', user, {
    operation: 'update',
    agent_id: agentFor(user),
    task_id: current.task_id,
    expected_revision: current.work_item.revision,
    teambition: { updated: current.external.updated },
    issue,
    request_id: requestId('update'),
  });
}

async function setDefault(
  h: TeambitionHarness,
  user: HarnessUser,
  statusId: string,
): Promise<void> {
  const result = await h.post('admin/status-defaults', user, {
    stage: 'in_progress',
    status_id: statusId,
  });
  expect(result.response.status).toBe(200);
}

afterEach(() => {
  for (const h of harnesses.splice(0)) h.dispose();
  for (const directory of sharedDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('Teambition mixed management migration', () => {
  it('keeps migrated and deployment teams on one project but different mappings', async () => {
    const shared = mkdtempSync(join(tmpdir(), 'tb64-mixed-management-'));
    sharedDirectories.push(shared);
    const tasks = [
      taskFixture({ id: 'task-shared', content: 'Shared claim task', tfsId: 'start' }),
      taskFixture({ id: 'task-write', content: 'Explicit target task', tfsId: 'start' }),
      taskFixture({ id: 'task-dependent', content: 'Dependent task', tfsId: 'start' }),
      taskFixture({ id: 'task-blocker', content: 'Open blocker', tfsId: 'dev' }),
    ];

    const migrated = createTeambitionHarness({
      teamId: TEAM,
      scopes: [{
        teamId: TEAM,
        organizationId: ORG,
        projectIds: [PROJECT],
        statusMap: DEPLOYMENT_MAPPING,
      }],
      sharedStoreDirectory: shared,
      writeEnabled: true,
      sharedTasks: tasks,
      projectManagers: { 'tb-a': [PROJECT] },
    });
    const deployment = createTeambitionHarness({
      teamId: 'team-b',
      scopes: [{
        teamId: 'team-b',
        organizationId: ORG,
        projectIds: [PROJECT],
        statusMap: DEPLOYMENT_MAPPING,
      }],
      sharedStoreDirectory: shared,
      writeEnabled: true,
      sharedTasks: tasks,
    });
    harnesses.push(migrated, deployment);
    for (const [h, user] of [[migrated, 'a'], [deployment, 'b']] as const) {
      await connect(h, user);
    }
    for (const h of [migrated, deployment]) {
      h.dependencies.set('task-dependent', new Set(['task-blocker']));
    }

    await setDefault(migrated, 'a', 'dev');
    await setDefault(deployment, 'b', 'dev');

    const migration = await migrated.post('admin/management-migration', 'a', {
      target_project_id: PROJECT,
      expected_organization_id: ORG,
      expected_project_ids: [PROJECT],
      confirmed_removed_project_ids: [],
      expected_status_mapping_revision: 0,
      pending_write_confirmation_ids: [],
    });
    expect(migration.response.status).toBe(200);

    const published = await migrated.post('admin/status-mapping/publish', 'a', {
      expected_revision: 0,
      request_id: 'publish-shared-mapping',
      status_map: SHARED_MAPPING,
    });
    expect(published.response.status).toBe(200);
    expect(published.body.data).toMatchObject({
      published: true,
      revision: 1,
      status_map: SHARED_MAPPING,
    });

    const deploymentPreview = await deployment.post('admin/management-migration/preview', 'b', {
      target_project_id: PROJECT,
    });
    expect(deploymentPreview.response.status).toBe(200);
    expect(deploymentPreview.body.data!.status_mapping).toMatchObject({
      state: 'published',
      revision: 1,
    });

    const migratedMapping = await migrated.post('status-mapping', 'a', {});
    expect(migratedMapping.body.data).toMatchObject({
      management_source: 'page',
      published: true,
      status_map: SHARED_MAPPING,
    });
    const deploymentMapping = await deployment.post('status-mapping', 'b', {});
    expect(deploymentMapping.body.data).toMatchObject({
      management_source: 'deployment',
      published: false,
      status_map: DEPLOYMENT_MAPPING,
    });

    const migratedDefaults = await migrated.post('status-defaults', 'a', {});
    expect(migratedDefaults.body.data!.stages).toContainEqual({
      stage: 'in_progress',
      candidates: ['joint', 'review'],
      default_status_id: 'dev',
      default_effective: false,
      resolution: 'ambiguous',
    });
    const deploymentDefaults = await deployment.post('status-defaults', 'b', {});
    expect(deploymentDefaults.body.data!.stages).toContainEqual({
      stage: 'in_progress',
      candidates: ['dev', 'joint', 'review'],
      default_status_id: 'dev',
      default_effective: true,
      resolution: 'team_default',
    });

    const invalidDefault = await updateStage(migrated, 'a', 'task-tb-a', {
      stage: 'in_progress',
    });
    expect(invalidDefault.response.status).toBe(409);
    expect(invalidDefault.body.message).toBe('TB_STATUS_AMBIGUOUS');
    expect(invalidDefault.body.data).toMatchObject({
      stage: 'in_progress',
      candidates: ['joint', 'review'],
      inactive_default: 'dev',
    });

    const explicit = await updateStage(migrated, 'a', 'task-write', {
      stage: 'in_progress',
      status_id: 'joint',
    });
    expect(explicit.response.status).toBe(200);
    expect(explicit.body.data!.external.tfs_id).toBe('joint');

    const deploymentDefault = await updateStage(deployment, 'b', 'task-tb-b', {
      stage: 'in_progress',
    });
    expect(deploymentDefault.response.status).toBe(200);
    expect(deploymentDefault.body.data!.external.tfs_id).toBe('dev');

    const firstPrepared = await prepareExternal(migrated, 'a', 'task-shared');
    const secondPrepared = await prepareExternal(deployment, 'b', 'task-shared');
    const firstClaim = await migrated.post('issue', 'a', {
      operation: 'claim',
      agent_id: 'agent-a',
      task_id: firstPrepared.task_id,
      expected_revision: firstPrepared.work_item.revision,
      request_id: requestId('claim'),
    });
    expect(firstClaim.response.status).toBe(200);
    const secondClaim = await deployment.post('issue', 'b', {
      operation: 'claim',
      agent_id: 'agent-b',
      task_id: secondPrepared.task_id,
      expected_revision: secondPrepared.work_item.revision,
      request_id: requestId('claim'),
    });
    expect(secondClaim.response.status).toBe(409);
    expect(secondClaim.body.message).toBe('TB_ALREADY_CLAIMED');

    const migratedDependent = await prepareExternal(migrated, 'a', 'task-dependent');
    const deploymentDependent = await prepareExternal(deployment, 'b', 'task-dependent');
    const migratedBlocked = await migrated.post('issue', 'a', {
      operation: 'claim',
      agent_id: 'agent-a',
      task_id: migratedDependent.task_id,
      expected_revision: migratedDependent.work_item.revision,
      request_id: requestId('claim'),
    });
    expect(migratedBlocked.response.status).toBe(409);
    expect(migratedBlocked.body.message).toBe('TB_NOT_READY');
    expect(migratedBlocked.body.data!.reasons).toContain('blocker_unknown');
    const deploymentBlocked = await deployment.post('issue', 'b', {
      operation: 'claim',
      agent_id: 'agent-b',
      task_id: deploymentDependent.task_id,
      expected_revision: deploymentDependent.work_item.revision,
      request_id: requestId('claim'),
    });
    expect(deploymentBlocked.response.status).toBe(409);
    expect(deploymentBlocked.body.message).toBe('TB_NOT_READY');
    expect(deploymentBlocked.body.data!.reasons).toContain('blocker_open');
  });
});
