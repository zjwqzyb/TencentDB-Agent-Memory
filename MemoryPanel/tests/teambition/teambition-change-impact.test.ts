import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { PanelDeps } from '../../src/panel/panel-deps.js';
import { buildPanelApp } from '../../src/panel/http/app.js';
import { teambitionOperationKey } from '../../src/panel/teambition/collaboration-store.js';
import { FileTeambitionTeamConfigurationStore } from '../../src/panel/teambition/team-configuration-store.js';
import { API_PREFIX, DEFAULT_UPDATED, ORG, PROJECT, TEAM, createTeambitionHarness, taskFixture, type TeambitionHarness } from './harness.js';
import { registerTeambitionChangePreviewRoutes } from '../../src/panel/http/routes/teambition-change-preview.js';

const OTHER_PROJECT = 'project-b';
const OTHER_ORGANIZATION = 'org-b';
const OTHER_TEAM = 'team-b';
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

function pageHarness(options: {
  configurationStorePath?: string;
  grantStorePath?: string;
} = {}): TeambitionHarness {
  const created = createTeambitionHarness({
    writeEnabled: true,
    scopes: [],
    configurationStorePath: options.configurationStorePath,
    grantStorePath: options.grantStorePath,
    projectManagers: { 'tb-a': [PROJECT] },
    sharedTasks: [
      taskFixture({ id: 'task-leave', projectId: PROJECT, tfsId: 'start' }),
    ],
  });
  harnesses.push(created);
  mountPreviewRoutes(created);
  return created;
}

function storedGrants(created: TeambitionHarness): unknown[] {
  return (JSON.parse(readFileSync(created.grantPath, 'utf8')) as { grants: unknown[] }).grants;
}

function storedGrantTeams(created: TeambitionHarness): string[] {
  return (JSON.parse(readFileSync(created.grantPath, 'utf8')) as {
    grants: Array<{ teamId: string }>;
  }).grants.map((grant) => grant.teamId);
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

async function activatePageAssociation(
  created: TeambitionHarness,
  project = PROJECT,
  organizationId?: string,
  teamId = TEAM,
): Promise<void> {
  const pending = await created.startCandidate('a', project, { organizationId, teamId });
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
}

async function confirmationForCurrentProject(
  created: TeambitionHarness,
  reason?: string,
  user: HarnessUser = 'a',
): Promise<string> {
  const preview = await created.post('admin/change/preview', user, { project_id: PROJECT });
  expect(preview.response.status).toBe(200);
  const confirmationId = preview.body.data!.confirmation!.id as string;
  const confirmed = await created.post('admin/change/confirm', user, {
    project_id: PROJECT,
    confirmation_id: confirmationId,
    ...(reason === undefined ? {} : { reason }),
  });
  expect(confirmed.response.status).toBe(200);
  return confirmationId;
}

function pauseIdentityVerification(created: TeambitionHarness): {
  started: Promise<void>;
  resume: () => void;
} {
  let resumeIdentity: (() => void) | undefined;
  const started = new Promise<void>((resolveStarted) => {
    created.beforeTool.set('teambition.user.me', () => {
      resolveStarted();
      return new Promise<void>((resolveIdentity) => {
        resumeIdentity = resolveIdentity;
      });
    });
  });
  return { started, resume: () => resumeIdentity?.() };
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

    const credentialReason = await created.post('admin/change/confirm', 'a', {
      project_id: PROJECT,
      confirmation_id: confirmationId,
      reason: 'Authorization: Bearer tb-access-value',
    });
    expect(credentialReason.response.status).toBe(400);
    expect(credentialReason.body.message).toBe('INVALID_REASON');
    expect(JSON.stringify(credentialReason.body)).not.toContain('tb-access-value');
    expect(existsSync(join(created.directory, 'collaboration.change-confirmations.json')))
      .toBe(false);

    for (const reason of [
      '授权码：tb-access-value',
      '访问令牌 = tb-access-value',
      '令牌\t＝ tb-access-value',
      '密码 : tb-access-value',
    ]) {
      const rejected = await created.post('admin/change/confirm', 'a', {
        project_id: PROJECT,
        confirmation_id: confirmationId,
        reason,
      });
      expect(rejected.response.status).toBe(400);
      expect(rejected.body.message).toBe('INVALID_REASON');
      expect(JSON.stringify(rejected.body)).not.toContain('tb-access-value');
    }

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

  it('changes to another project in the same organization with a fresh impact confirmation', async () => {
    const created = pageHarness();
    created.projects.set(OTHER_PROJECT, {
      name: 'Project B',
      isArchived: false,
      isSuspended: false,
    });
    await activatePageAssociation(created);
    await connect(created);
    await created.callback(await created.start('b'));
    expect((await created.post('status', 'b', {})).body.data).toMatchObject({
      configured: true,
      default_project_id: PROJECT,
      configuration_revision: 1,
      association_generation: 1,
    });
    expect((await created.post('status', 'a', {})).body.data).toMatchObject({
      configured: true,
      default_project_id: PROJECT,
      configuration_revision: 1,
      association_generation: 1,
    });
    created.setAvailableStatuses('task-tb-a', ['start', 'done', 'cancelled']);
    created.setAvailableStatuses('task-page', ['start', 'done', 'cancelled']);
    const published = await created.post('admin/status-mapping/publish', 'a', {
      expected_revision: 0,
      request_id: 'old-project-mapping',
      status_map: { start: 'todo', done: 'done', cancelled: 'cancelled' },
    });
    expect(published.response.status).toBe(200);
    const oldDefault = await created.post('admin/status-defaults', 'a', {
      stage: 'todo',
      status_id: 'start',
    });
    expect(oldDefault.response.status).toBe(200);
    expect((await created.post('status-defaults', 'a', {})).body.data).toMatchObject({
      project_id: PROJECT,
      stages: expect.arrayContaining([
        expect.objectContaining({
          stage: 'todo',
          default_status_id: 'start',
          default_effective: true,
        }),
      ]),
    });
    const target = await created.post('admin/change/target', 'a', {
      target_project_id: OTHER_PROJECT,
    });
    expect(target.response.status).toBe(200);
    expect(target.body.data).toMatchObject({
      current_project: { id: PROJECT, organization_id: ORG },
      target_project: {
        id: OTHER_PROJECT,
        organization_id: ORG,
        name: 'Project B',
      },
      authorization_mode: 'reused_personal_grant',
      task_source_unchanged: true,
    });
    const confirmationId = await confirmationForCurrentProject(created);

    const changed = await created.post('admin/change/apply', 'a', {
      project_id: PROJECT,
      target_project_id: OTHER_PROJECT,
      confirmation_id: confirmationId,
      expected_revision: 1,
    });
    expect(changed.response.status).toBe(200);
    expect(changed.body.data).toMatchObject({
      configuration_revision: 2,
      previous_revision: 1,
      default_project_id: OTHER_PROJECT,
      allowed_project_ids: [OTHER_PROJECT],
      task_source: 'teambition',
      authorization_mode: 'reused_personal_grant',
      association_generation: 2,
      invalidated_association_generation: 1,
      session_handoff: {
        required: true,
        selection_required: true,
        historical_context_available: true,
        write_binding_policy: 'current_generation_only',
      },
      audit: { action: 'change_project', result: 'applied' },
    });
    expect((await created.post('status', 'a', {})).body.data).toMatchObject({
      configured: true,
      default_project_id: OTHER_PROJECT,
      configuration_revision: 2,
      association_generation: 2,
    });
    expect((await created.post('status-mapping', 'a', {})).body.data).toMatchObject({
      project_id: OTHER_PROJECT,
      published: false,
      revision: 0,
      status_map: {},
    });
    expect((await created.post('status-defaults', 'a', {})).body.data).toMatchObject({
      project_id: OTHER_PROJECT,
      stages: expect.arrayContaining([
        expect.objectContaining({
          stage: 'todo',
          default_status_id: null,
          default_effective: false,
          resolution: 'unmapped',
        }),
      ]),
    });
  });

  it('uses a cross-organization candidate while the old project keeps serving until commit', async () => {
    const created = pageHarness();
    const crossProject = 'project-cross';
    created.projects.set(crossProject, {
      name: 'Cross Organization Project',
      isArchived: false,
      isSuspended: false,
      organizationId: OTHER_ORGANIZATION,
      accessibleTo: ['tb-b'],
    });
    await activatePageAssociation(created);
    await connect(created);
    await created.callback(await created.start('b'));
    expect((await created.post('status', 'b', {})).body.data).toMatchObject({
      configured: true,
      default_project_id: PROJECT,
      configuration_revision: 1,
      association_generation: 1,
    });

    const pending = await created.startCandidate('b', crossProject, {
      organizationId: OTHER_ORGANIZATION,
    });
    created.tokenOrganizations.set('access-candidate-b', OTHER_ORGANIZATION);
    await created.callback(pending);
    const candidate = await created.post('admin/candidates/confirm', 'b', {
      candidate_id: pending.candidateId,
      version: pending.version,
    });
    expect(candidate.response.status).toBe(200);
    const target = await created.post('admin/change/target', 'b', {
      target_project_id: crossProject,
      candidate_id: pending.candidateId,
      candidate_version: pending.version,
    });
    expect(target.response.status).toBe(200);
    expect(target.body.data).toMatchObject({
      current_project: { id: PROJECT, organization_id: ORG },
      target_project: {
        id: crossProject,
        organization_id: OTHER_ORGANIZATION,
        name: 'Cross Organization Project',
      },
      authorization_mode: 'candidate',
      task_source_unchanged: true,
    });
    const oldStatus = await created.post('admin/status', 'a', {});
    expect(oldStatus.body.data).toMatchObject({
      configured: true,
      default_project_id: PROJECT,
    });
    const oldTasks = await created.post('tasks', 'a', { project_id: PROJECT });
    expect(oldTasks.response.status).toBe(200);

    const confirmationId = await confirmationForCurrentProject(created, undefined, 'b');
    const changed = await created.post('admin/change/apply', 'b', {
      project_id: PROJECT,
      target_project_id: crossProject,
      confirmation_id: confirmationId,
      expected_revision: 1,
      candidate_id: pending.candidateId,
      candidate_version: pending.version,
    });
    expect(changed.response.status).toBe(200);
    expect(changed.body.data).toMatchObject({
      default_project_id: crossProject,
      authorization_mode: 'candidate',
      association_generation: 2,
      invalidated_association_generation: 1,
      audit: { action: 'change_project', result: 'applied' },
    });
    expect((await created.post('status', 'a', {})).body.data).toMatchObject({
      configured: true,
      default_project_id: crossProject,
      configuration_revision: 2,
      association_generation: 2,
    });
  });

  it('disconnects, clears scoped grants, restores native writes, and advances the generation on reconnect', async () => {
    const created = pageHarness();
    await activatePageAssociation(created);
    await connect(created);
    await created.callback(await created.start('b'));
    expect((await created.post('status', 'a', {})).body.data).toMatchObject({
      configured: true,
      default_project_id: PROJECT,
      configuration_revision: 1,
      association_generation: 1,
    });
    const confirmationId = await confirmationForCurrentProject(created);

    const disconnected = await created.post('admin/change/disconnect', 'a', {
      project_id: PROJECT,
      confirmation_id: confirmationId,
      expected_revision: 1,
    });
    expect(disconnected.response.status).toBe(200);
    expect(disconnected.body.data).toMatchObject({
      configuration_revision: 2,
      previous_revision: 1,
      task_source: 'native',
      association_generation: 2,
      invalidated_association_generation: 1,
      grants_removed: 2,
      session_handoff: {
        required: true,
        selection_required: true,
        historical_context_available: true,
        write_binding_policy: 'rebind_required',
      },
      audit: { action: 'disconnect', result: 'applied' },
    });
    const grants = JSON.parse(readFileSync(created.grantPath, 'utf8')) as {
      grants: unknown[];
    };
    expect(grants.grants).toEqual([]);
    expect((await created.post('status', 'a', {})).body.data).toMatchObject({
      configured: false,
      connected: false,
      configuration_revision: 2,
      association_generation: 2,
    });
    const nativeWrite = await created.app.request('/api/v1/meta/issue/create', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Tdai-Service-Id': 'instance-a',
        'X-Tdai-User-Key': 'key-a',
      },
      body: JSON.stringify({ team_id: TEAM, title: 'native after disconnect' }),
    });
    expect(nativeWrite.status).toBe(200);

    const pending = await created.startCandidate('a', PROJECT);
    await created.callback(pending);
    const confirmed = await created.post('admin/candidates/confirm', 'a', {
      candidate_id: pending.candidateId,
      version: pending.version,
    });
    expect(confirmed.response.status).toBe(200);
    const reconnected = await created.post('admin/activation/activate', 'a', {
      candidate_id: pending.candidateId,
      version: pending.version,
      expected_revision: 2,
    });
    expect(reconnected.response.status).toBe(200);
    expect(reconnected.body.data).toMatchObject({
      configuration_revision: 3,
      association_generation: 3,
      invalidated_association_generation: 2,
    });
    expect((await created.post('status', 'a', {})).body.data).toMatchObject({
      configured: true,
      default_project_id: PROJECT,
      configuration_revision: 3,
      association_generation: 3,
    });
  });

  it('allows disconnect when only another team holds the shared claim', async () => {
    const created = pageHarness();
    await activatePageAssociation(created);
    await connect(created);
    const taskId = await boundTask(created);
    created.setAvailableStatuses('task-tb-a', ['start', 'done', 'cancelled']);
    created.setAvailableStatuses('task-leave', ['start', 'done', 'cancelled']);
    const published = await created.post('admin/status-mapping/publish', 'a', {
      expected_revision: 0,
      request_id: 'status-mapping-current-team',
      status_map: { start: 'todo', done: 'done', cancelled: 'cancelled' },
    });
    expect(published.response.status).toBe(200);
    const currentTask = await created.post('issue', 'a', {
      operation: 'get',
      agent_id: 'agent-a',
      task_id: taskId,
    });
    expect(currentTask.response.status).toBe(200);

    const ownClaim = await created.post('issue', 'a', {
      operation: 'claim',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: currentTask.body.data!.work_item!.revision as number,
      request_id: 'claim-current-team',
    });
    expect(ownClaim.response.status).toBe(200);
    const blocked = await created.post('admin/change/preview', 'a', { project_id: PROJECT });
    expect(blocked.response.status).toBe(200);
    expect(blocked.body.data).toMatchObject({
      claims: {
        blocking: true,
        items: [{ task_id: taskId, state: 'claimed' }],
      },
      confirmation: { allowed: false },
    });

    const released = await created.post('issue', 'a', {
      operation: 'release',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: ownClaim.body.data!.work_item!.revision as number,
      request_id: 'release-current-team',
    });
    expect(released.response.status).toBe(200);

    const otherTeam = createTeambitionHarness({
      writeEnabled: true,
      scopes: [],
      teamId: OTHER_TEAM,
      configurationStorePath: created.config.configurationStorePath,
      grantStorePath: created.grantPath,
      sharedStoreDirectory: created.directory,
      projectManagers: { 'tb-a': [PROJECT] },
      sharedTasks: [
        taskFixture({ id: 'task-leave', projectId: PROJECT, tfsId: 'start' }),
      ],
    });
    harnesses.push(otherTeam);
    await activatePageAssociation(otherTeam, PROJECT, undefined, OTHER_TEAM);
    await connect(otherTeam);
    otherTeam.setAvailableStatuses('task-tb-a', ['start', 'done', 'cancelled']);
    otherTeam.setAvailableStatuses('task-leave', ['start', 'done', 'cancelled']);
    const otherBound = await otherTeam.post('bind', 'a', {
      agent_id: 'agent-a',
      project_id: PROJECT,
      external_id: 'task-leave',
      updated: DEFAULT_UPDATED,
    });
    expect(otherBound.response.status).toBe(200);
    const otherTaskId = otherBound.body.data!.task_id as string;
    const otherPrepared = await otherTeam.post('issue', 'a', {
      operation: 'prepare',
      agent_id: 'agent-a',
      task_id: otherTaskId,
      issue: {
        kind: 'enhancement',
        triage: 'ready-for-agent',
        stage: 'todo',
        acceptance: [{ text: 'Shared claim impact', done: false }],
      },
      request_id: 'prepare-other-team-task',
    });
    expect(otherPrepared.response.status).toBe(200);
    const otherCurrentTask = await otherTeam.post('issue', 'a', {
      operation: 'get',
      agent_id: 'agent-a',
      task_id: otherTaskId,
    });
    expect(otherCurrentTask.response.status).toBe(200);
    const otherClaim = await otherTeam.post('issue', 'a', {
      operation: 'claim',
      agent_id: 'agent-a',
      task_id: otherTaskId,
      expected_revision: otherCurrentTask.body.data!.work_item!.revision as number,
      request_id: 'claim-other-team',
    });
    expect(otherClaim.response.status).toBe(200);

    const preview = await created.post('admin/change/preview', 'a', { project_id: PROJECT });
    expect(preview.response.status).toBe(200);
    expect(preview.body.data).toMatchObject({
      claims: {
        blocking: false,
        other_team_active_count: 1,
      },
      pending_operations: { total: 0 },
      confirmation: { allowed: true },
    });
    const confirmationId = await confirmationForCurrentProject(created);

    const disconnected = await created.post('admin/change/disconnect', 'a', {
      project_id: PROJECT,
      confirmation_id: confirmationId,
      expected_revision: 1,
    });
    expect(disconnected.response.status).toBe(200);
    expect(disconnected.body.data).toMatchObject({
      task_source: 'native',
      grants_removed: 1,
      session_handoff: {
        historical_context_available: true,
      },
    });

    const audit = await created.post('admin/change/audit', 'a', {});
    expect(audit.response.status).toBe(200);
    const auditItems = audit.body.data!.items as Array<{
      request_id: string;
      team_id: string;
      project_id: string;
      action: string;
      before_revision: number;
      after_revision: number;
      result: string;
    }>;
    const disconnectAudit = auditItems.find(
      (item) => item.team_id === TEAM && item.action === 'disconnect',
    );
    expect(disconnectAudit).toMatchObject({
      project_id: PROJECT,
      before_revision: 1,
      after_revision: 2,
      result: 'applied',
    });
    expect(disconnectAudit?.request_id.length ?? 0).toBeGreaterThan(0);

    expect(storedGrantTeams(created)).toEqual([OTHER_TEAM]);
    const otherTask = await otherTeam.post('issue', 'a', {
      operation: 'get',
      agent_id: 'agent-a',
      task_id: otherTaskId,
    });
    expect(otherTask.response.status).toBe(200);
    expect(otherTask.body.data).toMatchObject({
      claim: {
        agent_id: 'agent-a',
        state: 'claimed',
      },
    });
  });

  it('keeps scoped grants and the active source when the configuration commit fails', async () => {
    const created = pageHarness();
    await activatePageAssociation(created);
    await connect(created);
    await created.callback(await created.start('b'));
    const confirmationId = await confirmationForCurrentProject(created);
    const commitFile = vi.spyOn(
      FileTeambitionTeamConfigurationStore.prototype as unknown as {
        commitFile(previous: unknown, next: unknown): void;
      },
      'commitFile',
    ).mockImplementationOnce(() => {
      throw new Error('forced configuration write failure');
    });

    try {
      const failed = await created.post('admin/change/disconnect', 'a', {
        project_id: PROJECT,
        confirmation_id: confirmationId,
        expected_revision: 1,
      });
      expect(failed.response.status).toBe(409);
      expect(failed.body.message).toBe('TB_CONFIGURATION_WRITE_FAILED');
    } finally {
      commitFile.mockRestore();
    }

    expect(storedGrants(created)).toHaveLength(2);
    expect((await created.post('status', 'a', {})).body.data).toMatchObject({
      configured: true,
      connected: true,
      default_project_id: PROJECT,
      configuration_revision: 1,
      association_generation: 1,
    });
  });

  it('clears stale grants after a post-commit crash and repeated recovery is idempotent', async () => {
    const created = pageHarness();
    await activatePageAssociation(created);
    await connect(created);
    await created.callback(await created.start('b'));
    const configurationStore = new FileTeambitionTeamConfigurationStore(
      created.config.configurationStorePath,
    );
    const disconnected = await configurationStore.disconnect({
      instanceId: 'instance-a',
      teamId: TEAM,
      expectedRevision: 1,
      userId: 'usr-a',
      requestId: 'post-commit-crash',
      now: '2026-12-23T00:00:00Z',
    });
    expect(disconnected.state).toBe('disconnected');
    expect(storedGrants(created)).toHaveLength(2);
    const serializedGrants = readFileSync(created.grantPath, 'utf8');
    const serializedConfiguration = readFileSync(created.config.configurationStorePath, 'utf8');
    for (const secret of ['access-a', 'refresh-a', 'access-b', 'refresh-b']) {
      expect(serializedGrants).not.toContain(secret);
      expect(serializedConfiguration).not.toContain(secret);
    }

    const restarted = pageHarness({
      configurationStorePath: created.config.configurationStorePath,
      grantStorePath: created.grantPath,
    });
    const status = await restarted.post('status', 'a', {});
    expect(status.body.data).toMatchObject({
      configured: false,
      connected: false,
      configuration_revision: 2,
      association_generation: 2,
    });
    expect(storedGrants(created)).toHaveLength(0);

    await restarted.post('status', 'a', {});
    expect(storedGrants(created)).toHaveLength(0);
  });

  it('does not revive old grants or remove later grants after reconnecting the same project', async () => {
    const created = pageHarness();
    await activatePageAssociation(created);
    await connect(created);
    await created.callback(await created.start('b'));
    const configurationStore = new FileTeambitionTeamConfigurationStore(
      created.config.configurationStorePath,
    );
    await configurationStore.disconnect({
      instanceId: 'instance-a',
      teamId: TEAM,
      expectedRevision: 1,
      userId: 'usr-a',
      requestId: 'post-commit-crash-before-reconnect',
      now: '2026-12-23T00:00:00Z',
    });
    expect(storedGrants(created)).toHaveLength(2);

    const restarted = pageHarness({
      configurationStorePath: created.config.configurationStorePath,
      grantStorePath: created.grantPath,
    });
    const pending = await restarted.startCandidate('a', PROJECT);
    await restarted.callback(pending);
    const confirmed = await restarted.post('admin/candidates/confirm', 'a', {
      candidate_id: pending.candidateId,
      version: pending.version,
    });
    expect(confirmed.response.status).toBe(200);
    const reconnected = await restarted.post('admin/activation/activate', 'a', {
      candidate_id: pending.candidateId,
      version: pending.version,
      expected_revision: 2,
    });
    expect(reconnected.response.status).toBe(200);
    expect(reconnected.body.data).toMatchObject({
      configuration_revision: 3,
      association_generation: 3,
      invalidated_association_generation: 2,
    });
    expect(storedGrants(created)).toHaveLength(0);

    await connect(restarted);
    await restarted.callback(await restarted.start('b'));
    expect(storedGrants(created)).toHaveLength(2);
    await restarted.post('status', 'a', {});
    expect(storedGrants(created)).toHaveLength(2);
  });

  it('rejects a member callback that races disconnect and reconnect', async () => {
    const created = pageHarness();
    await activatePageAssociation(created);
    await connect(created);

    const otherTeam = createTeambitionHarness({
      writeEnabled: true,
      teamId: OTHER_TEAM,
      scopes: [{
        teamId: OTHER_TEAM,
        organizationId: ORG,
        projectIds: [PROJECT],
        defaultProjectId: PROJECT,
        statusMap: { start: 'todo', done: 'done', cancelled: 'cancelled' },
      }],
      configurationStorePath: created.config.configurationStorePath,
      grantStorePath: created.grantPath,
    });
    harnesses.push(otherTeam);
    await connect(otherTeam);

    const pending = await created.start('b');
    const pause = pauseIdentityVerification(created);
    const callback = created.callback(pending);
    await pause.started;

    const confirmationId = await confirmationForCurrentProject(created);
    const disconnected = await created.post('admin/change/disconnect', 'a', {
      project_id: PROJECT,
      confirmation_id: confirmationId,
      expected_revision: 1,
    });
    expect(disconnected.response.status).toBe(200);
    expect(disconnected.body.data).toMatchObject({
      task_source: 'native',
      association_generation: 2,
    });

    const reconnectCandidate = await created.startCandidate('a', PROJECT);
    await created.callback(reconnectCandidate);
    const confirmed = await created.post('admin/candidates/confirm', 'a', {
      candidate_id: reconnectCandidate.candidateId,
      version: reconnectCandidate.version,
    });
    expect(confirmed.response.status).toBe(200);
    const reconnected = await created.post('admin/activation/activate', 'a', {
      candidate_id: reconnectCandidate.candidateId,
      version: reconnectCandidate.version,
      expected_revision: 2,
    });
    expect(reconnected.response.status).toBe(200);

    pause.resume();
    const result = await callback;
    expect(result.headers.get('location')).toBe(
      '/#/?teambition=error&reason=authorization_changed',
    );
    expect(storedGrantTeams(created)).toEqual([OTHER_TEAM]);

    const newAuthorization = await created.callback(await created.start('b'));
    expect(newAuthorization.headers.get('location')).toBe('/#/?teambition=connected');
    expect(storedGrantTeams(created)).toEqual(expect.arrayContaining([TEAM, OTHER_TEAM]));

    const otherStatus = await otherTeam.post('status', 'a', {});
    expect(otherStatus.body.data).toMatchObject({
      configured: true,
      connected: true,
      default_project_id: PROJECT,
    });
  }, 30_000);
});
