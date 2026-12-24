import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  INSTANCE,
  ORG,
  PROJECT,
  createTeambitionHarness,
  taskFixture,
  type HarnessUser,
  type TeambitionHarness,
} from './harness.js';

const TEAM = 'team-a';
const EXTERNAL_ID = 'task-release';
const REASON = '原领取者已离职，交接给其他 Agent';
const harnesses: TeambitionHarness[] = [];
const directories: string[] = [];

interface ClaimedTask {
  harness: TeambitionHarness;
  taskId: string;
  updated: string;
}

interface StoredCollaboration {
  operations: Array<Record<string, unknown>>;
  claims: Array<Record<string, unknown>>;
  workItems: Array<Record<string, unknown>>;
}

function scope(teamId: string) {
  return {
    teamId,
    organizationId: ORG,
    projectIds: [PROJECT],
    statusMap: { start: 'todo', done: 'done', cancelled: 'cancelled' },
  };
}

function harness(
  options: Parameters<typeof createTeambitionHarness>[0],
): TeambitionHarness {
  const created = createTeambitionHarness(options);
  harnesses.push(created);
  return created;
}

async function connect(created: TeambitionHarness, user: HarnessUser): Promise<void> {
  const response = await created.callback(await created.start(user));
  expect(response.headers.get('location')).toBe('/#/?teambition=connected');
}

/** A connected team where agent-a has prepared and claimed the shared task. */
async function claimedTask(sharedStoreDirectory?: string): Promise<ClaimedTask> {
  const created = harness({
    writeEnabled: true,
    instanceId: INSTANCE,
    teamId: TEAM,
    scopes: [scope(TEAM)],
    ...(sharedStoreDirectory ? { sharedStoreDirectory } : {}),
    sharedTasks: [taskFixture({ id: EXTERNAL_ID, projectId: PROJECT, tfsId: 'start' })],
  });
  await connect(created, 'a');
  await connect(created, 'b');
  const prepared = await created.post('issue', 'a', {
    operation: 'prepare',
    agent_id: 'agent-a',
    teambition: { project_id: PROJECT, external_id: EXTERNAL_ID },
    issue: {
      kind: 'enhancement',
      triage: 'ready-for-agent',
      stage: 'todo',
      acceptance: [{ text: 'A', done: false }],
    },
    request_id: 'prepare-a',
  });
  expect(prepared.response.status).toBe(200);
  const taskId = prepared.body.data!.task_id as string;
  const claimed = await created.post('issue', 'a', {
    operation: 'claim',
    agent_id: 'agent-a',
    task_id: taskId,
    expected_revision: 0,
    request_id: 'claim-a',
  });
  expect(claimed.response.status).toBe(200);
  expect(claimed.body.data!.work_item!.revision).toBe(1);
  return {
    harness: created,
    taskId,
    updated: claimed.body.data!.external!.updated,
  };
}

function markOperationPending(harness: TeambitionHarness, requestId: string): void {
  const storePath = harness.config.collaborationStorePath;
  const stored = JSON.parse(readFileSync(storePath, 'utf8')) as StoredCollaboration;
  const receipt = stored.operations.find((item) => item.requestId === requestId)!;
  receipt.state = 'pending';
  delete receipt.reconciliation;
  delete receipt.resultRef;
  writeFileSync(storePath, JSON.stringify(stored));
  harness.restart();
}

function restoreClaimedState(
  harness: TeambitionHarness,
  taskId: string,
  requestId: string,
): void {
  const storePath = harness.config.collaborationStorePath;
  const stored = JSON.parse(readFileSync(storePath, 'utf8')) as StoredCollaboration;
  const receipt = stored.operations.find((item) => item.requestId === requestId)!;
  receipt.state = 'pending';
  delete receipt.reconciliation;
  delete receipt.resultRef;
  const claim = stored.claims.find(
    (item) => item.taskId === taskId && item.release?.requestId === requestId,
  )!;
  claim.state = 'claimed';
  claim.updatedAt = claim.claimedAt;
  delete claim.release;
  const workItem = stored.workItems.find((item) => item.taskId === taskId)!;
  workItem.assigneeAgentId = claim.agentId;
  workItem.revision = 1;
  writeFileSync(storePath, JSON.stringify(stored));
  harness.restart();
}

afterEach(() => {
  for (const created of harnesses.splice(0)) created.dispose();
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('Teambition claim release', () => {
  it('lets a team administrator end another agent\'s claim with a reason', async () => {
    const { harness: created, taskId } = await claimedTask();
    const released = await created.post('issue', 'b', {
      operation: 'release',
      agent_id: 'agent-b',
      task_id: taskId,
      expected_revision: 1,
      request_id: 'force-release-1',
      reason: REASON,
    });
    expect(released.response.status).toBe(200);
    expect(released.body.data!.claim).toBeNull();
    expect(released.body.data!.work_item).toMatchObject({
      stage: 'todo',
      assignee_agent_id: null,
      revision: 2,
    });
    expect(released.body.data!.external!.is_done).toBe(false);
    expect(released.body.data!.trace.claims).toEqual([
      {
        agent_id: 'agent-a',
        state: 'released',
        claimed_at: expect.any(String),
        at: expect.any(String),
        release: {
          user_id: 'usr-b',
          agent_id: 'agent-b',
          role: 'admin',
          reason: REASON,
          request_id: 'force-release-1',
        },
      },
    ]);
  });

  it('records the claimant as the operator of a self release', async () => {
    const { harness: created, taskId } = await claimedTask();
    const released = await created.post('issue', 'a', {
      operation: 'release',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: 1,
      request_id: 'self-release-1',
    });
    expect(released.response.status).toBe(200);
    expect(released.body.data!.trace.claims[0]).toMatchObject({
      agent_id: 'agent-a',
      state: 'released',
      release: { user_id: 'usr-a', agent_id: 'agent-a', role: 'claimant', request_id: 'self-release-1' },
    });
    expect(released.body.data!.trace.claims[0]!.release).not.toHaveProperty('reason');
  });

  it('replays an unbound administrator release without ending a later claim', async () => {
    const { harness: created, taskId } = await claimedTask();
    const released = await created.post('issue', 'b', {
      operation: 'release',
      agent_id: 'agent-b',
      task_id: taskId,
      expected_revision: 1,
      request_id: 'unbound-admin-release-replay',
      reason: REASON,
    });
    expect(released.response.status).toBe(200);

    const reclaimed = await created.post('issue', 'a', {
      operation: 'claim',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: 2,
      request_id: 'reclaim-before-unbound-release-replay',
    });
    expect(reclaimed.response.status).toBe(200);
    expect(reclaimed.body.data!.work_item!.revision).toBe(3);

    const replay = await created.post('issue', 'b', {
      operation: 'release',
      agent_id: 'agent-b',
      task_id: taskId,
      expected_revision: 1,
      request_id: 'unbound-admin-release-replay',
      reason: REASON,
    });
    expect(replay.response.status).toBe(200);
    expect(replay.body.data!.claim).toMatchObject({ agent_id: 'agent-a', state: 'claimed' });
    expect(replay.body.data!.work_item).toMatchObject({ revision: 3 });
    expect(replay.body.data!.trace.claims.map((claim) => claim.state)).toEqual([
      'released',
      'claimed',
    ]);
  });

  it('reconciles an unbound administrator release from the original request record', async () => {
    const { harness: created, taskId } = await claimedTask();
    const body = {
      operation: 'release',
      agent_id: 'agent-b',
      task_id: taskId,
      expected_revision: 1,
      request_id: 'unbound-admin-pending-release',
      reason: REASON,
    };
    const released = await created.post('issue', 'b', body);
    expect(released.response.status).toBe(200);

    markOperationPending(created, 'unbound-admin-pending-release');
    const retry = await created.post('issue', 'b', body);
    expect(retry.response.status).toBe(200);
    expect(retry.body.data!.claim).toBeNull();
    expect(retry.body.data!.work_item).toMatchObject({
      assignee_agent_id: null,
      revision: 2,
    });
    expect(retry.body.data!.trace.claims).toEqual([
      expect.objectContaining({
        agent_id: 'agent-a',
        state: 'released',
        release: expect.objectContaining({
          user_id: 'usr-b',
          agent_id: 'agent-b',
          request_id: 'unbound-admin-pending-release',
        }),
      }),
    ]);
  });

  it('keeps a bound administrator pending release unknown until the original record exists', async () => {
    const { harness: created, taskId, updated } = await claimedTask();
    const bound = await created.post('bind', 'b', {
      agent_id: 'agent-b',
      project_id: PROJECT,
      external_id: EXTERNAL_ID,
      updated,
    });
    expect(bound.response.status).toBe(200);
    const body = {
      operation: 'release',
      agent_id: 'agent-b',
      task_id: taskId,
      expected_revision: 1,
      request_id: 'bound-admin-pending-release',
      reason: REASON,
    };
    const released = await created.post('issue', 'b', body);
    expect(released.response.status).toBe(200);

    restoreClaimedState(created, taskId, 'bound-admin-pending-release');
    const retry = await created.post('issue', 'b', body);
    expect(retry.response.status).toBe(409);
    expect(retry.body.message).toBe('TB_WRITE_INDETERMINATE');
    expect(retry.body.data).toMatchObject({ reconciliation: 'not_found' });
    const current = await created.post('issue', 'a', {
      operation: 'get',
      agent_id: 'agent-a',
      task_id: taskId,
    });
    expect(current.body.data!.claim).toMatchObject({
      agent_id: 'agent-a',
      state: 'claimed',
    });
    expect(current.body.data!.work_item).toMatchObject({
      assignee_agent_id: 'agent-a',
      revision: 1,
    });
  });

  it('requires a reason when an administrator ends another agent\'s claim', async () => {
    const { harness: created, taskId } = await claimedTask();
    const refused = await created.post('issue', 'b', {
      operation: 'release',
      agent_id: 'agent-b',
      task_id: taskId,
      expected_revision: 1,
      request_id: 'force-release-without-reason',
    });
    expect(refused.response.status).toBe(400);
    expect(refused.body.message).toBe('TB_RELEASE_REASON_REQUIRED');
    const current = await created.post('issue', 'b', {
      operation: 'get',
      agent_id: 'agent-b',
      teambition: { project_id: PROJECT, external_id: EXTERNAL_ID },
    });
    expect(current.body.data!.claim).toMatchObject({ agent_id: 'agent-a', state: 'claimed' });
  });

  it('refuses a member who is neither the claimant nor a team manager', async () => {
    const { harness: created, taskId } = await claimedTask();
    created.memberRoles.set('usr-b', 'member');
    const refused = await created.post('issue', 'b', {
      operation: 'release',
      agent_id: 'agent-b',
      task_id: taskId,
      expected_revision: 1,
      request_id: 'member-release',
      reason: REASON,
    });
    expect(refused.response.status).toBe(403);
    expect(refused.body.message).toBe('TB_RELEASE_FORBIDDEN');
    expect(refused.body.data).toEqual({ reason: 'not_claimant_or_manager' });
    const current = await created.post('issue', 'a', {
      operation: 'get',
      agent_id: 'agent-a',
      task_id: taskId,
    });
    expect(current.body.data!.claim).toMatchObject({ agent_id: 'agent-a', state: 'claimed' });
  });

  it('re-reads the role at submit time so a revoked administrator cannot release', async () => {
    const { harness: created, taskId } = await claimedTask();
    created.memberRoles.set('usr-b', 'admin');
    const seen = await created.post('issue', 'b', {
      operation: 'get',
      agent_id: 'agent-b',
      teambition: { project_id: PROJECT, external_id: EXTERNAL_ID },
    });
    expect(seen.body.data!.work_item!.revision).toBe(1);
    created.memberRoles.set('usr-b', 'member');
    const refused = await created.post('issue', 'b', {
      operation: 'release',
      agent_id: 'agent-b',
      task_id: taskId,
      expected_revision: 1,
      request_id: 'revoked-admin-release',
      reason: REASON,
    });
    expect(refused.response.status).toBe(403);
    expect(refused.body.message).toBe('TB_RELEASE_FORBIDDEN');
  });

  it('lets the team owner release and rejects a reason on operations other than release', async () => {
    const { harness: created, taskId } = await claimedTask();
    created.teamOwnerUserId = 'usr-b';
    created.memberRoles.set('usr-b', 'member');
    const released = await created.post('issue', 'b', {
      operation: 'release',
      agent_id: 'agent-b',
      task_id: taskId,
      expected_revision: 1,
      request_id: 'owner-release',
      reason: REASON,
    });
    expect(released.response.status).toBe(200);
    expect(released.body.data!.trace.claims[0]!.release!.role).toBe('owner');

    const rejected = await created.post('issue', 'a', {
      operation: 'claim',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: 2,
      request_id: 'claim-with-reason',
      reason: REASON,
    });
    expect(rejected.response.status).toBe(400);
    expect(rejected.body.message).toBe('INVALID_REASON');
  });

  it('keeps another team\'s claim when its administrator tries to release, then lets either side take over', async () => {
    const sharedStoreDirectory = mkdtempSync(join(tmpdir(), 'tb64-release-'));
    directories.push(sharedStoreDirectory);
    const first = harness({
      writeEnabled: true,
      instanceId: INSTANCE,
      teamId: TEAM,
      scopes: [scope(TEAM)],
      sharedStoreDirectory,
      sharedTasks: [taskFixture({ id: EXTERNAL_ID, projectId: PROJECT, tfsId: 'start' })],
    });
    await connect(first, 'a');
    await connect(first, 'b');
    const second = harness({
      writeEnabled: true,
      instanceId: INSTANCE,
      teamId: 'team-b',
      scopes: [scope('team-b')],
      sharedStoreDirectory,
      sharedTasks: [taskFixture({ id: EXTERNAL_ID, projectId: PROJECT, tfsId: 'start' })],
    });
    await connect(second, 'b');
    const firstPrepared = await first.post('issue', 'a', {
      operation: 'prepare',
      agent_id: 'agent-a',
      teambition: { project_id: PROJECT, external_id: EXTERNAL_ID },
      issue: {
        kind: 'enhancement',
        triage: 'ready-for-agent',
        stage: 'todo',
        acceptance: [{ text: 'A', done: false }],
      },
      request_id: 'prepare-a',
    });
    const taskId = firstPrepared.body.data!.task_id as string;
    const secondPrepared = await second.post('issue', 'b', {
      operation: 'prepare',
      agent_id: 'agent-b',
      teambition: { project_id: PROJECT, external_id: EXTERNAL_ID },
      issue: {
        kind: 'enhancement',
        triage: 'ready-for-agent',
        stage: 'todo',
        acceptance: [{ text: 'B', done: false }],
      },
      request_id: 'prepare-b',
    });
    const secondTaskId = secondPrepared.body.data!.task_id as string;
    const claimed = await first.post('issue', 'a', {
      operation: 'claim',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: 0,
      request_id: 'claim-a',
    });
    expect(claimed.body.data!.claim!.agent_id).toBe('agent-a');

    const refused = await second.post('issue', 'b', {
      operation: 'release',
      agent_id: 'agent-b',
      task_id: secondTaskId,
      expected_revision: 0,
      request_id: 'other-team-release',
      reason: REASON,
    });
    expect(refused.response.status).toBe(403);
    expect(refused.body.message).toBe('TB_RELEASE_FORBIDDEN');
    expect(refused.body.data).toEqual({ reason: 'other_team', agent_id: 'agent-a' });

    const released = await first.post('issue', 'b', {
      operation: 'release',
      agent_id: 'agent-b',
      task_id: taskId,
      expected_revision: 1,
      request_id: 'claiming-team-release',
      reason: REASON,
    });
    expect(released.response.status).toBe(200);
    const takenOver = await second.post('issue', 'b', {
      operation: 'claim',
      agent_id: 'agent-b',
      task_id: secondTaskId,
      expected_revision: 0,
      request_id: 'claim-after-forced-release',
    });
    expect(takenOver.response.status).toBe(200);
    expect(takenOver.body.data!.claim!.agent_id).toBe('agent-b');
    expect(takenOver.body.data!.trace.claims).toEqual([
      expect.objectContaining({
        agent_id: 'agent-a',
        state: 'released',
        release: expect.objectContaining({ user_id: 'usr-b', role: 'admin', reason: REASON }),
      }),
      expect.objectContaining({ agent_id: 'agent-b', state: 'claimed' }),
    ]);
  });

  it('never lets an old release end a claim that was created later', async () => {
    const { harness: created, taskId } = await claimedTask();
    const firstRelease = await created.post('issue', 'a', {
      operation: 'release',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: 1,
      request_id: 'release-then-reclaim',
    });
    expect(firstRelease.response.status).toBe(200);
    const reclaimed = await created.post('issue', 'a', {
      operation: 'claim',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: 2,
      request_id: 'reclaim-after-release',
    });
    expect(reclaimed.body.data!.work_item!.revision).toBe(3);

    const stale = await created.post('issue', 'a', {
      operation: 'release',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: 1,
      request_id: 'stale-release-new-request',
    });
    expect(stale.response.status).toBe(409);
    expect(stale.body.message).toBe('TB_REVISION_CONFLICT');
    expect(stale.body.data).toEqual({ current_revision: 3, expected_revision: 1 });

    const replay = await created.post('issue', 'a', {
      operation: 'release',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: 1,
      request_id: 'release-then-reclaim',
    });
    expect(replay.response.status).toBe(200);
    const current = await created.post('issue', 'a', {
      operation: 'get',
      agent_id: 'agent-a',
      task_id: taskId,
    });
    expect(current.body.data!.claim).toMatchObject({ agent_id: 'agent-a', state: 'claimed' });
    expect(current.body.data!.work_item!.revision).toBe(3);
    expect(current.body.data!.trace.claims.map((claim) => claim.state)).toEqual(['released', 'claimed']);
  });
});
