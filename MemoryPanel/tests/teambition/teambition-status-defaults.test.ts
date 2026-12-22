import { afterEach, describe, expect, it } from 'vitest';
import { ORG, PROJECT, TEAM, createTeambitionHarness, type TeambitionHarness } from './harness.js';

const harnesses: TeambitionHarness[] = [];

/**
 * "dev" and "joint" both mean in_progress. A team may default to either, and a
 * request may name one for a single write.
 */
const SHARED_MAPPING = {
  teamId: TEAM,
  organizationId: ORG,
  projectIds: [PROJECT],
  statusMap: {
    start: 'todo',
    dev: 'in_progress',
    joint: 'in_progress',
    done: 'done',
    cancelled: 'cancelled',
  },
};

let requestCounter = 0;
function requestId(prefix: string): string {
  requestCounter += 1;
  return `${prefix}-${requestCounter}`;
}

async function connected(scopes = [SHARED_MAPPING]): Promise<TeambitionHarness> {
  const h = createTeambitionHarness({ writeEnabled: true, scopes });
  harnesses.push(h);
  const response = await h.callback(await h.start('a'));
  expect(response.headers.get('location')).toBe('/#/?teambition=connected');
  return h;
}

async function createTask(h: TeambitionHarness, title: string) {
  const result = await h.post('issue', 'a', {
    operation: 'create',
    agent_id: 'agent-a',
    teambition: { project_id: PROJECT },
    title,
    issue: { stage: 'todo' },
    request_id: requestId('create'),
  });
  expect(result.response.status).toBe(200);
  const taskId = result.body.data!.task_id as string;
  // A work item makes the local stage observable next to the remote status.
  const prepared = await h.post('issue', 'a', {
    operation: 'prepare',
    agent_id: 'agent-a',
    task_id: taskId,
    issue: {
      kind: 'enhancement',
      triage: 'ready-for-agent',
      stage: 'todo',
      acceptance: [{ text: 'A', done: false }],
    },
    request_id: requestId('prepare'),
  });
  expect(prepared.response.status).toBe(200);
  return prepared.body.data!;
}

async function get(h: TeambitionHarness, taskId: string) {
  const result = await h.post('issue', 'a', { operation: 'get', agent_id: 'agent-a', task_id: taskId });
  expect(result.response.status).toBe(200);
  return result.body.data!;
}

function statusWrites(h: TeambitionHarness): number {
  return h.mcpCalls.filter((call) => call.tool === 'teambition.task.update-status').length;
}

async function updateStage(
  h: TeambitionHarness,
  taskId: string,
  issue: Record<string, unknown>,
) {
  const current = await get(h, taskId);
  return h.post('issue', 'a', {
    operation: 'update',
    agent_id: 'agent-a',
    task_id: taskId,
    expected_revision: current.work_item.revision,
    teambition: { updated: current.external.updated },
    issue,
    request_id: requestId('update'),
  });
}

afterEach(async () => {
  for (const h of harnesses.splice(0)) h.dispose();
});

describe('Teambition writeback status targets', () => {
  it('rejects an ambiguous stage instead of guessing from mapping order', async () => {
    const h = await connected();
    const created = await createTask(h, 'Ambiguous');
    const taskId = created.task_id as string;

    const result = await updateStage(h, taskId, { stage: 'in_progress' });

    expect(result.response.status).toBe(409);
    expect(result.body.message).toBe('TB_STATUS_AMBIGUOUS');
    expect(result.body.data).toEqual({
      stage: 'in_progress',
      candidates: ['dev', 'joint'],
    });
    const after = await get(h, taskId);
    expect(after.external.tfs_id).toBe('start');
    expect(after.work_item!.stage).toBe('todo');
  });

  it('writes the status a request names explicitly and keeps it to that one write', async () => {
    const h = await connected();
    const created = await createTask(h, 'Explicit');
    const taskId = created.task_id as string;

    const result = await updateStage(h, taskId, { stage: 'in_progress', status_id: 'joint' });

    expect(result.response.status).toBe(200);
    const after = await get(h, taskId);
    expect(after.external.tfs_id).toBe('joint');
    expect(after.work_item!.stage).toBe('in_progress');
    const next = await updateStage(h, taskId, { stage: 'in_progress' });
    expect(next.body.message).toBe('TB_STATUS_AMBIGUOUS');
  });

  it('rejects a status outside the mapping or mapped to another stage without falling back', async () => {
    const h = await connected();
    const taskId = (await createTask(h, 'Invalid target')).task_id as string;
    const before = statusWrites(h);

    const unknown = await updateStage(h, taskId, { stage: 'in_progress', status_id: 'bogus' });
    expect(unknown.response.status).toBe(409);
    expect(unknown.body.message).toBe('TB_STATUS_TARGET_INVALID');
    expect(unknown.body.data).toEqual({
      stage: 'in_progress',
      status_id: 'bogus',
      candidates: ['dev', 'joint'],
    });

    const otherStage = await updateStage(h, taskId, { stage: 'todo', status_id: 'dev' });
    expect(otherStage.body.message).toBe('TB_STATUS_TARGET_INVALID');
    expect(otherStage.body.data).toEqual({ stage: 'todo', status_id: 'dev', candidates: ['start'] });

    expect(statusWrites(h)).toBe(before);
    expect((await get(h, taskId)).external.tfs_id).toBe('start');
  });

  it('refuses a mapped status the operator may not move the task to', async () => {
    const h = await connected();
    const created = await createTask(h, 'Not allowed');
    const taskId = created.task_id as string;
    h.setAvailableStatuses(created.external.external_id, ['dev']);
    const before = statusWrites(h);

    const result = await updateStage(h, taskId, { stage: 'in_progress', status_id: 'joint' });

    expect(result.response.status).toBe(409);
    expect(result.body.message).toBe('TB_STATUS_TARGET_UNAVAILABLE');
    expect(result.body.data).toEqual({
      stage: 'in_progress',
      status_id: 'joint',
      candidates: ['dev'],
    });
    expect(statusWrites(h)).toBe(before);
    expect((await get(h, taskId)).external.tfs_id).toBe('start');
  });

  it('refuses when Teambition does not report recognisable available statuses', async () => {
    const h = await connected();
    const created = await createTask(h, 'Unverified');
    const taskId = created.task_id as string;
    h.setAvailableStatuses(created.external.external_id, null);

    const result = await updateStage(h, taskId, { stage: 'in_progress', status_id: 'dev' });

    expect(result.response.status).toBe(409);
    expect(result.body.message).toBe('TB_STATUS_TARGET_UNVERIFIED');
    expect(result.body.data).toMatchObject({ stage: 'in_progress', status_id: 'dev' });
    expect((await get(h, taskId)).external.tfs_id).toBe('start');
  });
});
