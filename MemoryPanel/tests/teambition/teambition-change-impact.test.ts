import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import type { PanelDeps } from '../../src/panel/panel-deps.js';
import { buildPanelApp } from '../../src/panel/http/app.js';
import { teambitionOperationKey } from '../../src/panel/teambition/collaboration-store.js';
import { API_PREFIX, DEFAULT_UPDATED, ORG, PROJECT, TEAM, createTeambitionHarness, taskFixture, type TeambitionHarness } from './harness.js';
import { registerTeambitionChangePreviewRoutes } from '../../src/panel/http/routes/teambition-change-preview.js';

const OTHER_PROJECT = 'project-b';
const harnesses: TeambitionHarness[] = [];

function harness(): TeambitionHarness {
  const created = createTeambitionHarness({
    writeEnabled: true,
    scopes: [{
      teamId: TEAM,
      organizationId: ORG,
      projectIds: [PROJECT, OTHER_PROJECT],
      statusMap: { start: 'todo', done: 'done', cancelled: 'cancelled' },
    }],
    sharedTasks: [
      taskFixture({ id: 'task-leave', projectId: PROJECT, tfsId: 'start' }),
      taskFixture({ id: 'task-other-project', projectId: OTHER_PROJECT, tfsId: 'start' }),
    ],
  });
  harnesses.push(created);
  mountPreviewRoutes(created);
  return created;
}

function mountPreviewRoutes(created: TeambitionHarness): void {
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
}

async function connect(created: TeambitionHarness): Promise<void> {
  const response = await created.callback(await created.start('a'));
  expect(response.headers.get('location')).toBe('/#/?teambition=connected');
}

async function boundTask(created: TeambitionHarness): Promise<string> {
  const bound = await created.post('bind', 'a', {
    agent_id: 'agent-a',
    project_id: PROJECT,
    external_id: 'task-leave',
    updated: DEFAULT_UPDATED,
    session_id: 'session-leave',
  });
  expect(bound.response.status).toBe(200);
  const prepared = await created.post('issue', 'a', {
    operation: 'prepare',
    agent_id: 'agent-a',
    teambition: {
      project_id: PROJECT,
      external_id: 'task-leave',
    },
    issue: {
      kind: 'enhancement',
      triage: 'ready-for-agent',
      stage: 'todo',
      acceptance: [{ text: 'Impact preview', done: false }],
    },
    request_id: 'prepare-impact-task',
  });
  expect(prepared.response.status).toBe(200);
  return bound.body.data!.task_id as string;
}

function seedUnknownOperation(
  created: TeambitionHarness,
  taskId: string,
  requestId = 'pending-write',
  projectId = PROJECT,
): void {
  const storePath = join(created.directory, 'collaboration.json');
  const stored = JSON.parse(readFileSync(storePath, 'utf8')) as {
    operations: Array<Record<string, unknown>>;
  };
  const key = teambitionOperationKey({
    instanceId: 'instance-a',
    teamId: TEAM,
    userId: 'usr-a',
    agentId: 'agent-a',
    requestId,
  });
  stored.operations.push({
    key,
    requestId,
    operation: 'comment',
    taskId,
    projectId,
    teamId: TEAM,
    userId: 'usr-a',
    agentId: 'agent-a',
    tbUserId: 'tb-a',
    digest: 'a'.repeat(64),
    state: 'indeterminate',
    createdAt: '2026-12-22T00:00:00.000Z',
    updatedAt: '2026-12-22T00:00:00.000Z',
  });
  writeFileSync(storePath, JSON.stringify(stored, null, 2));
}

function seedScopedOperation(input: {
  instanceId: string;
  requestId: string;
  taskId?: string;
  projectId?: string;
}): void {
  const created = harnesses[harnesses.length - 1]!;
  const storePath = join(created.directory, 'collaboration.json');
  const stored = JSON.parse(readFileSync(storePath, 'utf8')) as {
    operations: Array<Record<string, unknown>>;
  };
  const key = teambitionOperationKey({
    instanceId: input.instanceId,
    teamId: TEAM,
    userId: 'usr-a',
    agentId: 'agent-a',
    requestId: input.requestId,
  });
  stored.operations.push({
    key,
    requestId: input.requestId,
    operation: 'comment',
    ...(input.taskId === undefined ? {} : { taskId: input.taskId }),
    ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
    teamId: TEAM,
    userId: 'usr-a',
    agentId: 'agent-a',
    tbUserId: 'tb-a',
    digest: 'a'.repeat(64),
    state: 'indeterminate',
    createdAt: '2026-12-22T00:00:00.000Z',
    updatedAt: '2026-12-22T00:00:00.000Z',
  });
  writeFileSync(storePath, JSON.stringify(stored, null, 2));
}

afterEach(() => {
  for (const created of harnesses.splice(0)) created.dispose();
});

describe('Teambition change impact preview', () => {
  it('is reachable through the real Panel app entry', async () => {
    const created = harness();
    await connect(created);
    await boundTask(created);
    const logger = {
      child: () => logger,
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    };
    const app = buildPanelApp({
      config: {
        auth: { sessionSecure: true },
        teambition: created.config,
        ui: { distDir: created.directory },
      },
      logger,
      instanceRegistry: created.instanceRegistry,
      auth: {
        resolveSession: () => null,
        listHeaderInjectedProviders: () => [],
      },
      apiCallTelemetry: {
        initialize: async () => undefined,
        runBackfillIfNeeded: async () => undefined,
        record: () => undefined,
        shutdown: async () => undefined,
      },
      userIdResolver: { get: () => null },
      teambition: created.service,
    } as unknown as PanelDeps);

    const response = await app.request('/api/v1/teambition/admin/change/preview', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Tdai-Service-Id': 'instance-a',
        'X-Tdai-User-Key': 'key-a',
      },
      body: JSON.stringify({ team_id: TEAM, project_id: PROJECT }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      data: {
        project: { id: PROJECT },
        confirmation: { allowed: true },
      },
    });
  });

  it('requires an explicit in-scope project, blocks on own claims, and preserves the source', async () => {
    const created = harness();
    await connect(created);
    const taskId = await boundTask(created);

    const ambiguous = await created.post('admin/change/preview', 'a', {});
    expect(ambiguous.response.status).toBe(409);
    expect(ambiguous.body.message).toBe('TB_CHANGE_PROJECT_AMBIGUOUS');
    expect(ambiguous.body.data).toMatchObject({ allowed_project_ids: [PROJECT, OTHER_PROJECT] });

    const outOfScope = await created.post('admin/change/preview', 'a', {
      project_id: 'project-other',
    });
    expect(outOfScope.response.status).toBe(403);
    expect(outOfScope.body.message).toBe('TB_CHANGE_PROJECT_OUT_OF_SCOPE');

    const claimed = await created.post('issue', 'a', {
      operation: 'claim',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: 0,
      request_id: 'claim-before-preview',
    });
    expect(claimed.response.status).toBe(200);

    const blocked = await created.post('admin/change/preview', 'a', { project_id: PROJECT });
    expect(blocked.response.status).toBe(200);
    expect(blocked.body.data).toMatchObject({
      project: { id: PROJECT, organization_id: ORG },
      claims: {
        blocking: true,
        items: [{ task_id: taskId, agent_id: 'agent-a', state: 'claimed' }],
      },
      confirmation: { allowed: false },
    });
    expect(JSON.stringify(blocked.body.data)).not.toContain('session-b');

    const rejected = await created.post('admin/change/confirm', 'a', {
      project_id: PROJECT,
      confirmation_id: blocked.body.data!.confirmation!.id,
      reason: 'administrator cannot bypass an active claim',
    });
    expect(rejected.response.status).toBe(409);
    expect(rejected.body.message).toBe('TB_CHANGE_CLAIMS_ACTIVE');
    expect((await created.post('admin/status', 'a', {})).body.data).toMatchObject({
      configured: true,
      default_project_id: null,
    });
  });

  it('requires a reason for still-unknown writes and records a verifiable confirmation without applying them', async () => {
    const created = harness();
    await connect(created);
    const taskId = await boundTask(created);
    const otherProject = await created.post('bind', 'a', {
      agent_id: 'agent-a',
      project_id: OTHER_PROJECT,
      external_id: 'task-other-project',
      updated: DEFAULT_UPDATED,
    });
    expect(otherProject.response.status).toBe(200);
    seedUnknownOperation(
      created,
      otherProject.body.data!.task_id as string,
      'pending-other-project',
      OTHER_PROJECT,
    );
    seedUnknownOperation(created, taskId);

    const preview = await created.post('admin/change/preview', 'a', { project_id: PROJECT });
    expect(preview.response.status).toBe(200);
    expect(preview.body.data).toMatchObject({
      pending_operations: {
        total: 1,
        items: [{
          request_id: 'pending-write',
          operation: 'comment',
          state: 'indeterminate',
          reconciliation: { state: 'unknown' },
        }],
      },
      confirmation: {
        required: true,
        allowed: true,
        reason_required: true,
      },
    });
    expect(JSON.stringify(preview.body.data)).not.toContain('pending-other-project');
    const confirmationId = preview.body.data!.confirmation!.id as string;

    const missingReason = await created.post('admin/change/confirm', 'a', {
      project_id: PROJECT,
      confirmation_id: confirmationId,
    });
    expect(missingReason.response.status).toBe(400);
    expect(missingReason.body.message).toBe('TB_CHANGE_REASON_REQUIRED');

    const confirmed = await created.post('admin/change/confirm', 'a', {
      project_id: PROJECT,
      confirmation_id: confirmationId,
      reason: 'Teambition read-back remains unavailable after reconciliation.',
    });
    expect(confirmed.response.status).toBe(200);
    expect(confirmed.body.data).toMatchObject({
      project_id: PROJECT,
      reason: 'Teambition read-back remains unavailable after reconciliation.',
      pending_operations: [{
        request_id: 'pending-write',
        operation: 'comment',
        state: 'indeterminate',
      }],
      task_source_unchanged: true,
    });

    const stored = JSON.parse(readFileSync(join(created.directory, 'collaboration.json'), 'utf8')) as {
      operations: Array<{ requestId: string; state: string }>;
    };
    expect(stored.operations.find((item) => item.requestId === 'pending-write')).toMatchObject({
      state: 'indeterminate',
    });

    const readBack = await created.post('admin/change/confirmations', 'a', {
      confirmation_id: confirmed.body.data!.confirmation_id,
    });
    expect(readBack.response.status).toBe(200);
    expect(readBack.body.data).toMatchObject({
      items: [{
        project_id: PROJECT,
        reason: 'Teambition read-back remains unavailable after reconciliation.',
        pending_operations: [{ request_id: 'pending-write', state: 'indeterminate' }],
      }],
    });
    expect(JSON.stringify(readBack.body.data)).not.toContain('access_token');
  });

  it('rejects a stale confirmation when a claim changes after preview', async () => {
    const created = harness();
    await connect(created);
    const taskId = await boundTask(created);

    const preview = await created.post('admin/change/preview', 'a', { project_id: PROJECT });
    expect(preview.response.status).toBe(200);
    const confirmationId = preview.body.data!.confirmation!.id as string;

    const claimed = await created.post('issue', 'a', {
      operation: 'claim',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: 0,
      request_id: 'claim-after-preview',
    });
    expect(claimed.response.status).toBe(200);

    const stale = await created.post('admin/change/confirm', 'a', {
      project_id: PROJECT,
      confirmation_id: confirmationId,
      reason: 'stale preview',
    });
    expect(stale.response.status).toBe(409);
    expect(stale.body.message).toBe('TB_CHANGE_STATE_CHANGED');
    expect((await created.post('admin/status', 'a', {})).body.data).toMatchObject({
      configured: true,
    });
  });

  it('scopes pending operations to the current instance and project', async () => {
    const created = harness();
    await connect(created);
    const taskId = await boundTask(created);
    const otherProjectTask = await created.post('bind', 'a', {
      agent_id: 'agent-a',
      project_id: OTHER_PROJECT,
      external_id: 'task-other-project',
      updated: DEFAULT_UPDATED,
    });
    expect(otherProjectTask.response.status).toBe(200);

    seedScopedOperation({
      instanceId: 'instance-a',
      requestId: 'own-task-operation',
      taskId,
    });
    seedScopedOperation({
      instanceId: 'instance-b',
      requestId: 'other-instance-no-task',
      projectId: PROJECT,
    });
    seedScopedOperation({
      instanceId: 'instance-b',
      requestId: 'other-instance-task',
      taskId,
      projectId: PROJECT,
    });
    seedScopedOperation({
      instanceId: 'instance-a',
      requestId: 'other-project-operation',
      taskId: otherProjectTask.body.data!.task_id as string,
    });

    const preview = await created.post('admin/change/preview', 'a', {
      project_id: PROJECT,
    });
    expect(preview.response.status).toBe(200);
    expect(preview.body.data).toMatchObject({
      pending_operations: {
        total: 1,
        items: [{ request_id: 'own-task-operation' }],
      },
    });

    const otherProjectPreview = await created.post('admin/change/preview', 'a', {
      project_id: OTHER_PROJECT,
    });
    expect(otherProjectPreview.response.status).toBe(200);
    expect(otherProjectPreview.body.data).toMatchObject({
      pending_operations: {
        total: 1,
        items: [{ request_id: 'other-project-operation' }],
      },
    });
  });
});
