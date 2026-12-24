import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_UPDATED,
  ORG,
  PROJECT,
  TEAM,
  createTeambitionHarness,
  taskFixture,
  type TeambitionHarness,
} from './harness.js';

const harnesses: TeambitionHarness[] = [];
const sharedDirectories: string[] = [];
const TODO_STATUS_ID = 'tb-status-todo-open';
const DEV_STATUS_ID = 'tb-status-dev';
const DONE_STATUS_ID = 'tb-status-done';
const THREE_STATUS_MAP = {
  [TODO_STATUS_ID]: 'todo',
  [DEV_STATUS_ID]: 'in_progress',
  [DONE_STATUS_ID]: 'done',
};
const WRITE_TOOLS = new Set([
  'teambition.task.create',
  'teambition.task.update',
  'teambition.task.update-parent',
  'teambition.task.update-status',
  'teambition.task.comment',
  'teambition.task.dependency-create',
]);

function assertNoTeambitionWrites(h: TeambitionHarness) {
  expect(h.mcpCalls.filter((call) => WRITE_TOOLS.has(call.tool))).toEqual([]);
}

function harness(): TeambitionHarness {
  const created = createTeambitionHarness({ scopes: [], writeEnabled: true });
  harnesses.push(created);
  return created;
}

function selection() {
  return {
    agent_id: 'agent-a',
    project_id: PROJECT,
    external_id: 'task-tb-a',
    updated: DEFAULT_UPDATED,
  };
}

async function activate(h: TeambitionHarness, teamId = TEAM) {
  const candidate = await h.startCandidate('a', PROJECT, { organizationId: ORG, teamId });
  await h.callback(candidate);
  const confirmed = await h.post('admin/candidates/confirm', 'a', {
    candidate_id: candidate.candidateId,
    version: candidate.version,
  });
  expect(confirmed.response.status).toBe(200);
  const activated = await h.post('admin/activation/activate', 'a', {
    candidate_id: candidate.candidateId,
    version: candidate.version,
    expected_revision: 0,
  });
  expect(activated.response.status).toBe(200);
}

afterEach(() => {
  for (const created of harnesses.splice(0)) created.dispose();
  for (const directory of sharedDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('Teambition shared status mapping', () => {
  it('shows an activated page-managed team before a mapping is published', async () => {
    const h = harness();
    await activate(h);
    await h.callback(await h.start('a'));

    const bound = await h.post('bind', 'a', selection());
    expect(bound.response.status).toBe(200);
    const taskId = bound.body.data!.task_id as string;
    const context = await h.post('context', 'a', { agent_id: 'agent-a', task_id: taskId });
    expect(context.response.status).toBe(200);
    const commented = await h.post('issue', 'a', {
      operation: 'comment',
      agent_id: 'agent-a',
      task_id: taskId,
      body: 'works without a status mapping',
      expected_revision: 0,
      teambition: { updated: DEFAULT_UPDATED },
      request_id: 'missing-mapping-comment',
    });
    expect(commented.response.status).toBe(200);

    const result = await h.post('status-mapping', 'a', {});

    expect(result.response.status).toBe(200);
    expect(result.body.data).toEqual({
      configured: true,
      can_manage: true,
      management_source: 'page',
      project_id: PROJECT,
      published: false,
      revision: 0,
      status_map: {},
      draft: false,
      draft_status_map: null,
      deployment_status_map: {},
      differences: [],
      invalid_defaults: [],
    });
    void TEAM;
  });

  it('refuses publication when project management cannot be proven', async () => {
    const h = harness();
    await activate(h);
    await h.callback(await h.start('a'));
    h.setAvailableStatuses('task-tb-a', ['start', 'done', 'cancelled']);

    const result = await h.post('admin/status-mapping/publish', 'a', {
      expected_revision: 0,
      request_id: 'mapping-unverified',
      status_map: { start: 'todo', done: 'done', cancelled: 'cancelled' },
    });

    expect(result.response.status).toBe(403);
    expect(result.body.message).toBe('TB_PROJECT_MANAGEMENT_UNVERIFIED');
    const after = await h.post('status-mapping', 'a', {});
    expect(after.body.data).toMatchObject({ published: false, revision: 0, status_map: {} });
    const audit = await h.post('admin/status-mapping/audit', 'a', {
      request_id: 'mapping-unverified',
    });
    expect(audit.response.status).toBe(200);
    expect(audit.body.data!.items).toEqual([
      expect.objectContaining({
        request_id: 'mapping-unverified',
        action: 'publish',
        result: 'failed',
        error_code: 'TB_PROJECT_MANAGEMENT_UNVERIFIED',
      }),
    ]);
  });

  it('publishes when the current status is only in the complete workflow', async () => {
    const h = createTeambitionHarness({ scopes: [], writeEnabled: true });
    harnesses.push(h);
    h.projects.set(PROJECT, {
      name: 'Project A',
      isArchived: false,
      isSuspended: false,
      members: [{
        id: 'project-member-a',
        userId: 'tb-a',
        role: 2,
        roleIds: ['role-owner'],
      }],
      roles: [{
        id: 'role-owner',
        level: 2,
        isDefaultRole: false,
        name: 'Owner',
        originalId: 'owner',
        permissions: {},
      }],
    });
    await activate(h);
    await h.callback(await h.start('a'));
    h.setTaskStatus('task-tb-a', { tfsId: TODO_STATUS_ID });
    h.setAvailableStatuses('task-tb-a', [DEV_STATUS_ID, DONE_STATUS_ID]);
    h.setWorkflowStatuses('task-tb-a', [
      { id: TODO_STATUS_ID, taskflowId: 'workflow-project-a', isDeleted: false, kind: 'start', name: '未完成' },
      { id: DEV_STATUS_ID, taskflowId: 'workflow-project-a', isDeleted: false, kind: 'normal', name: '开发中' },
      { id: DONE_STATUS_ID, taskflowId: 'workflow-project-a', isDeleted: false, kind: 'end', name: '已完成' },
    ]);

    const published = await h.post('admin/status-mapping/publish', 'a', {
      expected_revision: 0,
      request_id: 'mapping-current-status-in-complete-workflow',
      status_map: THREE_STATUS_MAP,
    });

    expect(published.response.status).toBe(200);
    expect(published.body.data).toMatchObject({
      published: true,
      revision: 1,
      status_map: THREE_STATUS_MAP,
    });
    const tools = h.mcpCalls.map((call) => call.tool);
    expect(tools).toContain('teambition.task.tfs-query');
    expect(tools).toContain('teambition.project.query');
    expect(tools).toContain('teambition.project.member-query');
    expect(tools).toContain('teambition.project.role-query');
    expect(tools).not.toContain('teambition.task.tfs-available');
  });

  it('verifies three statuses without publishing or auditing them', async () => {
    const h = createTeambitionHarness({ scopes: [], writeEnabled: true });
    harnesses.push(h);
    h.projects.set(PROJECT, {
      name: 'Project A',
      isArchived: false,
      isSuspended: false,
      members: [{
        id: 'project-member-a',
        userId: 'tb-a',
        role: 2,
        roleIds: ['role-owner'],
      }],
      roles: [{
        id: 'role-owner',
        level: 2,
        isDefaultRole: false,
        name: 'Owner',
        originalId: 'owner',
        permissions: {},
      }],
    });
    await activate(h);
    await h.callback(await h.start('a'));
    h.setTaskStatus('task-tb-a', { tfsId: TODO_STATUS_ID });
    h.setAvailableStatuses('task-tb-a', [DEV_STATUS_ID, DONE_STATUS_ID]);
    h.setWorkflowStatuses('task-tb-a', [
      { id: TODO_STATUS_ID, taskflowId: 'workflow-project-a', isDeleted: false, kind: 'start', name: '未完成' },
      { id: DEV_STATUS_ID, taskflowId: 'workflow-project-a', isDeleted: false, kind: 'normal', name: '开发中' },
      { id: DONE_STATUS_ID, taskflowId: 'workflow-project-a', isDeleted: false, kind: 'end', name: '已完成' },
    ]);
    const before = await h.post('status-mapping', 'a', {});

    const verified = await h.post('admin/status-mapping/verify', 'a', {
      expected_revision: 0,
      status_map: THREE_STATUS_MAP,
    });

    expect(verified.response.status).toBe(200);
    expect(verified.body.data).toEqual({
      project_id: PROJECT,
      revision: 0,
      verified: true,
    });
    const after = await h.post('status-mapping', 'a', {});
    expect(after.body.data).toEqual(before.body.data);
    const audit = await h.post('admin/status-mapping/audit', 'a', {});
    expect(audit.body.data!.items).toEqual([]);
    const tools = h.mcpCalls.map((call) => call.tool);
    expect(tools).toContain('teambition.task.tfs-query');
    expect(tools).toContain('teambition.project.query');
    expect(tools).toContain('teambition.project.member-query');
    expect(tools).toContain('teambition.project.role-query');
    expect(
      h.mcpCalls
        .filter((call) => call.tool === 'teambition.project.member-query')
        .map((call) => call.args),
    ).toEqual([{ projectId: PROJECT, userId: 'tb-a' }]);
    expect(
      h.mcpCalls
        .filter((call) => call.tool === 'teambition.project.role-query')
        .map((call) => call.args),
    ).toEqual([{ projectId: PROJECT, roleId: 'role-owner' }]);
    expect(tools).not.toContain('teambition.task.tfs-available');
    assertNoTeambitionWrites(h);
  });

  it('rejects verification when project member evidence is absent', async () => {
    const h = createTeambitionHarness({ scopes: [], writeEnabled: true });
    harnesses.push(h);
    h.projects.set(PROJECT, {
      name: 'Project A',
      isArchived: false,
      isSuspended: false,
    });
    await activate(h);
    await h.callback(await h.start('a'));
    h.setWorkflowStatuses('task-tb-a', [
      { id: TODO_STATUS_ID, taskflowId: 'workflow-project-a', isDeleted: false, kind: 'start', name: '未完成' },
      { id: DEV_STATUS_ID, taskflowId: 'workflow-project-a', isDeleted: false, kind: 'normal', name: '开发中' },
      { id: DONE_STATUS_ID, taskflowId: 'workflow-project-a', isDeleted: false, kind: 'end', name: '已完成' },
    ]);
    const before = await h.post('status-mapping', 'a', {});

    const verified = await h.post('admin/status-mapping/verify', 'a', {
      expected_revision: 0,
      status_map: THREE_STATUS_MAP,
    });

    expect(verified.response.status).toBe(403);
    expect(verified.body.message).toBe('TB_PROJECT_MANAGEMENT_UNVERIFIED');
    const after = await h.post('status-mapping', 'a', {});
    expect(after.body.data).toEqual(before.body.data);
    const audit = await h.post('admin/status-mapping/audit', 'a', {});
    expect(audit.body.data!.items).toEqual([]);
    assertNoTeambitionWrites(h);
  });

  it('rejects deleted, unknown, multi-workflow, and failed status queries', async () => {
    const h = createTeambitionHarness({ scopes: [], writeEnabled: true });
    harnesses.push(h);
    h.projects.set(PROJECT, {
      name: 'Project A',
      isArchived: false,
      isSuspended: false,
      members: [{
        id: 'project-member-a',
        userId: 'tb-a',
        role: 2,
        roleIds: ['role-owner'],
      }],
      roles: [{
        id: 'role-owner',
        level: 2,
        isDefaultRole: false,
        name: 'Owner',
        originalId: 'owner',
        permissions: {},
      }],
    });
    await activate(h);
    await h.callback(await h.start('a'));
    const before = await h.post('status-mapping', 'a', {});

    h.setWorkflowStatuses('task-tb-a', [
      { id: TODO_STATUS_ID, taskflowId: 'workflow-project-a', isDeleted: true, kind: 'start', name: '未完成' },
      { id: DEV_STATUS_ID, taskflowId: 'workflow-project-a', isDeleted: false, kind: 'normal', name: '开发中' },
      { id: DONE_STATUS_ID, taskflowId: 'workflow-project-a', isDeleted: false, kind: 'end', name: '已完成' },
    ]);
    const deleted = await h.post('admin/status-mapping/verify', 'a', {
      expected_revision: 0,
      status_map: THREE_STATUS_MAP,
    });
    expect(deleted.response.status).toBe(409);
    expect(deleted.body.message).toBe('TB_STATUS_WORKFLOW_UNVERIFIED');

    h.setWorkflowStatuses('task-tb-a', [
      { id: TODO_STATUS_ID, taskflowId: 'workflow-project-a', isDeleted: false, kind: 'start', name: '未完成' },
      { id: DEV_STATUS_ID, taskflowId: 'workflow-project-a', isDeleted: false, kind: 'normal', name: '开发中' },
    ]);
    const unknown = await h.post('admin/status-mapping/verify', 'a', {
      expected_revision: 0,
      status_map: THREE_STATUS_MAP,
    });
    expect(unknown.response.status).toBe(409);
    expect(unknown.body.message).toBe('TB_STATUS_WORKFLOW_UNVERIFIED');

    h.setWorkflowStatuses('task-tb-a', [
      { id: TODO_STATUS_ID, taskflowId: 'workflow-project-a', isDeleted: false, kind: 'start', name: '未完成' },
      { id: DEV_STATUS_ID, taskflowId: 'workflow-project-b', isDeleted: false, kind: 'normal', name: '开发中' },
      { id: DONE_STATUS_ID, taskflowId: 'workflow-project-a', isDeleted: false, kind: 'end', name: '已完成' },
    ]);
    const multiWorkflow = await h.post('admin/status-mapping/verify', 'a', {
      expected_revision: 0,
      status_map: THREE_STATUS_MAP,
    });
    expect(multiWorkflow.response.status).toBe(409);
    expect(multiWorkflow.body.message).toBe('TB_STATUS_WORKFLOW_UNVERIFIED');

    h.setWorkflowStatuses('task-tb-a', [
      { id: TODO_STATUS_ID, taskflowId: 'workflow-project-a', isDeleted: false, kind: 'start', name: '未完成' },
      { id: DEV_STATUS_ID, taskflowId: 'workflow-project-a', isDeleted: false, kind: 'normal', name: '开发中' },
      { id: DONE_STATUS_ID, taskflowId: 'workflow-project-a', isDeleted: false, kind: 'end', name: '已完成' },
    ]);
    h.setWorkflowStatusResponseCode('task-tb-a', 500);
    const queryFailed = await h.post('admin/status-mapping/verify', 'a', {
      expected_revision: 0,
      status_map: THREE_STATUS_MAP,
    });
    expect(queryFailed.response.status).toBe(409);
    expect(queryFailed.body.message).toBe('TB_STATUS_WORKFLOW_UNVERIFIED');

    const after = await h.post('status-mapping', 'a', {});
    expect(after.body.data).toEqual(before.body.data);
    const audit = await h.post('admin/status-mapping/audit', 'a', {});
    expect(audit.body.data!.items).toEqual([]);
    assertNoTeambitionWrites(h);
  });

  it('requires one member to hold both team and project management', async () => {
    const projectManagers: Record<string, string[]> = { 'tb-a': [PROJECT] };
    const h = createTeambitionHarness({
      scopes: [],
      writeEnabled: true,
      projectManagers,
    });
    harnesses.push(h);
    await activate(h);
    await h.callback(await h.start('a'));
    h.setWorkflowStatuses('task-tb-a', ['start', 'dev', 'done', 'cancelled']);
    h.setWorkflowStatuses('task-tb-b', ['start', 'dev', 'done', 'cancelled']);
    const statusMap = {
      start: 'todo',
      dev: 'in_progress',
      done: 'done',
      cancelled: 'cancelled',
    };

    const published = await h.post('admin/status-mapping/publish', 'a', {
      expected_revision: 0,
      request_id: 'mapping-matrix-published',
      status_map: statusMap,
    });
    expect(published.response.status).toBe(200);
    expect(published.body.data).toMatchObject({ revision: 1, status_map: statusMap });

    await h.callback(await h.start('b'));
    h.memberRoles.set('usr-b', 'member');
    projectManagers['tb-b'] = [PROJECT];
    const onlyTbManager = await h.post('admin/status-mapping/publish', 'b', {
      expected_revision: 1,
      request_id: 'mapping-matrix-only-tb-manager',
      status_map: statusMap,
    });
    expect(onlyTbManager.response.status).toBe(403);
    expect(onlyTbManager.body.message).toBe('TB_MANAGEMENT_FORBIDDEN');

    h.memberRoles.set('usr-b', 'admin');
    delete projectManagers['tb-b'];
    const onlyTeamManager = await h.post('admin/status-mapping/publish', 'b', {
      expected_revision: 1,
      request_id: 'mapping-matrix-only-team-manager',
      status_map: statusMap,
    });
    expect(onlyTeamManager.response.status).toBe(403);
    expect(onlyTeamManager.body.message).toBe('TB_PROJECT_MANAGEMENT_UNVERIFIED');

    h.setTokenScopes(['user:read', 'project:read', 'task:read']);
    await h.callback(await h.start('b'));
    const readOnlyMember = await h.post('admin/status-mapping/publish', 'b', {
      expected_revision: 1,
      request_id: 'mapping-matrix-read-only',
      status_map: statusMap,
    });
    expect(readOnlyMember.response.status).toBe(403);
    expect(readOnlyMember.body.message).toBe('TB_PROJECT_MANAGEMENT_UNVERIFIED');

    h.setTokenScopes(['user:read', 'project:read', 'task:read', 'task:write']);
    await h.callback(await h.start('b'));
    const taskEditor = await h.post('admin/status-mapping/publish', 'b', {
      expected_revision: 1,
      request_id: 'mapping-matrix-task-editor',
      status_map: statusMap,
    });
    expect(taskEditor.response.status).toBe(403);
    expect(taskEditor.body.message).toBe('TB_PROJECT_MANAGEMENT_UNVERIFIED');

    const after = await h.post('status-mapping', 'a', {});
    expect(after.body.data).toMatchObject({
      published: true,
      revision: 1,
      status_map: statusMap,
    });
    const audit = await h.post('admin/status-mapping/audit', 'a', {});
    expect(audit.response.status).toBe(200);
    expect(audit.body.data!.items).toEqual([
      expect.objectContaining({
        request_id: 'mapping-matrix-published',
        result: 'applied',
        memhub_user_id: 'usr-a',
        before_revision: 0,
        after_revision: 1,
      }),
      expect.objectContaining({
        request_id: 'mapping-matrix-only-tb-manager',
        result: 'failed',
        memhub_user_id: 'usr-b',
        error_code: 'TB_MANAGEMENT_FORBIDDEN',
        before_revision: 1,
        after_revision: 1,
      }),
      expect.objectContaining({
        request_id: 'mapping-matrix-only-team-manager',
        result: 'failed',
        memhub_user_id: 'usr-b',
        error_code: 'TB_PROJECT_MANAGEMENT_UNVERIFIED',
        before_revision: 1,
        after_revision: 1,
      }),
      expect.objectContaining({
        request_id: 'mapping-matrix-read-only',
        result: 'failed',
        memhub_user_id: 'usr-b',
        error_code: 'TB_PROJECT_MANAGEMENT_UNVERIFIED',
        before_revision: 1,
        after_revision: 1,
      }),
      expect.objectContaining({
        request_id: 'mapping-matrix-task-editor',
        result: 'failed',
        memhub_user_id: 'usr-b',
        error_code: 'TB_PROJECT_MANAGEMENT_UNVERIFIED',
        before_revision: 1,
        after_revision: 1,
      }),
    ]);
  });

  it('rejects a request id reused by another team or member', async () => {
    const shared = mkdtempSync(join(tmpdir(), 'tb64-status-mapping-request-'));
    sharedDirectories.push(shared);
    const sharedTasks = [taskFixture({ id: 'mapping-shared', content: 'Mapping shared', tfsId: 'start' })];
    const first = createTeambitionHarness({
      scopes: [],
      writeEnabled: true,
      sharedTasks,
      sharedStoreDirectory: shared,
      projectManagers: { 'tb-a': [PROJECT], 'tb-b': [PROJECT] },
    });
    const second = createTeambitionHarness({
      scopes: [],
      writeEnabled: true,
      sharedTasks,
      sharedStoreDirectory: shared,
      teamId: 'team-b',
      projectManagers: { 'tb-b': [PROJECT] },
    });
    harnesses.push(first, second);
    await activate(first);
    await activate(second, 'team-b');
    await first.callback(await first.start('a'));
    await first.callback(await first.start('b'));
    await second.callback(await second.start('b'));
    for (const h of [first, second]) {
      h.setWorkflowStatuses('task-tb-a', ['start', 'dev', 'done', 'cancelled']);
      h.setWorkflowStatuses('task-tb-b', ['start', 'dev', 'done', 'cancelled']);
      h.setWorkflowStatuses('mapping-shared', ['start', 'dev', 'done', 'cancelled']);
    }
    const statusMap = {
      start: 'todo',
      dev: 'in_progress',
      done: 'done',
      cancelled: 'cancelled',
    };

    const published = await first.post('admin/status-mapping/publish', 'a', {
      expected_revision: 0,
      request_id: 'mapping-request-reuse',
      status_map: statusMap,
    });
    expect(published.response.status).toBe(200);

    const sameTeamOtherMember = await first.post('admin/status-mapping/publish', 'b', {
      expected_revision: 0,
      request_id: 'mapping-request-reuse',
      status_map: statusMap,
    });
    expect(sameTeamOtherMember.response.status).toBe(409);
    expect(sameTeamOtherMember.body.message).toBe('TB_REQUEST_CONFLICT');

    const otherTeam = await second.post('admin/status-mapping/publish', 'b', {
      expected_revision: 0,
      request_id: 'mapping-request-reuse',
      status_map: statusMap,
    });
    expect(otherTeam.response.status).toBe(409);
    expect(otherTeam.body.message).toBe('TB_REQUEST_CONFLICT');

    const secondView = await second.post('status-mapping', 'b', {});
    expect(secondView.body.data).toMatchObject({
      published: true,
      revision: 1,
      status_map: statusMap,
    });
  });

  it('replays a failed publish when retry conditions later become valid', async () => {
    const h = createTeambitionHarness({
      scopes: [],
      writeEnabled: true,
      projectManagers: { 'tb-a': [PROJECT] },
    });
    harnesses.push(h);
    await activate(h);
    await h.callback(await h.start('a'));
    h.setWorkflowStatuses('task-tb-a', ['start', 'done', 'cancelled']);
    const input = {
      expected_revision: 0,
      request_id: 'mapping-failed-retry',
      status_map: {
        start: 'todo',
        dev: 'in_progress',
        done: 'done',
        cancelled: 'cancelled',
      },
    };

    const failed = await h.post('admin/status-mapping/publish', 'a', input);
    expect(failed.response.status).toBe(409);
    expect(failed.body.message).toBe('TB_STATUS_WORKFLOW_UNVERIFIED');

    h.setWorkflowStatuses('task-tb-a', ['start', 'dev', 'done', 'cancelled']);
    const replay = await h.post('admin/status-mapping/publish', 'a', input);
    expect(replay.response.status).toBe(409);
    expect(replay.body.message).toBe('TB_STATUS_WORKFLOW_UNVERIFIED');

    const view = await h.post('status-mapping', 'a', {});
    expect(view.body.data).toMatchObject({ published: false, revision: 0, status_map: {} });
    const audit = await h.post('admin/status-mapping/audit', 'a', {
      request_id: 'mapping-failed-retry',
    });
    expect(audit.response.status).toBe(200);
    expect(audit.body.data!.items).toHaveLength(1);
    expect(audit.body.data!.items[0]).toMatchObject({
      request_id: 'mapping-failed-retry',
      result: 'failed',
      error_code: 'TB_STATUS_WORKFLOW_UNVERIFIED',
    });
  });

  it('reports distinct reasons when workflow status verification fails', async () => {
    const h = createTeambitionHarness({
      scopes: [],
      writeEnabled: true,
      projectManagers: { 'tb-a': [PROJECT] },
    });
    harnesses.push(h);
    await activate(h);
    await h.callback(await h.start('a'));
    const input = {
      expected_revision: 0,
      status_map: {
        start: 'todo',
        dev: 'in_progress',
        done: 'done',
        cancelled: 'cancelled',
      },
    };

    h.removeTask('task-tb-a');
    const noTask = await h.post('admin/status-mapping/publish', 'a', {
      ...input,
      request_id: 'mapping-workflow-no-task',
    });
    expect(noTask.response.status).toBe(409);
    expect(noTask.body.message).toBe('TB_STATUS_WORKFLOW_UNVERIFIED');
    expect(noTask.body.data).toMatchObject({ reason: 'no_task_available' });

    h.upsertTask(taskFixture({ id: 'task-tb-a', content: 'Workflow task' }));
    h.setWorkflowStatuses('task-tb-a', [{}]);
    const unrecognizedShape = await h.post('admin/status-mapping/publish', 'a', {
      ...input,
      request_id: 'mapping-workflow-unrecognized',
    });
    expect(unrecognizedShape.response.status).toBe(409);
    expect(unrecognizedShape.body.message).toBe('TB_STATUS_WORKFLOW_UNVERIFIED');
    expect(unrecognizedShape.body.data).toMatchObject({ reason: 'status_shape_unrecognized' });

    h.setWorkflowStatuses('task-tb-a', ['start', 'done', 'cancelled']);
    const notOffered = await h.post('admin/status-mapping/publish', 'a', {
      ...input,
      request_id: 'mapping-workflow-not-offered',
    });
    expect(notOffered.response.status).toBe(409);
    expect(notOffered.body.message).toBe('TB_STATUS_WORKFLOW_UNVERIFIED');
    expect(notOffered.body.data).toMatchObject({
      reason: 'status_not_offered_by_workflow',
      missing_status_ids: ['dev'],
    });
  });

  it('publishes one mapping that both page-managed teams read', async () => {
    const shared = mkdtempSync(join(tmpdir(), 'tb64-status-mapping-'));
    sharedDirectories.push(shared);
    const sharedTasks = [taskFixture({ id: 'mapping-shared', content: 'Mapping shared', tfsId: 'start' })];
    const first = createTeambitionHarness({
      scopes: [],
      writeEnabled: true,
      sharedTasks,
      sharedStoreDirectory: shared,
      projectManagers: { 'tb-a': [PROJECT] },
    });
    const second = createTeambitionHarness({
      scopes: [],
      writeEnabled: true,
      sharedTasks,
      sharedStoreDirectory: shared,
      teamId: 'team-b',
    });
    harnesses.push(first, second);
    await activate(first);
    await activate(second, 'team-b');
    await first.callback(await first.start('a'));
    await second.callback(await second.start('b'));
    first.setWorkflowStatuses('task-tb-a', [
      'start',
      'dev',
      'joint',
      'done',
      'cancelled',
    ]);
    first.setWorkflowStatuses('mapping-shared', [
      'start',
      'dev',
      'joint',
      'done',
      'cancelled',
    ]);

    const published = await first.post('admin/status-mapping/publish', 'a', {
      expected_revision: 0,
      request_id: 'mapping-publish-001',
      status_map: {
        start: 'todo',
        dev: 'in_progress',
        joint: 'in_progress',
        done: 'done',
        cancelled: 'cancelled',
      },
    });
    expect(published.response.status).toBe(200);
    expect(published.body.data).toMatchObject({
      configured: true,
      can_manage: true,
      management_source: 'page',
      project_id: PROJECT,
      published: true,
      revision: 1,
      previous_revision: 0,
      status_map: {
        start: 'todo',
        dev: 'in_progress',
        joint: 'in_progress',
        done: 'done',
        cancelled: 'cancelled',
      },
    });

    const retry = await first.post('admin/status-mapping/publish', 'a', {
      expected_revision: 0,
      request_id: 'mapping-publish-001',
      status_map: {
        start: 'todo',
        dev: 'in_progress',
        joint: 'in_progress',
        done: 'done',
        cancelled: 'cancelled',
      },
    });
    expect(retry.response.status).toBe(200);
    expect(retry.body.data).toMatchObject({
      revision: 1,
      previous_revision: 0,
    });

    const firstView = await first.post('status-mapping', 'a', {});
    const secondView = await second.post('status-mapping', 'b', {});
    expect(firstView.body.data).toMatchObject({ revision: 1 });
    expect(secondView.body.data).toMatchObject({
      configured: true,
      project_id: PROJECT,
      published: true,
      revision: 1,
      status_map: published.body.data!.status_map,
    });

    const firstTask = await first.post('issue', 'a', {
      operation: 'get',
      agent_id: 'agent-a',
      teambition: { project_id: PROJECT, external_id: 'mapping-shared' },
    });
    const secondTask = await second.post('issue', 'b', {
      operation: 'get',
      agent_id: 'agent-b',
      teambition: { project_id: PROJECT, external_id: 'mapping-shared' },
    });
    expect(firstTask.response.status).toBe(200);
    expect(secondTask.response.status).toBe(200);
    expect(firstTask.body.data!.external).toMatchObject({ mapped_stage: 'todo' });
    expect(secondTask.body.data!.external).toMatchObject({ mapped_stage: 'todo' });
  });

  it('rejects a concurrent publish after the first writer advances the revision', async () => {
    const shared = mkdtempSync(join(tmpdir(), 'tb64-status-mapping-concurrent-'));
    sharedDirectories.push(shared);
    const first = createTeambitionHarness({
      scopes: [],
      writeEnabled: true,
      sharedStoreDirectory: shared,
      projectManagers: { 'tb-a': [PROJECT] },
    });
    const second = createTeambitionHarness({
      scopes: [],
      writeEnabled: true,
      sharedStoreDirectory: shared,
      projectManagers: { 'tb-b': [PROJECT] },
      teamId: 'team-b',
    });
    harnesses.push(first, second);
    await activate(first);
    await activate(second, 'team-b');
    await first.callback(await first.start('a'));
    await second.callback(await second.start('b'));
    for (const h of [first, second]) {
      h.setWorkflowStatuses('task-tb-a', ['start', 'dev', 'joint', 'done', 'cancelled']);
      h.setWorkflowStatuses('task-tb-b', ['start', 'dev', 'joint', 'done', 'cancelled']);
    }
    const statusMap = {
      start: 'todo',
      dev: 'in_progress',
      joint: 'in_progress',
      done: 'done',
      cancelled: 'cancelled',
    };

    const [left, right] = await Promise.all([
      first.post('admin/status-mapping/publish', 'a', {
        expected_revision: 0,
        request_id: 'mapping-concurrent-a',
        status_map: statusMap,
      }),
      second.post('admin/status-mapping/publish', 'b', {
        expected_revision: 0,
        request_id: 'mapping-concurrent-b',
        status_map: statusMap,
      }),
    ]);

    const responses = [left, right];
    expect(responses.map((result) => result.response.status).sort()).toEqual([200, 409]);
    const winner = responses.find((result) => result.response.status === 200)!;
    const loser = responses.find((result) => result.response.status === 409)!;
    expect(loser.body.message).toBe('TB_STATUS_MAPPING_CHANGED');
    expect(winner.body.data).toMatchObject({ revision: 1, previous_revision: 0 });

    const firstAudit = await first.post('admin/status-mapping/audit', 'a', {});
    const secondAudit = await second.post('admin/status-mapping/audit', 'b', {});
    expect(firstAudit.response.status).toBe(200);
    expect(secondAudit.response.status).toBe(200);
    expect(firstAudit.body.data!.items).toHaveLength(1);
    expect(secondAudit.body.data!.items).toHaveLength(1);
    const applied = firstAudit.body.data!.items.find((item) => item.result === 'applied') ??
      secondAudit.body.data!.items.find((item) => item.result === 'applied')!;
    const failed = firstAudit.body.data!.items.find((item) => item.result === 'failed') ??
      secondAudit.body.data!.items.find((item) => item.result === 'failed')!;
    expect(applied).toMatchObject({
      action: 'publish',
      before_revision: 0,
      after_revision: 1,
    });
    expect(failed).toMatchObject({
      action: 'publish',
      error_code: 'TB_STATUS_MAPPING_CHANGED',
    });
    expect(JSON.stringify(firstAudit.body.data)).not.toContain('access');
    expect(JSON.stringify(secondAudit.body.data)).not.toContain('access');
  });

  it('marks a team default inactive when a revised shared mapping removes its status', async () => {
    const h = createTeambitionHarness({
      scopes: [],
      writeEnabled: true,
      projectManagers: { 'tb-a': [PROJECT] },
    });
    harnesses.push(h);
    await activate(h);
    await h.callback(await h.start('a'));
    h.setWorkflowStatuses('task-tb-a', ['start', 'dev', 'joint', 'done', 'cancelled']);
    const first = await h.post('admin/status-mapping/publish', 'a', {
      expected_revision: 0,
      request_id: 'mapping-default-first',
      status_map: {
        start: 'todo',
        dev: 'in_progress',
        joint: 'in_progress',
        done: 'done',
        cancelled: 'cancelled',
      },
    });
    expect(first.response.status).toBe(200);
    const setDefault = await h.post('admin/status-defaults', 'a', {
      stage: 'in_progress',
      status_id: 'dev',
    });
    expect(setDefault.response.status).toBe(200);

    const revised = await h.post('admin/status-mapping/publish', 'a', {
      expected_revision: 1,
      request_id: 'mapping-default-revised',
      status_map: {
        start: 'todo',
        joint: 'in_progress',
        done: 'done',
        cancelled: 'cancelled',
      },
    });
    expect(revised.response.status).toBe(200);

    const defaults = await h.post('status-defaults', 'a', {});
    const stage = (defaults.body.data!.stages as Array<{
      stage: string;
      candidates: string[];
      default_status_id: string | null;
      default_effective: boolean;
    }>).find((item) => item.stage === 'in_progress')!;
    expect(stage).toEqual({
      stage: 'in_progress',
      candidates: ['joint'],
      default_status_id: 'dev',
      default_effective: false,
      resolution: 'unique_candidate',
    });
  });

  it('keeps a deployment-managed team out of the shared publisher', async () => {
    const h = createTeambitionHarness({
      writeEnabled: true,
      projectManagers: { 'tb-a': [PROJECT] },
      scopes: [{
        teamId: TEAM,
        organizationId: ORG,
        projectIds: [PROJECT],
        statusMap: { start: 'todo', done: 'done', cancelled: 'cancelled' },
      }],
    });
    harnesses.push(h);
    await h.callback(await h.start('a'));

    const result = await h.post('admin/status-mapping/publish', 'a', {
      expected_revision: 0,
      request_id: 'mapping-deployment',
      status_map: { start: 'todo', done: 'done', cancelled: 'cancelled' },
    });

    expect(result.response.status).toBe(409);
    expect(result.body.message).toBe('TB_STATUS_MAPPING_PAGE_MANAGED_REQUIRED');
    const view = await h.post('status-mapping', 'a', {});
    expect(view.body.data).toMatchObject({
      management_source: 'deployment',
      published: false,
      status_map: { start: 'todo', done: 'done', cancelled: 'cancelled' },
    });
  });
});
