import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TeambitionStatusWatcher } from '../../src/panel/teambition/status-watcher.js';
import { createTeambitionHarness, INSTANCE, ORG, PROJECT, TEAM, taskFixture, type TeambitionHarness } from './harness.js';

const team = {
  teamId: TEAM,
  organizationId: ORG,
  projectIds: [PROJECT],
  statusMap: { start: 'in_progress', done: 'done', cancelled: 'cancelled' },
};
const id = 'task-tb-a';
const startDate = '2026-12-23T01:00:00.000Z';
const dueDate = '2026-12-31T00:00:00.000Z';
const completedAt = '2026-12-24T06:28:01.819Z';
const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() };
let h: TeambitionHarness;

function watcher(userKey = 'key-a', taskIds = [id], baseline = '2026-12-24T06:00:00Z') {
  return new TeambitionStatusWatcher({
    service: h.service,
    caller: { instanceId: INSTANCE, teamId: TEAM, userKey },
    taskIds, projectIds: [PROJECT],
    stateStorePath: join(h.directory, 'watcher', 'state.json'),
    intervalMs: 60_000,
    logger,
    now: () => Date.parse(baseline),
  });
}

async function setup(writeEnabled = true) {
  h = createTeambitionHarness({ writeEnabled, scopes: [team] });
  await h.callback(await h.start('a'));
  h.upsertTask(taskFixture({ id, startDate, dueDate, tfsId: 'start' }));
  const prepared = await h.post('issue', 'a', {
    operation: 'prepare',
    agent_id: 'agent-a',
    teambition: { project_id: PROJECT, external_id: id },
    issue: {
      kind: 'bug', triage: 'ready-for-agent', stage: 'todo',
      acceptance: [{ text: 'A', done: false }],
    },
    request_id: 'prepare-watcher',
  });
  expect(prepared.response.status).toBe(200);
  return prepared.body.data!.task_id as string;
}

function task() {
  return h.tasks.get('tb-a')!.find((entry) => entry.id === id)!;
}

function complete(time = completedAt) {
  h.setTaskStatus(id, { tfsId: 'done', isDone: true, accomplishTime: time });
}

function writes() {
  return h.mcpCalls.filter((call) => call.tool === 'teambition.task.update');
}

afterEach(() => h.dispose());

describe('Teambition web completion observer', () => {
  it('uses the event time, preserves startDate, and never replays after restart or a manual edit', async () => {
    const taskId = await setup();
    const first = watcher();
    expect(await first.pollOnce()).toEqual([{ taskId, state: 'baseline' }]);
    complete();
    const outcomes = await Promise.all([first.pollOnce(), watcher().pollOnce()]);
    expect(outcomes.flat().map((v) => v.state).sort()).toEqual(['already_observed', 'applied']);
    expect(task()).toMatchObject({ startDate, dueDate: completedAt, accomplishTime: completedAt });
    expect(writes().map((call) => call.args)).toEqual([{ taskId: id, dueDate: completedAt }]);
    task().dueDate = dueDate;
    await watcher().pollOnce();
    expect(task().dueDate).toBe(dueDate);
    expect(writes()).toHaveLength(1);
  });

  it('skips historic and late completion times but accepts a newer completion between two polls', async () => {
    await setup();
    complete();
    const worker = watcher();
    await worker.pollOnce();
    await worker.pollOnce();
    complete('2026-12-23T05:00:00.000Z');
    await worker.pollOnce();
    expect(writes()).toHaveLength(0);
    const newer = '2026-12-24T07:03:23.456Z';
    h.setTaskStatus(id, { tfsId: 'start', isDone: false, accomplishTime: '' });
    complete(newer);
    await worker.pollOnce();
    expect(task().dueDate).toBe(newer);
    expect(writes()).toHaveLength(1);
  });

  it('waits for a credible completion time and refuses conflicting states or a concurrent edit', async () => {
    await setup();
    const worker = watcher();
    await worker.pollOnce();
    complete('2026-02-30T10:00:00Z');
    await worker.pollOnce();
    complete('');
    await worker.pollOnce();
    h.setTaskStatus(id, { tfsId: 'cancelled', isDone: true, accomplishTime: completedAt });
    await worker.pollOnce();
    complete('2026-12-24T07:00:00.000Z');
    h.beforeTool.set('teambition.task.query', () => {
      h.beforeTool.set('teambition.task.query', () => {
        task().dueDate = '2026-12-28T00:00:00Z';
        task().updated = '2026-12-24T07:00:03Z';
      });
    });
    await worker.pollOnce();
    expect(writes()).toHaveLength(0);
    expect(task().dueDate).toBe('2026-12-28T00:00:00Z');
  });

  it('only observes tasks bound by this caller and never writes with a read-only connection', async () => {
    await setup(false);
    await h.callback(await h.start('b'));
    expect(await watcher('key-b').pollOnce()).toEqual([]);
    expect(await watcher('key-a', ['unrelated-task']).pollOnce()).toEqual([]);
    const worker = watcher();
    await worker.pollOnce();
    complete();
    expect(await worker.pollOnce()).toMatchObject([{ state: 'write_disabled' }]);
    expect(writes()).toHaveLength(0);
  });

  it('does not retry a Memhub date write through the background account', async () => {
    const taskId = await setup();
    const worker = watcher('key-a', [id], '2023-11-14T22:13:19Z');
    await worker.pollOnce();
    h.failNext.set('teambition.task.update', 'timeout');
    const response = await h.post('issue', 'a', {
      operation: 'update', task_id: taskId, agent_id: 'agent-a',
      request_id: 'manual-update', expected_revision: 0,
      teambition: { updated: task().updated }, issue: { stage: 'done' },
    });
    expect(response.body.data!.due_date_assignment).toMatchObject({ state: 'indeterminate' });
    expect(await worker.pollOnce()).toMatchObject([{ state: 'skipped' }]);
    expect(writes()).toHaveLength(1);
    expect(task().dueDate).toBe(dueDate);
  });

  it('only reconciles a lost response on restart and never repeats the write', async () => {
    await setup();
    const worker = watcher();
    await worker.pollOnce();
    complete();
    h.failNext.set('teambition.task.update', 'lost');
    expect(await worker.pollOnce()).toMatchObject([{ state: 'indeterminate' }]);
    expect(await watcher().pollOnce()).toMatchObject([{ state: 'reconciled' }]);
    expect(writes()).toHaveLength(1);
  });
});
