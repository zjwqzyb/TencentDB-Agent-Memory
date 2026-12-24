import { afterEach, describe, expect, it } from 'vitest';
import {
  API_PREFIX,
  INSTANCE,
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

function harness(options: HarnessOptions = {}): TeambitionHarness {
  const created = createTeambitionHarness(options);
  harnesses.push(created);
  return created;
}

async function connected(options: HarnessOptions = {}): Promise<TeambitionHarness> {
  const created = harness(options);
  for (const user of ['a', 'b'] as HarnessUser[]) {
    const response = await created.callback(await created.start(user));
    expect(response.headers.get('location')).toBe('/#/?teambition=connected');
  }
  return created;
}

let requestCounter = 0;
function requestId(prefix: string): string {
  requestCounter += 1;
  return `${prefix}-${requestCounter}`;
}

afterEach(() => {
  for (const created of harnesses.splice(0)) created.dispose();
});

describe('Teambition collaboration writes and claims', () => {
  it('keeps task writes closed by default while local prepare still records acceptance', async () => {
    const h = await connected();
    const prepared = await h.post('issue', 'a', {
      operation: 'prepare',
      agent_id: 'agent-a',
      teambition: { project_id: PROJECT, external_id: 'task-tb-a' },
      issue: {
        kind: 'enhancement',
        triage: 'ready-for-agent',
        stage: 'todo',
        acceptance: [{ text: 'A', done: false }],
      },
      request_id: requestId('prepare'),
    });
    expect(prepared.response.status).toBe(200);
    expect(prepared.body.data!.work_item).toMatchObject({
      kind: 'enhancement',
      triage: 'ready-for-agent',
      acceptance: [{ text: 'A', done: false }],
    });

    const created = await h.post('issue', 'a', {
      operation: 'create',
      agent_id: 'agent-a',
      teambition: { project_id: PROJECT },
      title: 'Blocked',
      request_id: requestId('create'),
    });
    expect(created.response.status).toBe(503);
    expect(created.body.message).toBe('TB_WRITE_DISABLED');
    expect(h.mcpCalls.filter((call) => call.tool === 'teambition.task.create')).toHaveLength(0);
  });

  it('runs create, prepare, claim, update, comment and complete with a fixed safe summary', async () => {
    const h = await connected({ writeEnabled: true, scopes: [STATUS_SCOPE] });
    const created = await h.post('issue', 'a', {
      operation: 'create',
      agent_id: 'agent-a',
      teambition: { project_id: PROJECT },
      title: 'Parent',
      description: 'Parent body',
      issue: { stage: 'todo' },
      request_id: requestId('create'),
    });
    expect(created.response.status).toBe(200);
    const taskId = created.body.data!.task_id as string;
    const externalId = created.body.data!.external!.external_id as string;
    expect(created.body.data!.external!.tfs_id).toBe('start');

    const prepared = await h.post('issue', 'a', {
      operation: 'prepare',
      agent_id: 'agent-a',
      task_id: taskId,
      issue: {
        kind: 'enhancement',
        triage: 'ready-for-agent',
        stage: 'todo',
        acceptance: [
          { text: 'SECRET-ITEM-ONE', done: false },
          { text: 'SECRET-ITEM-TWO', done: false },
        ],
      },
      request_id: requestId('prepare'),
    });
    expect(prepared.body.data!.ready).toBe(true);
    expect(prepared.body.data!.work_item!.revision).toBe(0);

    const claimed = await h.post('issue', 'a', {
      operation: 'claim',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: 0,
      request_id: requestId('claim'),
    });
    expect(claimed.response.status).toBe(200);
    expect(claimed.body.data!.claim).toMatchObject({ agent_id: 'agent-a', state: 'claimed' });
    expect(claimed.body.data!.work_item!.revision).toBe(1);
    const claimedUpdated = claimed.body.data!.external!.updated as string;

    const updated = await h.post('issue', 'a', {
      operation: 'update',
      agent_id: 'agent-a',
      task_id: taskId,
      title: 'Parent updated',
      expected_revision: 1,
      teambition: { updated: claimedUpdated },
      request_id: requestId('update'),
    });
    expect(updated.response.status).toBe(200);
    expect(updated.body.data!.title).toBe('Parent updated');
    // A title-only update does not change the local work item.
    expect(updated.body.data!.work_item!.revision).toBe(1);

    const commented = await h.post('issue', 'a', {
      operation: 'comment',
      agent_id: 'agent-a',
      task_id: taskId,
      body: 'progress note',
      expected_revision: 1,
      teambition: { updated: updated.body.data!.external!.updated as string },
      request_id: requestId('comment'),
    });
    expect(commented.response.status).toBe(200);

    const completed = await h.post('issue', 'a', {
      operation: 'complete',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: 1,
      issue: {
        acceptance: [
          { text: 'SECRET-ITEM-ONE', done: true },
          { text: 'SECRET-ITEM-TWO', done: true },
        ],
        evidence: 'raw evidence with token abc',
      },
      request_id: requestId('complete'),
    });
    expect(completed.response.status).toBe(200);
    expect(completed.body.data!.acceptance!.writeback.state).toBe('applied');
    expect(completed.body.data!.work_item).toMatchObject({ stage: 'done', revision: 2 });
    expect(completed.body.data!.acceptance!.transition).toMatchObject({
      state: 'applied',
      status_id: 'done',
    });
    expect(completed.body.data!.external!.is_done).toBe(true);
    expect(completed.body.data!.external!.tfs_id).toBe('done');

    const comments = h.comments.get(externalId) ?? [];
    const summary = comments.at(-1)!.content;
    expect(summary).toContain('Memhub Agent 验收通过');
    expect(summary).toContain('验收项: 2/2');
    expect(summary).toContain('memhub:op:');
    expect(summary).not.toContain('SECRET-ITEM-ONE');
    expect(summary).not.toContain('SECRET-ITEM-TWO');
    expect(summary).not.toContain('raw evidence');
  });

  it('applies every readiness condition and treats a mapped cancelled predecessor as cancelled', async () => {
    const fixtures: TbTaskFixture[] = [
      taskFixture({ id: 'task-spec', content: 'Spec', tfsId: 'start' }),
      taskFixture({ id: 'task-ready', content: 'Ready', tfsId: 'start' }),
      taskFixture({ id: 'task-open', content: 'Open', tfsId: 'start' }),
      taskFixture({
        id: 'task-cancelled',
        content: 'Cancelled',
        tfsId: 'cancelled',
        isDone: true,
      }),
      taskFixture({ id: 'task-done', content: 'Done', tfsId: 'done', isDone: true }),
      taskFixture({ id: 'task-blocked-open', content: 'Blocked open', tfsId: 'start' }),
      taskFixture({
        id: 'task-blocked-cancelled',
        content: 'Blocked cancelled',
        tfsId: 'start',
      }),
      taskFixture({ id: 'task-blocked-unbound', content: 'Blocked unbound', tfsId: 'start' }),
      taskFixture({ id: 'task-blocked-done', content: 'Blocked done', tfsId: 'start' }),
    ];
    const h = await connected({
      writeEnabled: true,
      scopes: [STATUS_SCOPE],
      sharedTasks: fixtures,
    });

    async function internalId(externalId: string): Promise<string> {
      const result = await h.post('issue', 'a', {
        operation: 'get',
        agent_id: 'agent-a',
        teambition: { project_id: PROJECT, external_id: externalId },
      });
      expect(result.response.status).toBe(200);
      return result.body.data!.task_id as string;
    }

    const openId = await internalId('task-open');
    const cancelledId = await internalId('task-cancelled');
    const doneId = await internalId('task-done');

    async function prepare(
      externalId: string,
      issue: Record<string, unknown>,
    ): Promise<void> {
      const result = await h.post('issue', 'a', {
        operation: 'prepare',
        agent_id: 'agent-a',
        teambition: { project_id: PROJECT, external_id: externalId },
        issue: {
          kind: 'enhancement',
          triage: 'ready-for-agent',
          stage: 'todo',
          acceptance: [{ text: 'A', done: false }],
          ...issue,
        },
        request_id: requestId('prepare'),
      });
      expect(result.response.status).toBe(200);
    }

    await prepare('task-spec', { kind: 'spec' });
    await prepare('task-ready', {});
    await prepare('task-open', {});
    await prepare('task-cancelled', {});
    await prepare('task-done', {});
    await prepare('task-blocked-open', { blocked_by: [openId] });
    await prepare('task-blocked-cancelled', { blocked_by: [cancelledId] });
    await prepare('task-blocked-unbound', {
      blocked_by: [`task-tb-${'0'.repeat(32)}`],
    });
    await prepare('task-blocked-done', { blocked_by: [doneId] });

    async function claim(externalId: string) {
      return h.post('issue', 'a', {
        operation: 'claim',
        agent_id: 'agent-a',
        teambition: { project_id: PROJECT, external_id: externalId },
        expected_revision: 0,
        request_id: requestId('claim'),
      });
    }

    const spec = await claim('task-spec');
    expect(spec.response.status).toBe(409);
    expect(spec.body.message).toBe('TB_NOT_READY');
    expect((spec.body.data as { reasons?: string[] }).reasons).toContain('spec_not_claimable');

    const ready = await claim('task-ready');
    expect(ready.response.status).toBe(200);

    const blockedOpen = await claim('task-blocked-open');
    expect(blockedOpen.response.status).toBe(409);
    expect((blockedOpen.body.data as { reasons?: string[] }).reasons).toContain('blocker_open');

    const blockedCancelled = await claim('task-blocked-cancelled');
    expect(blockedCancelled.response.status).toBe(409);
    expect(
      (blockedCancelled.body.data as { reasons?: string[] }).reasons,
    ).toContain('blocker_cancelled');
    expect(
      (blockedCancelled.body.data as { reasons?: string[] }).reasons,
    ).not.toContain('blocker_open');

    const blockedUnbound = await claim('task-blocked-unbound');
    expect(blockedUnbound.response.status).toBe(409);
    expect(
      (blockedUnbound.body.data as { reasons?: string[] }).reasons,
    ).toContain('blocker_unknown');

    const blockedDone = await claim('task-blocked-done');
    expect(blockedDone.response.status).toBe(200);
  });

  it('allows only one of two Agents to claim the same task concurrently', async () => {
    const h = await connected({
      writeEnabled: true,
      scopes: [STATUS_SCOPE],
      sharedTasks: [
        taskFixture({ id: 'task-shared-claim', content: 'Shared claim', tfsId: 'start' }),
      ],
    });
    const prepared = await h.post('issue', 'a', {
      operation: 'prepare',
      agent_id: 'agent-a',
      teambition: { project_id: PROJECT, external_id: 'task-shared-claim' },
      issue: {
        kind: 'enhancement',
        triage: 'ready-for-agent',
        stage: 'todo',
        acceptance: [{ text: 'A', done: false }],
      },
      request_id: requestId('prepare'),
    });
    expect(prepared.response.status).toBe(200);

    const [first, second] = await Promise.all([
      h.post('issue', 'a', {
        operation: 'claim',
        agent_id: 'agent-a',
        task_id: prepared.body.data!.task_id as string,
        expected_revision: 0,
        request_id: requestId('claim-a'),
      }),
      h.post('issue', 'b', {
        operation: 'claim',
        agent_id: 'agent-b',
        teambition: { project_id: PROJECT, external_id: 'task-shared-claim' },
        expected_revision: 0,
        request_id: requestId('claim-b'),
      }),
    ]);
    const statuses = [first.response.status, second.response.status].sort();
    expect(statuses).toEqual([200, 409]);
    const winner = first.response.status === 200 ? first : second;
    const loser = first.response.status === 200 ? second : first;
    expect(loser.body.message).toBe('TB_ALREADY_CLAIMED');
    expect((loser.body.data as { agent_id?: string }).agent_id).toBe(
      winner.body.data!.claim!.agent_id,
    );
  });

  it('re-reads before an update and does not claim atomic CAS during the write', async () => {
    const h = await connected({ writeEnabled: true, scopes: [STATUS_SCOPE] });
    const created = await h.post('issue', 'a', {
      operation: 'create',
      agent_id: 'agent-a',
      teambition: { project_id: PROJECT },
      title: 'CAS',
      issue: { stage: 'todo' },
      request_id: requestId('create'),
    });
    const taskId = created.body.data!.task_id as string;
    const externalId = created.body.data!.external!.external_id as string;
    await h.post('issue', 'a', {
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
    const claimed = await h.post('issue', 'a', {
      operation: 'claim',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: 0,
      request_id: requestId('claim'),
    });
    expect(claimed.response.status).toBe(200);
    const updated = claimed.body.data!.external!.updated as string;

    const writesBefore = h.mcpCalls.filter(
      (call) =>
        call.tool === 'teambition.task.update' &&
        call.args.executorId === undefined &&
        call.args.startDate === undefined,
    ).length;
    const stale = await h.post('issue', 'a', {
      operation: 'update',
      agent_id: 'agent-a',
      task_id: taskId,
      title: 'Stale',
      expected_revision: 1,
      teambition: { updated: '2000-01-01T00:00:00.000Z' },
      request_id: requestId('update-stale'),
    });
    expect(stale.response.status).toBe(409);
    expect(stale.body.message).toBe('TB_REMOTE_CHANGED');
    expect(
      h.mcpCalls.filter(
        (call) =>
          call.tool === 'teambition.task.update' &&
          call.args.executorId === undefined &&
          call.args.startDate === undefined,
      ).length,
    ).toBe(writesBefore);

    const fresh = await h.post('issue', 'a', {
      operation: 'update',
      agent_id: 'agent-a',
      task_id: taskId,
      title: 'Fresh',
      expected_revision: 1,
      teambition: { updated },
      request_id: requestId('update-fresh'),
    });
    expect(fresh.response.status).toBe(200);

    const task = h.tasks
      .get('tb-a')!
      .find((item) => item.id === externalId)!;
    h.beforeTool.set('teambition.task.update', () => {
      task.updated = '2099-01-01T00:00:00.000Z';
    });
    const concurrent = await h.post('issue', 'a', {
      operation: 'update',
      agent_id: 'agent-a',
      task_id: taskId,
      title: 'Concurrent',
      expected_revision: 1,
      teambition: { updated: fresh.body.data!.external!.updated as string },
      request_id: requestId('update-concurrent'),
    });
    expect(concurrent.response.status).toBe(200);
    expect(concurrent.body.data!.title).toBe('Concurrent');
  });
});
