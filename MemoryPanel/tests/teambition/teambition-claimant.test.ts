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
const MANUAL_START = '2026-01-01T00:00:00.000Z';
const MANUAL_DUE = '2099-12-31T00:00:00.000Z';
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
      start_date_assignment: { state: string; value: string; detail?: string };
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
  it('assigns the authorized TB user and claim time, then replays and reads both back', async () => {
    const harness = await connected({
      scopes: [STATUS_SCOPE],
      sharedTasks: [
        taskFixture({
          id: EXTERNAL_ID,
          content: 'Claimant',
          tfsId: 'start',
          executorId: '',
          startDate: MANUAL_START,
          dueDate: MANUAL_DUE,
        }),
      ],
    });
    const prepared = await prepare(harness);

    // The official read returns an empty string. Core normalizes it to null,
    // so the Panel view must distinguish "no executor" from an unknown field.
    expect(prepared.external.executor_id).toBeNull();
    expect(prepared.external).toMatchObject({
      start_date: MANUAL_START,
      due_date: MANUAL_DUE,
    });

    const remoteBefore = prepared.external.updated;
    const claimRequestId = requestId('claim');
    const claimant = await claim(harness, prepared, claimRequestId);
    const task = harness.tasks.get('tb-a')!.find((item) => item.id === EXTERNAL_ID)!;
    const claimedAt = claimant.claim!.claimed_at!;

    expect(claimedAt).toBe(claimant.execution.agent_started_at);

    expect(updateCalls(harness)).toEqual([
      {
        token: expect.any(String),
        tool: 'teambition.task.update',
        args: { taskId: EXTERNAL_ID, executorId: 'tb-a' },
      },
      {
        token: expect.any(String),
        tool: 'teambition.task.update',
        args: { taskId: EXTERNAL_ID, startDate: claimedAt },
      },
    ]);
    expect(task).toMatchObject({
      executorId: 'tb-a',
      startDate: claimedAt,
      dueDate: MANUAL_DUE,
    });
    expect(task.updated).not.toBe(remoteBefore);
    expect(claimant.external).toMatchObject({
      updated: task.updated,
      executor_id: 'tb-a',
      start_date: claimedAt,
      due_date: MANUAL_DUE,
    });
    expect(claimantOf(claimant)).toMatchObject({
      agent_id: 'agent-a',
      tb_user_id: 'tb-a',
      assignment: { state: 'applied' },
      start_date_assignment: { state: 'applied', value: claimedAt },
    });
    expect(JSON.stringify(claimantOf(claimant))).not.toContain('usr-a');

    const replayed = await claim(harness, prepared, claimRequestId);
    expect(replayed.external.updated).toBe(task.updated);
    expect(replayed.external).toMatchObject({
      executor_id: 'tb-a',
      start_date: claimedAt,
      due_date: MANUAL_DUE,
    });
    expect(updateCalls(harness)).toHaveLength(2);

    const readBack = await getTask(harness, claimant.task_id);
    expect(readBack.external).toMatchObject({
      executor_id: 'tb-a',
      start_date: claimedAt,
      due_date: MANUAL_DUE,
    });

    const otherUser = await getTask(harness, claimant.task_id, 'b');
    expect(otherUser.external.executor_id).toBe('tb-a');
    expect(claimantOf(otherUser)).toBeNull();
    expect(JSON.stringify(otherUser.execution)).not.toContain('tb-a');
    expect(JSON.stringify(otherUser)).not.toContain('usr-a');
  });

  it('overwrites manual executor and startDate values from the pre-claim snapshot', async () => {
    for (const executor of ['tb-a', 'tb-b']) {
      const harness = await connected({
        scopes: [STATUS_SCOPE],
        sharedTasks: [
          taskFixture({
            id: EXTERNAL_ID,
            content: `Executor ${executor}`,
            tfsId: 'start',
            executorId: executor,
            startDate: MANUAL_START,
            dueDate: MANUAL_DUE,
          }),
        ],
      });
      const prepared = await prepare(harness);
      const claimant = await claim(harness, prepared);
      const claimedAt = claimant.claim!.claimed_at!;

      expect(claimant.external.executor_id).toBe('tb-a');
      expect(claimantOf(claimant)).toMatchObject({
        agent_id: 'agent-a',
        tb_user_id: 'tb-a',
        assignment: { state: executor === 'tb-a' ? 'already_assigned' : 'applied' },
      });
      expect(claimant.external).toMatchObject({
        start_date: claimedAt,
        due_date: MANUAL_DUE,
      });
      expect(claimantOf(claimant)).toMatchObject({
        start_date_assignment: { state: 'applied', value: claimedAt },
      });
      expect(updateCalls(harness).map((call) => call.args)).toEqual(
        executor === 'tb-a'
          ? [{ taskId: EXTERNAL_ID, startDate: claimedAt }]
          : [
              { taskId: EXTERNAL_ID, executorId: 'tb-a' },
              { taskId: EXTERNAL_ID, startDate: claimedAt },
            ],
      );
      const task = harness.tasks.get('tb-a')!.find((item) => item.id === EXTERNAL_ID)!;
      expect(task).toMatchObject({
        executorId: 'tb-a',
        startDate: claimedAt,
        dueDate: MANUAL_DUE,
      });
    }
  });

  it('records a local claim without assigning an executor when the personal grant is read-only', async () => {
    const harness = await connected(
      {
        scopes: [STATUS_SCOPE],
        sharedTasks: [
          taskFixture({
            id: EXTERNAL_ID,
            tfsId: 'start',
            executorId: '',
            startDate: MANUAL_START,
            dueDate: MANUAL_DUE,
          }),
        ],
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
      start_date_assignment: { state: 'skipped', value: claimant.claim!.claimed_at! },
    });
    expect(claimant.external.executor_id).toBeNull();
    expect(claimant.external).toMatchObject({
      start_date: MANUAL_START,
      due_date: MANUAL_DUE,
    });
    expect(updateCalls(harness)).toHaveLength(0);
  });

  it('rejects a stale remote version before creating a local claim', async () => {
    const harness = await connected({
      scopes: [STATUS_SCOPE],
      sharedTasks: [
        taskFixture({
          id: EXTERNAL_ID,
          tfsId: 'start',
          executorId: '',
          startDate: MANUAL_START,
          dueDate: MANUAL_DUE,
        }),
      ],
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
    expect(unchanged.external).toMatchObject({
      executor_id: null,
      start_date: MANUAL_START,
      due_date: MANUAL_DUE,
    });
    expect(updateCalls(harness)).toHaveLength(0);
  });

  it('rejects a manual executor assignment that appears during the dependency check', async () => {
    const harness = await connected({
      scopes: [STATUS_SCOPE],
      sharedTasks: [
        taskFixture({
          id: EXTERNAL_ID,
          tfsId: 'start',
          executorId: '',
          startDate: MANUAL_START,
          dueDate: MANUAL_DUE,
        }),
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
        target.startDate = '2098-01-01T00:00:00.000Z';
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
    expect(unchanged.external.start_date).toBe('2098-01-01T00:00:00.000Z');
    expect(unchanged.external.due_date).toBe(MANUAL_DUE);
  });

  it('reconciles a lost executor write with the same request and does not write twice', async () => {
    const harness = await connected({
      scopes: [STATUS_SCOPE],
      sharedTasks: [
        taskFixture({
          id: EXTERNAL_ID,
          tfsId: 'start',
          executorId: '',
          startDate: MANUAL_START,
          dueDate: MANUAL_DUE,
        }),
      ],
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
      start_date_assignment: { state: 'applied', value: first.claim!.claimed_at! },
    });
    expect(first.external).toMatchObject({
      executor_id: 'tb-a',
      start_date: first.claim!.claimed_at,
      due_date: MANUAL_DUE,
    });
    expect(updateCalls(harness)).toHaveLength(2);
    expect(queryCalls(harness).length).toBeGreaterThan(queriesBeforeClaim + 1);
    expect(queryCalls(harness).at(-1)?.args).toMatchObject({ taskId: EXTERNAL_ID });

    const replayed = await claim(harness, prepared, requestIdValue);
    expect(claimantOf(replayed)).toMatchObject({
      assignment: { state: 'applied' },
    });
    expect(replayed.external.executor_id).toBe('tb-a');
    expect(replayed.external).toMatchObject({
      start_date: first.claim!.claimed_at,
      due_date: MANUAL_DUE,
    });
    expect(updateCalls(harness)).toHaveLength(2);
  });

  it('reconciles a lost startDate write with the same request and does not write twice', async () => {
    const harness = await connected({
      scopes: [STATUS_SCOPE],
      sharedTasks: [
        taskFixture({
          id: EXTERNAL_ID,
          tfsId: 'start',
          executorId: '',
          startDate: MANUAL_START,
          dueDate: MANUAL_DUE,
        }),
      ],
    });
    const prepared = await prepare(harness);
    const requestIdValue = requestId('claim-start-lost');
    let updateWrites = 0;
    const failSecondUpdate = () => {
      updateWrites += 1;
      harness.beforeTool.set('teambition.task.update', failSecondUpdate);
      if (updateWrites === 2) {
        harness.failNext.set('teambition.task.update', 'lost');
      }
    };
    harness.beforeTool.set('teambition.task.update', failSecondUpdate);

    const first = view(await harness.post('issue', 'a', claimBody(prepared, requestIdValue)));
    const claimedAt = first.claim!.claimed_at!;
    expect(claimantOf(first)).toMatchObject({
      start_date_assignment: { state: 'applied', value: claimedAt },
    });
    expect(updateCalls(harness).map((call) => call.args)).toEqual([
      { taskId: EXTERNAL_ID, executorId: 'tb-a' },
      { taskId: EXTERNAL_ID, startDate: claimedAt },
    ]);
    expect(first.external).toMatchObject({
      executor_id: 'tb-a',
      start_date: claimedAt,
      due_date: MANUAL_DUE,
    });

    const replayed = await claim(harness, prepared, requestIdValue);
    expect(replayed.external).toMatchObject({
      executor_id: 'tb-a',
      start_date: claimedAt,
      due_date: MANUAL_DUE,
    });
    expect(updateCalls(harness)).toHaveLength(2);

    const readBack = await getTask(harness, prepared.task_id);
    expect(readBack.external).toMatchObject({
      executor_id: 'tb-a',
      start_date: claimedAt,
      due_date: MANUAL_DUE,
    });
  });

  it('reports a partial success when the startDate write is rejected', async () => {
    const harness = await connected({
      scopes: [STATUS_SCOPE],
      sharedTasks: [
        taskFixture({
          id: EXTERNAL_ID,
          tfsId: 'start',
          executorId: '',
          startDate: MANUAL_START,
          dueDate: MANUAL_DUE,
        }),
      ],
    });
    const prepared = await prepare(harness);
    const requestIdValue = requestId('claim-start-failed');
    let updateWrites = 0;
    const rejectSecondUpdate = () => {
      updateWrites += 1;
      harness.beforeTool.set('teambition.task.update', rejectSecondUpdate);
      if (updateWrites === 2) {
        harness.failNext.set('teambition.task.update', 'error');
      }
    };
    harness.beforeTool.set('teambition.task.update', rejectSecondUpdate);

    const first = view(await harness.post('issue', 'a', claimBody(prepared, requestIdValue)));
    const claimedAt = first.claim!.claimed_at!;
    expect(claimantOf(first)).toMatchObject({
      assignment: { state: 'applied' },
      start_date_assignment: { state: 'failed', value: claimedAt },
    });
    expect(first.external).toMatchObject({
      executor_id: 'tb-a',
      start_date: MANUAL_START,
      due_date: MANUAL_DUE,
    });
    expect(updateCalls(harness)).toHaveLength(2);

    const replayed = await claim(harness, prepared, requestIdValue);
    expect(claimantOf(replayed)).toMatchObject({
      assignment: { state: 'applied' },
      start_date_assignment: { state: 'failed', value: claimedAt },
    });
    expect(updateCalls(harness)).toHaveLength(2);
  });

  it('keeps a lost startDate result unknown when the read-back is unavailable', async () => {
    const harness = await connected({
      scopes: [STATUS_SCOPE],
      sharedTasks: [
        taskFixture({
          id: EXTERNAL_ID,
          tfsId: 'start',
          executorId: '',
          startDate: MANUAL_START,
          dueDate: MANUAL_DUE,
        }),
      ],
    });
    const prepared = await prepare(harness);
    let updateWrites = 0;
    let readBackFailures = 0;
    const failEveryReadback = () => {
      harness.beforeTool.set('teambition.task.query', failEveryReadback);
      readBackFailures += 1;
      throw new Error('simulated startDate read-back failure');
    };
    const loseSecondUpdateAndReadback = () => {
      updateWrites += 1;
      harness.beforeTool.set('teambition.task.update', loseSecondUpdateAndReadback);
      if (updateWrites === 2) {
        harness.failNext.set('teambition.task.update', 'lost');
        harness.beforeTool.set('teambition.task.query', failEveryReadback);
      }
    };
    harness.beforeTool.set('teambition.task.update', loseSecondUpdateAndReadback);

    const first = view(
      await harness.post('issue', 'a', claimBody(prepared, requestId('claim-start-unknown'))),
    );
    const claimedAt = first.claim!.claimed_at!;
    expect(claimantOf(first)).toMatchObject({
      assignment: { state: 'applied' },
      start_date_assignment: { state: 'indeterminate', value: claimedAt },
    });
    expect(first.warnings).toContain('TB_START_DATE_INDETERMINATE');
    expect(readBackFailures).toBeGreaterThan(0);
    expect(updateCalls(harness)).toHaveLength(2);
    expect(updateCalls(harness).at(-1)?.args).toEqual({
      taskId: EXTERNAL_ID,
      startDate: claimedAt,
    });
  });

  it('allows another user to reuse the same request id after the executor is manually cleared', async () => {
    const harness = await connected({
      scopes: [STATUS_SCOPE],
      sharedTasks: [
        taskFixture({
          id: EXTERNAL_ID,
          tfsId: 'start',
          executorId: '',
          startDate: MANUAL_START,
          dueDate: MANUAL_DUE,
        }),
      ],
    });
    const prepared = await prepare(harness);
    const sharedRequestId = 'same-claim-request';
    const first = await claim(harness, prepared, sharedRequestId);
    expect(claimantOf(first)).toMatchObject({
      tb_user_id: 'tb-a',
      assignment: { state: 'applied' },
      start_date_assignment: { state: 'applied', value: first.claim!.claimed_at! },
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
    harness.advance(60_000);

    const task = harness.tasks.get('tb-a')!.find((item) => item.id === EXTERNAL_ID)!;
    task.executorId = '';
    task.updated = '2099-01-01T00:00:00.000Z';
    const latest = await getTask(harness, prepared.task_id, 'b');
    expect(latest.external).toMatchObject({
      executor_id: null,
      start_date: first.claim!.claimed_at,
      due_date: MANUAL_DUE,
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

    expect(claimantOf(second)).toMatchObject({
      agent_id: 'agent-b',
      tb_user_id: 'tb-b',
      assignment: { state: 'applied' },
      start_date_assignment: { state: 'applied', value: second.claim!.claimed_at! },
    });
    expect(second.external.executor_id).toBe('tb-b');
    expect(second.external).toMatchObject({
      start_date: second.claim!.claimed_at,
      due_date: MANUAL_DUE,
    });
    expect(task).toMatchObject({
      executorId: 'tb-b',
      startDate: second.claim!.claimed_at,
      dueDate: MANUAL_DUE,
    });
    expect(updateCalls(harness)).toHaveLength(4);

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
      start_date_assignment: { state: 'skipped', value: missingClaim.claim!.claimed_at! },
    });
    expect(missingClaim.external.executor_id).toBeNull();
    expect(updateCalls(missing)).toHaveLength(0);

    const disabled = await connected({
      writeEnabled: false,
      scopes: [STATUS_SCOPE],
      sharedTasks: [
        taskFixture({
          id: EXTERNAL_ID,
          tfsId: 'start',
          executorId: '',
          startDate: MANUAL_START,
          dueDate: MANUAL_DUE,
        }),
      ],
    });
    const disabledPrepared = await prepare(disabled);
    const disabledClaim = await claim(disabled, disabledPrepared);
    expect(claimantOf(disabledClaim)).toMatchObject({
      assignment: { state: 'skipped', detail: 'write_disabled' },
      start_date_assignment: { state: 'skipped', value: disabledClaim.claim!.claimed_at! },
    });
    expect(disabledClaim.claim).toMatchObject({ agent_id: 'agent-a' });
    expect(disabledClaim.external).toMatchObject({
      executor_id: null,
      start_date: MANUAL_START,
      due_date: MANUAL_DUE,
    });
    expect(updateCalls(disabled)).toHaveLength(0);
  });
});
