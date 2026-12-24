import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { OfficialTeambitionWriteService } from '../../src/panel/teambition/official-mcp-write.js';
import type { TeambitionWriteServiceFactory } from '../../src/panel/teambition/contracts.js';
import { ORG, PROJECT, TEAM, createTeambitionHarness, type TeambitionHarness } from './harness.js';

type User = 'a' | 'b';
const agentFor = (user: User) => (user === 'a' ? 'agent-a' : 'agent-b');

const harnesses: TeambitionHarness[] = [];
const sharedDirectories: string[] = [];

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

async function connected(
  scopes = [SHARED_MAPPING],
  writeFactory?: TeambitionWriteServiceFactory,
): Promise<TeambitionHarness> {
  const h = createTeambitionHarness({ writeEnabled: true, scopes, writeFactory });
  harnesses.push(h);
  const response = await h.callback(await h.start('a'));
  expect(response.headers.get('location')).toBe('/#/?teambition=connected');
  return h;
}

/** Two teams on one project and mapping, sharing only the defaults file. */
async function connectedPair(): Promise<[TeambitionHarness, TeambitionHarness]> {
  const shared = mkdtempSync(join(tmpdir(), 'tb64-status-defaults-'));
  sharedDirectories.push(shared);
  const first = createTeambitionHarness({
    writeEnabled: true,
    teamId: TEAM,
    scopes: [SHARED_MAPPING],
    sharedStoreDirectory: shared,
  });
  const second = createTeambitionHarness({
    writeEnabled: true,
    teamId: 'team-b',
    scopes: [{ ...SHARED_MAPPING, teamId: 'team-b' }],
    sharedStoreDirectory: shared,
  });
  harnesses.push(first, second);
  for (const [h, user] of [[first, 'a'], [second, 'b']] as const) {
    const response = await h.callback(await h.start(user));
    expect(response.headers.get('location')).toBe('/#/?teambition=connected');
  }
  return [first, second];
}

async function createTask(
  h: TeambitionHarness,
  title: string,
  user: User = 'a',
  prepareWorkItem = true,
) {
  const result = await h.post('issue', user, {
    operation: 'create',
    agent_id: agentFor(user),
    teambition: { project_id: PROJECT },
    title,
    issue: { stage: 'todo' },
    request_id: requestId('create'),
  });
  expect(result.response.status).toBe(200);
  const taskId = result.body.data!.task_id as string;
  if (!prepareWorkItem) return result.body.data!;
  // A work item makes the local stage observable next to the remote status.
  const prepared = await h.post('issue', user, {
    operation: 'prepare',
    agent_id: agentFor(user),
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

const receiptVersionsDiffer: TeambitionWriteServiceFactory = (callTool) => {
  const writes = new OfficialTeambitionWriteService(callTool);
  const wrapped = Object.assign(
    Object.create(Object.getPrototypeOf(writes)),
    writes,
  ) as OfficialTeambitionWriteService;
  wrapped.updateStatus = async (input) => ({
    ...(await writes.updateStatus(input)),
    updated: 'status-receipt-version',
  });
  wrapped.setDueDate = async (input) => ({
    ...(await writes.setDueDate(input)),
    updated: 'due-date-receipt-version',
  });
  return wrapped;
};

async function get(h: TeambitionHarness, taskId: string, user: User = 'a') {
  const result = await h.post('issue', user, { operation: 'get', agent_id: agentFor(user), task_id: taskId });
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
  user: User = 'a',
) {
  const current = await get(h, taskId, user);
  return h.post('issue', user, {
    operation: 'update',
    agent_id: agentFor(user),
    task_id: taskId,
    expected_revision: current.work_item?.revision ?? current.issue.revision,
    teambition: { updated: current.external.updated },
    issue,
    request_id: requestId('update'),
  });
}

async function setDefault(h: TeambitionHarness, stage: string, statusId: string) {
  return h.post('admin/status-defaults', 'a', { stage, status_id: statusId });
}

async function viewDefaults(h: TeambitionHarness, user: 'a' | 'b') {
  const result = await h.post('status-defaults', user, {});
  expect(result.response.status).toBe(200);
  return result.body.data as {
    configured: boolean;
    can_manage: boolean;
    project_id: string | null;
    stages: Array<{
      stage: string;
      candidates: string[];
      default_status_id: string | null;
      default_effective: boolean;
      resolution: string;
    }>;
  };
}

function stageView(view: Awaited<ReturnType<typeof viewDefaults>>, stage: string) {
  return view.stages.find((item) => item.stage === stage)!;
}

afterEach(async () => {
  for (const h of harnesses.splice(0)) h.dispose();
  for (const directory of sharedDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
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

  it('uses the only status the operator can currently move to when no default is set', async () => {
    const h = await connected();
    const created = await createTask(h, 'Single current option');
    const taskId = created.task_id as string;
    h.setAvailableStatuses(created.external.external_id, ['dev']);

    const result = await updateStage(h, taskId, { stage: 'in_progress' });

    expect(result.response.status).toBe(200);
    const after = await get(h, taskId);
    expect(after.external.tfs_id).toBe('dev');
    expect(after.work_item!.stage).toBe('in_progress');
  });

  it('refuses when no mapped status is currently available', async () => {
    const h = await connected();
    const created = await createTask(h, 'No current option');
    const taskId = created.task_id as string;
    h.setAvailableStatuses(created.external.external_id, []);

    const result = await updateStage(h, taskId, { stage: 'in_progress' });

    expect(result.response.status).toBe(409);
    expect(result.body.message).toBe('TB_STATUS_TARGET_UNAVAILABLE');
    expect(result.body.data).toEqual({
      stage: 'in_progress',
      status_id: null,
      candidates: [],
    });
    expect((await get(h, taskId)).external.tfs_id).toBe('start');
  });

  it('refuses an unspecified target when available statuses cannot be verified', async () => {
    const h = await connected();
    const created = await createTask(h, 'Unverified choices');
    const taskId = created.task_id as string;
    h.setAvailableStatuses(created.external.external_id, null);

    const result = await updateStage(h, taskId, { stage: 'in_progress' });

    expect(result.response.status).toBe(409);
    expect(result.body.message).toBe('TB_STATUS_TARGET_UNVERIFIED');
    expect(result.body.data).toMatchObject({ stage: 'in_progress' });
    expect((await get(h, taskId)).external.tfs_id).toBe('start');
  });

  it('refuses an unspecified target when one available option is unreadable', async () => {
    const h = await connected();
    const created = await createTask(h, 'Partially unreadable options');
    const taskId = created.task_id as string;
    h.setAvailableStatuses(created.external.external_id, ['dev', {}]);
    const before = statusWrites(h);

    const result = await updateStage(h, taskId, { stage: 'in_progress' });

    expect(result.response.status).toBe(409);
    expect(result.body.message).toBe('TB_STATUS_TARGET_UNVERIFIED');
    expect(result.body.data).toMatchObject({ stage: 'in_progress' });
    expect(statusWrites(h)).toBe(before);
    expect((await get(h, taskId)).external.tfs_id).toBe('start');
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
    h.setAvailableStatuses(created.external.external_id, ['dev', 'joint']);
    const next = await updateStage(h, taskId, { stage: 'in_progress' });
    expect(next.body.message).toBe('TB_STATUS_AMBIGUOUS');
  });

  it('keeps the original due date result when replaying a create that entered done', async () => {
    const h = await connected();
    const body = {
      operation: 'create',
      agent_id: agentFor('a'),
      teambition: { project_id: PROJECT },
      title: 'Completed on creation',
      issue: { stage: 'done' },
      request_id: requestId('create-completed'),
    };
    const first = await h.post('issue', 'a', body);
    expect(first.response.status).toBe(200);
    const result = first.body.data!;
    expect(result.due_date_assignment).toMatchObject({
      state: 'applied', value: result.external.accomplish_time,
    });
    expect(result.external.due_date).toBe(result.external.accomplish_time);
    const replay = await h.post('issue', 'a', body);
    expect(replay.body.data!.due_date_assignment).toEqual(result.due_date_assignment);
    expect(h.mcpCalls.filter((call) => call.args.dueDate)).toHaveLength(1);
    expect(statusWrites(h)).toBe(1);
  });

  it('sets the dueDate once when a normal update named only a done status', async () => {
    const h = await connected();
    const created = await createTask(h, 'Normal completion');
    const taskId = created.task_id as string;
    const externalId = created.external.external_id as string;
    h.upsertTask({
      ...h.tasks.get('tb-a')!.find((task) => task.id === externalId)!,
      startDate: '2026-12-01T00:00:00.000Z',
      dueDate: '2026-12-31T00:00:00.000Z',
    });
    const beforeStatusWrites = statusWrites(h);

    const result = await updateStage(h, taskId, { status_id: 'done' });

    expect(result.response.status).toBe(200);
    expect(result.body.data!.due_date_assignment).toMatchObject({ state: 'applied' });
    const after = await get(h, taskId);
    const task = h.tasks.get('tb-a')!.find((item) => item.id === externalId)!;
    expect(after.external).toMatchObject({
      tfs_id: 'done',
      is_done: true,
      start_date: '2026-12-01T00:00:00.000Z',
      due_date: task.accomplishTime,
    });
    expect(task).toMatchObject({
      startDate: '2026-12-01T00:00:00.000Z',
      dueDate: task.accomplishTime,
      tfsId: 'done',
      isDone: true,
    });
    expect(statusWrites(h)).toBe(beforeStatusWrites + 1);
    expect(
      h.mcpCalls.filter((call) => call.tool === 'teambition.task.update-status').at(-1),
    ).toMatchObject({
      args: { taskId: externalId, taskflowstatusId: 'done' },
    });
    expect(
      h.mcpCalls.filter((call) => call.args.dueDate !== undefined),
    ).toEqual([
      {
        token: expect.any(String),
        tool: 'teambition.task.update',
        args: { taskId: externalId, dueDate: task.accomplishTime },
      },
    ]);
  });

  it('writes the dueDate when stable receipt versions differ from the detail version', async () => {
    const h = await connected([SHARED_MAPPING], receiptVersionsDiffer);
    const taskId = (await createTask(h, 'Stable receipt versions', 'a', false)).task_id as string;
    const externalId = (await get(h, taskId)).external.external_id as string;
    const before = await get(h, taskId);
    expect(before.work_item).toBeNull();
    expect(before.issue.revision).toBe(0);
    expect(before.external).toMatchObject({ start_date: null, due_date: null });

    const result = await updateStage(h, taskId, { stage: 'done' });

    expect(result.response.status).toBe(200);
    const after = await get(h, taskId);
    const task = h.tasks.get('tb-a')!.find((item) => item.id === externalId)!;
    expect(result.body.data!.due_date_assignment).toMatchObject({
      state: 'applied',
      value: task.accomplishTime,
    });
    expect(after.external).toMatchObject({
      tfs_id: 'done',
      is_done: true,
      start_date: null,
      due_date: task.accomplishTime,
    });
    expect(h.mcpCalls.filter((call) => call.args.dueDate !== undefined)).toHaveLength(1);
  });

  it('does not overwrite a dueDate changed concurrently after the status transition', async () => {
    const h = await connected();
    const taskId = (await createTask(h, 'Concurrent dueDate', 'a', false)).task_id as string;
    const externalId = (await get(h, taskId)).external.external_id as string;
    const concurrentDueDate = '2026-12-25T12:00:00.000Z';
    const concurrentUpdated = '2026-12-24T08:29:00.000Z';
    let concurrentChangeApplied = false;
    h.beforeTool.set('teambition.task.update-status', () => {
      h.beforeTool.set('teambition.task.query', () => {
        const task = h.tasks.get('tb-a')!.find((item) => item.id === externalId)!;
        expect(task.tfsId).toBe('done');
        h.upsertTask({
          ...task,
          dueDate: concurrentDueDate,
          updated: concurrentUpdated,
        });
        concurrentChangeApplied = true;
      });
    });

    const result = await updateStage(h, taskId, { stage: 'done' });

    expect(result.response.status).toBe(200);
    expect(concurrentChangeApplied).toBe(true);
    expect(result.body.data!.due_date_assignment).toMatchObject({
      state: 'skipped',
      detail: 'remote_changed_after_transition',
    });
    expect(h.mcpCalls.filter((call) => call.args.dueDate !== undefined)).toHaveLength(0);
    const after = await get(h, taskId);
    expect(after.external).toMatchObject({
      tfs_id: 'done',
      is_done: true,
      due_date: concurrentDueDate,
    });
  });

  it('does not rewrite the dueDate when a normal update names the current done status', async () => {
    const h = await connected();
    const created = await createTask(h, 'Already done');
    const taskId = created.task_id as string;
    const externalId = created.external.external_id as string;
    const firstCompletionTime = '2026-12-24T06:30:00.000Z';
    h.setTaskStatus(externalId, {
      tfsId: 'done',
      isDone: true,
      accomplishTime: firstCompletionTime,
    });
    h.upsertTask({
      ...h.tasks.get('tb-a')!.find((task) => task.id === externalId)!,
      startDate: '2026-12-01T00:00:00.000Z',
      dueDate: firstCompletionTime,
    });
    const beforeStatusWrites = statusWrites(h);
    const beforeDueWrites = h.mcpCalls.filter(
      (call) => call.args.dueDate !== undefined,
    ).length;

    h.setAvailableStatuses(externalId, ['start']);
    const result = await updateStage(h, taskId, { status_id: 'done' });

    expect(result.response.status).toBe(200);
    expect(statusWrites(h)).toBe(beforeStatusWrites);
    expect(h.mcpCalls.filter((call) => call.args.dueDate !== undefined)).toHaveLength(
      beforeDueWrites,
    );
    const after = await get(h, taskId);
    expect(after.external).toMatchObject({
      tfs_id: 'done',
      is_done: true,
      due_date: firstCompletionTime,
    });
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

  it('writes each team default when no status is named, independently per team', async () => {
    const [first, second] = await connectedPair();
    const firstTask = (await createTask(first, 'Team A', 'a')).task_id as string;
    const secondTask = (await createTask(second, 'Team B', 'b')).task_id as string;

    expect((await setDefault(first, 'in_progress', 'dev')).response.status).toBe(200);
    const secondSet = await second.post('admin/status-defaults', 'b', {
      stage: 'in_progress',
      status_id: 'joint',
    });
    expect(secondSet.response.status).toBe(200);

    expect((await updateStage(first, firstTask, { stage: 'in_progress' }, 'a')).response.status).toBe(200);
    expect((await updateStage(second, secondTask, { stage: 'in_progress' }, 'b')).response.status).toBe(200);
    expect((await get(first, firstTask, 'a')).external.tfs_id).toBe('dev');
    expect((await get(second, secondTask, 'b')).external.tfs_id).toBe('joint');

    // Clearing one team's default leaves the other team's choice alone.
    const cleared = await first.post('admin/status-defaults/clear', 'a', { stage: 'in_progress' });
    expect(cleared.response.status).toBe(200);
    expect(stageView(await viewDefaults(first, 'a'), 'in_progress')).toMatchObject({
      default_status_id: null,
      resolution: 'ambiguous',
    });
    expect(stageView(await viewDefaults(second, 'b'), 'in_progress')).toMatchObject({
      default_status_id: 'joint',
      default_effective: true,
      resolution: 'team_default',
    });
  });

  it('uses an explicit completion status ahead of the team default', async () => {
    const h = await connected([
      {
        ...SHARED_MAPPING,
        statusMap: {
          start: 'todo',
          dev: 'in_progress',
          joint: 'in_progress',
          first: 'done',
          second: 'done',
          cancelled: 'cancelled',
        },
      },
    ]);
    const created = await createTask(h, 'Explicit completion');
    const taskId = created.task_id as string;
    expect((await setDefault(h, 'done', 'first')).response.status).toBe(200);
    const claimed = await h.post('issue', 'a', {
      operation: 'claim',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: created.work_item.revision,
      request_id: requestId('claim'),
    });
    expect(claimed.response.status).toBe(200);

    const completed = await h.post('issue', 'a', {
      operation: 'complete',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: claimed.body.data!.work_item.revision,
      issue: {
        acceptance: [{ text: 'A', done: true }],
        evidence: 'verified',
        status_id: 'second',
      },
      request_id: requestId('complete'),
    });

    expect(completed.response.status).toBe(200);
    expect(completed.body.data!.acceptance!.transition).toMatchObject({
      state: 'applied',
      status_id: 'second',
    });
    expect((await get(h, taskId)).external.tfs_id).toBe('second');
  });

  it('rejects an invalid explicit completion status before the summary write', async () => {
    const h = await connected();
    const created = await createTask(h, 'Invalid completion target');
    const taskId = created.task_id as string;
    expect((await setDefault(h, 'in_progress', 'dev')).response.status).toBe(200);
    const claimed = await h.post('issue', 'a', {
      operation: 'claim',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: created.work_item.revision,
      request_id: requestId('claim'),
    });
    expect(claimed.response.status).toBe(200);
    const comments = h.mcpCalls.filter((call) => call.tool === 'teambition.task.comment').length;
    const statusWriteCount = statusWrites(h);

    const refused = await h.post('issue', 'a', {
      operation: 'complete',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: claimed.body.data!.work_item.revision,
      issue: {
        acceptance: [{ text: 'A', done: true }],
        evidence: 'verified',
        status_id: 'bogus',
      },
      request_id: requestId('complete'),
    });

    expect(refused.response.status).toBe(409);
    expect(refused.body.message).toBe('TB_STATUS_TARGET_INVALID');
    expect(h.mcpCalls.filter((call) => call.tool === 'teambition.task.comment')).toHaveLength(comments);
    expect(statusWrites(h)).toBe(statusWriteCount);
    const after = await get(h, taskId);
    expect(after.acceptance).toBeNull();
    expect(after.claim!.state).toBe('claimed');
  });

  it('rejects a mapped completion status unavailable to the operator before the summary write', async () => {
    const h = await connected([
      {
        ...SHARED_MAPPING,
        statusMap: {
          start: 'todo',
          dev: 'in_progress',
          joint: 'in_progress',
          first: 'done',
          second: 'done',
          cancelled: 'cancelled',
        },
      },
    ]);
    const created = await createTask(h, 'Unavailable completion target');
    const taskId = created.task_id as string;
    h.setAvailableStatuses(created.external!.external_id, ['first']);
    const claimed = await h.post('issue', 'a', {
      operation: 'claim',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: created.work_item.revision,
      request_id: requestId('claim'),
    });
    expect(claimed.response.status).toBe(200);
    const comments = h.mcpCalls.filter((call) => call.tool === 'teambition.task.comment').length;
    const statusWriteCount = statusWrites(h);

    const refused = await h.post('issue', 'a', {
      operation: 'complete',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: claimed.body.data!.work_item.revision,
      issue: {
        acceptance: [{ text: 'A', done: true }],
        evidence: 'verified',
        status_id: 'second',
      },
      request_id: requestId('complete'),
    });

    expect(refused.response.status).toBe(409);
    expect(refused.body.message).toBe('TB_STATUS_TARGET_UNAVAILABLE');
    expect(refused.body.data).toEqual({
      stage: 'done',
      status_id: 'second',
      candidates: ['first'],
    });
    expect(h.mcpCalls.filter((call) => call.tool === 'teambition.task.comment')).toHaveLength(comments);
    expect(statusWrites(h)).toBe(statusWriteCount);
    const after = await get(h, taskId);
    expect(after.acceptance).toBeNull();
    expect(after.claim!.state).toBe('claimed');
    expect(after.external.tfs_id).toBe('start');
  });

  it('lets members read defaults but only managers change them', async () => {
    const h = await connected();
    h.memberRoles.set('usr-b', 'member');
    const taskId = (await createTask(h, 'Roles')).task_id as string;

    const memberView = await viewDefaults(h, 'b');
    expect(memberView).toMatchObject({ configured: true, can_manage: false, project_id: PROJECT });
    expect(memberView.stages.map((item) => item.stage)).toEqual([
      'backlog',
      'todo',
      'in_progress',
      'in_review',
      'done',
      'cancelled',
    ]);
    expect(stageView(memberView, 'in_progress')).toEqual({
      stage: 'in_progress',
      candidates: ['dev', 'joint'],
      default_status_id: null,
      default_effective: false,
      resolution: 'ambiguous',
    });
    expect(stageView(memberView, 'todo').resolution).toBe('unique_candidate');

    const forbidden = await h.post('admin/status-defaults', 'b', { stage: 'in_progress', status_id: 'dev' });
    expect(forbidden.response.status).toBe(403);
    expect(forbidden.body.message).toBe('TB_MANAGEMENT_FORBIDDEN');

    const invalid = await setDefault(h, 'in_progress', 'start');
    expect(invalid.response.status).toBe(409);
    expect(invalid.body.message).toBe('TB_STATUS_TARGET_INVALID');
    expect(invalid.body.data).toEqual({ stage: 'in_progress', status_id: 'start', candidates: ['dev', 'joint'] });
    expect(stageView(await viewDefaults(h, 'a'), 'in_progress').default_status_id).toBeNull();
    expect((await updateStage(h, taskId, { stage: 'in_progress' })).body.message).toBe('TB_STATUS_AMBIGUOUS');
  });

  it('deactivates a default the mapping no longer offers and falls back to the only candidate', async () => {
    const h = await connected();
    const taskId = (await createTask(h, 'Remapped')).task_id as string;
    expect((await setDefault(h, 'in_progress', 'dev')).response.status).toBe(200);

    h.restart({
      scopes: [
        {
          ...SHARED_MAPPING,
          statusMap: { start: 'todo', joint: 'in_progress', done: 'done', cancelled: 'cancelled' },
        },
      ],
    });

    expect(stageView(await viewDefaults(h, 'a'), 'in_progress')).toEqual({
      stage: 'in_progress',
      candidates: ['joint'],
      default_status_id: 'dev',
      default_effective: false,
      resolution: 'unique_candidate',
    });
    expect((await updateStage(h, taskId, { stage: 'in_progress' })).response.status).toBe(200);
    expect((await get(h, taskId)).external.tfs_id).toBe('joint');
  });

  it('keeps a default across a restart', async () => {
    const h = await connected();
    const taskId = (await createTask(h, 'Restart')).task_id as string;
    expect((await setDefault(h, 'in_progress', 'dev')).response.status).toBe(200);

    h.restart();

    expect(stageView(await viewDefaults(h, 'a'), 'in_progress')).toMatchObject({
      default_status_id: 'dev',
      default_effective: true,
    });
    expect((await updateStage(h, taskId, { stage: 'in_progress' })).response.status).toBe(200);
    expect((await get(h, taskId)).external.tfs_id).toBe('dev');
  });

  it('applies an explicit status on create, deriving the stage when none is named', async () => {
    const h = await connected();
    const created = await h.post('issue', 'a', {
      operation: 'create',
      agent_id: 'agent-a',
      teambition: { project_id: PROJECT },
      title: 'Named status',
      issue: { status_id: 'joint' },
      request_id: requestId('create'),
    });
    expect(created.response.status).toBe(200);
    expect(created.body.data!.external.tfs_id).toBe('joint');

    const creates = h.mcpCalls.filter((call) => call.tool === 'teambition.task.create').length;
    const refused = await h.post('issue', 'a', {
      operation: 'create',
      agent_id: 'agent-a',
      teambition: { project_id: PROJECT },
      title: 'Wrong stage',
      issue: { stage: 'todo', status_id: 'joint' },
      request_id: requestId('create'),
    });
    expect(refused.response.status).toBe(409);
    expect(refused.body.message).toBe('TB_STATUS_TARGET_INVALID');
    expect(h.mcpCalls.filter((call) => call.tool === 'teambition.task.create').length).toBe(creates);
  });

  it('restores the derived stage of a status-only update after a lost response', async () => {
    const h = await connected();
    const created = await createTask(h, 'Lost status response');
    const taskId = created.task_id as string;
    const before = await get(h, taskId);
    const statusWritesBefore = statusWrites(h);
    h.failNext.set('teambition.task.update-status', 'lost');

    const updated = await h.post('issue', 'a', {
      operation: 'update',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: before.work_item.revision,
      teambition: { updated: before.external.updated },
      issue: { status_id: 'joint' },
      request_id: 'status-only-lost-response',
    });
    expect(updated.response.status).toBe(200);
    expect(statusWrites(h)).toBe(statusWritesBefore + 1);

    h.restart({
      scopes: [{
        ...SHARED_MAPPING,
        statusMap: { ...SHARED_MAPPING.statusMap, joint: 'todo' },
      }],
    });
    const after = await get(h, taskId);
    expect(after.external.tfs_id).toBe('joint');
    expect(after.work_item!.stage).toBe('in_progress');
  });

  it('persists update intent before the remote write and recovers a crash before the final save', async () => {
    const h = await connected();
    const created = await createTask(h, 'Crash before final receipt');
    const taskId = created.task_id as string;
    const before = await get(h, taskId);
    const statusWritesBefore = statusWrites(h);
    const requestId = 'status-only-crash-before-final-save';
    let intentAtRemoteWrite: unknown;
    h.beforeTool.set('teambition.task.update-status', () => {
      const stored = JSON.parse(readFileSync(h.config.collaborationStorePath, 'utf8')) as {
        operations: Array<{ requestId: string; intent?: unknown }>;
      };
      intentAtRemoteWrite = stored.operations.find((item) => item.requestId === requestId)?.intent;
    });
    const body = {
      operation: 'update',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: before.work_item.revision,
      teambition: { updated: before.external.updated },
      issue: { status_id: 'joint' },
      request_id: requestId,
    };

    const updated = await h.post('issue', 'a', body);
    expect(updated.response.status).toBe(200);
    expect(intentAtRemoteWrite).toEqual({
      statusId: 'joint',
      stage: 'in_progress',
    });

    const stored = JSON.parse(readFileSync(h.config.collaborationStorePath, 'utf8')) as {
      operations: Array<{
        requestId: string;
        state: string;
        intent?: unknown;
        reconciliation?: unknown;
        resultRef?: unknown;
      }>;
      workItems: Array<{ taskId: string; stage: string }>;
    };
    const receipt = stored.operations.find((item) => item.requestId === requestId)!;
    receipt.state = 'pending';
    delete receipt.reconciliation;
    delete receipt.resultRef;
    stored.workItems.find((item) => item.taskId === taskId)!.stage = 'todo';
    writeFileSync(h.config.collaborationStorePath, JSON.stringify(stored));
    h.restart();

    const retry = await h.post('issue', 'a', body);
    expect(retry.response.status).toBe(200);
    expect(statusWrites(h)).toBe(statusWritesBefore + 1);
    const after = await get(h, taskId);
    expect(after.external.tfs_id).toBe('joint');
    expect(after.work_item!.stage).toBe('in_progress');
  });

  it('keeps a legacy status-only receipt unknown when its derived stage was not persisted', async () => {
    const h = await connected();
    const created = await createTask(h, 'Legacy status receipt');
    const taskId = created.task_id as string;
    const before = await get(h, taskId);
    const body = {
      operation: 'update',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: before.work_item.revision,
      teambition: { updated: before.external.updated },
      issue: { status_id: 'joint' },
      request_id: 'legacy-status-only-receipt',
    };
    const updated = await h.post('issue', 'a', body);
    expect(updated.response.status).toBe(200);

    const stored = JSON.parse(readFileSync(h.config.collaborationStorePath, 'utf8')) as {
      operations: Array<{
        requestId: string;
        state: string;
        intent?: { stage?: string };
        reconciliation?: unknown;
        resultRef?: unknown;
      }>;
      workItems: Array<{ taskId: string; stage: string }>;
    };
    const receipt = stored.operations.find(
      (item) => item.requestId === 'legacy-status-only-receipt',
    )!;
    receipt.state = 'pending';
    delete receipt.reconciliation;
    delete receipt.resultRef;
    delete receipt.intent?.stage;
    stored.workItems.find((item) => item.taskId === taskId)!.stage = 'todo';
    writeFileSync(h.config.collaborationStorePath, JSON.stringify(stored));
    h.restart();

    const retry = await h.post('issue', 'a', body);
    expect(retry.response.status).toBe(409);
    expect(retry.body.message).toBe('TB_WRITE_INDETERMINATE');
    expect(retry.body.data).toMatchObject({ pending: ['stage'] });
    const after = await get(h, taskId);
    expect(after.external.tfs_id).toBe('joint');
    expect(after.work_item!.stage).toBe('todo');
  });

  it('keeps a legacy update receipt unknown when its entire intent was not persisted', async () => {
    const h = await connected();
    const created = await createTask(h, 'Legacy update receipt');
    const taskId = created.task_id as string;
    const before = await get(h, taskId);
    const body = {
      operation: 'update',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: before.work_item.revision,
      teambition: { updated: before.external.updated },
      issue: { status_id: 'joint' },
      request_id: 'legacy-update-without-intent',
    };
    const updated = await h.post('issue', 'a', body);
    expect(updated.response.status).toBe(200);
    const statusWritesBefore = statusWrites(h);

    const stored = JSON.parse(readFileSync(h.config.collaborationStorePath, 'utf8')) as {
      operations: Array<{
        requestId: string;
        state: string;
        intent?: unknown;
        reconciliation?: unknown;
        resultRef?: unknown;
      }>;
      workItems: Array<{ taskId: string; stage: string }>;
    };
    const receipt = stored.operations.find(
      (item) => item.requestId === 'legacy-update-without-intent',
    )!;
    receipt.state = 'pending';
    delete receipt.reconciliation;
    delete receipt.resultRef;
    delete receipt.intent;
    stored.workItems.find((item) => item.taskId === taskId)!.stage = 'todo';
    writeFileSync(h.config.collaborationStorePath, JSON.stringify(stored));
    h.restart();

    const retry = await h.post('issue', 'a', body);
    expect(retry.response.status).toBe(409);
    expect(retry.body.message).toBe('TB_WRITE_INDETERMINATE');
    expect(retry.body.data).toMatchObject({
      reconciliation: 'partial',
      pending: ['intent'],
    });
    expect(statusWrites(h)).toBe(statusWritesBefore);
    const after = await get(h, taskId);
    expect(after.external.tfs_id).toBe('joint');
    expect(after.work_item!.stage).toBe('todo');
  });

  it('refuses an ambiguous create before a task exists and retries a partial status write once', async () => {
    const h = await connected();
    const createCalls = h.mcpCalls.filter((call) => call.tool === 'teambition.task.create').length;
    const ambiguous = await h.post('issue', 'a', {
      operation: 'create',
      agent_id: 'agent-a',
      teambition: { project_id: PROJECT },
      title: 'Ambiguous create',
      issue: { stage: 'in_progress' },
      request_id: requestId('create'),
    });
    expect(ambiguous.response.status).toBe(409);
    expect(ambiguous.body.message).toBe('TB_STATUS_AMBIGUOUS');
    expect(ambiguous.body.data).toEqual({
      stage: 'in_progress',
      candidates: ['dev', 'joint'],
    });
    expect(h.mcpCalls.filter((call) => call.tool === 'teambition.task.create').length).toBe(createCalls);

    const body = {
      operation: 'create',
      agent_id: 'agent-a',
      teambition: { project_id: PROJECT },
      title: 'Partial status create',
      issue: { status_id: 'joint' },
      request_id: requestId('create'),
    };
    h.failNext.set('teambition.task.update-status', 'timeout');
    const partial = await h.post('issue', 'a', body);
    expect(partial.response.status).toBe(409);
    expect(partial.body.message).toBe('TB_WRITE_INDETERMINATE');
    expect(partial.body.data).toMatchObject({ pending: ['status'] });
    const afterPartialCreate = h.mcpCalls.filter((call) => call.tool === 'teambition.task.create').length;

    const retry = await h.post('issue', 'a', body);
    expect(retry.response.status).toBe(409);
    expect(retry.body.message).toBe('TB_WRITE_INDETERMINATE');
    expect(retry.body.data).toMatchObject({ pending: ['status'] });
    expect(h.mcpCalls.filter((call) => call.tool === 'teambition.task.create').length)
      .toBe(afterPartialCreate);
  });
});
