import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import type { TeambitionIssueView } from '../../src/panel/teambition/contracts.js';
import {
  ORG,
  PROJECT,
  TEAM,
  SCOPES,
  createTeambitionHarness,
  taskFixture,
  type HarnessOptions,
  type HarnessUser,
  type TeambitionHarness,
} from './harness.js';

const harnesses: TeambitionHarness[] = [];
const EXTERNAL_ID = 'task-claimant';
const STATUS_SCOPE = {
  teamId: TEAM,
  organizationId: ORG,
  projectIds: [PROJECT],
  statusMap: { start: 'todo', done: 'done' },
};

let requestCounter = 0;
function requestId(prefix: string): string {
  requestCounter += 1;
  return `${prefix}-${requestCounter}`;
}

async function connected(
  options: HarnessOptions = {},
  beforeConnect?: (harness: TeambitionHarness) => void,
): Promise<TeambitionHarness> {
  const harness = createTeambitionHarness({
    writeEnabled: true,
    scopes: [STATUS_SCOPE],
    ...options,
  });
  harnesses.push(harness);
  beforeConnect?.(harness);
  for (const user of ['a', 'b'] as HarnessUser[]) {
    const response = await harness.callback(await harness.start(user));
    expect(response.headers.get('location')).toBe('/#/?teambition=connected');
  }
  return harness;
}

function view(
  result: Awaited<ReturnType<TeambitionHarness['post']>>,
): TeambitionIssueView {
  expect(result.response.status).toBe(200);
  return result.body.data as unknown as TeambitionIssueView;
}

function updateCalls(harness: TeambitionHarness) {
  return harness.mcpCalls.filter((call) => call.tool === 'teambition.task.update');
}

function queryCalls(harness: TeambitionHarness) {
  return harness.mcpCalls.filter((call) => call.tool === 'teambition.task.query');
}

function claimantOf(item: TeambitionIssueView) {
  const execution = item.execution as unknown as {
    claimant?: {
      agent_id: string;
      tb_user_id: string;
      assignment: { state: string; detail?: string };
    } | null;
  };
  return execution.claimant ?? null;
}

async function prepare(harness: TeambitionHarness): Promise<TeambitionIssueView> {
  return view(
    await harness.post('issue', 'a', {
      operation: 'prepare',
      agent_id: 'agent-a',
      teambition: { project_id: PROJECT, external_id: EXTERNAL_ID },
      issue: {
        kind: 'bug',
        triage: 'ready-for-agent',
        stage: 'todo',
        acceptance: [{ text: 'A', done: false }],
      },
      request_id: requestId('prepare'),
    }),
  );
}

function claimBody(prepared: TeambitionIssueView, id = requestId('claim')) {
  return {
    operation: 'claim',
    agent_id: 'agent-a',
    task_id: prepared.task_id,
    expected_revision: prepared.work_item?.revision ?? 0,
    teambition: { updated: prepared.external.updated },
    request_id: id,
  };
}

async function claim(
  harness: TeambitionHarness,
  prepared: TeambitionIssueView,
  id = requestId('claim'),
) {
  return view(await harness.post('issue', 'a', claimBody(prepared, id)));
}

async function getTask(
  harness: TeambitionHarness,
  taskId: string,
  user: HarnessUser = 'a',
) {
  return view(
    await harness.post('issue', user, {
      operation: 'get',
      agent_id: `agent-${user}`,
      task_id: taskId,
    }),
  );
}

afterEach(() => {
  for (const harness of harnesses.splice(0)) harness.dispose();
});

describe('Teambition claimant and task executor', () => {
  it('assigns the authorized TB user from the official empty executor value and keeps the claimant private', async () => {
    const harness = await connected({
      scopes: [STATUS_SCOPE],
      sharedTasks: [
        taskFixture({
          id: EXTERNAL_ID,
          content: 'Claimant',
          tfsId: 'start',
          executorId: '',
        }),
      ],
    });
    const prepared = await prepare(harness);

    // The official read returns an empty string. Core normalizes it to null,
    // so the Panel view must distinguish "no executor" from an unknown field.
    expect(prepared.external.executor_id).toBeNull();

    const remoteBefore = prepared.external.updated;
    const claimRequestId = requestId('claim');
    const claimant = await claim(harness, prepared, claimRequestId);
    const task = harness.tasks.get('tb-a')!.find((item) => item.id === EXTERNAL_ID)!;

    expect(updateCalls(harness)).toEqual([
      {
        token: expect.any(String),
        tool: 'teambition.task.update',
        args: { taskId: EXTERNAL_ID, executorId: 'tb-a' },
      },
    ]);
    expect(task.executorId).toBe('tb-a');
    expect(task.updated).not.toBe(remoteBefore);
    expect(claimant.external).toMatchObject({
      updated: task.updated,
      executor_id: 'tb-a',
    });
    expect(claimantOf(claimant)).toEqual({
      agent_id: 'agent-a',
      tb_user_id: 'tb-a',
      assignment: { state: 'applied' },
    });
    expect(JSON.stringify(claimantOf(claimant))).not.toContain('usr-a');

    const replayed = await claim(harness, prepared, claimRequestId);
    expect(replayed.external.updated).toBe(task.updated);
    expect(updateCalls(harness)).toHaveLength(1);

    const otherUser = await getTask(harness, claimant.task_id, 'b');
    expect(otherUser.external.executor_id).toBe('tb-a');
    expect(claimantOf(otherUser)).toBeNull();
    expect(JSON.stringify(otherUser.execution)).not.toContain('tb-a');
    expect(JSON.stringify(otherUser)).not.toContain('usr-a');
  });

  it('keeps an existing executor and reports self-assignment or conflict without rewriting', async () => {
    for (const executor of ['tb-a', 'tb-b']) {
    const harness = await connected({
      scopes: [STATUS_SCOPE],
        sharedTasks: [
          taskFixture({
            id: EXTERNAL_ID,
            content: `Executor ${executor}`,
            tfsId: 'start',
            executorId: executor,
          }),
        ],
      });
      const prepared = await prepare(harness);
      const claimant = await claim(harness, prepared);

      expect(claimant.external.executor_id).toBe(executor);
      expect(claimantOf(claimant)).toMatchObject({
        agent_id: 'agent-a',
        tb_user_id: 'tb-a',
        assignment: { state: executor === 'tb-a' ? 'already_assigned' : 'conflict' },
      });
      expect(updateCalls(harness)).toHaveLength(0);
      expect(
        harness.tasks.get('tb-a')!.find((item) => item.id === EXTERNAL_ID)!.executorId,
      ).toBe(executor);
    }
  });

  it('records a local claim without assigning an executor when the personal grant is read-only', async () => {
    const harness = await connected(
      {
        scopes: [STATUS_SCOPE],
        sharedTasks: [taskFixture({ id: EXTERNAL_ID, tfsId: 'start', executorId: '' })],
      },
      (instance) => instance.setTokenScopes(SCOPES.split(' ')),
    );
    const prepared = await prepare(harness);
    const claimant = await claim(harness, prepared);

    expect(claimant.claim).toMatchObject({ agent_id: 'agent-a' });
    expect(claimantOf(claimant)).toMatchObject({
      agent_id: 'agent-a',
      tb_user_id: 'tb-a',
      assignment: { state: 'skipped' },
    });
    expect(claimant.external.executor_id).toBeNull();
    expect(updateCalls(harness)).toHaveLength(0);
  });

  it('rejects a stale remote version before creating a local claim', async () => {
    const harness = await connected({
      scopes: [STATUS_SCOPE],
      sharedTasks: [taskFixture({ id: EXTERNAL_ID, tfsId: 'start', executorId: '' })],
    });
    const prepared = await prepare(harness);
    const stale = await harness.post('issue', 'a', {
      ...claimBody(prepared),
      teambition: { updated: '2000-01-01T00:00:00.000Z' },
    });

    expect(stale.response.status).toBe(409);
    expect(stale.body.message).toBe('TB_REMOTE_CHANGED');
    const unchanged = await getTask(harness, prepared.task_id);
    expect(unchanged.claim).toBeNull();
    expect(updateCalls(harness)).toHaveLength(0);
  });

  it('rejects a manual executor assignment that appears during the dependency check', async () => {
    const harness = await connected({
      scopes: [STATUS_SCOPE],
      sharedTasks: [
        taskFixture({ id: EXTERNAL_ID, tfsId: 'start', executorId: '' }),
        taskFixture({ id: 'task-blocker', tfsId: 'done', isDone: true, executorId: 'tb-b' }),
      ],
    });
    const blocker = view(
      await harness.post('issue', 'a', {
        operation: 'prepare',
        agent_id: 'agent-a',
        teambition: { project_id: PROJECT, external_id: 'task-blocker' },
        issue: {
          kind: 'enhancement',
          triage: 'ready-for-agent',
          stage: 'todo',
          acceptance: [{ text: 'B', done: false }],
        },
        request_id: requestId('prepare-blocker'),
      }),
    );
    const prepared = view(
      await harness.post('issue', 'a', {
        operation: 'prepare',
        agent_id: 'agent-a',
        teambition: { project_id: PROJECT, external_id: EXTERNAL_ID },
        issue: {
          kind: 'bug',
          triage: 'ready-for-agent',
          stage: 'todo',
          acceptance: [{ text: 'A', done: false }],
          blocked_by: [blocker.task_id],
        },
        request_id: requestId('prepare-target'),
      }),
    );
    const target = harness.tasks.get('tb-a')!.find((item) => item.id === EXTERNAL_ID)!;
    let detailReads = 0;
    const changeTarget = () => {
      detailReads += 1;
      if (detailReads === 2) {
        target.executorId = 'tb-b';
        target.updated = '2099-01-01T00:00:00.000Z';
        return;
      }
      harness.beforeTool.set('teambition.task.query', changeTarget);
    };
    harness.beforeTool.set('teambition.task.query', changeTarget);

    const refused = await harness.post('issue', 'a', claimBody(prepared));

    expect(refused.response.status).toBe(409);
    expect(refused.body.message).toBe('TB_REMOTE_CHANGED');
    expect(updateCalls(harness)).toHaveLength(0);
    const unchanged = await getTask(harness, prepared.task_id);
    expect(unchanged.claim).toBeNull();
    expect(unchanged.external.executor_id).toBe('tb-b');
  });

  it('reconciles a lost executor write with the same request and does not write twice', async () => {
    const harness = await connected({
      scopes: [STATUS_SCOPE],
      sharedTasks: [taskFixture({ id: EXTERNAL_ID, tfsId: 'start', executorId: '' })],
    });
    const prepared = await prepare(harness);
    const requestIdValue = requestId('claim-lost');
    const queriesBeforeClaim = queryCalls(harness).length;
    harness.failNext.set('teambition.task.update', 'lost');
    const first = view(await harness.post('issue', 'a', claimBody(prepared, requestIdValue)));

    expect(first.claim).toMatchObject({ agent_id: 'agent-a' });
    expect(claimantOf(first)).toMatchObject({
      agent_id: 'agent-a',
      tb_user_id: 'tb-a',
      assignment: { state: 'applied' },
    });
    expect(updateCalls(harness)).toHaveLength(1);
    expect(queryCalls(harness).length).toBeGreaterThan(queriesBeforeClaim + 1);
    expect(queryCalls(harness).at(-1)?.args).toMatchObject({ taskId: EXTERNAL_ID });

    const replayed = await claim(harness, prepared, requestIdValue);
    expect(claimantOf(replayed)).toMatchObject({
      assignment: { state: 'applied' },
    });
    expect(replayed.external.executor_id).toBe('tb-a');
    expect(updateCalls(harness)).toHaveLength(1);
  });

  it('allows another user to reuse the same request id after the executor is manually cleared', async () => {
    const harness = await connected({
      scopes: [STATUS_SCOPE],
      sharedTasks: [taskFixture({ id: EXTERNAL_ID, tfsId: 'start', executorId: '' })],
    });
    const prepared = await prepare(harness);
    const sharedRequestId = 'same-claim-request';
    const first = await claim(harness, prepared, sharedRequestId);
    expect(claimantOf(first)).toMatchObject({
      tb_user_id: 'tb-a',
      assignment: { state: 'applied' },
    });

    const released = view(
      await harness.post('issue', 'a', {
        operation: 'release',
        agent_id: 'agent-a',
        task_id: prepared.task_id,
        expected_revision: first.work_item?.revision ?? 1,
        request_id: requestId('release'),
      }),
    );
    expect(released.claim).toBeNull();

    const task = harness.tasks.get('tb-a')!.find((item) => item.id === EXTERNAL_ID)!;
    task.executorId = '';
    task.updated = '2099-01-01T00:00:00.000Z';
    const latest = await getTask(harness, prepared.task_id, 'b');
    expect(latest.external).toMatchObject({
      executor_id: null,
      updated: task.updated,
    });

    const second = view(
      await harness.post('issue', 'b', {
        operation: 'claim',
        agent_id: 'agent-b',
        task_id: prepared.task_id,
        expected_revision: latest.work_item?.revision ?? 2,
        teambition: { updated: latest.external.updated },
        request_id: sharedRequestId,
      }),
    );

    expect(claimantOf(second)).toEqual({
      agent_id: 'agent-b',
      tb_user_id: 'tb-b',
      assignment: { state: 'applied' },
    });
    expect(second.external.executor_id).toBe('tb-b');
    expect(task.executorId).toBe('tb-b');
    expect(updateCalls(harness)).toHaveLength(2);

    const stored = JSON.parse(readFileSync(harness.config.collaborationStorePath, 'utf8')) as {
      claims: Array<{
        taskId: string;
        requestId: string;
        agentId: string;
        userId: string;
        tbUserId?: string;
        state: string;
        executorAssignment?: { state: string };
      }>;
    };
    const claimRecords = stored.claims.filter((claim) => claim.taskId === prepared.task_id);
    expect(claimRecords).toHaveLength(2);
    expect(claimRecords[0]).toMatchObject({
      requestId: sharedRequestId,
      agentId: 'agent-a',
      userId: 'usr-a',
      tbUserId: 'tb-a',
      state: 'released',
      executorAssignment: { state: 'applied' },
    });
    expect(claimRecords[1]).toMatchObject({
      requestId: sharedRequestId,
      agentId: 'agent-b',
      userId: 'usr-b',
      tbUserId: 'tb-b',
      state: 'claimed',
      executorAssignment: { state: 'applied' },
    });
  });

  it('treats a missing executor field and disabled writes as skipped without a TB write', async () => {
    const missing = await connected({
      scopes: [STATUS_SCOPE],
      sharedTasks: [taskFixture({ id: EXTERNAL_ID, tfsId: 'start', executorId: '' })],
    });
    const missingTask = missing.tasks.get('tb-a')!.find((item) => item.id === EXTERNAL_ID)!;
    delete (missingTask as { executorId?: string | null }).executorId;
    const missingPrepared = await prepare(missing);
    const missingClaim = await claim(missing, missingPrepared);
    expect(claimantOf(missingClaim)).toMatchObject({
      assignment: { state: 'skipped', detail: 'executor_unknown' },
    });
    expect(missingClaim.external.executor_id).toBeNull();
    expect(updateCalls(missing)).toHaveLength(0);

    const disabled = await connected({
      writeEnabled: false,
      scopes: [STATUS_SCOPE],
      sharedTasks: [taskFixture({ id: EXTERNAL_ID, tfsId: 'start', executorId: '' })],
    });
    const disabledPrepared = await prepare(disabled);
    const disabledClaim = await claim(disabled, disabledPrepared);
    expect(claimantOf(disabledClaim)).toMatchObject({
      assignment: { state: 'skipped', detail: 'write_disabled' },
    });
    expect(disabledClaim.claim).toMatchObject({ agent_id: 'agent-a' });
    expect(updateCalls(disabled)).toHaveLength(0);
  });
});
