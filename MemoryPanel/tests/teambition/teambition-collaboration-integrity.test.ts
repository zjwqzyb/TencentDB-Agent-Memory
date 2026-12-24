import { readFileSync, writeFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ORG,
  PROJECT,
  TEAM,
  createTeambitionHarness,
  taskFixture,
  type HarnessOptions,
  type HarnessUser,
  type TeambitionHarness,
  type TbTaskFixture,
} from './harness.js';

const harnesses: TeambitionHarness[] = [];
const STATUS_SCOPE = {
  teamId: TEAM,
  organizationId: ORG,
  projectIds: [PROJECT],
  statusMap: { start: 'todo', done: 'done', cancelled: 'cancelled' },
};
const PNG = Buffer.from('89504e470d0a1a0a', 'hex').toString('base64');
/** Official file id the harness assigns to the first upload. */
const FILE_A = 'a00000000000000000000001';
const START = '2026-12-01T09:30:00.000Z';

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

function fixture(h: TeambitionHarness, externalId: string): TbTaskFixture {
  for (const list of h.tasks.values()) {
    const found = list.find((task) => task.id === externalId);
    if (found) return found;
  }
  throw new Error(`fixture ${externalId} not found`);
}

function calls(h: TeambitionHarness, tool: string) {
  return h.mcpCalls.filter((call) => call.tool === tool);
}

async function createTask(
  h: TeambitionHarness,
  title: string,
  extra: Record<string, unknown> = {},
) {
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

async function prepare(h: TeambitionHarness, taskId: string, extra: Record<string, unknown> = {}) {
  const result = await h.post('issue', 'a', {
    operation: 'prepare',
    agent_id: 'agent-a',
    task_id: taskId,
    issue: {
      kind: 'enhancement',
      triage: 'ready-for-agent',
      stage: 'todo',
      acceptance: [{ text: 'A', done: false }],
      ...extra,
    },
    request_id: requestId('prepare'),
  });
  expect(result.response.status).toBe(200);
  return result.body.data!;
}

async function claim(h: TeambitionHarness, taskId: string) {
  return h.post('issue', 'a', {
    operation: 'claim',
    agent_id: 'agent-a',
    task_id: taskId,
    expected_revision: 0,
    request_id: requestId('claim'),
  });
}

async function complete(h: TeambitionHarness, taskId: string, expectedRevision: number) {
  return h.post('issue', 'a', {
    operation: 'complete',
    agent_id: 'agent-a',
    task_id: taskId,
    expected_revision: expectedRevision,
    issue: { acceptance: [{ text: 'A', done: true }], evidence: 'evidence' },
    request_id: requestId('complete'),
  });
}

async function getTask(h: TeambitionHarness, taskId: string) {
  const result = await h.post('issue', 'a', {
    operation: 'get',
    agent_id: 'agent-a',
    task_id: taskId,
  });
  expect(result.response.status).toBe(200);
  return result.body.data!;
}

async function trace(h: TeambitionHarness, taskId: string) {
  const result = await h.post('trace', 'a', { task_id: taskId, agent_id: 'agent-a' });
  expect(result.response.status).toBe(200);
  return result.body.data!;
}

afterEach(() => {
  for (const h of harnesses.splice(0)) h.dispose();
});

describe('Teambition create read-back and reconciliation', () => {
  it('refuses a create whose parent was not applied and keeps the retry indeterminate', async () => {
    const h = await connected({ writeEnabled: true, scopes: [STATUS_SCOPE] });
    const parent = await createTask(h, 'Parent');
    const createCalls = calls(h, 'teambition.task.create').length;
    // The simulated upstream drops the parent before the read-back sees the child.
    h.beforeTool.set('teambition.task.query', () => {
      h.upsertTask({ ...fixture(h, 'task-created-2'), parentTaskId: null });
    });
    const body = {
      operation: 'create',
      agent_id: 'agent-a',
      teambition: { project_id: PROJECT },
      title: 'Child',
      issue: { stage: 'todo', parent_id: parent.task_id },
      request_id: 'create-child',
    };
    const created = await h.post('issue', 'a', body);
    expect(created.response.status).toBe(409);
    expect(created.body.message).toBe('TB_WRITE_NOT_APPLIED');
    expect(created.body.data).toMatchObject({ fields: ['parent'] });

    // The marker finds the task, but the missing parent keeps it partial.
    const retry = await h.post('issue', 'a', body);
    expect(retry.response.status).toBe(409);
    expect(retry.body.message).toBe('TB_WRITE_INDETERMINATE');
    expect(retry.body.data).toMatchObject({ reconciliation: 'partial', pending: ['parent'] });
    expect(calls(h, 'teambition.task.create')).toHaveLength(createCalls + 1);
    const local = await trace(h, retry.body.data!.task_id as string);
    expect(local.trace!.operations).toEqual([
      expect.objectContaining({ operation: 'create', state: 'indeterminate' }),
    ]);
  });

  it('resolves the status mapping before any create or update write', async () => {
    const h = await connected({ writeEnabled: true, scopes: [STATUS_SCOPE] });
    const body = {
      operation: 'create',
      agent_id: 'agent-a',
      teambition: { project_id: PROJECT },
      title: 'Unmapped',
      issue: { stage: 'in_progress' },
      request_id: 'create-unmapped',
    };
    const created = await h.post('issue', 'a', body);
    expect(created.response.status).toBe(409);
    expect(created.body.message).toBe('TB_STATUS_MAPPING_UNAVAILABLE');
    expect(calls(h, 'teambition.task.create')).toHaveLength(0);
    const retry = await h.post('issue', 'a', body);
    expect(retry.body.message).toBe('TB_STATUS_MAPPING_UNAVAILABLE');

    const existing = await createTask(h, 'Mapped');
    const updateCalls = calls(h, 'teambition.task.update').length;
    const statusCalls = calls(h, 'teambition.task.update-status').length;
    const updated = await h.post('issue', 'a', {
      operation: 'update',
      agent_id: 'agent-a',
      task_id: existing.task_id,
      title: 'Half applied',
      issue: { stage: 'in_progress' },
      expected_revision: 0,
      teambition: { updated: existing.external!.updated },
      request_id: 'update-unmapped',
    });
    expect(updated.response.status).toBe(409);
    expect(updated.body.message).toBe('TB_STATUS_MAPPING_UNAVAILABLE');
    expect(calls(h, 'teambition.task.update')).toHaveLength(updateCalls);
    expect(calls(h, 'teambition.task.update-status')).toHaveLength(statusCalls);
    expect(fixture(h, existing.external!.external_id as string).content).toBe('Mapped');
  });

  it('gives every request its own marker so identical content is never reconciled across requests', async () => {
    const h = await connected({ writeEnabled: true, scopes: [STATUS_SCOPE] });
    const content = {
      operation: 'create',
      agent_id: 'agent-a',
      teambition: { project_id: PROJECT },
      title: 'Same title',
      description: 'Same body',
      issue: { stage: 'todo' },
    };
    const first = await h.post('issue', 'a', { ...content, request_id: 'create-one' });
    expect(first.response.status).toBe(200);
    const createCalls = calls(h, 'teambition.task.create').length;

    h.failNext.set('teambition.task.create', 'timeout');
    const second = await h.post('issue', 'a', { ...content, request_id: 'create-two' });
    expect(second.response.status).toBe(409);
    const retry = await h.post('issue', 'a', { ...content, request_id: 'create-two' });
    expect(retry.response.status).toBe(409);
    expect(retry.body.message).toBe('TB_WRITE_INDETERMINATE');
    expect(retry.body.data).toMatchObject({ reconciliation: 'not_found' });
    // The timed-out call was attempted once and never repeated.
    expect(calls(h, 'teambition.task.create')).toHaveLength(createCalls + 1);
    const notes = (h.tasks.get('tb-a') ?? [])
      .filter((task) => task.content === 'Same title')
      .map((task) => task.note);
    expect(notes).toHaveLength(1);
  });

  it('refuses to replay a receipt under a different Teambition account', async () => {
    const h = await connected({ writeEnabled: true, scopes: [STATUS_SCOPE] });
    const body = {
      operation: 'create',
      agent_id: 'agent-a',
      teambition: { project_id: PROJECT },
      title: 'Identity',
      issue: { stage: 'todo' },
      request_id: 'create-identity',
    };
    const first = await h.post('issue', 'a', body);
    expect(first.response.status).toBe(200);
    const createCalls = calls(h, 'teambition.task.create').length;

    h.oauthAccount('a', 'tb-a2');
    const reauthorized = await h.callback(await h.start('a'));
    expect(reauthorized.headers.get('location')).toBe('/#/?teambition=connected');
    const retry = await h.post('issue', 'a', body);
    expect(retry.response.status).toBe(403);
    expect(retry.body.message).toBe('TB_REQUEST_SCOPE_MISMATCH');
    expect(retry.body.data).toMatchObject({ reason: 'tb_identity_changed' });
    expect(calls(h, 'teambition.task.create')).toHaveLength(createCalls);
  });

  it('rejects detaching and mixed parent updates, then reparents through the dedicated tool', async () => {
    const h = await connected({ writeEnabled: true, scopes: [STATUS_SCOPE] });
    const parent = await createTask(h, 'Parent');
    const nextParent = await createTask(h, 'Next parent');
    const child = await createTask(h, 'Child', {
      issue: { stage: 'todo', parent_id: parent.task_id },
    });
    expect(child.issue!.parent_id).toBe(parent.task_id);
    const childExternalId = child.external!.external_id as string;

    const detached = await h.post('issue', 'a', {
      operation: 'update',
      agent_id: 'agent-a',
      task_id: child.task_id,
      issue: { parent_id: null },
      expected_revision: 0,
      teambition: { updated: child.external!.updated },
      request_id: 'detach-child',
    });
    expect(detached.response.status).toBe(501);
    expect(detached.body.message).toBe('TB_WRITE_UNSUPPORTED');
    expect(detached.body.data).toMatchObject({ reason: 'parent_detach_unsupported' });
    expect(fixture(h, childExternalId).parentTaskId).toBe(parent.external!.external_id);

    const writesBefore = h.mcpCalls.filter((call) =>
      ['teambition.task.update', 'teambition.task.update-parent'].includes(call.tool),
    ).length;
    const mixed = await h.post('issue', 'a', {
      operation: 'update',
      agent_id: 'agent-a',
      task_id: child.task_id,
      issue: { parent_id: nextParent.task_id },
      title: 'Must not be combined',
      expected_revision: 0,
      teambition: { updated: child.external!.updated },
      request_id: 'mixed-parent-update',
    });
    expect(mixed.response.status).toBe(501);
    expect(mixed.body.message).toBe('TB_WRITE_UNSUPPORTED');
    expect(mixed.body.data).toMatchObject({ reason: 'parent_update_must_be_standalone' });
    expect(h.mcpCalls.filter((call) =>
      ['teambition.task.update', 'teambition.task.update-parent'].includes(call.tool),
    )).toHaveLength(writesBefore);

    const moved = await h.post('issue', 'a', {
      operation: 'update',
      agent_id: 'agent-a',
      task_id: child.task_id,
      issue: { parent_id: nextParent.task_id },
      expected_revision: 0,
      teambition: { updated: child.external!.updated },
      request_id: 'reparent-child',
    });
    expect(moved.response.status).toBe(200);
    expect(moved.body.data!.issue!.parent_id).toBe(nextParent.task_id);
    expect(fixture(h, childExternalId).parentTaskId).toBe(nextParent.external!.external_id);
    expect(calls(h, 'teambition.task.update-parent')).toEqual([
      {
        token: expect.any(String),
        tool: 'teambition.task.update-parent',
        args: {
          taskId: childExternalId,
          targetId: nextParent.external!.external_id,
        },
      },
    ]);
    expect(
      calls(h, 'teambition.task.update').every((call) => !('parentTaskId' in call.args)),
    ).toBe(true);

    const parentView = await getTask(h, parent.task_id as string);
    expect(parentView.children).toEqual([]);
    const childView = await getTask(h, child.task_id as string);
    expect(childView.issue!.parent_id).toBe(nextParent.task_id);
  });

  it('uses the fields response version and read-back before a status write', async () => {
    const h = await connected({ writeEnabled: true, scopes: [STATUS_SCOPE] });
    const conflicting = await createTask(h, 'Concurrent combined update');
    const conflictingExternalId = conflicting.external!.external_id as string;
    const conflictingFixture = fixture(h, conflictingExternalId);
    const statusWritesBeforeConflict = calls(h, 'teambition.task.update-status').filter(
      (call) => call.args.taskId === conflictingExternalId,
    ).length;
    let reads = 0;
    const hook = () => {
      reads += 1;
      h.beforeTool.set('teambition.task.query', hook);
      if (reads === 2) conflictingFixture.updated = '2099-01-01T00:00:00.000Z';
    };
    h.beforeTool.set('teambition.task.query', hook);

    const conflict = await h.post('issue', 'a', {
      operation: 'update',
      agent_id: 'agent-a',
      task_id: conflicting.task_id,
      title: 'Title written before a conflict',
      issue: { stage: 'done' },
      expected_revision: 0,
      teambition: { updated: conflicting.external!.updated },
      request_id: 'combined-update-conflict',
    });
    expect(conflict.response.status).toBe(409);
    expect(conflict.body.message).toBe('TB_REMOTE_CHANGED');
    expect(conflict.body.data).toMatchObject({
      current_updated: '2099-01-01T00:00:00.000Z',
      expected_updated: expect.any(String),
    });
    expect(conflictingFixture.content).toBe('Title written before a conflict');
    expect(conflictingFixture.tfsId).toBe('start');
    expect(calls(h, 'teambition.task.update')).toHaveLength(1);
    expect(
      calls(h, 'teambition.task.update-status').filter(
        (call) => call.args.taskId === conflictingExternalId,
      ),
    ).toHaveLength(statusWritesBeforeConflict);

    const successful = await createTask(h, 'Confirmed combined update');
    const successfulExternalId = successful.external!.external_id as string;
    const combined = await h.post('issue', 'a', {
      operation: 'update',
      agent_id: 'agent-a',
      task_id: successful.task_id,
      title: 'Confirmed title',
      issue: { stage: 'done' },
      expected_revision: 0,
      teambition: { updated: successful.external!.updated },
      request_id: 'combined-update-confirmed',
    });
    expect(combined.response.status).toBe(200);
    expect(combined.body.data!.title).toBe('Confirmed title');
    expect(combined.body.data!.external!.tfs_id).toBe('done');
    expect(
      calls(h, 'teambition.task.update-status').filter(
        (call) => call.args.taskId === successfulExternalId,
      ),
    ).toHaveLength(2);
  });

  it('uploads image creates through one comment and replays the retry without uploading or commenting again', async () => {
    const h = await connected({
      writeEnabled: true,
      attachmentWriteEnabled: true,
      scopes: [STATUS_SCOPE],
    });
    const body = {
      operation: 'create',
      agent_id: 'agent-a',
      teambition: { project_id: PROJECT },
      title: 'Created with image',
      issue: { stage: 'todo' },
      images: [{ name: 'a.png', data_base64: PNG }],
      description_parts: [{ image: 1, alt: 'A' }],
      request_id: 'create-image',
    };
    const created = await h.post('issue', 'a', body);
    expect(created.response.status).toBe(200);
    const externalId = created.body.data!.external!.external_id as string;
    expect(calls(h, 'teambition.task.create')).toHaveLength(1);
    expect(calls(h, 'teambition.task.update-status')).toHaveLength(1);
    expect(calls(h, 'teambition.task.upload-token-create')).toHaveLength(1);
    expect(h.putCalls).toHaveLength(1);
    expect(calls(h, 'teambition.task.comment')).toHaveLength(1);
    expect(calls(h, 'teambition.task.comment')[0]!.args.fileTokens).toEqual(['file-token-1']);
    expect(h.comments.get(externalId)).toHaveLength(1);
    const activity = h.activities.get(externalId)!.find((row) => row.action === 'comment')!;
    expect(created.body.data!.attachments!.remote).toEqual([
      { name: 'a.png', state: 'applied', attachment_id: FILE_A, comment_id: activity.id },
    ]);

    // The same request_id replays the receipt: nothing is uploaded or
    // commented again, and the confirmed state is reported as before.
    const retry = await h.post('issue', 'a', body);
    expect(retry.response.status).toBe(200);
    expect(retry.body.data!.attachments!.remote).toEqual(created.body.data!.attachments!.remote);
    expect(calls(h, 'teambition.task.create')).toHaveLength(1);
    expect(calls(h, 'teambition.task.upload-token-create')).toHaveLength(1);
    expect(h.putCalls).toHaveLength(1);
    expect(calls(h, 'teambition.task.comment')).toHaveLength(1);
    expect(h.comments.get(externalId)).toHaveLength(1);

    // A different image under the same request_id is a reuse, not a retry.
    const reused = await h.post('issue', 'a', {
      ...body,
      images: [{ name: 'b.png', data_base64: PNG }],
    });
    expect(reused.response.status).toBe(409);
    expect(reused.body.message).toBe('TB_REQUEST_ID_REUSED');
    expect(calls(h, 'teambition.task.upload-token-create')).toHaveLength(1);
  });

  it('requires an explicit update version and uploads image updates through one comment', async () => {
    const h = await connected({
      writeEnabled: true,
      attachmentWriteEnabled: true,
      scopes: [STATUS_SCOPE],
    });
    const created = await createTask(h, 'Unsupported update image');
    const taskId = created.task_id as string;
    const externalId = created.external!.external_id as string;
    await prepare(h, taskId);

    const missingVersion = await h.post('issue', 'a', {
      operation: 'update',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: 0,
      title: 'Must not be written',
      request_id: 'update-missing-version',
    });
    expect(missingVersion.response.status).toBe(400);
    expect(missingVersion.body.message).toBe('TB_REMOTE_VERSION_REQUIRED');

    const withImage = await h.post('issue', 'a', {
      operation: 'update',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: 0,
      teambition: { updated: fixture(h, externalId).updated },
      title: 'Updated with image',
      images: [{ name: 'a.png', data_base64: PNG }],
      description_parts: [{ image: 1, alt: 'A' }],
      request_id: 'update-image',
    });
    expect(withImage.response.status).toBe(200);
    expect(fixture(h, externalId).content).toBe('Updated with image');
    // The task note carries the placeholder; the image itself goes into one
    // comment and never claims to be embedded in the description.
    expect(calls(h, 'teambition.task.update')[0]!.args.note).toContain('[图片: a.png]');
    expect(calls(h, 'teambition.task.update')[0]!.args.note).not.toContain('/attachments/');
    expect(fixture(h, externalId).note).not.toContain('/attachments/');
    expect(calls(h, 'teambition.task.upload-token-create')).toHaveLength(1);
    expect(h.putCalls).toHaveLength(1);
    expect(calls(h, 'teambition.task.comment')).toHaveLength(1);
    expect(calls(h, 'teambition.task.comment')[0]!.args).toMatchObject({
      taskId: externalId,
      fileTokens: ['file-token-1'],
    });
    expect(calls(h, 'teambition.task.comment')[0]!.args.content).toContain('Memhub 任务图片附件（1）');
    const view = await getTask(h, taskId);
    expect(view.attachments!.local).toHaveLength(1);
    const activity = h.activities.get(externalId)!.find((row) => row.action === 'comment')!;
    expect(view.attachments!.remote).toEqual([
      { name: 'a.png', state: 'applied', attachment_id: FILE_A, comment_id: activity.id },
    ]);
    expect(view.description).toContain('/attachments/');
  });

  it('refuses to replay a receipt that predates recorded Teambition accounts', async () => {
    const h = await connected({ writeEnabled: true, scopes: [STATUS_SCOPE] });
    const body = {
      operation: 'create',
      agent_id: 'agent-a',
      teambition: { project_id: PROJECT },
      title: 'Legacy receipt',
      issue: { stage: 'todo' },
      request_id: 'create-legacy',
    };
    const first = await h.post('issue', 'a', body);
    expect(first.response.status).toBe(200);
    const taskId = first.body.data!.task_id as string;

    // Simulate a store written before receipts recorded the Teambition account.
    const storePath = h.config.collaborationStorePath;
    const stored = JSON.parse(readFileSync(storePath, 'utf8')) as {
      operations: Array<Record<string, unknown>>;
    };
    delete stored.operations.find((item) => item.requestId === 'create-legacy')!.tbUserId;
    writeFileSync(storePath, JSON.stringify(stored));
    h.restart();

    const retry = await h.post('issue', 'a', body);
    expect(retry.response.status).toBe(403);
    expect(retry.body.message).toBe('TB_REQUEST_SCOPE_MISMATCH');
    expect(retry.body.data).toMatchObject({ reason: 'tb_identity_unverified' });
    // The record is kept; only its replay is refused.
    const local = await trace(h, taskId);
    expect(local.trace!.operations).toEqual([
      expect.objectContaining({ operation: 'create', state: 'applied' }),
    ]);
    expect(calls(h, 'teambition.task.create')).toHaveLength(1);
  });
});

describe('Teambition schedule, mapped stage and closure separation', () => {
  it('returns the Teambition schedule read-only and refuses to change it', async () => {
    const h = await connected({ writeEnabled: true, scopes: [STATUS_SCOPE] });
    h.upsertTask(
      taskFixture({
        id: 'task-tb-a',
        content: 'Scheduled',
        tfsId: 'start',
        executorId: 'person-1',
        startDate: START,
        dueDate: null,
      }),
    );
    const got = await h.post('issue', 'a', {
      operation: 'get',
      agent_id: 'agent-a',
      teambition: { project_id: PROJECT, external_id: 'task-tb-a' },
    });
    expect(got.body.data!.external).toMatchObject({
      start_date: START,
      due_date: null,
      executor_id: 'person-1',
      mapped_stage: 'todo',
    });
    const listed = await h.post('issue', 'a', {
      operation: 'list',
      agent_id: 'agent-a',
      teambition: { project_id: PROJECT },
    });
    const row = (listed.body.data!.items as Array<Record<string, unknown>>).find(
      (item) => item.task_id === got.body.data!.task_id,
    );
    expect(row!.external).toMatchObject({ start_date: START, due_date: null });

    // Without a Teambition value both fields stay null.
    h.upsertTask(taskFixture({ id: 'task-tb-a', content: 'Unscheduled', tfsId: 'start' }));
    const empty = await h.post('issue', 'a', {
      operation: 'get',
      agent_id: 'agent-a',
      teambition: { project_id: PROJECT, external_id: 'task-tb-a' },
    });
    expect(empty.body.data!.external).toMatchObject({ start_date: null, due_date: null });

    const created = await h.post('issue', 'a', {
      operation: 'create',
      agent_id: 'agent-a',
      teambition: { project_id: PROJECT },
      title: 'No schedule write',
      issue: { stage: 'todo' },
      start_date: START,
      request_id: 'schedule-create',
    });
    expect(created.response.status).toBe(400);
    expect(created.body.message).toBe('TB_SCHEDULE_READ_ONLY');
    const existing = await createTask(h, 'Schedule update');
    const updated = await h.post('issue', 'a', {
      operation: 'update',
      agent_id: 'agent-a',
      task_id: existing.task_id,
      issue: { due_date: START },
      expected_revision: 0,
      teambition: { updated: existing.external!.updated },
      request_id: 'schedule-update',
    });
    expect(updated.response.status).toBe(400);
    expect(updated.body.message).toBe('TB_SCHEDULE_READ_ONLY');
    expect(calls(h, 'teambition.task.create')).toHaveLength(1);
    expect(calls(h, 'teambition.task.update')).toHaveLength(0);
  });

  it('reports the real Teambition stage and never the local acceptance as mapped_stage', async () => {
    const h = await connected({ writeEnabled: true, scopes: [STATUS_SCOPE] });
    const created = await createTask(h, 'Accepted locally');
    const taskId = created.task_id as string;
    const externalId = created.external!.external_id as string;
    await prepare(h, taskId);
    expect((await claim(h, taskId)).response.status).toBe(200);
    const accepted = await complete(h, taskId, 1);
    expect(accepted.response.status).toBe(200);
    expect(accepted.body.data!.work_item).toMatchObject({ stage: 'done' });
    expect(accepted.body.data!.external).toMatchObject({
      mapped_stage: 'done',
      is_done: true,
      tfs_id: 'done',
    });
    expect(accepted.body.data!.status).toBe('completed');
    expect(fixture(h, externalId).tfsId).toBe('done');
    expect(fixture(h, externalId).isDone).toBe(true);
    const live = await getTask(h, taskId);
    expect(live.external!.mapped_stage).toBe('done');
    expect(live.issue!.stage).toBe('done');

    // An unmapped Teambition status is unknown, not the local stage.
    h.upsertTask(taskFixture({ id: 'task-tb-a', content: 'Unmapped', tfsId: 'unset' }));
    const unmapped = await h.post('issue', 'a', {
      operation: 'get',
      agent_id: 'agent-a',
      teambition: { project_id: PROJECT, external_id: 'task-tb-a' },
    });
    expect(unmapped.body.data!.external!.mapped_stage).toBeNull();
    expect(unmapped.body.data!.readiness!.reasons).toContain('status_unmapped');
    expect(unmapped.body.data!.warnings).toContain('TB_STATUS_UNMAPPED');

    // A manual Teambition closure is reported as the Teambition stage.
    h.setTaskStatus('task-tb-a', { isDone: true });
    const closed = await h.post('issue', 'a', {
      operation: 'get',
      agent_id: 'agent-a',
      teambition: { project_id: PROJECT, external_id: 'task-tb-a' },
    });
    expect(closed.body.data!.external).toMatchObject({ mapped_stage: 'done', is_done: true });

    // Local records carry no Teambition stage, before and after disabling.
    const local = await trace(h, taskId);
    expect(local.trace_source).toBe('local');
    expect(local.external!.mapped_stage).toBeNull();
    expect(local.work_item!.stage).toBe('done');
    h.restart({ enabled: false });
    const disabled = await trace(h, taskId);
    expect(disabled.teambition_enabled).toBe(false);
    expect(disabled.external!.mapped_stage).toBeNull();
    expect(disabled.work_item!.stage).toBe('done');
  });

  it('keeps a cancelled predecessor blocking completion and records no acceptance', async () => {
    const h = await connected({
      writeEnabled: true,
      dependencyWriteEnabled: true,
      scopes: [STATUS_SCOPE],
      sharedTasks: [
        taskFixture({
          id: 'task-cancelled',
          content: 'Cancelled predecessor',
          tfsId: 'cancelled',
          isDone: true,
        }),
      ],
    });
    const created = await createTask(h, 'Blocked completion');
    const taskId = created.task_id as string;
    const externalId = created.external!.external_id as string;
    const cancelledLookup = await h.post('issue', 'a', {
      operation: 'get',
      agent_id: 'agent-a',
      teambition: { project_id: PROJECT, external_id: 'task-cancelled' },
    });
    const cancelledTaskId = cancelledLookup.body.data!.task_id as string;
    expect(cancelledLookup.body.data!.external!.mapped_stage).toBe('cancelled');
    // Bind the predecessor so its Teambition stage can be resolved.
    const boundPredecessor = await h.post('issue', 'a', {
      operation: 'prepare',
      agent_id: 'agent-a',
      teambition: { project_id: PROJECT, external_id: 'task-cancelled' },
      issue: {
        kind: 'enhancement',
        triage: 'ready-for-agent',
        stage: 'todo',
        acceptance: [{ text: 'P', done: false }],
      },
      request_id: requestId('prepare-predecessor'),
    });
    expect(boundPredecessor.response.status).toBe(200);
    await prepare(h, taskId);
    const claimed = await claim(h, taskId);
    expect(claimed.response.status).toBe(200);
    const currentUpdated = claimed.body.data!.external!.updated as string;
    const dependency = await h.post('issue', 'a', {
      operation: 'dependency',
      agent_id: 'agent-a',
      task_id: taskId,
      issue: { blocked_by: [cancelledTaskId] },
      teambition: { updated: currentUpdated },
      expected_revision: 1,
      request_id: 'dependency-cancelled',
    });
    expect(dependency.response.status).toBe(200);
    expect(dependency.body.data!.work_item!.revision).toBe(2);

    const refused = await complete(h, taskId, 2);
    expect(refused.response.status).toBe(409);
    expect(refused.body.message).toBe('TB_BLOCKERS_UNRESOLVED');
    expect(refused.body.data!.blockers).toEqual([
      expect.objectContaining({ stage: 'cancelled' }),
    ]);
    expect(h.comments.get(externalId) ?? []).toHaveLength(0);
    const local = await trace(h, taskId);
    expect(local.trace!.acceptances).toEqual([]);
    expect(local.work_item!.stage).toBe('todo');
  });
});
