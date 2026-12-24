import { afterEach, describe, expect, it } from 'vitest';
import {
  ORG,
  PROJECT,
  TEAM,
  createTeambitionHarness,
  taskFixture,
  type TeambitionHarness,
} from './harness.js';

const harnesses: TeambitionHarness[] = [];

const SCOPE = {
  teamId: TEAM,
  organizationId: ORG,
  projectIds: [PROJECT],
  defaultProjectId: PROJECT,
  statusMap: {
    start: 'todo',
    dev: 'in_progress',
    done: 'done',
    cancelled: 'cancelled',
  },
};

const OTHER_PROJECT = 'project-other';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function statusNamesResult(view: { body: { data?: unknown } }) {
  return view.body.data as {
    project_id: string | null;
    status_names: Record<string, string>;
  };
}

async function connected(
  scopes: Parameters<typeof createTeambitionHarness>[0]['scopes'] = [SCOPE],
): Promise<TeambitionHarness> {
  const h = createTeambitionHarness({ writeEnabled: true, scopes });
  harnesses.push(h);
  h.removeTask('task-tb-a');
  h.removeTask('task-tb-b');
  const response = await h.callback(await h.start('a'));
  expect(response.headers.get('location')).toBe('/#/?teambition=connected');
  return h;
}

afterEach(() => {
  for (const h of harnesses.splice(0)) h.dispose();
});

describe('Teambition status names', () => {
  it('does not query any project when no default project is configured', async () => {
    const h = createTeambitionHarness({
      writeEnabled: true,
      scopes: [{ ...SCOPE, defaultProjectId: undefined }],
    });
    harnesses.push(h);
    h.upsertTask(taskFixture({ id: 'status-task-no-default', projectId: PROJECT, tfsId: 'start' }));
    h.setWorkflowStatuses('status-task-no-default', [
      { id: 'start', kind: 'start', name: '未完成', taskflowId: 'flow-no-default' },
    ]);

    const result = await h.post('status-names', 'a', {});

    expect(result.response.status).toBe(200);
    expect(statusNamesResult(result)).toEqual({ project_id: null, status_names: {} });
    expect(h.mcpCalls).toEqual([]);
  });

  it('does not access Teambition before the caller has a personal grant', async () => {
    const h = createTeambitionHarness({ writeEnabled: true, scopes: [SCOPE] });
    harnesses.push(h);
    h.upsertTask(taskFixture({ id: 'status-task-unauthorized', projectId: PROJECT, tfsId: 'start' }));
    h.setWorkflowStatuses('status-task-unauthorized', [
      { id: 'start', kind: 'start', name: '未完成', taskflowId: 'flow-unauthorized' },
    ]);

    const result = await h.post('status-names', 'a', {});

    expect(result.response.status).toBe(200);
    expect(statusNamesResult(result)).toEqual({ project_id: PROJECT, status_names: {} });
    expect(h.mcpCalls).toEqual([]);
  });

  it('returns workflow names for the current project only', async () => {
    const h = await connected();
    for (let index = 1; index <= 6; index += 1) {
      h.upsertTask(taskFixture({
        id: `status-task-${index}`,
        projectId: PROJECT,
        content: `Status task ${index}`,
        tfsId: 'start',
      }));
    }
    h.upsertTask(taskFixture({
      id: 'status-task-cross-project',
      projectId: OTHER_PROJECT,
      content: 'Cross-project status task',
      tfsId: 'start',
    }));
    for (let index = 1; index <= 6; index += 1) {
      h.setWorkflowStatuses(`status-task-${index}`, [
        { id: 'start', kind: 'start', name: '未完成', taskflowId: `flow-${index}` },
        { id: 'dev', kind: 'normal', name: '进行中', taskflowId: `flow-${index}` },
        { id: 'done', kind: 'end', name: '已完成', taskflowId: `flow-${index}` },
      ]);
    }
    h.setWorkflowStatuses('status-task-cross-project', [
      { id: 'cross', kind: 'normal', name: '跨项目状态', taskflowId: 'flow-cross' },
    ]);

    const result = await h.post('status-names', 'a', {});

    expect(result.response.status).toBe(200);
    expect(result.body.code).toBe(0);
    expect(statusNamesResult(result)).toEqual({
      project_id: PROJECT,
      status_names: {
        start: '未完成',
        dev: '进行中',
        done: '已完成',
      },
    });
    const tfsQueries = h.mcpCalls.filter((call) => call.tool === 'teambition.task.tfs-query');
    expect(tfsQueries).toHaveLength(5);
    expect(tfsQueries.every((call) => call.args.taskId !== 'status-task-cross-project')).toBe(true);
    expect(tfsQueries.every((call) => call.token === 'access-a')).toBe(true);
    expect(h.mcpCalls.some((call) => call.tool === 'teambition.task.tfs-available')).toBe(false);
    expect(h.mcpCalls.some((call) => call.tool === 'teambition.task.update-status')).toBe(false);
  });

  it('keeps names from other samples when one response is non-200', async () => {
    const h = await connected();
    h.upsertTask(taskFixture({ id: 'status-bad', projectId: PROJECT, tfsId: 'start' }));
    h.upsertTask(taskFixture({ id: 'status-good', projectId: PROJECT, tfsId: 'start' }));
    h.setWorkflowStatuses('status-bad', [
      { id: 'bad', kind: 'normal', name: '坏响应', taskflowId: 'flow-bad' },
    ]);
    h.setWorkflowStatuses('status-good', [
      { id: 'good', kind: 'normal', name: '好响应', taskflowId: 'flow-good' },
    ]);
    h.setWorkflowStatusResponseCode('status-bad', 500);

    const result = await h.post('status-names', 'a', {});

    expect(result.response.status).toBe(200);
    expect(statusNamesResult(result)).toEqual({
      project_id: PROJECT,
      status_names: { good: '好响应' },
    });
  });

  it('keeps names from other samples when one query fails', async () => {
    const h = await connected();
    h.upsertTask(taskFixture({ id: 'status-failed', projectId: PROJECT, tfsId: 'start' }));
    h.upsertTask(taskFixture({ id: 'status-survivor', projectId: PROJECT, tfsId: 'start' }));
    h.setWorkflowStatuses('status-failed', [
      { id: 'failed', kind: 'normal', name: '失败状态', taskflowId: 'flow-failed' },
    ]);
    h.setWorkflowStatuses('status-survivor', [
      { id: 'survivor', kind: 'normal', name: '保留状态', taskflowId: 'flow-survivor' },
    ]);
    h.failNext.set('teambition.task.tfs-query', 'timeout');

    const result = await h.post('status-names', 'a', {});

    expect(result.response.status).toBe(200);
    expect(statusNamesResult(result)).toEqual({
      project_id: PROJECT,
      status_names: { survivor: '保留状态' },
    });
    const calls = h.mcpCalls.filter((call) => call.tool === 'teambition.task.tfs-query');
    expect(calls).toHaveLength(2);
  });

  it('reads the task page through Core listTasks validation', async () => {
    const h = await connected();
    h.upsertTask(taskFixture({ id: 'status-direct', projectId: PROJECT, tfsId: 'start' }));
    h.setWorkflowStatuses('status-direct', [
      { id: 'start', kind: 'start', name: '未完成', taskflowId: 'flow-direct' },
    ]);
    const userMeCallsAfterAuthorization = h.mcpCalls
      .filter((call) => call.tool === 'teambition.user.me').length;

    const result = await h.post('status-names', 'a', {});

    expect(result.response.status).toBe(200);
    expect(statusNamesResult(result)).toEqual({
      project_id: PROJECT,
      status_names: { start: '未完成' },
    });
    expect(userMeCallsAfterAuthorization).toBe(1);
    const userMeCallsDuringStatusNames = h.mcpCalls
      .filter((call) => call.tool === 'teambition.user.me').length -
      userMeCallsAfterAuthorization;
    expect(userMeCallsDuringStatusNames).toBe(2);
    const taskPage = h.mcpCalls.find((call) => call.tool === 'teambition.project.task-query');
    expect(taskPage?.args).toEqual({ projectId: PROJECT, pageSize: 100 });
    expect(taskPage?.token).toBe('access-a');
  });

  it('combines workflows until the configured mapping is covered', async () => {
    const h = await connected();
    h.upsertTask(taskFixture({ id: 'status-workflow-a', projectId: PROJECT, tfsId: 'start' }));
    h.upsertTask(taskFixture({ id: 'status-workflow-b', projectId: PROJECT, tfsId: 'done' }));
    h.setWorkflowStatuses('status-workflow-a', [
      { id: 'start', kind: 'start', name: '未完成', taskflowId: 'flow-a' },
      { id: 'dev', kind: 'normal', name: '进行中', taskflowId: 'flow-a' },
    ]);
    h.setWorkflowStatuses('status-workflow-b', [
      { id: 'done', kind: 'end', name: '已完成', taskflowId: 'flow-b' },
      { id: 'cancelled', kind: 'end', name: '已取消', taskflowId: 'flow-b' },
    ]);

    const result = await h.post('status-names', 'a', {});

    expect(result.response.status).toBe(200);
    expect(statusNamesResult(result)).toEqual({
      project_id: PROJECT,
      status_names: {
        start: '未完成',
        dev: '进行中',
        done: '已完成',
        cancelled: '已取消',
      },
    });
    const queriedTaskIds = h.mcpCalls
      .filter((call) => call.tool === 'teambition.task.tfs-query')
      .map((call) => call.args.taskId);
    expect(queriedTaskIds).toEqual(['status-workflow-a', 'status-workflow-b']);
  });

  it('keeps other workflows visible when no status mapping is configured', async () => {
    const h = await connected([{ ...SCOPE, statusMap: {} }]);
    h.upsertTask(taskFixture({ id: 'status-no-map-a', projectId: PROJECT, tfsId: 'start' }));
    h.upsertTask(taskFixture({ id: 'status-no-map-b', projectId: PROJECT, tfsId: 'custom' }));
    h.setWorkflowStatuses('status-no-map-a', [
      { id: 'start', kind: 'start', name: '未完成', taskflowId: 'flow-no-map-a' },
      { id: 'dev', kind: 'normal', name: '进行中', taskflowId: 'flow-no-map-a' },
    ]);
    h.setWorkflowStatuses('status-no-map-b', [
      { id: 'custom', kind: 'normal', name: '自定义状态', taskflowId: 'flow-no-map-b' },
      { id: 'review', kind: 'normal', name: '评审中', taskflowId: 'flow-no-map-b' },
    ]);

    const result = await h.post('status-names', 'a', {});

    expect(result.response.status).toBe(200);
    expect(statusNamesResult(result)).toEqual({
      project_id: PROJECT,
      status_names: {
        start: '未完成',
        dev: '进行中',
        custom: '自定义状态',
        review: '评审中',
      },
    });
  });

  it('keeps every sampled task id defined when only one fill slot remains', async () => {
    const h = await connected();
    const currentStatuses = ['start', 'dev', 'done', 'cancelled'];
    for (const [index, tfsId] of currentStatuses.entries()) {
      h.upsertTask(taskFixture({
        id: `status-boundary-${index}`,
        projectId: PROJECT,
        tfsId,
      }));
    }
    h.upsertTask(taskFixture({ id: 'status-boundary-fill-a', projectId: PROJECT, tfsId: 'start' }));
    h.upsertTask(taskFixture({ id: 'status-boundary-fill-b', projectId: PROJECT, tfsId: 'start' }));
    for (let index = 0; index < 6; index += 1) {
      h.setWorkflowStatuses(`status-boundary-${index === 4 ? 'fill-a' : index === 5 ? 'fill-b' : index}`, [
        { id: 'start', kind: 'start', name: '未完成', taskflowId: 'flow-boundary' },
        { id: 'dev', kind: 'normal', name: '进行中', taskflowId: 'flow-boundary' },
        { id: 'done', kind: 'normal', name: '已完成', taskflowId: 'flow-boundary' },
        { id: 'cancelled', kind: 'normal', name: '已取消', taskflowId: 'flow-boundary' },
      ]);
    }

    const result = await h.post('status-names', 'a', {});

    expect(result.response.status).toBe(200);
    const queriedTaskIds = h.mcpCalls
      .filter((call) => call.tool === 'teambition.task.tfs-query')
      .map((call) => call.args.taskId);
    expect(queriedTaskIds).toHaveLength(5);
    expect(queriedTaskIds.every((taskId) => typeof taskId === 'string' && !!taskId)).toBe(true);
    expect(statusNamesResult(result).status_names).toMatchObject({
      start: '未完成',
      dev: '进行中',
      done: '已完成',
      cancelled: '已取消',
    });
  });

  it('returns an adequate workflow without waiting for a slow sample', async () => {
    const h = await connected();
    h.upsertTask(taskFixture({ id: 'status-slow', projectId: PROJECT, tfsId: 'start' }));
    h.upsertTask(taskFixture({ id: 'status-fast', projectId: PROJECT, tfsId: 'start' }));
    const completeWorkflow = [
      { id: 'start', kind: 'start', name: '未完成', taskflowId: 'flow-slow' },
      { id: 'dev', kind: 'normal', name: '进行中', taskflowId: 'flow-slow' },
      { id: 'done', kind: 'end', name: '已完成', taskflowId: 'flow-slow' },
      { id: 'cancelled', kind: 'end', name: '已取消', taskflowId: 'flow-slow' },
    ];
    h.setWorkflowStatuses('status-slow', completeWorkflow);
    h.setWorkflowStatuses('status-fast', completeWorkflow);

    let releaseSlow: (() => void) | undefined;
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    h.beforeTool.set('teambition.task.tfs-query', async () => {
      const call = h.mcpCalls[h.mcpCalls.length - 1]!;
      if (call.args.taskId === 'status-slow') await slowGate;
    });

    const request = h.post('status-names', 'a', {});
    const result = await Promise.race([request, sleep(250).then(() => null)]);

    releaseSlow?.();
    await request;
    await sleep(10);
    expect(result).not.toBeNull();
    expect(result?.response.status).toBe(200);
    expect(result ? statusNamesResult(result) : null).toMatchObject({
      project_id: PROJECT,
      status_names: {
        start: '未完成',
        dev: '进行中',
        done: '已完成',
        cancelled: '已取消',
      },
    });
  });
});
