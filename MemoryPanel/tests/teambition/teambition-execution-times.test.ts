import { afterEach, describe, expect, it } from 'vitest';
import type {
  TeambitionIssueList,
  TeambitionIssueView,
} from '../../src/panel/teambition/contracts.js';
import { OfficialTeambitionWriteService } from '../../src/panel/teambition/official-mcp-write.js';
import {
  DEFAULT_UPDATED,
  ORG,
  PROJECT,
  TEAM,
  createTeambitionHarness,
  taskFixture,
  type HarnessOptions,
  type HarnessUser,
  type TeambitionHarness,
  type TbActivityFixture,
  type TbCommentFixture,
} from './harness.js';

/**
 * Regression coverage for Agent start/end times, the separately reported
 * Teambition completion transition and the native accomplishTime read-back.
 */

const harnesses: TeambitionHarness[] = [];
const STATUS_SCOPE = {
  teamId: TEAM,
  organizationId: ORG,
  projectIds: [PROJECT],
  statusMap: { start: 'todo', done: 'done', cancelled: 'cancelled' },
};
const START = '2026-12-01T00:00:00.000Z';
const DUE = '2026-12-31T00:00:00.000Z';
const UTC_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const HARNESS_CLOCK = 1_700_000_000_000;
const MINUTE = 60_000;
const at = (offsetMs = 0) => new Date(HARNESS_CLOCK + offsetMs).toISOString();
const EXTERNAL_ID = 'task-tb-a';

type IssueResponse = Awaited<ReturnType<TeambitionHarness['post']>>;

async function connected(
  options: HarnessOptions = {},
  beforeConnect?: (harness: TeambitionHarness) => void,
): Promise<TeambitionHarness> {
  const h = createTeambitionHarness({ writeEnabled: true, scopes: [STATUS_SCOPE], ...options });
  harnesses.push(h);
  beforeConnect?.(h);
  for (const user of ['a', 'b'] as HarnessUser[]) {
    const response = await h.callback(await h.start(user));
    expect(response.headers.get('location')).toBe('/#/?teambition=connected');
  }
  h.upsertTask(
    taskFixture({
      id: EXTERNAL_ID,
      content: 'Scheduled',
      tfsId: 'start',
      startDate: START,
      dueDate: DUE,
    }),
  );
  return h;
}

let requestCounter = 0;
function requestId(prefix: string): string {
  requestCounter += 1;
  return `${prefix}-${requestCounter}`;
}

function view(result: IssueResponse): TeambitionIssueView {
  expect(result.response.status).toBe(200);
  return result.body.data as unknown as TeambitionIssueView;
}

function calls(h: TeambitionHarness, tool: string) {
  return h.mcpCalls.filter((call) => call.tool === tool);
}

/** Changes the native time immediately before the post-transition detail read. */
function overrideAccomplishmentOnDoneRead(h: TeambitionHarness, value: string): void {
  const hook = () => {
    if (fixture(h).tfsId === 'done') {
      h.setTaskStatus(EXTERNAL_ID, { accomplishTime: value });
      return;
    }
    h.beforeTool.set('teambition.task.query', hook);
  };
  h.beforeTool.set('teambition.task.query', hook);
}

/** The comment the simulated Teambition actually stored for the task. */
function lastComment(h: TeambitionHarness): TbCommentFixture {
  const comment = h.comments.get(EXTERNAL_ID)?.at(-1);
  expect(comment).toBeDefined();
  return comment!;
}

/**
 * The comment activity the simulated Teambition stored. Its id is what the
 * official activity feed returns as the comment id.
 */
function lastCommentActivity(h: TeambitionHarness): TbActivityFixture {
  const activity = h.activities
    .get(EXTERNAL_ID)
    ?.filter((item) => item.action === 'comment')
    .at(-1);
  expect(activity).toBeDefined();
  return activity!;
}

function fixture(h: TeambitionHarness) {
  const task = h.tasks.get('tb-a')!.find((item) => item.id === EXTERNAL_ID);
  expect(task).toBeDefined();
  return task!;
}

async function prepare(h: TeambitionHarness) {
  const result = await h.post('issue', 'a', {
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
  });
  return view(result);
}

function claimBody(taskId: string, expectedRevision: number) {
  return {
    operation: 'claim',
    agent_id: 'agent-a',
    task_id: taskId,
    expected_revision: expectedRevision,
    request_id: requestId('claim'),
  };
}

function completeBody(taskId: string, expectedRevision: number, id = requestId('complete')) {
  return {
    operation: 'complete',
    agent_id: 'agent-a',
    task_id: taskId,
    expected_revision: expectedRevision,
    issue: { acceptance: [{ text: 'A', done: true }], evidence: 'evidence' },
    request_id: id,
  };
}

async function getTask(h: TeambitionHarness, taskId: string, user: HarnessUser = 'a') {
  return view(
    await h.post('issue', user, { operation: 'get', agent_id: `agent-${user}`, task_id: taskId }),
  );
}

/** Prepared and claimed task; returns the task id and the Agent start time. */
async function claimed(h: TeambitionHarness) {
  const prepared = await prepare(h);
  const claimedView = view(await h.post('issue', 'a', claimBody(prepared.task_id, 0)));
  expect(claimedView.execution.agent_started_at).toBe(at());
  return { taskId: prepared.task_id as string, startedAt: claimedView.execution.agent_started_at! };
}

function expectClaimScheduleSynced(
  h: TeambitionHarness,
  current: TeambitionIssueView,
  dueDate = DUE,
) {
  const claimedAt = current.execution.agent_started_at;
  expect(current.external).toMatchObject({ start_date: claimedAt, due_date: dueDate });
  expect(fixture(h)).toMatchObject({ startDate: claimedAt, dueDate });
  const updates = calls(h, 'teambition.task.update');
  expect(updates.every((call) =>
    call.args.executorId !== undefined ||
    call.args.startDate !== undefined ||
    call.args.dueDate !== undefined,
  )).toBe(true);
  expect(updates.filter((call) => call.args.dueDate !== undefined)).toHaveLength(
    dueDate === DUE ? 0 : 1,
  );
  expect(updates.filter((call) => call.args.startDate !== undefined)).toHaveLength(1);
  expect(updates.filter((call) => call.args.executorId !== undefined)).toHaveLength(1);
}

function expectScheduleUnchanged(h: TeambitionHarness, current: TeambitionIssueView) {
  expect(current.external).toMatchObject({ start_date: START, due_date: DUE });
  expect(fixture(h)).toMatchObject({ startDate: START, dueDate: DUE });
  expect(calls(h, 'teambition.task.update')).toHaveLength(0);
}

afterEach(() => {
  for (const h of harnesses.splice(0)) h.dispose();
});

describe('Teambition Agent execution times on claim and complete', () => {
  it('records the Agent start in UTC on claim and reports the Teambition actual start as unsupported', async () => {
    const h = await connected();
    const prepared = await prepare(h);
    const claimedView = view(await h.post('issue', 'a', claimBody(prepared.task_id, 0)));

    expect(claimedView.claim!.claimed_at).toBe(at());
    expect(claimedView.execution.agent_started_at).toMatchObject(UTC_ISO);
    expect(claimedView.execution.agent_started_at).toBe(claimedView.claim!.claimed_at);
    expect(claimedView.execution).toMatchObject({
      agent_completed_at: null,
      timezone: 'UTC',
      teambition: {
        actual_start: { state: 'unsupported', reason: 'teambition_no_actual_start_field' },
        actual_end: { state: 'not_set', value: null, reason: 'teambition_not_accomplished' },
        summary_times: { state: 'not_written' },
      },
    });
    expect(claimedView.execution.teambition.actual_end.checked_at).toMatch(UTC_ISO);
    expect(claimedView.external).toMatchObject({
      start_date: at(),
      due_date: DUE,
      accomplish_time: null,
    });
    expect(claimedView.warnings).toContain('TB_ACTUAL_START_UNSUPPORTED');
    // `at` stays the state update time; `claimed_at` keeps the first claim.
    expect(claimedView.trace.claims).toEqual([
      { agent_id: 'agent-a', state: 'claimed', at: at(), claimed_at: at() },
    ]);
    // A claim mirrors the executor and claim time, but never writes Agent
    // execution times or the unrelated due date.
    expect(calls(h, 'teambition.task.update')).toEqual([
      expect.objectContaining({
        args: expect.objectContaining({
          taskId: EXTERNAL_ID,
          executorId: 'tb-a',
        }),
      }),
      expect.objectContaining({
        args: expect.objectContaining({
          taskId: EXTERNAL_ID,
          startDate: at(),
        }),
      }),
    ]);
    expect(claimedView.execution.claimant).toMatchObject({
      agent_id: 'agent-a',
      tb_user_id: 'tb-a',
      assignment: { state: 'applied' },
      start_date_assignment: { state: 'applied', value: at() },
    });
    expect(calls(h, 'teambition.task.comment')).toHaveLength(0);
    expect(calls(h, 'teambition.task.tfs-available')).toHaveLength(0);
    expect(calls(h, 'teambition.task.update-status')).toHaveLength(0);
    expectClaimScheduleSynced(h, claimedView);

    const listed = view(
      await h.post('issue', 'a', {
        operation: 'list',
        agent_id: 'agent-a',
        teambition: { project_id: PROJECT },
      }),
    ) as unknown as TeambitionIssueList;
    const row = listed.items.find((item) => item.task_id === prepared.task_id)!;
    expect(row.external).toMatchObject({
      start_date: at(),
      due_date: DUE,
      accomplish_time: null,
    });
  });

  it('keeps the Agent times, transitions once after the summary version change and reads native completion separately', async () => {
    const h = await connected();
    h.upsertTask(taskFixture({ id: 'parent-remote', content: 'Parent stays open', tfsId: 'start' }));
    h.upsertTask({
      ...fixture(h),
      parentTaskId: 'parent-remote',
      ancestorIds: ['parent-remote'],
    });
    const { taskId, startedAt } = await claimed(h);
    h.advance(5 * MINUTE);
    const versionBeforeSummary = fixture(h).updated;
    const body = {
      ...completeBody(taskId, 1),
      teambition: { updated: versionBeforeSummary },
    };
    const completed = view(await h.post('issue', 'a', body));
    const completedAt = at(5 * MINUTE);
    const summaryActivity = lastCommentActivity(h);

    expect(completed.execution).toMatchObject({
      agent_started_at: startedAt,
      agent_completed_at: completedAt,
      timezone: 'UTC',
      teambition: {
        actual_end: { state: 'observed', value: completedAt },
        summary_times: { state: 'applied', comment_id: summaryActivity.id },
      },
    });
    expect(Date.parse(completedAt)).toBeGreaterThanOrEqual(Date.parse(startedAt));
    expect(completed.claim).toBeNull();
    expect(completed.work_item).toMatchObject({ stage: 'done', revision: 2 });
    expect(completed.acceptance!.transition).toMatchObject({
      state: 'applied',
      at: completedAt,
      status_id: 'done',
    });
    expect(completed.trace.acceptances[0]!.transition).toMatchObject({
      state: 'applied',
      status_id: 'done',
    });
    expect(completed.trace.claims).toEqual([
      { agent_id: 'agent-a', state: 'accepted', at: completedAt, claimed_at: startedAt },
    ]);

    // The summary carries the Agent times right after the Agent line; the
    // marker stays last. Nothing but this one comment reaches Teambition.
    const comment = lastComment(h);
    const summary = comment.content;
    const lines = summary.split('\n');
    expect(lines[0]).toBe('Memhub Agent 验收通过');
    expect(lines[1]).toBe('Agent: agent-a');
    expect(lines[2]).toBe(`开始（UTC）: ${startedAt}`);
    expect(lines[3]).toBe(`结束（UTC）: ${completedAt}`);
    expect(lines.at(-1)).toMatch(/^memhub:op:/);
    expect(calls(h, 'teambition.task.comment')).toHaveLength(1);
    expect(completed.warnings).not.toContain('TB_SUMMARY_TIMES_UNVERIFIED');
    expect(completed.warnings).not.toContain('TB_ACCOMPLISH_TIME_NOT_SET');
    expect(completed.external).toMatchObject({
      accomplish_time: completedAt,
      mapped_stage: 'done',
      is_done: true,
      tfs_id: 'done',
    });
    expect(fixture(h)).toMatchObject({
      tfsId: 'done',
      isDone: true,
      accomplishTime: completedAt,
    });
    expect(fixture(h).updated).not.toBe(versionBeforeSummary);
    expect(h.tasks.get('tb-a')!.find((task) => task.id === 'parent-remote')).toMatchObject({
      tfsId: 'start',
      isDone: false,
    });
    expect(calls(h, 'teambition.task.tfs-available')).toHaveLength(1);
    expect(calls(h, 'teambition.task.update-status')).toEqual([
      {
        token: expect.any(String),
        tool: 'teambition.task.update-status',
        args: { taskId: EXTERNAL_ID, taskflowstatusId: 'done' },
      },
    ]);
    expectClaimScheduleSynced(h, completed, completedAt);

    // A later independent get keeps both Agent times and the native time.
    h.advance(5 * MINUTE);
    const closed = await getTask(h, taskId);
    expect(closed.external).toMatchObject({ accomplish_time: completedAt, mapped_stage: 'done' });
    expect(closed.execution).toMatchObject({
      agent_started_at: startedAt,
      agent_completed_at: completedAt,
      teambition: {
        actual_end: { state: 'observed', value: completedAt },
        summary_times: { state: 'applied' },
      },
    });
    expect(closed.execution.teambition.actual_end.checked_at).toMatch(UTC_ISO);
    expect(calls(h, 'teambition.task.comment')).toHaveLength(1);
    expect(calls(h, 'teambition.task.update-status')).toHaveLength(1);
  });

  it('sets only the Teambition dueDate when a completion transition newly enters done', async () => {
    const h = await connected();
    const { taskId, startedAt } = await claimed(h);
    h.advance(5 * MINUTE);
    const completedAt = at(5 * MINUTE);
    const body = {
      ...completeBody(taskId, 1, 'complete-due-date'),
      teambition: { updated: fixture(h).updated },
    };

    const completed = view(await h.post('issue', 'a', body));

    expect(completed.external).toMatchObject({
      start_date: startedAt,
      due_date: completedAt,
      accomplish_time: completedAt,
      mapped_stage: 'done',
      is_done: true,
      tfs_id: 'done',
    });
    expect(fixture(h)).toMatchObject({
      startDate: startedAt,
      dueDate: completedAt,
      accomplishTime: completedAt,
      tfsId: 'done',
      isDone: true,
    });
    expect(completed.acceptance!.due_date_assignment).toMatchObject({
      state: 'applied',
      value: completedAt,
    });
    expect(completed.trace.acceptances[0]!.due_date_assignment).toMatchObject({
      state: 'applied',
      value: completedAt,
    });

    const dueDateWrites = calls(h, 'teambition.task.update').filter(
      (call) => call.args.dueDate !== undefined,
    );
    expect(dueDateWrites).toEqual([
      {
        token: expect.any(String),
        tool: 'teambition.task.update',
        args: { taskId: EXTERNAL_ID, dueDate: completedAt },
      },
    ]);
    expect(
      calls(h, 'teambition.task.update').every(
        (call) =>
          call.args.executorId !== undefined ||
          call.args.startDate !== undefined ||
          call.args.dueDate !== undefined,
      ),
    ).toBe(true);
    expect(
      calls(h, 'teambition.task.update').filter(
        (call) => call.args.startDate !== undefined,
      ),
    ).toHaveLength(1);

    const closed = await getTask(h, taskId);
    expect(closed.external).toMatchObject({
      start_date: startedAt,
      due_date: completedAt,
      accomplish_time: completedAt,
    });
    expect(closed.acceptance!.due_date_assignment).toMatchObject({
      state: 'applied',
      value: completedAt,
    });

    const replayed = view(await h.post('issue', 'a', body));
    expect(replayed.acceptance!.due_date_assignment).toMatchObject({
      state: 'applied',
      value: completedAt,
    });
    expect(
      calls(h, 'teambition.task.update').filter(
        (call) => call.args.dueDate !== undefined,
      ),
    ).toHaveLength(1);
    expect(calls(h, 'teambition.task.update-status')).toHaveLength(1);
    expect(calls(h, 'teambition.task.comment')).toHaveLength(1);
  });

  it('reports a rejected dueDate write separately from the applied completion transition', async () => {
    const h = await connected();
    const { taskId, startedAt } = await claimed(h);
    h.advance(5 * MINUTE);
    h.failNext.set('teambition.task.update', 'error');
    const body = completeBody(taskId, 1, 'complete-due-date-rejected');

    const completed = view(await h.post('issue', 'a', body));
    const completedAt = at(5 * MINUTE);

    expect(completed.acceptance!.transition).toMatchObject({
      state: 'applied',
      status_id: 'done',
    });
    expect(completed.acceptance!.due_date_assignment).toMatchObject({
      state: 'failed',
      value: completedAt,
      detail: expect.any(String),
    });
    expect(completed.external).toMatchObject({
      start_date: startedAt,
      due_date: DUE,
      accomplish_time: completedAt,
      mapped_stage: 'done',
    });
    expect(fixture(h)).toMatchObject({
      startDate: startedAt,
      dueDate: DUE,
      accomplishTime: completedAt,
    });
    expect(calls(h, 'teambition.task.update-status')).toHaveLength(1);
    expect(
      calls(h, 'teambition.task.update').filter(
        (call) => call.args.dueDate !== undefined,
      ),
    ).toEqual([
      {
        token: expect.any(String),
        tool: 'teambition.task.update',
        args: { taskId: EXTERNAL_ID, dueDate: completedAt },
      },
    ]);

    const replayed = view(await h.post('issue', 'a', body));
    expect(replayed.acceptance!.due_date_assignment.state).toBe('failed');
    expect(
      calls(h, 'teambition.task.update').filter(
        (call) => call.args.dueDate !== undefined,
      ),
    ).toHaveLength(1);
    expect(calls(h, 'teambition.task.update-status')).toHaveLength(1);
  });

  it('reconciles a lost dueDate response by read-back without sending it twice', async () => {
    const h = await connected();
    const { taskId, startedAt } = await claimed(h);
    h.advance(5 * MINUTE);
    h.failNext.set('teambition.task.update', 'lost');
    const body = completeBody(taskId, 1, 'complete-due-date-lost');
    const callsBefore = h.mcpCalls.length;

    const completed = view(await h.post('issue', 'a', body));
    const completedAt = at(5 * MINUTE);
    const writes = h.mcpCalls.slice(callsBefore);
    const dueIndex = writes.findIndex((call) => call.args.dueDate === completedAt);
    expect(dueIndex).toBeGreaterThanOrEqual(0);
    expect(writes.slice(dueIndex + 1).some((call) => call.tool === 'teambition.task.query')).toBe(true);
    expect(completed.external.due_date).toBe(completedAt);
    expect(completed.acceptance!.transition).toMatchObject({
      state: 'applied',
      status_id: 'done',
    });
    expect(completed.acceptance!.due_date_assignment).toMatchObject({
      state: 'applied',
      value: completedAt,
    });
    expect(fixture(h)).toMatchObject({
      startDate: startedAt,
      dueDate: completedAt,
      accomplishTime: completedAt,
    });
    expect(
      calls(h, 'teambition.task.update').filter(
        (call) => call.args.dueDate !== undefined,
      ),
    ).toHaveLength(1);
    expect(calls(h, 'teambition.task.update-status')).toHaveLength(1);

    const replayed = view(await h.post('issue', 'a', body));
    expect(replayed.acceptance!.due_date_assignment).toMatchObject({
      state: 'applied',
      value: completedAt,
    });
    expect(
      calls(h, 'teambition.task.update').filter(
        (call) => call.args.dueDate !== undefined,
      ),
    ).toHaveLength(1);
    expect(calls(h, 'teambition.task.update-status')).toHaveLength(1);
  });

  it('can verify a delayed dueDate on a live get without a second write', async () => {
    const h = await connected();
    const { taskId } = await claimed(h);
    h.advance(MINUTE);
    h.failNext.set('teambition.task.update', 'timeout');
    const body = completeBody(taskId, 1, 'delayed-date');
    const first = view(await h.post('issue', 'a', body));
    expect(first.acceptance!.due_date_assignment.state).toBe('indeterminate');
    fixture(h).dueDate = at(MINUTE);
    const confirmed = await getTask(h, taskId);
    expect(confirmed.acceptance!.due_date_assignment).toMatchObject({
      state: 'applied', value: at(MINUTE),
    });
    expect(confirmed.trace.acceptances[0]!.due_date_assignment?.state).toBe('applied');
    expect(calls(h, 'teambition.task.update').filter((call) => call.args.dueDate)).toHaveLength(1);
    expect(calls(h, 'teambition.task.update-status')).toHaveLength(1);
  });

  it('never treats a later completion as confirmation of an earlier timed-out write', async () => {
    const h = await connected();
    const { taskId } = await claimed(h);
    h.advance(MINUTE);
    h.failNext.set('teambition.task.update', 'timeout');
    const body = completeBody(taskId, 1, 'timeout-then-reopen');

    const completed = view(await h.post('issue', 'a', body));
    expect(completed.acceptance!.transition.state).toBe('applied');
    expect(completed.acceptance!.due_date_assignment.state).toBe('indeterminate');
    expect(completed.external.due_date).toBe(DUE);
    expect(completed.warnings).toContain('TB_DUE_DATE_ASSIGNMENT_INDETERMINATE');

    h.advance(MINUTE);
    h.setTaskStatus(EXTERNAL_ID, { accomplishTime: at(2 * MINUTE) });
    fixture(h).dueDate = at(2 * MINUTE);
    const retry = view(await h.post('issue', 'a', body));
    expect(retry.acceptance!.due_date_assignment.state).toBe('indeterminate');
    expect(calls(h, 'teambition.task.update').filter((c) => c.args.dueDate)).toHaveLength(1);
    expect(calls(h, 'teambition.task.update-status')).toHaveLength(1);
    expect(calls(h, 'teambition.task.comment')).toHaveLength(1);
  });

  it('does not write dueDate when the business completion transition fails', async () => {
    const h = await connected();
    const { taskId, startedAt } = await claimed(h);
    h.advance(5 * MINUTE);
    h.failNext.set('teambition.task.update-status', 'error');
    const body = completeBody(taskId, 1, 'complete-status-fails-no-due');

    const completed = view(await h.post('issue', 'a', body));

    expect(completed.acceptance!.transition).toMatchObject({
      state: 'failed',
      status_id: 'done',
    });
    expect(completed.acceptance!.due_date_assignment.state).toBe('skipped');
    expect(fixture(h)).toMatchObject({
      startDate: startedAt,
      dueDate: DUE,
      tfsId: 'start',
      isDone: false,
      accomplishTime: '',
    });
    expect(
      calls(h, 'teambition.task.update').filter(
        (call) => call.args.dueDate !== undefined,
      ),
    ).toHaveLength(0);
    expect(calls(h, 'teambition.task.update-status')).toHaveLength(1);

    const replayed = view(await h.post('issue', 'a', body));
    expect(replayed.acceptance!.due_date_assignment.state).toBe('skipped');
    expect(
      calls(h, 'teambition.task.update').filter(
        (call) => call.args.dueDate !== undefined,
      ),
    ).toHaveLength(0);
  });

  it('does not transition when the post-summary task read fails and reports native time separately', async () => {
    const h = await connected();
    const { taskId, startedAt } = await claimed(h);
    h.advance(5 * MINUTE);
    // The next task read after the comment is the pre-transition check.
    h.beforeTool.set('teambition.task.comment', () => {
      h.failNext.set('teambition.task.query', 'timeout');
    });
    const completed = view(await h.post('issue', 'a', completeBody(taskId, 1)));
    expect(completed.acceptance!.writeback.state).toBe('applied');
    expect(completed.execution.teambition.summary_times.state).toBe('applied');
    expect(completed.acceptance!.transition).toMatchObject({
      state: 'unavailable',
      status_id: null,
    });
    expect(calls(h, 'teambition.task.update-status')).toHaveLength(0);
    expect(completed.execution.teambition.actual_end).toMatchObject({
      state: 'unavailable',
      value: null,
      reason: expect.any(String),
    });
    expect(completed.execution.teambition.actual_end.checked_at).toMatch(UTC_ISO);
    expect(completed.warnings).toContain('TB_ACCOMPLISH_TIME_UNAVAILABLE');
    expect(completed.external.accomplish_time).toBeNull();

    // Once readable again the real state shows: not accomplished yet.
    const recovered = await getTask(h, taskId);
    expect(recovered.execution.teambition.actual_end.state).toBe('not_set');

    // A value Teambition returns but that is not a timestamp is never reported
    // as observed, and is not exposed as a time either.
    h.setTaskStatus(EXTERNAL_ID, { accomplishTime: 'later that day' });
    const invalid = await getTask(h, taskId);
    expect(invalid.external.accomplish_time).toBeNull();
    expect(invalid.execution.teambition.actual_end).toMatchObject({
      state: 'invalid',
      value: null,
      reason: 'unparseable',
    });
    expect(invalid.warnings).toContain('TB_ACCOMPLISH_TIME_INVALID');
    expect(invalid.acceptance!.writeback.state).toBe('applied');
    expect(invalid.execution.teambition.summary_times.state).toBe('applied');
    expect(invalid.execution.agent_started_at).toBe(startedAt);
  });

  it('treats a summary comment without the Agent time lines as unverified even though the comment exists', async () => {
    // The simulated upstream keeps the marker but drops the two time lines.
    const h = await connected({
      writeFactory: (callTool) =>
        new OfficialTeambitionWriteService((tool, args) =>
          callTool(
            tool,
            tool === 'teambition.task.comment'
              ? {
                  ...args,
                  content: String(args.content)
                    .split('\n')
                    .filter((line) => !/^(开始|结束)（UTC）:/.test(line))
                    .join('\n'),
                }
              : args,
          ),
        ),
    });
    const { taskId, startedAt } = await claimed(h);
    h.advance(5 * MINUTE);
    const completed = view(await h.post('issue', 'a', completeBody(taskId, 1)));

    // Comment id and marker only prove the comment; the times are unverified.
    expect(completed.acceptance!.writeback.state).toBe('applied');
    expect(completed.execution.teambition.summary_times).toMatchObject({
      state: 'unverified',
      comment_id: lastCommentActivity(h).id,
    });
    expect(completed.warnings).toContain('TB_SUMMARY_TIMES_UNVERIFIED');
    expect(completed.execution).toMatchObject({
      agent_started_at: startedAt,
      agent_completed_at: at(5 * MINUTE),
    });
    expect(lastComment(h).content).not.toContain('（UTC）');

    const again = await getTask(h, taskId);
    expect(again.execution.teambition.summary_times.state).toBe('unverified');
    expect(calls(h, 'teambition.task.comment')).toHaveLength(1);
  });

  it('records both Agent times locally while writes are disabled', async () => {
    const h = await connected({ writeEnabled: false });
    const { taskId, startedAt } = await claimed(h);
    h.advance(5 * MINUTE);
    const completed = view(await h.post('issue', 'a', completeBody(taskId, 1)));
    expect(completed.acceptance!.writeback.state).toBe('disabled');
    expect(completed.execution).toMatchObject({
      agent_started_at: startedAt,
      agent_completed_at: at(5 * MINUTE),
      teambition: {
        actual_end: { state: 'not_set' },
        summary_times: { state: 'disabled' },
      },
    });
    expect(completed.acceptance!.transition).toMatchObject({
      state: 'skipped',
      detail: 'write_disabled',
      status_id: null,
    });
    expect(completed.acceptance!.due_date_assignment).toMatchObject({
      state: 'skipped',
      detail: 'write_disabled',
    });
    expect(calls(h, 'teambition.task.comment')).toHaveLength(0);
    expect(calls(h, 'teambition.task.tfs-available')).toHaveLength(0);
    expect(calls(h, 'teambition.task.update-status')).toHaveLength(0);
    expectScheduleUnchanged(h, completed);
  });

  it('reconciles a lost comment response on the same request_id without a second comment or new times', async () => {
    const h = await connected();
    const { taskId, startedAt } = await claimed(h);
    h.advance(5 * MINUTE);
    const body = completeBody(taskId, 1, 'complete-lost');
    // The comment is written, but the comment read-back cannot confirm it yet.
    h.capabilities.commentQuery = false;
    const first = view(await h.post('issue', 'a', body));
    expect(first.acceptance!.writeback.state).toBe('indeterminate');
    expect(first.execution.teambition.summary_times.state).toBe('indeterminate');
    expect(first.acceptance!.transition).toMatchObject({
      state: 'skipped',
      detail: 'summary_indeterminate',
    });
    expect(first.execution.agent_completed_at).toBe(at(5 * MINUTE));
    expect(calls(h, 'teambition.task.update-status')).toHaveLength(0);
    // The immediate view still shows the receipt as it was before the write;
    // a later read sees the recorded outcome.
    const pending = await getTask(h, taskId);
    expect(pending.trace.operations).toContainEqual(
      expect.objectContaining({ operation: 'complete', state: 'indeterminate' }),
    );
    expect(pending.execution.teambition.summary_times.state).toBe('indeterminate');

    h.capabilities.commentQuery = true;
    h.advance(MINUTE);
    // Same request_id and the now stale expected_revision replay and reconcile.
    const retried = view(await h.post('issue', 'a', body));
    expect(retried.acceptance!.writeback.state).toBe('applied');
    expect(retried.execution.teambition.summary_times).toMatchObject({
      state: 'applied',
      comment_id: lastCommentActivity(h).id,
    });
    expect(retried.execution).toMatchObject({
      agent_started_at: startedAt,
      agent_completed_at: at(5 * MINUTE),
    });
    expect(retried.acceptance!.submitted_at).toBe(at(5 * MINUTE));
    expect((await getTask(h, taskId)).trace.operations).toContainEqual(
      expect.objectContaining({ operation: 'complete', state: 'applied' }),
    );
    expect(calls(h, 'teambition.task.comment')).toHaveLength(1);
  });

  it.each([
    {
      name: 'no status mapped to done',
      statusMap: { start: 'todo', cancelled: 'cancelled' },
      detail: 'no_done_status_mapped',
    },
    {
      name: 'two statuses mapped to done',
      statusMap: { start: 'todo', first: 'done', second: 'done' },
      detail: 'ambiguous_done_status',
    },
  ])('leaves the task open when there is $name', async ({ statusMap, detail }) => {
    const h = await connected({ scopes: [{ ...STATUS_SCOPE, statusMap }] });
    const { taskId, startedAt } = await claimed(h);
    h.advance(5 * MINUTE);
    const completed = view(await h.post('issue', 'a', completeBody(taskId, 1)));

    expect(completed.acceptance!.writeback.state).toBe('applied');
    expect(completed.acceptance!.transition).toMatchObject({
      state: 'unavailable',
      status_id: null,
      detail,
    });
    expect(completed.execution).toMatchObject({
      agent_started_at: startedAt,
      agent_completed_at: at(5 * MINUTE),
      teambition: {
        actual_end: { state: 'not_set', value: null },
        summary_times: { state: 'applied' },
      },
    });
    expect(completed.warnings).toContain('TB_COMPLETION_TRANSITION_UNAVAILABLE');
    expect(calls(h, 'teambition.task.update-status')).toHaveLength(0);
    expect(fixture(h)).toMatchObject({ tfsId: 'start', isDone: false, accomplishTime: '' });
  });

  it('does not infer completion from another end status when done is unavailable', async () => {
    const h = await connected();
    h.availableTaskStatuses.set(EXTERNAL_ID, [
      { id: 'start', kind: 'start', name: 'start' },
      { id: 'archived', kind: 'end', name: 'archived' },
    ]);
    const { taskId } = await claimed(h);
    h.advance(5 * MINUTE);
    const completed = view(await h.post('issue', 'a', completeBody(taskId, 1)));

    expect(completed.acceptance!.transition).toMatchObject({
      state: 'unavailable',
      status_id: null,
      detail: 'no_done_status_available',
    });
    expect(calls(h, 'teambition.task.tfs-available')).toHaveLength(1);
    expect(calls(h, 'teambition.task.update-status')).toHaveLength(0);
    expect(fixture(h)).toMatchObject({ tfsId: 'start', isDone: false, accomplishTime: '' });
  });

  it('rejects a stale teambition.updated before any comment or transition despite a valid local revision', async () => {
    const h = await connected();
    const { taskId, startedAt } = await claimed(h);
    h.advance(5 * MINUTE);
    h.upsertTask({ ...fixture(h), updated: '2099-01-01T00:00:00.000Z' });
    const body = {
      ...completeBody(taskId, 1, 'complete-stale-remote-version'),
      teambition: { updated: DEFAULT_UPDATED },
    };

    const refused = await h.post('issue', 'a', body);

    expect(refused.response.status).toBe(409);
    expect(refused.body.message).toBe('TB_REMOTE_CHANGED');
    expect(calls(h, 'teambition.task.comment')).toHaveLength(0);
    expect(calls(h, 'teambition.task.update-status')).toHaveLength(0);
    const after = await getTask(h, taskId);
    expect(after.acceptance).toBeNull();
    expect(after.execution.agent_started_at).toBe(startedAt);
    expect(after.execution.agent_completed_at).toBeNull();
  });

  it('refuses a read-only personal grant before the comment or transition', async () => {
    const h = await connected({ writeEnabled: true, scopes: [STATUS_SCOPE] }, (harness) => {
      harness.setTokenScopes(['user:read', 'project:read', 'task:read']);
    });
    const { taskId, startedAt } = await claimed(h);
    h.advance(5 * MINUTE);
    const refused = await h.post('issue', 'a', completeBody(taskId, 1));

    expect(refused.response.status).toBe(403);
    expect(refused.body.message).toBe('TB_WRITE_REAUTH_REQUIRED');
    const after = await getTask(h, taskId);
    expect(after.acceptance).toBeNull();
    expect(after.execution.agent_started_at).toBe(startedAt);
    expect(after.trace.operations).toContainEqual(
      expect.objectContaining({ operation: 'complete', state: 'failed' }),
    );
    expect(calls(h, 'teambition.task.comment')).toHaveLength(0);
    expect(calls(h, 'teambition.task.tfs-available')).toHaveLength(0);
    expect(calls(h, 'teambition.task.update-status')).toHaveLength(0);
  });

  it('does not transition when the status changed after the summary comment', async () => {
    const h = await connected();
    const { taskId } = await claimed(h);
    h.beforeTool.set('teambition.task.activity', () => {
      h.setTaskStatus(EXTERNAL_ID, { tfsId: 'remote-hold' });
    });
    h.advance(5 * MINUTE);
    const completed = view(await h.post('issue', 'a', completeBody(taskId, 1)));

    expect(completed.acceptance!.writeback.state).toBe('applied');
    expect(completed.acceptance!.transition).toMatchObject({
      state: 'failed',
      status_id: null,
      code: 'TB_REMOTE_CHANGED',
      detail: 'status_changed',
    });
    expect(completed.warnings).toContain('TB_COMPLETION_TRANSITION_FAILED');
    expect(calls(h, 'teambition.task.update-status')).toHaveLength(0);
  });

  it('does not transition when available statuses cannot be read', async () => {
    const h = await connected();
    const { taskId } = await claimed(h);
    h.advance(5 * MINUTE);
    h.failNext.set('teambition.task.tfs-available', 'error');
    const completed = view(await h.post('issue', 'a', completeBody(taskId, 1)));

    expect(completed.acceptance!.writeback.state).toBe('applied');
    expect(completed.acceptance!.transition).toMatchObject({
      state: 'unavailable',
      status_id: null,
      code: 'TB_WRITE_FAILED',
    });
    expect(calls(h, 'teambition.task.update-status')).toHaveLength(0);
  });

  it('keeps a definite status rejection separate from the applied summary without retrying it', async () => {
    const h = await connected();
    const { taskId } = await claimed(h);
    h.advance(5 * MINUTE);
    h.failNext.set('teambition.task.update-status', 'error');
    const body = completeBody(taskId, 1, 'complete-status-rejected');
    const completed = view(await h.post('issue', 'a', body));

    expect(completed.acceptance!.writeback.state).toBe('applied');
    expect(completed.acceptance!.transition).toMatchObject({
      state: 'failed',
      status_id: 'done',
      code: 'TB_WRITE_FAILED',
    });
    expect(completed.warnings).toContain('TB_COMPLETION_TRANSITION_FAILED');
    expect(fixture(h)).toMatchObject({ tfsId: 'start', isDone: false, accomplishTime: '' });

    const replayed = view(await h.post('issue', 'a', body));
    expect(replayed.acceptance!.transition.state).toBe('failed');
    expect(calls(h, 'teambition.task.comment')).toHaveLength(1);
    expect(calls(h, 'teambition.task.update-status')).toHaveLength(1);
  });

  it('reconciles a lost status response without repeating either write', async () => {
    const h = await connected();
    const { taskId, startedAt } = await claimed(h);
    h.advance(5 * MINUTE);
    h.failNext.set('teambition.task.update-status', 'lost');
    const body = completeBody(taskId, 1, 'complete-status-lost');
    const first = view(await h.post('issue', 'a', body));

    expect(first.acceptance!.writeback.state).toBe('applied');
    expect(first.acceptance!.transition).toMatchObject({ status_id: 'done' });
    expect(['applied', 'indeterminate']).toContain(first.acceptance!.transition!.state);
    expect(calls(h, 'teambition.task.comment')).toHaveLength(1);
    expect(calls(h, 'teambition.task.update-status')).toHaveLength(1);

    h.advance(MINUTE);
    const replayed = view(await h.post('issue', 'a', body));
    expect(replayed.acceptance!.transition).toMatchObject({ state: 'applied', status_id: 'done' });
    expect(replayed.execution).toMatchObject({
      agent_started_at: startedAt,
      agent_completed_at: at(5 * MINUTE),
      teambition: {
        actual_end: { state: 'observed', value: at(5 * MINUTE) },
        summary_times: { state: 'applied' },
      },
    });
    expect((await getTask(h, taskId)).trace.operations).toContainEqual(
      expect.objectContaining({ operation: 'complete', state: 'applied' }),
    );
    expect(calls(h, 'teambition.task.comment')).toHaveLength(1);
    expect(calls(h, 'teambition.task.update-status')).toHaveLength(1);
  });

  it('does not report applied when the target tfsId matches but isDone is false', async () => {
    const h = await connected();
    const { taskId } = await claimed(h);
    h.advance(5 * MINUTE);
    const hook = () => {
      if (fixture(h).tfsId === 'done') {
        h.setTaskStatus(EXTERNAL_ID, { isDone: false });
        return;
      }
      h.beforeTool.set('teambition.task.query', hook);
    };
    h.beforeTool.set('teambition.task.query', hook);

    const completed = view(await h.post('issue', 'a', completeBody(taskId, 1)));

    expect(completed.acceptance!.writeback.state).toBe('applied');
    expect(completed.acceptance!.transition).toMatchObject({
      state: 'indeterminate',
      status_id: 'done',
      detail: 'status_isdone_conflict',
    });
    expect(completed.external).toMatchObject({ tfs_id: 'done', is_done: false });
    expect(calls(h, 'teambition.task.comment')).toHaveLength(1);
    expect(calls(h, 'teambition.task.update-status')).toHaveLength(1);
  });

  it.each([
    {
      name: 'empty',
      value: '',
      state: 'not_set',
      reason: 'teambition_not_accomplished',
      warning: 'TB_ACCOMPLISH_TIME_NOT_SET',
    },
    {
      name: 'before the Agent start',
      value: at(-MINUTE),
      state: 'observed',
      reason: 'before_agent_start',
      warning: 'TB_ACCOMPLISH_TIME_BEFORE_START',
    },
  ])('reports an accomplishTime that is $name after an applied transition', async (row) => {
    const h = await connected();
    const { taskId } = await claimed(h);
    h.advance(5 * MINUTE);
    overrideAccomplishmentOnDoneRead(h, row.value);
    const completed = view(await h.post('issue', 'a', completeBody(taskId, 1)));

    expect(completed.acceptance!.transition.state).toBe('applied');
    expect(completed.execution.teambition.actual_end).toMatchObject({
      state: row.state,
      value: row.state === 'observed' ? row.value : null,
      reason: row.reason,
    });
    expect(completed.external.accomplish_time).toBe(row.state === 'observed' ? row.value : null);
    expect(completed.warnings).toContain(row.warning);
    expect(completed.acceptance!.due_date_assignment.state).toBe('skipped');
    expect(calls(h, 'teambition.task.update').filter((c) => c.args.dueDate)).toHaveLength(0);
  });

  it('never resets the Agent times on a repeated claim, a replayed completion or a refused second completion', async () => {
    const h = await connected();
    const prepared = await prepare(h);
    const first = view(await h.post('issue', 'a', claimBody(prepared.task_id, 0)));
    h.advance(MINUTE);
    // The same Agent claims again with a fresh request: idempotent, no reset.
    const second = view(await h.post('issue', 'a', claimBody(prepared.task_id, 1)));
    expect(second.execution.agent_started_at).toBe(first.execution.agent_started_at);
    expect(second.trace.claims).toHaveLength(1);
    expect(second.work_item!.revision).toBe(1);

    h.advance(MINUTE);
    const body = completeBody(prepared.task_id, 1, 'complete-once');
    const completed = view(await h.post('issue', 'a', body));
    const completedAt = completed.execution.agent_completed_at;
    h.advance(MINUTE);
    // A byte-identical retry replays the original acceptance.
    const replayed = view(await h.post('issue', 'a', body));
    expect(replayed.execution.agent_completed_at).toBe(completedAt);
    expect(replayed.acceptance!.submitted_at).toBe(completed.acceptance!.submitted_at);

    // A new request after acceptance is refused and changes nothing.
    const refused = await h.post('issue', 'a', completeBody(prepared.task_id, 2));
    expect(refused.response.status).toBe(409);
    expect(refused.body.message).toBe('TB_NOT_CLAIMED');
    const after = await getTask(h, prepared.task_id as string);
    expect(after.execution).toMatchObject({
      agent_started_at: first.execution.agent_started_at,
      agent_completed_at: completedAt,
    });
    expect(calls(h, 'teambition.task.comment')).toHaveLength(1);
    expect(calls(h, 'teambition.task.update-status')).toHaveLength(1);
    expectClaimScheduleSynced(h, after, completedAt);
  });

  it('refuses a completion dated before the first claim as clock skew and writes nothing', async () => {
    const h = await connected();
    const { taskId, startedAt } = await claimed(h);
    h.advance(-MINUTE);
    const refused = await h.post('issue', 'a', completeBody(taskId, 1));
    expect(refused.response.status).toBe(409);
    expect(refused.body.message).toBe('TB_CLOCK_SKEW');
    expect(calls(h, 'teambition.task.comment')).toHaveLength(0);
    expect(calls(h, 'teambition.task.update-status')).toHaveLength(0);

    const unchanged = await getTask(h, taskId);
    expect(unchanged.acceptance).toBeNull();
    expect(unchanged.execution).toMatchObject({ agent_started_at: startedAt, agent_completed_at: null });
    expect(unchanged.claim!.state).toBe('claimed');
    expect(unchanged.work_item).toMatchObject({ stage: 'todo', revision: 1 });

    h.advance(2 * MINUTE);
    const completed = view(await h.post('issue', 'a', completeBody(taskId, 1)));
    expect(completed.execution.agent_completed_at).toBe(at(MINUTE));
    expect(completed.execution.agent_started_at).toBe(startedAt);
  });

  it('leaves no Agent time after a bare bind or a refused claim', async () => {
    const h = await connected();
    const bound = await h.post('bind', 'a', {
      agent_id: 'agent-a',
      project_id: PROJECT,
      external_id: EXTERNAL_ID,
      updated: DEFAULT_UPDATED,
    });
    expect(bound.response.status).toBe(200);
    const taskId = bound.body.data!.task_id as string;
    const boundView = await getTask(h, taskId);
    expect(boundView.execution).toMatchObject({
      agent_started_at: null,
      agent_completed_at: null,
      teambition: {
        actual_start: { state: 'unsupported' },
        actual_end: { state: 'not_set', value: null },
        summary_times: { state: 'not_written' },
      },
    });
    expect(boundView.trace.claims).toEqual([]);

    // Without a work item the claim is refused before any time is recorded.
    const notReady = await h.post('issue', 'a', claimBody(taskId, 0));
    expect(notReady.response.status).toBe(409);
    expect(notReady.body.message).toBe('TB_NOT_READY');
    const refused = await getTask(h, taskId);
    expect(refused.execution.agent_started_at).toBeNull();
    expect(refused.trace.claims).toEqual([]);
    expect(calls(h, 'teambition.task.comment')).toHaveLength(0);
    expect(calls(h, 'teambition.task.update-status')).toHaveLength(0);
    expectScheduleUnchanged(h, refused);
  });

  it('still exposes the local Agent times from trace once Teambition is disabled', async () => {
    const h = await connected();
    const { taskId, startedAt } = await claimed(h);
    h.advance(5 * MINUTE);
    await h.post('issue', 'a', completeBody(taskId, 1));

    h.restart({ enabled: false });
    const local = view(
      await h.post('trace', 'a', { task_id: taskId, agent_id: 'agent-a' }),
    );
    expect(local.execution).toMatchObject({
      agent_started_at: startedAt,
      agent_completed_at: at(5 * MINUTE),
      teambition: {
        actual_start: { state: 'unsupported' },
        // No remote read happens here, so the value is unknown rather than
        // confirmed missing.
        actual_end: { state: 'unknown', value: null, checked_at: null },
        summary_times: { state: 'applied' },
      },
    });
  });
});
