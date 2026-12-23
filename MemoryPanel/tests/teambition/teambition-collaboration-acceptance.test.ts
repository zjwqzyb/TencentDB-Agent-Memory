import { readFileSync, writeFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ORG,
  PROJECT,
  TEAM,
  createTeambitionHarness,
  type HarnessOptions,
  type HarnessUser,
  type TeambitionHarness,
} from './harness.js';

const harnesses: TeambitionHarness[] = [];
const STATUS_SCOPE = {
  teamId: TEAM,
  organizationId: ORG,
  projectIds: [PROJECT],
  statusMap: {
    start: 'todo',
    doing: 'in_progress',
    done: 'done',
    cancelled: 'cancelled',
  },
};

let requestCounter = 0;
function requestId(prefix: string): string {
  requestCounter += 1;
  return `${prefix}-${requestCounter}`;
}

async function connected(options: HarnessOptions = {}): Promise<TeambitionHarness> {
  const h = createTeambitionHarness(options);
  harnesses.push(h);
  for (const user of ['a', 'b'] as HarnessUser[]) {
    const response = await h.callback(await h.start(user));
    expect(response.headers.get('location')).toBe('/#/?teambition=connected');
  }
  return h;
}

async function createTask(h: TeambitionHarness, title: string, extra: Record<string, unknown> = {}) {
  const result = await h.post('issue', 'a', {
    operation: 'create',
    agent_id: 'agent-a',
    teambition: { project_id: PROJECT },
    title,
    issue: { stage: 'todo' },
    request_id: requestId('create'),
    ...extra,
  });
  expect(result.response.status).toBe(200);
  return result.body.data!;
}

async function prepare(
  h: TeambitionHarness,
  taskId: string,
  acceptance: Array<{ text: string; done: boolean }>,
) {
  const result = await h.post('issue', 'a', {
    operation: 'prepare',
    agent_id: 'agent-a',
    task_id: taskId,
    issue: {
      kind: 'enhancement',
      triage: 'ready-for-agent',
      stage: 'todo',
      acceptance,
    },
    request_id: requestId('prepare'),
  });
  expect(result.response.status).toBe(200);
}

async function claim(h: TeambitionHarness, taskId: string) {
  const result = await h.post('issue', 'a', {
    operation: 'claim',
    agent_id: 'agent-a',
    task_id: taskId,
    expected_revision: 0,
    request_id: requestId('claim'),
  });
  expect(result.response.status).toBe(200);
  expect(result.body.data!.work_item!.revision).toBe(1);
}

function commentCalls(h: TeambitionHarness): number {
  return h.mcpCalls.filter((call) => call.tool === 'teambition.task.comment').length;
}

afterEach(() => {
  for (const h of harnesses.splice(0)) h.dispose();
});

describe('Teambition acceptance failure, close and write-back timeout', () => {
  it('refuses incomplete, reduced and evidence-free acceptance without writing to Teambition', async () => {
    const h = await connected({ writeEnabled: true, scopes: [STATUS_SCOPE] });
    const created = await createTask(h, 'Acceptance failures');
    const taskId = created.task_id as string;
    await prepare(h, taskId, [
      { text: 'ITEM-ONE', done: false },
      { text: 'ITEM-TWO', done: false },
    ]);
    await claim(h, taskId);
    const before = commentCalls(h);

    const notDone = await h.post('issue', 'a', {
      operation: 'complete',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: 1,
      issue: {
        acceptance: [
          { text: 'ITEM-ONE', done: true },
          { text: 'ITEM-TWO', done: false },
        ],
        evidence: 'evidence',
      },
      request_id: requestId('complete-not-done'),
    });
    expect(notDone.response.status).toBe(409);
    expect(notDone.body.message).toBe('TB_ACCEPTANCE_INCOMPLETE');

    const reduced = await h.post('issue', 'a', {
      operation: 'complete',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: 1,
      issue: {
        acceptance: [{ text: 'ITEM-ONE', done: true }],
        evidence: 'evidence',
      },
      request_id: requestId('complete-reduced'),
    });
    expect(reduced.response.status).toBe(409);
    expect(reduced.body.message).toBe('TB_ACCEPTANCE_INCOMPLETE');

    const noEvidence = await h.post('issue', 'a', {
      operation: 'complete',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: 1,
      issue: {
        acceptance: [
          { text: 'ITEM-ONE', done: true },
          { text: 'ITEM-TWO', done: true },
        ],
        evidence: '',
      },
      request_id: requestId('complete-no-evidence'),
    });
    expect(noEvidence.response.status).toBe(409);
    expect(noEvidence.body.message).toBe('TB_EVIDENCE_REQUIRED');
    expect(commentCalls(h)).toBe(before);
    expect(h.comments.get(created.external!.external_id as string) ?? []).toHaveLength(0);

    const accepted = await h.post('issue', 'a', {
      operation: 'complete',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: 1,
      issue: {
        acceptance: [
          { text: 'ITEM-ONE', done: true },
          { text: 'ITEM-TWO', done: true },
        ],
        evidence: 'evidence',
      },
      request_id: requestId('complete-ok'),
    });
    expect(accepted.response.status).toBe(200);
    expect(accepted.body.data!.acceptance!.writeback.state).toBe('applied');
  });

  it('refuses a task closed manually in Teambition and keeps the remote closure separate', async () => {
    const h = await connected({ writeEnabled: true, scopes: [STATUS_SCOPE] });
    const created = await createTask(h, 'Manual close');
    const taskId = created.task_id as string;
    const externalId = created.external!.external_id as string;
    await prepare(h, taskId, [{ text: 'ITEM', done: false }]);
    await claim(h, taskId);
    h.setTaskStatus(externalId, { isDone: true, tfsId: 'done' });
    const before = commentCalls(h);

    const refused = await h.post('issue', 'a', {
      operation: 'complete',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: 1,
      issue: {
        acceptance: [{ text: 'ITEM', done: true }],
        evidence: 'evidence',
      },
      request_id: requestId('complete-closed'),
    });
    expect(refused.response.status).toBe(409);
    expect(refused.body.message).toBe('TB_TASK_CLOSED');
    expect((refused.body.data as { remote_done?: boolean }).remote_done).toBe(true);
    expect(commentCalls(h)).toBe(before);

    const trace = await h.post('trace', 'a', { task_id: taskId, agent_id: 'agent-a' });
    expect(trace.response.status).toBe(200);
    expect(trace.body.data!.acceptance).toBeNull();
    expect(trace.body.data!.trace!.acceptances).toHaveLength(0);
  });

  it('records an indeterminate write-back and reconciles a repeated request without resending', async () => {
    const h = await connected({ writeEnabled: true, scopes: [STATUS_SCOPE] });
    const created = await createTask(h, 'Write-back timeout');
    const taskId = created.task_id as string;
    await prepare(h, taskId, [{ text: 'ITEM', done: false }]);
    await claim(h, taskId);
    h.failNext.set('teambition.task.comment', 'timeout');
    const body = {
      operation: 'complete',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: 1,
      issue: {
        acceptance: [{ text: 'ITEM', done: true }],
        evidence: 'RAW-SECRET-EVIDENCE',
      },
      request_id: 'timeout-complete',
    };

    const first = await h.post('issue', 'a', body);
    expect(first.response.status).toBe(200);
    expect(first.body.data!.acceptance!.writeback.state).toBe('indeterminate');
    expect(first.body.data!.warnings).toContain('TB_WRITE_INDETERMINATE');
    expect(commentCalls(h)).toBe(1);

    const retry = await h.post('issue', 'a', body);
    expect(retry.response.status).toBe(200);
    expect(retry.body.data!.acceptance!.writeback.state).toBe('indeterminate');
    expect(commentCalls(h)).toBe(1);

    const readBack = await h.post('issue', 'a', {
      operation: 'get',
      agent_id: 'agent-a',
      task_id: taskId,
    });
    expect(readBack.response.status).toBe(200);
    expect(readBack.body.data!.acceptance!.writeback.state).toBe('indeterminate');
    const trace = await h.post('trace', 'a', { task_id: taskId, agent_id: 'agent-a' });
    expect(trace.body.data!.trace!.acceptances[0]!.writeback).toBe('indeterminate');
    expect(h.comments.get(created.external!.external_id as string) ?? []).toHaveLength(0);
  });

  it('restores the local completion after a crash before the final save', async () => {
    const h = await connected({ writeEnabled: true, scopes: [STATUS_SCOPE] });
    const created = await createTask(h, 'Crash before completion save');
    const taskId = created.task_id as string;
    await prepare(h, taskId, [{ text: 'ITEM', done: false }]);
    await claim(h, taskId);
    const requestId = 'complete-crash-before-save';
    const body = {
      operation: 'complete',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: 1,
      issue: {
        acceptance: [{ text: 'ITEM', done: true }],
        evidence: 'evidence',
      },
      request_id: requestId,
    };

    const completed = await h.post('issue', 'a', body);
    expect(completed.response.status).toBe(200);
    const commentWritesBefore = commentCalls(h);
    const statusWritesBefore = h.mcpCalls.filter(
      (call) => call.tool === 'teambition.task.update-status',
    ).length;

    const stored = JSON.parse(readFileSync(h.config.collaborationStorePath, 'utf8')) as {
      acceptances: Array<{ taskId: string; requestId: string }>;
      claims: Array<{ taskId: string; agentId: string; teamId: string; state: string; updatedAt: string }>;
      workItems: Array<{
        taskId: string;
        stage: string;
        acceptance: Array<{ text: string; done: boolean }>;
        revision: number;
        updatedAt: string;
      }>;
      operations: Array<{
        requestId: string;
        state: string;
        marker?: string;
        reconciliation?: unknown;
        resultRef?: unknown;
      }>;
    };
    const receipt = stored.operations.find((item) => item.requestId === requestId)!;
    receipt.state = 'pending';
    delete receipt.marker;
    delete receipt.reconciliation;
    delete receipt.resultRef;
    stored.acceptances = stored.acceptances.filter(
      (item) => !(item.taskId === taskId && item.requestId === requestId),
    );
    const storedClaim = stored.claims.find(
      (item) => item.taskId === taskId && item.agentId === 'agent-a',
    )!;
    storedClaim.state = 'claimed';
    storedClaim.updatedAt = storedClaim.updatedAt;
    const workItem = stored.workItems.find((item) => item.taskId === taskId)!;
    workItem.stage = 'todo';
    workItem.acceptance = workItem.acceptance.map((item) => ({ ...item, done: false }));
    workItem.revision = 1;
    workItem.updatedAt = workItem.updatedAt;
    writeFileSync(h.config.collaborationStorePath, JSON.stringify(stored));
    h.restart({ writeEnabled: true, scopes: [STATUS_SCOPE] });

    const retry = await h.post('issue', 'a', body);
    expect(retry.response.status).toBe(200);
    expect(commentCalls(h)).toBe(commentWritesBefore);
    expect(
      h.mcpCalls.filter((call) => call.tool === 'teambition.task.update-status'),
    ).toHaveLength(statusWritesBefore);

    const after = await h.post('issue', 'a', {
      operation: 'get',
      agent_id: 'agent-a',
      task_id: taskId,
    });
    expect(after.response.status).toBe(200);
    expect(after.body.data!.acceptance!.writeback.state).toBe('applied');
    expect(after.body.data!.work_item).toMatchObject({ stage: 'done', revision: 2 });
  });

  it('keeps a crashed completion unknown when the current claim is newer than the receipt', async () => {
    const h = await connected({ writeEnabled: true, scopes: [STATUS_SCOPE] });
    const created = await createTask(h, 'Crash with replaced claim');
    const taskId = created.task_id as string;
    await prepare(h, taskId, [{ text: 'ITEM', done: false }]);
    await claim(h, taskId);
    const requestId = 'complete-crash-new-claim';
    const body = {
      operation: 'complete',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: 1,
      issue: {
        acceptance: [{ text: 'ITEM', done: true }],
        evidence: 'evidence',
      },
      request_id: requestId,
    };
    const completed = await h.post('issue', 'a', body);
    expect(completed.response.status).toBe(200);
    const commentWritesBefore = commentCalls(h);

    const stored = JSON.parse(readFileSync(h.config.collaborationStorePath, 'utf8')) as {
      acceptances: Array<{ taskId: string; requestId: string }>;
      claims: Array<{ taskId: string; agentId: string; state: string; updatedAt: string }>;
      workItems: Array<{
        taskId: string;
        stage: string;
        acceptance: Array<{ text: string; done: boolean }>;
        revision: number;
      }>;
      operations: Array<{ requestId: string; state: string; updatedAt: string }>;
    };
    const receipt = stored.operations.find((item) => item.requestId === requestId)!;
    receipt.state = 'pending';
    stored.acceptances = stored.acceptances.filter(
      (item) => !(item.taskId === taskId && item.requestId === requestId),
    );
    const storedClaim = stored.claims.find(
      (item) => item.taskId === taskId && item.agentId === 'agent-a',
    )!;
    storedClaim.state = 'claimed';
    storedClaim.updatedAt = '2999-01-01T00:00:00.000Z';
    const workItem = stored.workItems.find((item) => item.taskId === taskId)!;
    workItem.stage = 'todo';
    workItem.acceptance = workItem.acceptance.map((item) => ({ ...item, done: false }));
    workItem.revision = 1;
    writeFileSync(h.config.collaborationStorePath, JSON.stringify(stored));
    h.restart({ writeEnabled: true, scopes: [STATUS_SCOPE] });

    const retry = await h.post('issue', 'a', body);
    expect(retry.response.status).toBe(409);
    expect(retry.body.message).toBe('TB_WRITE_INDETERMINATE');
    expect(retry.body.data).toMatchObject({ pending: ['claim'] });
    expect(commentCalls(h)).toBe(commentWritesBefore);
    const after = await h.post('issue', 'a', {
      operation: 'get',
      agent_id: 'agent-a',
      task_id: taskId,
    });
    expect(after.body.data!.acceptance).toBeNull();
    expect(after.body.data!.work_item!.stage).toBe('todo');
  });

  it('keeps a crashed completion unknown when a recorded status target is unconfirmed', async () => {
    const h = await connected({ writeEnabled: true, scopes: [STATUS_SCOPE] });
    const created = await createTask(h, 'Crash with unconfirmed status');
    const taskId = created.task_id as string;
    const externalId = created.external!.external_id as string;
    await prepare(h, taskId, [{ text: 'ITEM', done: false }]);
    await claim(h, taskId);
    const requestId = 'complete-crash-status-unconfirmed';
    const body = {
      operation: 'complete',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: 1,
      issue: {
        acceptance: [{ text: 'ITEM', done: true }],
        evidence: 'evidence',
      },
      request_id: requestId,
    };
    const completed = await h.post('issue', 'a', body);
    expect(completed.response.status).toBe(200);
    const commentWritesBefore = commentCalls(h);
    const statusWritesBefore = h.mcpCalls.filter(
      (call) => call.tool === 'teambition.task.update-status',
    ).length;

    const stored = JSON.parse(readFileSync(h.config.collaborationStorePath, 'utf8')) as {
      acceptances: Array<{ taskId: string; requestId: string }>;
      claims: Array<{ taskId: string; agentId: string; state: string; updatedAt: string }>;
      workItems: Array<{
        taskId: string;
        stage: string;
        acceptance: Array<{ text: string; done: boolean }>;
        revision: number;
      }>;
      operations: Array<{
        requestId: string;
        state: string;
        intent?: { statusId?: string };
        reconciliation?: unknown;
        resultRef?: unknown;
      }>;
    };
    const receipt = stored.operations.find((item) => item.requestId === requestId)!;
    receipt.state = 'pending';
    delete receipt.reconciliation;
    delete receipt.resultRef;
    stored.acceptances = stored.acceptances.filter(
      (item) => !(item.taskId === taskId && item.requestId === requestId),
    );
    const storedClaim = stored.claims.find(
      (item) => item.taskId === taskId && item.agentId === 'agent-a',
    )!;
    storedClaim.state = 'claimed';
    const workItem = stored.workItems.find((item) => item.taskId === taskId)!;
    workItem.stage = 'todo';
    workItem.acceptance = workItem.acceptance.map((item) => ({ ...item, done: false }));
    workItem.revision = 1;
    writeFileSync(h.config.collaborationStorePath, JSON.stringify(stored));
    h.setTaskStatus(externalId, { tfsId: 'start', isDone: false, accomplishTime: '' });
    h.restart({ writeEnabled: true, scopes: [STATUS_SCOPE] });

    const retry = await h.post('issue', 'a', body);
    expect(retry.response.status).toBe(200);
    expect(retry.body.data!.acceptance!.transition).toMatchObject({
      state: 'indeterminate',
      status_id: 'done',
    });
    expect(commentCalls(h)).toBe(commentWritesBefore);
    expect(
      h.mcpCalls.filter((call) => call.tool === 'teambition.task.update-status'),
    ).toHaveLength(statusWritesBefore);

    const trace = await h.post('trace', 'a', { task_id: taskId, agent_id: 'agent-a' });
    expect(trace.body.data!.trace.operations).toContainEqual(
      expect.objectContaining({ operation: 'complete', state: 'pending' }),
    );
  });

  it('keeps raw evidence and item text out of the Teambition summary and the operation receipt', async () => {
    const h = await connected({ writeEnabled: true, scopes: [STATUS_SCOPE] });
    const created = await createTask(h, 'Safe summary');
    const taskId = created.task_id as string;
    const externalId = created.external!.external_id as string;
    await prepare(h, taskId, [{ text: 'RAW-SECRET-ITEM', done: false }]);
    await claim(h, taskId);
    const completed = await h.post('issue', 'a', {
      operation: 'complete',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: 1,
      issue: {
        acceptance: [{ text: 'RAW-SECRET-ITEM', done: true }],
        evidence: 'RAW-SECRET-EVIDENCE token=abc',
      },
      request_id: 'safe-summary',
    });
    expect(completed.response.status).toBe(200);
    expect(completed.body.data!.acceptance!.writeback.state).toBe('applied');

    const summary = (h.comments.get(externalId) ?? []).at(-1)!.content;
    expect(summary).toContain('Memhub Agent 验收通过');
    expect(summary).toContain('验收项: 1/1');
    expect(summary).not.toContain('RAW-SECRET-ITEM');
    expect(summary).not.toContain('RAW-SECRET-EVIDENCE');
    expect(summary).not.toContain('token=abc');

    const stored = JSON.parse(readFileSync(h.config.collaborationStorePath, 'utf8')) as {
      operations: Array<Record<string, unknown>>;
      acceptances: Array<Record<string, unknown>>;
    };
    const receipt = stored.operations.find((item) => item.requestId === 'safe-summary')!;
    expect(JSON.stringify(receipt)).not.toContain('RAW-SECRET-ITEM');
    expect(JSON.stringify(receipt)).not.toContain('RAW-SECRET-EVIDENCE');
    expect(JSON.stringify(receipt)).not.toContain('token=abc');
    const acceptance = stored.acceptances.find(
      (item) => item.requestId === 'safe-summary',
    )!;
    expect(JSON.stringify(acceptance)).toContain('RAW-SECRET-EVIDENCE');
    expect(acceptance.summary).not.toContain('RAW-SECRET');
  });

  it('refuses completion after the remote task is deleted and keeps the local trace', async () => {
    const h = await connected({ writeEnabled: true, scopes: [STATUS_SCOPE] });
    const created = await createTask(h, 'Remote delete');
    const taskId = created.task_id as string;
    const externalId = created.external!.external_id as string;
    await prepare(h, taskId, [{ text: 'ITEM', done: false }]);
    await claim(h, taskId);
    h.removeTask(externalId);
    const before = commentCalls(h);

    const refused = await h.post('issue', 'a', {
      operation: 'complete',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: 1,
      issue: {
        acceptance: [{ text: 'ITEM', done: true }],
        evidence: 'evidence',
      },
      request_id: requestId('complete-deleted'),
    });
    expect(refused.response.status).toBe(404);
    expect(refused.body.message).toBe('TB_TASK_NOT_FOUND');
    expect(commentCalls(h)).toBe(before);

    const get = await h.post('issue', 'a', {
      operation: 'get',
      agent_id: 'agent-a',
      task_id: taskId,
    });
    expect(get.response.status).toBe(404);
    expect(get.body.message).toBe('TB_TASK_NOT_FOUND');

    const trace = await h.post('trace', 'a', { task_id: taskId, agent_id: 'agent-a' });
    expect(trace.response.status).toBe(200);
    expect(trace.body.data!.task_id).toBe(taskId);
  });

  it('creates a real child and transitions todo to in_progress to done', async () => {
    const h = await connected({ writeEnabled: true, scopes: [STATUS_SCOPE] });
    const parent = await createTask(h, 'Status parent');
    const parentTaskId = parent.task_id as string;
    const parentExternal = parent.external!.external_id as string;
    const child = await createTask(h, 'Status child', {
      issue: { stage: 'todo', parent_id: parentTaskId },
    });
    const childTaskId = child.task_id as string;
    const childExternal = child.external!.external_id as string;
    await prepare(h, childTaskId, [{ text: 'CHILD', done: false }]);
    // The view names the parent by the internal id that create/update accept.
    expect(child.issue!.parent_id).toBe(parentTaskId);
    expect(child.issue!.parent_id).toMatch(/^task-tb-[0-9a-f]{32}$/);
    expect(child.external!.executor_id).toBeNull();
    expect(
      h.tasks.get('tb-a')!.find((task) => task.id === childExternal)!.parentTaskId,
    ).toBe(parentExternal);

    const parentView = await h.post('issue', 'a', {
      operation: 'get',
      agent_id: 'agent-a',
      task_id: parentTaskId,
    });
    expect(parentView.body.data!.children).toContainEqual(
      expect.objectContaining({ task_id: childTaskId }),
    );

    const inProgress = await h.post('issue', 'a', {
      operation: 'update',
      agent_id: 'agent-a',
      task_id: childTaskId,
      expected_revision: 0,
      issue: { stage: 'in_progress' },
      teambition: { updated: child.external!.updated as string },
      request_id: requestId('status-progress'),
    });
    expect(inProgress.response.status).toBe(200);
    expect(inProgress.body.data!.issue!.stage).toBe('in_progress');
    expect(inProgress.body.data!.work_item!.stage).toBe('in_progress');
    expect(inProgress.body.data!.work_item!.revision).toBe(1);
    expect(
      h.tasks.get('tb-a')!.find((task) => task.id === childExternal)!.tfsId,
    ).toBe('doing');

    const done = await h.post('issue', 'a', {
      operation: 'update',
      agent_id: 'agent-a',
      task_id: childTaskId,
      expected_revision: 1,
      issue: { stage: 'done' },
      teambition: { updated: inProgress.body.data!.external!.updated as string },
      request_id: requestId('status-done'),
    });
    expect(done.response.status).toBe(200);
    expect(done.body.data!.issue!.stage).toBe('done');
    expect(done.body.data!.work_item!.stage).toBe('done');
    expect(
      h.tasks.get('tb-a')!.find((task) => task.id === childExternal)!.tfsId,
    ).toBe('done');
  });

  it('rejects issue.blocked_by on create and update and points to operation=dependency', async () => {
    const h = await connected({
      writeEnabled: true,
      dependencyWriteEnabled: true,
      scopes: [STATUS_SCOPE],
    });
    const created = await createTask(h, 'Blocked by rejection');
    const taskId = created.task_id as string;
    const writesBefore = h.mcpCalls.filter((call) =>
      ['teambition.task.create', 'teambition.task.update'].includes(call.tool),
    ).length;

    const update = await h.post('issue', 'a', {
      operation: 'update',
      agent_id: 'agent-a',
      task_id: taskId,
      title: 'x',
      issue: { blocked_by: [taskId] },
      request_id: requestId('update-blocked'),
    });
    expect(update.response.status).toBe(400);
    expect(update.body.message).toBe('TB_DEPENDENCY_REQUIRES_OPERATION');

    const create = await h.post('issue', 'a', {
      operation: 'create',
      agent_id: 'agent-a',
      teambition: { project_id: PROJECT },
      title: 'x',
      issue: { stage: 'todo', blocked_by: [taskId] },
      request_id: requestId('create-blocked'),
    });
    expect(create.response.status).toBe(400);
    expect(create.body.message).toBe('TB_DEPENDENCY_REQUIRES_OPERATION');
    expect(
      h.mcpCalls.filter((call) =>
        ['teambition.task.create', 'teambition.task.update'].includes(call.tool),
      ).length,
    ).toBe(writesBefore);
  });

  it('requires a remote version for dependency writes and rejects a stale version', async () => {
    const h = await connected({
      writeEnabled: true,
      dependencyWriteEnabled: true,
      scopes: [STATUS_SCOPE],
    });
    const first = await createTask(h, 'Dependency version A');
    const second = await createTask(h, 'Dependency version B');
    const firstId = first.task_id as string;
    const secondId = second.task_id as string;

    const missingVersion = await h.post('issue', 'a', {
      operation: 'dependency',
      expected_revision: 0,
      agent_id: 'agent-a',
      task_id: firstId,
      issue: { blocked_by: [secondId] },
      request_id: requestId('dep-no-version'),
    });
    expect(missingVersion.response.status).toBe(400);
    expect(missingVersion.body.message).toBe('TB_REMOTE_VERSION_REQUIRED');

    const stale = await h.post('issue', 'a', {
      operation: 'dependency',
      expected_revision: 0,
      agent_id: 'agent-a',
      task_id: firstId,
      issue: { blocked_by: [secondId] },
      teambition: { updated: '2000-01-01T00:00:00.000Z' },
      request_id: requestId('dep-stale'),
    });
    expect(stale.response.status).toBe(409);
    expect(stale.body.message).toBe('TB_REMOTE_CHANGED');
    expect(
      h.mcpCalls.filter((call) => call.tool === 'teambition.task.dependency-create'),
    ).toHaveLength(0);

    const applied = await h.post('issue', 'a', {
      operation: 'dependency',
      expected_revision: 0,
      agent_id: 'agent-a',
      task_id: firstId,
      issue: { blocked_by: [secondId] },
      teambition: { updated: first.external!.updated as string },
      request_id: requestId('dep-ok'),
    });
    expect(applied.response.status).toBe(200);
    expect(applied.body.data!.issue!.blocked_by).toContain(secondId);
  });

  it('makes dependency writes idempotent and rejects request_id reuse for a different intent', async () => {
    const h = await connected({
      writeEnabled: true,
      dependencyWriteEnabled: true,
      scopes: [STATUS_SCOPE],
    });
    const first = await createTask(h, 'Dependency idempotent A');
    const second = await createTask(h, 'Dependency idempotent B');
    const third = await createTask(h, 'Dependency idempotent C');
    const body = {
      operation: 'dependency',
      expected_revision: 0,
      agent_id: 'agent-a',
      task_id: first.task_id as string,
      issue: { blocked_by: [second.task_id as string] },
      teambition: { updated: first.external!.updated as string },
      request_id: 'dep-idempotent',
    };
    const firstCall = await h.post('issue', 'a', body);
    expect(firstCall.response.status).toBe(200);
    const retry = await h.post('issue', 'a', body);
    expect(retry.response.status).toBe(200);
    expect(
      h.mcpCalls.filter((call) => call.tool === 'teambition.task.dependency-create'),
    ).toHaveLength(1);

    const reused = await h.post('issue', 'a', {
      ...body,
      issue: { blocked_by: [third.task_id as string] },
    });
    expect(reused.response.status).toBe(409);
    expect(reused.body.message).toBe('TB_REQUEST_ID_REUSED');
  });

  it('persists dependency intent before the remote write and fails closed without it', async () => {
    const h = await connected({
      writeEnabled: true,
      dependencyWriteEnabled: true,
      scopes: [STATUS_SCOPE],
    });
    const first = await createTask(h, 'Dependency intent A');
    const second = await createTask(h, 'Dependency intent B');
    const requestId = 'dependency-crash-before-final-save';
    const body = {
      operation: 'dependency',
      expected_revision: 0,
      agent_id: 'agent-a',
      task_id: first.task_id as string,
      issue: { blocked_by: [second.task_id as string] },
      teambition: { updated: first.external!.updated as string },
      request_id: requestId,
    };
    let intentAtRemoteWrite: unknown;
    h.beforeTool.set('teambition.task.dependency-create', () => {
      const stored = JSON.parse(readFileSync(h.config.collaborationStorePath, 'utf8')) as {
        operations: Array<{ requestId: string; intent?: unknown }>;
      };
      intentAtRemoteWrite = stored.operations.find((item) => item.requestId === requestId)?.intent;
    });

    const applied = await h.post('issue', 'a', body);
    expect(applied.response.status).toBe(200);
    expect(intentAtRemoteWrite).toEqual({
      dependsOn: [second.external!.external_id],
    });
    const dependencyWritesBefore = h.mcpCalls.filter(
      (call) => call.tool === 'teambition.task.dependency-create',
    ).length;

    const stored = JSON.parse(readFileSync(h.config.collaborationStorePath, 'utf8')) as {
      operations: Array<{
        requestId: string;
        state: string;
        intent?: unknown;
        reconciliation?: unknown;
        resultRef?: unknown;
      }>;
    };
    const receipt = stored.operations.find((item) => item.requestId === requestId)!;
    receipt.state = 'pending';
    delete receipt.reconciliation;
    delete receipt.resultRef;
    delete receipt.intent;
    writeFileSync(h.config.collaborationStorePath, JSON.stringify(stored));
    h.restart({
      writeEnabled: true,
      dependencyWriteEnabled: true,
      scopes: [STATUS_SCOPE],
    });

    const retry = await h.post('issue', 'a', body);
    expect(retry.response.status).toBe(409);
    expect(retry.body.message).toBe('TB_WRITE_INDETERMINATE');
    expect(retry.body.data).toMatchObject({
      reconciliation: 'partial',
      pending: ['intent'],
    });
    expect(
      h.mcpCalls.filter((call) => call.tool === 'teambition.task.dependency-create'),
    ).toHaveLength(dependencyWritesBefore);
  });

  it('prevents direct and transitive dependency cycles', async () => {
    const h = await connected({
      writeEnabled: true,
      dependencyWriteEnabled: true,
      scopes: [STATUS_SCOPE],
    });
    const a = await createTask(h, 'Cycle A');
    const b = await createTask(h, 'Cycle B');
    const c = await createTask(h, 'Cycle C');
    const aId = a.task_id as string;
    const bId = b.task_id as string;
    const cId = c.task_id as string;

    const ab = await h.post('issue', 'a', {
      operation: 'dependency',
      expected_revision: 0,
      agent_id: 'agent-a',
      task_id: aId,
      issue: { blocked_by: [bId] },
      teambition: { updated: a.external!.updated as string },
      request_id: requestId('cycle-ab'),
    });
    expect(ab.response.status).toBe(200);
    const bc = await h.post('issue', 'a', {
      operation: 'dependency',
      expected_revision: 0,
      agent_id: 'agent-a',
      task_id: bId,
      issue: { blocked_by: [cId] },
      teambition: { updated: b.external!.updated as string },
      request_id: requestId('cycle-bc'),
    });
    expect(bc.response.status).toBe(200);

    const cycle = await h.post('issue', 'a', {
      operation: 'dependency',
      expected_revision: 0,
      agent_id: 'agent-a',
      task_id: cId,
      issue: { blocked_by: [aId] },
      teambition: { updated: c.external!.updated as string },
      request_id: requestId('cycle-ca'),
    });
    expect(cycle.response.status).toBe(409);
    expect(cycle.body.message).toBe('TB_DEPENDENCY_CYCLE');

    const self = await h.post('issue', 'a', {
      operation: 'dependency',
      expected_revision: 0,
      agent_id: 'agent-a',
      task_id: aId,
      issue: { blocked_by: [aId] },
      teambition: { updated: a.external!.updated as string },
      request_id: requestId('cycle-self'),
    });
    expect(self.response.status).toBe(409);
    expect(self.body.message).toBe('TB_DEPENDENCY_CYCLE');
    expect(
      h.mcpCalls.filter((call) => call.tool === 'teambition.task.dependency-create'),
    ).toHaveLength(2);
  });
});
