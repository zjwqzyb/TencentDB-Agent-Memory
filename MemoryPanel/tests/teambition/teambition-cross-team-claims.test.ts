import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_UPDATED,
  INSTANCE,
  ORG,
  PROJECT,
  createTeambitionHarness,
  taskFixture,
  type HarnessUser,
  type TeambitionHarness,
} from './harness.js';

const FIRST_TEAM = 'team-a';
const SECOND_TEAM = 'team-b';
const FIRST_USER: HarnessUser = 'a';
const SECOND_USER: HarnessUser = 'b';
const MANUAL_START = '2026-01-01T00:00:00.000Z';
const MANUAL_DUE = '2099-12-31T00:00:00.000Z';
const harnesses: TeambitionHarness[] = [];
const sharedDirectories: string[] = [];

interface PairOptions {
  firstProjectId?: string;
  secondProjectId?: string;
  firstExternalId?: string;
  secondExternalId?: string;
  firstInstanceId?: string;
  secondInstanceId?: string;
}

interface PreparedPair {
  first: TeambitionHarness;
  second: TeambitionHarness;
  firstTaskId: string;
  secondTaskId: string;
  firstExternalId: string;
  secondExternalId: string;
}

function scope(teamId: string, projectId: string) {
  return {
    teamId,
    organizationId: ORG,
    projectIds: [projectId],
    statusMap: { start: 'todo', done: 'done', cancelled: 'cancelled' },
  };
}

function harness(options: Parameters<typeof createTeambitionHarness>[0]): TeambitionHarness {
  const created = createTeambitionHarness(options);
  harnesses.push(created);
  return created;
}

async function connect(created: TeambitionHarness, user: HarnessUser): Promise<void> {
  const response = await created.callback(await created.start(user));
  expect(response.headers.get('location')).toBe('/#/?teambition=connected');
}

async function prepare(
  created: TeambitionHarness,
  user: HarnessUser,
  agentId: string,
  projectId: string,
  externalId: string,
  acceptance: string,
  requestId: string,
): Promise<string> {
  const prepared = await created.post('issue', user, {
    operation: 'prepare',
    agent_id: agentId,
    teambition: { project_id: projectId, external_id: externalId },
    issue: {
      kind: 'enhancement',
      triage: 'ready-for-agent',
      stage: 'todo',
      acceptance: [{ text: acceptance, done: false }],
    },
    request_id: requestId,
  });
  expect(prepared.response.status).toBe(200);
  expect(prepared.body.data!.claim).toBeNull();
  return prepared.body.data!.task_id as string;
}

async function preparedPair(options: PairOptions = {}): Promise<PreparedPair> {
  const sharedDirectory = mkdtempSync(join(tmpdir(), 'tb64-cross-team-'));
  sharedDirectories.push(sharedDirectory);
  const firstProjectId = options.firstProjectId ?? PROJECT;
  const secondProjectId = options.secondProjectId ?? firstProjectId;
  const firstExternalId = options.firstExternalId ?? 'task-cross-team';
  const secondExternalId = options.secondExternalId ?? firstExternalId;
  const first = harness({
    writeEnabled: true,
    instanceId: options.firstInstanceId ?? INSTANCE,
    teamId: FIRST_TEAM,
    scopes: [scope(FIRST_TEAM, firstProjectId)],
    sharedStoreDirectory: sharedDirectory,
    sharedTasks: [
      taskFixture({
        id: firstExternalId,
        projectId: firstProjectId,
        tfsId: 'start',
        startDate: MANUAL_START,
        dueDate: MANUAL_DUE,
      }),
    ],
  });
  await connect(first, FIRST_USER);
  const firstTaskId = await prepare(
    first,
    FIRST_USER,
    'agent-a',
    firstProjectId,
    firstExternalId,
    'A',
    'prepare-first',
  );

  const second = harness({
    writeEnabled: true,
    instanceId: options.secondInstanceId ?? options.firstInstanceId ?? INSTANCE,
    teamId: SECOND_TEAM,
    scopes: [scope(SECOND_TEAM, secondProjectId)],
    sharedStoreDirectory: sharedDirectory,
    sharedTasks: [
      taskFixture({
        id: secondExternalId,
        projectId: secondProjectId,
        tfsId: 'start',
        startDate: MANUAL_START,
        dueDate: MANUAL_DUE,
      }),
    ],
  });
  await connect(second, SECOND_USER);
  const secondTaskId = await prepare(
    second,
    SECOND_USER,
    'agent-b',
    secondProjectId,
    secondExternalId,
    'B',
    'prepare-second',
  );
  return {
    first,
    second,
    firstTaskId,
    secondTaskId,
    firstExternalId,
    secondExternalId,
  };
}

function claim(created: TeambitionHarness, user: HarnessUser, agentId: string, taskId: string, requestId: string) {
  return created.post('issue', user, {
    operation: 'claim',
    agent_id: agentId,
    task_id: taskId,
    expected_revision: 0,
    request_id: requestId,
  });
}

afterEach(() => {
  for (const created of harnesses.splice(0)) created.dispose();
  for (const directory of sharedDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('cross-team Teambition claims', () => {
  it('binds without claiming and allows only one team to claim', async () => {
    const pair = await preparedPair();
    const [firstClaim, secondClaim] = await Promise.all([
      claim(pair.first, FIRST_USER, 'agent-a', pair.firstTaskId, 'claim-first'),
      claim(pair.second, SECOND_USER, 'agent-b', pair.secondTaskId, 'claim-second'),
    ]);
    expect([firstClaim.response.status, secondClaim.response.status].sort()).toEqual([200, 409]);
    const winner = firstClaim.response.status === 200 ? firstClaim : secondClaim;
    const loser = firstClaim.response.status === 200 ? secondClaim : firstClaim;
    expect(winner.body.data!.external).toMatchObject({
      project_id: PROJECT,
      external_id: pair.firstExternalId,
    });
    expect(loser.body.message).toBe('TB_ALREADY_CLAIMED');
    expect((loser.body.data as { agent_id?: string }).agent_id).toBe(
      winner.body.data!.claim!.agent_id,
    );
    const winnerIsFirst = firstClaim.response.status === 200;
    const winnerHarness = winnerIsFirst ? pair.first : pair.second;
    const winnerTaskUser = winnerIsFirst ? 'tb-a' : 'tb-b';
    const claimedAt = winner.body.data!.claim!.claimed_at as string;
    const winnerTask = winnerHarness.tasks
      .get(winnerTaskUser)!
      .find((item) => item.id === pair.firstExternalId)!;
    expect(winner.body.data!.external).toMatchObject({
      executor_id: winnerTaskUser,
      start_date: claimedAt,
      due_date: MANUAL_DUE,
    });
    expect(winner.body.data!.execution!.claimant).toMatchObject({
      assignment: { state: 'applied' },
      start_date_assignment: { state: 'applied', value: claimedAt },
    });
    expect(winnerTask).toMatchObject({
      executorId: winnerTaskUser,
      startDate: claimedAt,
      dueDate: MANUAL_DUE,
    });
    expect(
      winnerHarness.mcpCalls.filter((call) => call.tool === 'teambition.task.update'),
    ).toHaveLength(2);
    expect(
      (winnerIsFirst ? pair.second : pair.first).mcpCalls.filter(
        (call) => call.tool === 'teambition.task.update',
      ),
    ).toHaveLength(0);

    const observed = await pair.second.post('issue', SECOND_USER, {
      operation: 'get',
      agent_id: 'agent-b',
      task_id: pair.secondTaskId,
    });
    expect(observed.body.data!.claim!.agent_id).toBe(winner.body.data!.claim!.agent_id);
    expect(observed.body.data!.ready).toBe(false);
  });

  it('keeps the task viewable and discussable while private acceptance stays isolated', async () => {
    const pair = await preparedPair();
    const claimed = await claim(pair.first, FIRST_USER, 'agent-a', pair.firstTaskId, 'claim-first');
    expect(claimed.response.status).toBe(200);

    const beforeComment = await pair.second.post('issue', SECOND_USER, {
      operation: 'get',
      agent_id: 'agent-b',
      task_id: pair.secondTaskId,
    });
    expect(beforeComment.body.data!.claim!.agent_id).toBe('agent-a');
    expect(beforeComment.body.data!.acceptance).toBeNull();

    const bound = await pair.second.post('bind', SECOND_USER, {
      agent_id: 'agent-b',
      project_id: PROJECT,
      external_id: pair.secondExternalId,
      updated: DEFAULT_UPDATED,
      session_id: 'session-second-team',
    });
    expect(bound.response.status).toBe(200);

    const comment = await pair.second.post('issue', SECOND_USER, {
      operation: 'comment',
      agent_id: 'agent-b',
      task_id: pair.secondTaskId,
      body: 'visible progress note',
      expected_revision: 0,
      request_id: 'comment-second',
    });
    expect(comment.response.status).toBe(200);
    expect(comment.body.data!.claim!.agent_id).toBe('agent-a');

    const completed = await pair.first.post('issue', FIRST_USER, {
      operation: 'complete',
      agent_id: 'agent-a',
      task_id: pair.firstTaskId,
      expected_revision: 1,
      issue: {
        acceptance: [{ text: 'A', done: true }],
        evidence: 'PRIVATE-EVIDENCE-FOR-FIRST-TEAM',
      },
      request_id: 'complete-first',
    });
    expect(completed.response.status).toBe(200);
    expect(completed.body.data!.work_item!.stage).toBe('done');

    const afterCompletion = await pair.second.post('issue', SECOND_USER, {
      operation: 'get',
      agent_id: 'agent-b',
      task_id: pair.secondTaskId,
    });
    expect(afterCompletion.body.data!.claim).toBeNull();
    expect(afterCompletion.body.data!.acceptance).toBeNull();
    expect(afterCompletion.body.data!.issue!.evidence).toBe('');
    expect(JSON.stringify(afterCompletion.body)).not.toContain('PRIVATE-EVIDENCE-FOR-FIRST-TEAM');
    expect(afterCompletion.body.data!.issue!.comments).toContainEqual(
      expect.objectContaining({ body: 'visible progress note' }),
    );

    const nextClaim = await claim(pair.second, SECOND_USER, 'agent-b', pair.secondTaskId, 'claim-second');
    expect(nextClaim.response.status).toBe(200);
    expect(nextClaim.body.data!.claim!.agent_id).toBe('agent-b');
  });

  it('releases without completing the task so another team can claim', async () => {
    const pair = await preparedPair();
    expect(
      (await claim(pair.first, FIRST_USER, 'agent-a', pair.firstTaskId, 'claim-first')).response.status,
    ).toBe(200);
    const released = await pair.first.post('issue', FIRST_USER, {
      operation: 'release',
      agent_id: 'agent-a',
      task_id: pair.firstTaskId,
      expected_revision: 1,
      request_id: 'release-first',
    });
    expect(released.response.status).toBe(200);
    expect(released.body.data!.claim).toBeNull();
    expect(released.body.data!.work_item!.stage).toBe('todo');
    expect(released.body.data!.external!.is_done).toBe(false);

    const nextClaim = await claim(pair.second, SECOND_USER, 'agent-b', pair.secondTaskId, 'claim-second');
    expect(nextClaim.response.status).toBe(200);
    expect(nextClaim.body.data!.claim!.agent_id).toBe('agent-b');
  });

  it('does not expire a claim as time passes', async () => {
    const pair = await preparedPair();
    expect(
      (await claim(pair.first, FIRST_USER, 'agent-a', pair.firstTaskId, 'claim-first')).response.status,
    ).toBe(200);
    pair.second.advance(365 * 24 * 60 * 60 * 1_000);
    const refused = await claim(pair.second, SECOND_USER, 'agent-b', pair.secondTaskId, 'claim-second');
    expect(refused.response.status).toBe(409);
    expect(refused.body.message).toBe('TB_ALREADY_CLAIMED');
    expect((refused.body.data as { agent_id?: string }).agent_id).toBe('agent-a');
  });

  it('keeps session bindings private to their team, user and Agent', async () => {
    const pair = await preparedPair();
    const bound = await pair.first.post('bind', FIRST_USER, {
      agent_id: 'agent-a',
      project_id: PROJECT,
      external_id: pair.firstExternalId,
      updated: DEFAULT_UPDATED,
      session_id: 'session-first-team',
    });
    expect(bound.response.status).toBe(200);

    const firstTrace = await pair.first.post('trace', FIRST_USER, {
      agent_id: 'agent-a',
      task_id: pair.firstTaskId,
    });
    expect(firstTrace.body.data!.trace!.sessions).toContainEqual(
      expect.objectContaining({ session_id: 'session-first-team' }),
    );

    const secondTrace = await pair.second.post('trace', SECOND_USER, {
      agent_id: 'agent-b',
      task_id: pair.secondTaskId,
    });
    expect(secondTrace.body.data!.trace!.sessions).toEqual([]);
    const foreignContext = await pair.second.post('context', SECOND_USER, {
      agent_id: 'agent-b',
      task_id: pair.firstTaskId,
    });
    expect(foreignContext.response.status).toBe(404);
    expect(foreignContext.body.message).toBe('TB_BINDING_NOT_FOUND');
    const ownContext = await pair.second.post('context', SECOND_USER, {
      agent_id: 'agent-b',
      task_id: pair.secondTaskId,
    });
    expect(ownContext.response.status).toBe(200);
  });

  it('does not block the same external id in another Teambition project', async () => {
    const pair = await preparedPair({ secondProjectId: 'project-b' });
    const [firstClaim, secondClaim] = await Promise.all([
      claim(pair.first, FIRST_USER, 'agent-a', pair.firstTaskId, 'claim-first'),
      claim(pair.second, SECOND_USER, 'agent-b', pair.secondTaskId, 'claim-second'),
    ]);
    expect(firstClaim.response.status).toBe(200);
    expect(secondClaim.response.status).toBe(200);
  });

  it('does not block the same task in another Panel instance', async () => {
    const pair = await preparedPair({
      firstInstanceId: 'instance-a',
      secondInstanceId: 'instance-b',
    });
    const [firstClaim, secondClaim] = await Promise.all([
      claim(pair.first, FIRST_USER, 'agent-a', pair.firstTaskId, 'claim-first'),
      claim(pair.second, SECOND_USER, 'agent-b', pair.secondTaskId, 'claim-second'),
    ]);
    expect(firstClaim.response.status).toBe(200);
    expect(secondClaim.response.status).toBe(200);
  });
});
