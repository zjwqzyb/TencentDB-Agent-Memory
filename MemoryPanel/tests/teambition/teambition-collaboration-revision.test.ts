import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  INSTANCE,
  ORG,
  PROJECT,
  TEAM,
  createTeambitionHarness,
  taskFixture,
  type HarnessOptions,
  type HarnessUser,
  type TeambitionHarness,
} from './harness.js';
import {
  attachmentDir,
  attachmentUrl,
  saveAttachment,
} from '../../src/panel/http/task-attachment-store.js';

const harnesses: TeambitionHarness[] = [];
const STATUS_SCOPE = {
  teamId: TEAM,
  organizationId: ORG,
  projectIds: [PROJECT],
  statusMap: { start: 'todo', doing: 'in_progress', done: 'done', cancelled: 'cancelled' },
};
const PNG = Buffer.from('89504e470d0a1a0a', 'hex').toString('base64');
const INTERNAL_TASK_ID = /^task-tb-[0-9a-f]{32}$/;

let requestCounter = 0;
function requestId(prefix: string): string {
  requestCounter += 1;
  return `${prefix}-${requestCounter}`;
}

async function connected(options: HarnessOptions = {}): Promise<TeambitionHarness> {
  const h = createTeambitionHarness({
    writeEnabled: true,
    dependencyWriteEnabled: true,
    scopes: [STATUS_SCOPE],
    ...options,
  });
  harnesses.push(h);
  for (const user of ['a', 'b'] as HarnessUser[]) {
    const response = await h.callback(await h.start(user));
    expect(response.headers.get('location')).toBe('/#/?teambition=connected');
  }
  return h;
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

async function prepare(
  h: TeambitionHarness,
  target: Record<string, unknown>,
  acceptance: Array<{ text: string; done: boolean }>,
  extra: Record<string, unknown> = {},
) {
  const result = await h.post('issue', 'a', {
    operation: 'prepare',
    agent_id: 'agent-a',
    ...target,
    issue: {
      kind: 'enhancement',
      triage: 'ready-for-agent',
      stage: 'todo',
      acceptance,
      ...extra,
    },
    request_id: requestId('prepare'),
  });
  expect(result.response.status).toBe(200);
  return result.body.data!;
}

async function get(h: TeambitionHarness, taskId: string) {
  const result = await h.post('issue', 'a', {
    operation: 'get',
    agent_id: 'agent-a',
    task_id: taskId,
  });
  expect(result.response.status).toBe(200);
  return result.body.data!;
}

function workItem(view: Record<string, unknown>) {
  return view.work_item as {
    revision: number;
    stage: string;
    labels: string[];
    acceptance: Array<{ text: string; done: boolean }>;
  };
}

function calls(h: TeambitionHarness, tool: string): number {
  return h.mcpCalls.filter((call) => call.tool === tool).length;
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 2000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the harness');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

afterEach(() => {
  for (const h of harnesses.splice(0)) h.dispose();
});

describe('Teambition revision precondition and grant re-checks', () => {
  it('requires the read revision for prepare, claim and release and starts at 0', async () => {
    const h = await connected();
    h.setTaskStatus('task-tb-a', { tfsId: 'start' });
    const target = { teambition: { project_id: PROJECT, external_id: 'task-tb-a' } };
    const acceptance = [{ text: 'A', done: false }] as Array<{ text: string; done: boolean }>;

    // A first prepare may omit the revision; the work item starts at 0.
    const first = await prepare(h, target, acceptance);
    expect(workItem(first).revision).toBe(0);
    const taskId = first.task_id as string;
    // The receipt of a request made by external id is still traced to the task.
    const trace = await h.post('trace', 'a', { task_id: taskId, agent_id: 'agent-a' });
    expect(trace.body.data!.trace!.operations).toContainEqual(
      expect.objectContaining({ operation: 'prepare', state: 'applied' }),
    );

    const missing = await h.post('issue', 'a', {
      operation: 'prepare',
      agent_id: 'agent-a',
      task_id: taskId,
      issue: { kind: 'enhancement', triage: 'ready-for-agent', stage: 'todo', acceptance },
      request_id: requestId('prepare-missing'),
    });
    expect(missing.response.status).toBe(400);
    expect(missing.body.message).toBe('TB_EXPECTED_REVISION_REQUIRED');

    const stalePrepare = await h.post('issue', 'a', {
      operation: 'prepare',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: 1,
      issue: { kind: 'bug', triage: 'ready-for-agent', stage: 'todo', acceptance },
      request_id: requestId('prepare-stale'),
    });
    expect(stalePrepare.response.status).toBe(409);
    expect(stalePrepare.body.message).toBe('TB_REVISION_CONFLICT');
    expect((stalePrepare.body.data as { current_revision: number }).current_revision).toBe(0);
    expect(workItem(await get(h, taskId)).revision).toBe(0);

    const repeated = await prepare(
      h,
      { task_id: taskId, expected_revision: 0 },
      [{ text: 'B', done: false }],
    );
    expect(workItem(repeated).revision).toBe(1);
    expect(workItem(repeated).acceptance).toEqual([
      { text: 'A', done: false },
      { text: 'B', done: false },
    ]);

    const staleClaim = await h.post('issue', 'a', {
      operation: 'claim',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: 0,
      request_id: requestId('claim-stale'),
    });
    expect(staleClaim.response.status).toBe(409);
    expect(staleClaim.body.message).toBe('TB_REVISION_CONFLICT');
    expect((await get(h, taskId)).claim).toBeNull();

    const claimMissing = await h.post('issue', 'a', {
      operation: 'claim',
      agent_id: 'agent-a',
      task_id: taskId,
      request_id: requestId('claim-missing'),
    });
    expect(claimMissing.response.status).toBe(400);
    expect(claimMissing.body.message).toBe('TB_EXPECTED_REVISION_REQUIRED');

    const claimed = await h.post('issue', 'a', {
      operation: 'claim',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: 1,
      request_id: requestId('claim'),
    });
    expect(claimed.response.status).toBe(200);
    expect(workItem(claimed.body.data!).revision).toBe(2);

    const staleRelease = await h.post('issue', 'a', {
      operation: 'release',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: 1,
      request_id: requestId('release-stale'),
    });
    expect(staleRelease.response.status).toBe(409);
    expect(staleRelease.body.message).toBe('TB_REVISION_CONFLICT');
    expect((await get(h, taskId)).claim).toMatchObject({ agent_id: 'agent-a', state: 'claimed' });

    const releaseMissing = await h.post('issue', 'a', {
      operation: 'release',
      agent_id: 'agent-a',
      task_id: taskId,
      request_id: requestId('release-missing'),
    });
    expect(releaseMissing.response.status).toBe(400);
    expect(releaseMissing.body.message).toBe('TB_EXPECTED_REVISION_REQUIRED');

    const released = await h.post('issue', 'a', {
      operation: 'release',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: 2,
      request_id: requestId('release'),
    });
    expect(released.response.status).toBe(200);
    expect(workItem(released.body.data!).revision).toBe(3);
    expect(workItem(released.body.data!).stage).toBe('todo');
  });

  it('rejects stale comment, dependency, complete and update revisions before any write', async () => {
    const h = await connected();
    const created = await createTask(h, 'Revision guards');
    const taskId = created.task_id as string;
    const updated = created.external!.updated as string;
    await prepare(h, { task_id: taskId }, [{ text: 'A', done: false }]);
    const claimed = await h.post('issue', 'a', {
      operation: 'claim',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: 0,
      request_id: requestId('claim'),
    });
    expect(claimed.response.status).toBe(200);

    const commentBefore = calls(h, 'teambition.task.comment');
    const staleComment = await h.post('issue', 'a', {
      operation: 'comment',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: 0,
      body: 'stale',
      request_id: requestId('comment-stale'),
    });
    expect(staleComment.response.status).toBe(409);
    expect(staleComment.body.message).toBe('TB_REVISION_CONFLICT');
    const commentMissing = await h.post('issue', 'a', {
      operation: 'comment',
      agent_id: 'agent-a',
      task_id: taskId,
      body: 'missing',
      request_id: requestId('comment-missing'),
    });
    expect(commentMissing.response.status).toBe(400);
    expect(commentMissing.body.message).toBe('TB_EXPECTED_REVISION_REQUIRED');
    expect(calls(h, 'teambition.task.comment')).toBe(commentBefore);

    const other = await createTask(h, 'Blocker');
    const dependencyBefore = calls(h, 'teambition.task.dependency-create');
    const dependency = {
      operation: 'dependency',
      agent_id: 'agent-a',
      task_id: taskId,
      teambition: { updated },
      issue: { blocked_by: [other.task_id as string] },
    };
    const staleDependency = await h.post('issue', 'a', {
      ...dependency,
      expected_revision: 0,
      request_id: requestId('dependency-stale'),
    });
    expect(staleDependency.response.status).toBe(409);
    expect(staleDependency.body.message).toBe('TB_REVISION_CONFLICT');
    const dependencyMissing = await h.post('issue', 'a', {
      ...dependency,
      request_id: requestId('dependency-missing'),
    });
    expect(dependencyMissing.response.status).toBe(400);
    expect(dependencyMissing.body.message).toBe('TB_EXPECTED_REVISION_REQUIRED');
    expect(calls(h, 'teambition.task.dependency-create')).toBe(dependencyBefore);

    const acceptance = [{ text: 'A', done: true }];
    const staleComplete = await h.post('issue', 'a', {
      operation: 'complete',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: 0,
      issue: { acceptance, evidence: 'evidence' },
      request_id: requestId('complete-stale'),
    });
    expect(staleComplete.response.status).toBe(409);
    expect(staleComplete.body.message).toBe('TB_REVISION_CONFLICT');
    const completeMissing = await h.post('issue', 'a', {
      operation: 'complete',
      agent_id: 'agent-a',
      task_id: taskId,
      issue: { acceptance, evidence: 'evidence' },
      request_id: requestId('complete-missing'),
    });
    expect(completeMissing.response.status).toBe(400);
    expect(completeMissing.body.message).toBe('TB_EXPECTED_REVISION_REQUIRED');
    expect(calls(h, 'teambition.task.comment')).toBe(commentBefore);
    expect((await get(h, taskId)).acceptance).toBeNull();

    const updateBefore = calls(h, 'teambition.task.update');
    const updateMissing = await h.post('issue', 'a', {
      operation: 'update',
      agent_id: 'agent-a',
      task_id: taskId,
      title: 'missing revision',
      teambition: { updated },
      request_id: requestId('update-missing'),
    });
    expect(updateMissing.response.status).toBe(400);
    expect(updateMissing.body.message).toBe('TB_EXPECTED_REVISION_REQUIRED');
    expect(calls(h, 'teambition.task.update')).toBe(updateBefore);
  });

  it('rejects expected_revision where no task version exists and list filters outside list', async () => {
    const h = await connected();
    const bodies = [
      {
        operation: 'get',
        agent_id: 'agent-a',
        teambition: { project_id: PROJECT, external_id: 'task-tb-a' },
      },
      { operation: 'list', agent_id: 'agent-a', teambition: { project_id: PROJECT } },
      {
        operation: 'create',
        agent_id: 'agent-a',
        teambition: { project_id: PROJECT },
        title: 'x',
        request_id: requestId('create'),
      },
    ];
    for (const body of bodies) {
      const result = await h.post('issue', 'a', { ...body, expected_revision: 0 });
      expect(result.response.status).toBe(400);
      expect(result.body.message).toBe('TB_EXPECTED_REVISION_UNSUPPORTED');
    }
    const filtered = await h.post('issue', 'a', {
      operation: 'get',
      agent_id: 'agent-a',
      teambition: { project_id: PROJECT, external_id: 'task-tb-a' },
      ready: true,
    });
    expect(filtered.response.status).toBe(400);
    expect(filtered.body.message).toBe('TB_LIST_FILTER_UNSUPPORTED');
  });

  it('reconciles a repeated request_id before looking at the now advanced revision', async () => {
    const h = await connected();
    const created = await createTask(h, 'Reconcile before revision');
    const taskId = created.task_id as string;
    const externalId = created.external!.external_id as string;
    const task = [...h.tasks.values()].flat().find((item) => item.id === externalId)!;
    // Keep this case local: Teambition already has the authorized user and
    // the claim time, so neither assignment write can reconcile the lost view.
    task.executorId = 'tb-a';
    task.startDate = new Date(1_700_000_000_000).toISOString();
    await prepare(h, { task_id: taskId }, [{ text: 'A', done: false }]);
    const body = {
      operation: 'claim',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: 0,
      request_id: 'claim-lost-view',
    };
    // The claim is stored, then the project scan that builds the view fails.
    h.failNext.set('teambition.project.task-query', 'timeout');
    const first = await h.post('issue', 'a', body);
    expect(first.response.status).toBe(409);
    expect(first.body.message).toBe('TB_WRITE_INDETERMINATE');
    const afterFailure = await get(h, taskId);
    expect(afterFailure.claim).toMatchObject({ agent_id: 'agent-a', state: 'claimed' });
    expect(workItem(afterFailure).revision).toBe(1);

    const retry = await h.post('issue', 'a', body);
    expect(retry.response.status).toBe(200);
    expect(retry.body.data!.claim).toMatchObject({ agent_id: 'agent-a', state: 'claimed' });
    expect(workItem(retry.body.data!).revision).toBe(1);
    const trace = await h.post('trace', 'a', { task_id: taskId, agent_id: 'agent-a' });
    expect(trace.body.data!.trace!.claims).toHaveLength(1);
    expect(trace.body.data!.trace!.operations).toContainEqual(
      expect.objectContaining({ operation: 'claim', state: 'applied' }),
    );
  });

  it('does not persist a binding or work item when the grant is removed during the prepare read', async () => {
    const h = await connected();
    h.beforeTool.set('teambition.task.query', async () => {
      expect((await h.post('disconnect', 'a', {})).body.data).toMatchObject({ connected: false });
    });
    const refused = await h.post('issue', 'a', {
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
    expect(refused.response.status).toBe(403);
    expect(refused.body.message).toBe('TB_NOT_CONNECTED');
    expect(existsSync(h.bindingPath)).toBe(false);
    const trace = await h.post('trace', 'a', {
      task_id: 'task-tb-0123456789abcdef0123456789abcdef',
      agent_id: 'agent-a',
    });
    expect(trace.response.status).toBe(404);
  });

  it('refuses an update whose read-back happened after a disconnect or an account change', async () => {
    const h = await connected();
    const created = await createTask(h, 'Grant changed');
    const taskId = created.task_id as string;
    const updated = created.external!.updated as string;
    await prepare(h, { task_id: taskId }, [{ text: 'A', done: false }]);
    const updateBody = {
      operation: 'update',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: 0,
      title: 'Grant changed title',
      teambition: { updated },
    };
    const before = calls(h, 'teambition.task.update');

    h.beforeTool.set('teambition.task.query', async () => {
      await h.post('disconnect', 'a', {});
    });
    const disconnected = await h.post('issue', 'a', {
      ...updateBody,
      request_id: 'update-grant',
    });
    expect(disconnected.response.status).toBe(403);
    expect(disconnected.body.message).toBe('TB_NOT_CONNECTED');
    expect(calls(h, 'teambition.task.update')).toBe(before);

    await h.callback(await h.start('a'));
    h.beforeTool.set('teambition.task.query', async () => {
      await h.post('disconnect', 'a', {});
      h.oauthAccount('a', 'tb-c');
      await h.callback(await h.start('a'));
      // The harness reuses the token string for the same OAuth code, so the new
      // account must still see the task for the in-flight read to complete.
      h.tasks.set('tb-c', [...h.tasks.get('tb-a')!]);
    });
    const replaced = await h.post('issue', 'a', {
      ...updateBody,
      request_id: 'update-replaced',
    });
    expect(replaced.response.status).toBe(409);
    expect(replaced.body.message).toBe('TB_GRANT_CHANGED');
    expect(calls(h, 'teambition.task.update')).toBe(before);

    // The new account cannot inherit the old association for writes.
    const inherited = await h.post('issue', 'a', {
      operation: 'comment',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: 0,
      body: 'from the other account',
      request_id: 'comment-inherited',
    });
    expect(inherited.response.status).toBe(403);
    expect(inherited.body.message).toBe('TB_BINDING_IDENTITY_CHANGED');
    expect(calls(h, 'teambition.task.comment')).toBe(0);
    const view = await get(h, taskId);
    expect(view.trace!.bound_at).toEqual([]);
  });

  it('re-checks the grant after waiting for the task lock', async () => {
    const h = await connected();
    const created = await createTask(h, 'Lock wait');
    const taskId = created.task_id as string;
    const externalId = created.external!.external_id as string;
    const updated = created.external!.updated as string;
    await prepare(h, { task_id: taskId }, [{ text: 'A', done: false }]);
    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    h.beforeTool.set('teambition.task.update', () => gate);
    const first = h.post('issue', 'a', {
      operation: 'update',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: 0,
      title: 'Holding the lock',
      teambition: { updated },
      request_id: 'update-hold',
    });
    await waitFor(() => calls(h, 'teambition.task.update') === 1);
    const readsBeforeQueue = calls(h, 'teambition.task.query');
    // The holder addressed the task by internal id; the queued request uses
    // the Teambition id. Both must serialise on the same task lock.
    const queued = h.post('issue', 'a', {
      operation: 'comment',
      agent_id: 'agent-a',
      teambition: { project_id: PROJECT, external_id: externalId },
      expected_revision: 0,
      body: 'queued behind the lock',
      request_id: 'comment-queued',
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    // Nothing of the queued request ran while the lock was held: its first
    // step would have been a task read.
    expect(calls(h, 'teambition.task.query')).toBe(readsBeforeQueue);
    expect(calls(h, 'teambition.task.comment')).toBe(0);
    await h.post('disconnect', 'a', {});
    openGate();
    const [released, comment] = await Promise.all([first, queued]);
    // The first write went out before the grant disappeared, so its outcome is
    // unknown and must be reconciled rather than reported as applied.
    expect(released.response.status).toBe(409);
    expect(released.body.message).toBe('TB_WRITE_INDETERMINATE');
    expect((released.body.data as { cause?: string }).cause).toBe('TB_NOT_CONNECTED');
    expect(comment.response.status).toBe(403);
    expect(comment.body.message).toBe('TB_NOT_CONNECTED');
    expect(calls(h, 'teambition.task.comment')).toBe(0);
  });

  it('keeps the receipt indeterminate when the grant disappears after an upstream write', async () => {
    const h = await connected();
    const created = await createTask(h, 'Indeterminate after write');
    const taskId = created.task_id as string;
    const externalId = created.external!.external_id as string;
    const updated = created.external!.updated as string;
    await prepare(h, { task_id: taskId }, [{ text: 'A', done: false }]);
    // The first task.query is the pre-write read; the second is the read-back.
    let reads = 0;
    const hook = async () => {
      reads += 1;
      if (reads === 2) await h.post('disconnect', 'a', {});
      else h.beforeTool.set('teambition.task.query', hook);
    };
    h.beforeTool.set('teambition.task.query', hook);
    const requestIdValue = 'update-then-disconnect';
    const result = await h.post('issue', 'a', {
      operation: 'update',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: 0,
      title: 'Applied before the disconnect',
      teambition: { updated },
      request_id: requestIdValue,
    });
    expect(result.response.status).toBe(409);
    expect(result.body.message).toBe('TB_WRITE_INDETERMINATE');
    expect((result.body.data as { cause?: string }).cause).toBe('TB_NOT_CONNECTED');
    expect(h.tasks.get('tb-a')!.find((task) => task.id === externalId)!.content).toBe(
      'Applied before the disconnect',
    );
    const stored = JSON.parse(readFileSync(h.config.collaborationStorePath, 'utf8')) as {
      operations: Array<{ requestId: string; state: string }>;
    };
    expect(stored.operations.find((item) => item.requestId === requestIdValue)).toMatchObject({
      state: 'indeterminate',
    });
  });
});

describe('Teambition work item guards, status mapping and list filters', () => {
  it('does not let prepare assign, close, or change a task claimed by another Agent', async () => {
    const h = await connected({
      sharedTasks: [taskFixture({ id: 'task-guard', content: 'Guarded', tfsId: 'start' })],
    });
    const target = { teambition: { project_id: PROJECT, external_id: 'task-guard' } };
    const acceptance = [{ text: 'A', done: false }];
    const assign = await h.post('issue', 'a', {
      operation: 'prepare',
      agent_id: 'agent-a',
      ...target,
      issue: {
        kind: 'enhancement',
        triage: 'ready-for-agent',
        stage: 'todo',
        assignee_agent_id: 'agent-a',
        acceptance,
      },
      request_id: requestId('prepare-assign'),
    });
    expect(assign.response.status).toBe(400);
    expect(assign.body.message).toBe('TB_CLAIM_REQUIRES_OPERATION');
    for (const stage of ['done', 'cancelled']) {
      const closed = await h.post('issue', 'a', {
        operation: 'prepare',
        agent_id: 'agent-a',
        ...target,
        issue: { kind: 'enhancement', triage: 'ready-for-agent', stage, acceptance },
        request_id: requestId('prepare-closed'),
      });
      expect(closed.response.status).toBe(400);
      expect(closed.body.message).toBe('TB_STAGE_REQUIRES_OPERATION');
    }

    const prepared = await prepare(h, target, acceptance, { labels: ['original'] });
    const taskId = prepared.task_id as string;
    const claimed = await h.post('issue', 'a', {
      operation: 'claim',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: 0,
      request_id: requestId('claim'),
    });
    expect(claimed.response.status).toBe(200);

    // User b can see the shared task but may not prepare it while agent-a holds it.
    const foreign = await h.post('issue', 'b', {
      operation: 'prepare',
      agent_id: 'agent-b',
      teambition: { project_id: PROJECT, external_id: 'task-guard' },
      expected_revision: 1,
      issue: {
        kind: 'bug',
        triage: 'needs-info',
        stage: 'backlog',
        acceptance: [{ text: 'B', done: false }],
      },
      request_id: requestId('prepare-foreign'),
    });
    expect(foreign.response.status).toBe(409);
    expect(foreign.body.message).toBe('TB_ALREADY_CLAIMED');
    expect((foreign.body.data as { agent_id: string }).agent_id).toBe('agent-a');
    const unchanged = await get(h, taskId);
    expect(workItem(unchanged)).toMatchObject({
      revision: 1,
      stage: 'todo',
      labels: ['original'],
      acceptance: [{ text: 'A', done: false }],
    });

    // Known blockers are append-only through prepare.
    const blocker = await createTask(h, 'Known blocker');
    await prepare(
      h,
      { task_id: taskId, expected_revision: 1 },
      [],
      { blocked_by: [blocker.task_id as string] },
    );
    const removed = await prepare(h, { task_id: taskId, expected_revision: 2 }, [], {
      blocked_by: [],
    });
    expect((removed.work_item as { blocked_by: string[] }).blocked_by).toEqual([
      blocker.task_id,
    ]);
    expect((removed.work_item as { revision: number }).revision).toBe(3);
  });

  it('refuses completion after a manual cancel that is mapped without isDone', async () => {
    const h = await connected({ scopes: [STATUS_SCOPE] });
    const created = await createTask(h, 'Manual cancel');
    const taskId = created.task_id as string;
    await prepare(h, { task_id: taskId }, [{ text: 'A', done: false }]);
    const claimed = await h.post('issue', 'a', {
      operation: 'claim',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: 0,
      request_id: requestId('claim'),
    });
    expect(claimed.response.status).toBe(200);
    h.setTaskStatus(created.external!.external_id as string, {
      tfsId: 'cancelled',
      isDone: false,
    });
    const before = calls(h, 'teambition.task.comment');
    const refused = await h.post('issue', 'a', {
      operation: 'complete',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: 1,
      issue: { acceptance: [{ text: 'A', done: true }], evidence: 'evidence' },
      request_id: requestId('complete'),
    });
    expect(refused.response.status).toBe(409);
    expect(refused.body.message).toBe('TB_TASK_CLOSED');
    expect(refused.body.data).toMatchObject({ remote_done: false, remote_stage: 'cancelled' });
    expect(calls(h, 'teambition.task.comment')).toBe(before);
    expect((await get(h, taskId)).acceptance).toBeNull();
  });

  it('refuses completion when a Teambition dependency appears after the claim', async () => {
    const h = await connected({ scopes: [STATUS_SCOPE] });
    const created = await createTask(h, 'Remote dependency changed');
    const taskId = created.task_id as string;
    const externalId = created.external!.external_id as string;
    await prepare(h, { task_id: taskId }, [{ text: 'A', done: false }]);
    const claimed = await h.post('issue', 'a', {
      operation: 'claim',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: 0,
      request_id: requestId('claim'),
    });
    expect(claimed.response.status).toBe(200);
    h.upsertTask(taskFixture({ id: 'late-blocker', content: 'Late blocker', tfsId: 'start' }));
    h.dependencies.set(externalId, new Set(['late-blocker']));
    const refused = await h.post('issue', 'a', {
      operation: 'complete',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: 1,
      issue: { acceptance: [{ text: 'A', done: true }], evidence: 'evidence' },
      request_id: requestId('complete'),
    });
    expect(refused.response.status).toBe(409);
    expect(refused.body.message).toBe('TB_BLOCKERS_UNRESOLVED');
    const view = await get(h, taskId);
    expect((view.issue as { blocked_by: string[] }).blocked_by).toContain('late-blocker');
    expect(view.readiness).toMatchObject({ ready: false });
    expect(view.acceptance).toBeNull();
  });

  it('names parents by internal id and filters list by readiness, state, text and parent', async () => {
    const h = await connected({
      scopes: [STATUS_SCOPE],
      sharedTasks: [
        taskFixture({
          id: 'list-parent',
          content: 'Filter parent',
          tfsId: 'start',
          executorId: 'tb-person-1',
        }),
        taskFixture({
          id: 'list-child',
          content: 'Filter child open',
          tfsId: 'start',
          parentTaskId: 'list-parent',
          ancestorIds: ['list-parent'],
        }),
        taskFixture({
          id: 'list-done',
          content: 'Filter child done',
          tfsId: 'done',
          isDone: true,
          parentTaskId: 'list-parent',
          ancestorIds: ['list-parent'],
        }),
      ],
    });
    const externalIdOf = (item: unknown) =>
      (item as { external: { external_id: string } }).external.external_id;
    const titleOf = (item: unknown) => (item as { title: string }).title;
    const all = await h.post('issue', 'a', {
      operation: 'list',
      agent_id: 'agent-a',
      teambition: { project_id: PROJECT },
      all: true,
    });
    expect(all.response.status).toBe(200);
    const items = all.body.data!.items as Array<Record<string, unknown>>;
    expect(items).toHaveLength(4);
    const item = (externalId: string) =>
      items.find((entry) => externalIdOf(entry) === externalId)!;
    const parentTaskId = item('list-parent').task_id as string;
    expect(parentTaskId).toMatch(INTERNAL_TASK_ID);
    expect(item('list-parent').external).toMatchObject({ executor_id: 'tb-person-1' });
    expect(item('list-child').issue).toMatchObject({ stage: 'todo' });
    expect(item('list-done').issue).toMatchObject({ stage: 'done' });

    const byParent = await h.post('issue', 'a', {
      operation: 'list',
      agent_id: 'agent-a',
      teambition: { project_id: PROJECT },
      parent_id: parentTaskId,
      state: 'open',
    });
    expect(byParent.body.data!.items!.map(externalIdOf)).toEqual(['list-child']);
    expect((byParent.body.data!.items![0] as { issue: { parent_id: string } }).issue.parent_id).toBe(
      parentTaskId,
    );

    const byText = await h.post('issue', 'a', {
      operation: 'list',
      agent_id: 'agent-a',
      teambition: { project_id: PROJECT },
      query: 'FILTER PARENT',
      stage: 'todo',
    });
    expect(byText.body.data!.items!.map(titleOf)).toEqual(['Filter parent']);

    const readyBefore = await h.post('issue', 'a', {
      operation: 'list',
      agent_id: 'agent-a',
      teambition: { project_id: PROJECT },
      ready: true,
    });
    expect(readyBefore.body.data!.items).toEqual([]);

    await prepare(
      h,
      { teambition: { project_id: PROJECT, external_id: 'list-child' } },
      [{ text: 'A', done: false }],
    );
    const ready = await h.post('issue', 'a', {
      operation: 'list',
      agent_id: 'agent-a',
      teambition: { project_id: PROJECT },
      ready: true,
      triage: 'ready-for-agent',
    });
    const readyItems = ready.body.data!.items as Array<Record<string, unknown>>;
    expect(readyItems).toHaveLength(1);
    expect(readyItems[0]).toMatchObject({ ready: true, readiness: { basis: 'status_map' } });
    expect(externalIdOf(readyItems[0])).toBe('list-child');

    // A live open dependency removes the task from the ready list.
    h.upsertTask(taskFixture({ id: 'late-blocker-2', content: 'Late blocker 2', tfsId: 'start' }));
    h.dependencies.set('list-child', new Set(['late-blocker-2']));
    const notReady = await h.post('issue', 'a', {
      operation: 'list',
      agent_id: 'agent-a',
      teambition: { project_id: PROJECT },
      ready: true,
    });
    expect(notReady.body.data!.items).toEqual([]);
  });

  it('serves existing local task attachments only to members who bound the task', async () => {
    const h = await connected({ scopes: [STATUS_SCOPE] });
    const created = await createTask(h, 'Historical attachment access');
    const taskId = created.task_id as string;
    const info = await saveAttachment(
      attachmentDir(join(h.directory, 'attachments'), INSTANCE, TEAM, taskId),
      'a.png',
      Buffer.from(PNG, 'base64'),
    );
    const url = attachmentUrl(taskId, info.id);
    const owner = await h.app.request(url, {
      headers: { 'X-Tdai-Service-Id': INSTANCE, 'X-Tdai-User-Key': 'key-a' },
    });
    expect(owner.status).toBe(200);
    const member = await h.app.request(url, {
      headers: { 'X-Tdai-Service-Id': INSTANCE, 'X-Tdai-User-Key': 'key-b' },
    });
    expect(member.status).toBe(403);
    expect((await member.json()).message).toBe('TB_ATTACHMENT_ACCESS_DENIED');
  });
});
