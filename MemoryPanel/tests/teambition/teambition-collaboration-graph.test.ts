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
const PNG = Buffer.from('89504e470d0a1a0a', 'hex').toString('base64');
/** Official file id the harness assigns to the first upload. */
const FILE_A = 'a00000000000000000000001';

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

function callsTo(h: TeambitionHarness, tool: string) {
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

async function prepare(
  h: TeambitionHarness,
  taskId: string,
  acceptance: Array<{ text: string; done: boolean }>,
  extra: Record<string, unknown> = {},
) {
  const result = await h.post('issue', 'a', {
    operation: 'prepare',
    agent_id: 'agent-a',
    task_id: taskId,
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

async function claim(h: TeambitionHarness, taskId: string) {
  return h.post('issue', 'a', {
    operation: 'claim',
    agent_id: 'agent-a',
    task_id: taskId,
    expected_revision: 0,
    request_id: requestId('claim'),
  });
}

async function complete(
  h: TeambitionHarness,
  taskId: string,
  acceptance: Array<{ text: string; done: boolean }>,
  evidence = 'evidence',
) {
  return h.post('issue', 'a', {
    operation: 'complete',
    agent_id: 'agent-a',
    task_id: taskId,
    expected_revision: 1,
    issue: { acceptance, evidence },
    request_id: requestId('complete'),
  });
}

afterEach(() => {
  for (const h of harnesses.splice(0)) h.dispose();
});

describe('Teambition graph completeness and reconciliation', () => {
  it('detects a child added in Teambition that Memhub never bound', async () => {
    const h = await connected({ writeEnabled: true, scopes: [STATUS_SCOPE] });
    const created = await createTask(h, 'Remote child parent');
    const taskId = created.task_id as string;
    const externalId = created.external!.external_id as string;
    await prepare(h, taskId, [{ text: 'A', done: false }]);
    expect((await claim(h, taskId)).response.status).toBe(200);

    h.upsertTask(
      taskFixture({
        id: 'remote-child',
        projectId: PROJECT,
        content: 'Remote child',
        parentTaskId: externalId,
        ancestorIds: [externalId],
        tfsId: 'start',
      }),
    );

    const refused = await complete(h, taskId, [{ text: 'A', done: true }]);
    expect(refused.response.status).toBe(409);
    expect(refused.body.message).toBe('TB_CHILDREN_OPEN');
    expect((refused.body.data as { task_ids?: string[] }).task_ids).toContain(
      'remote-child',
    );

    h.setTaskStatus('remote-child', { isDone: true, tfsId: 'done' });
    const accepted = await complete(h, taskId, [{ text: 'A', done: true }]);
    expect(accepted.response.status).toBe(200);
    expect(accepted.body.data!.acceptance!.writeback.state).toBe('applied');
  });

  it('detects a predecessor added in Teambition that is not in the local work item', async () => {
    const h = await connected({ writeEnabled: true, scopes: [STATUS_SCOPE] });
    const created = await createTask(h, 'Remote dependency');
    const taskId = created.task_id as string;
    const externalId = created.external!.external_id as string;
    await prepare(h, taskId, [{ text: 'A', done: false }]);
    expect((await claim(h, taskId)).response.status).toBe(200);

    h.upsertTask(
      taskFixture({
        id: 'remote-blocker',
        projectId: PROJECT,
        content: 'Remote blocker',
        tfsId: 'start',
      }),
    );
    h.dependencies.set(externalId, new Set(['remote-blocker']));

    const refused = await complete(h, taskId, [{ text: 'A', done: true }]);
    expect(refused.response.status).toBe(409);
    expect(refused.body.message).toBe('TB_BLOCKERS_UNRESOLVED');
    expect(
      (refused.body.data as { blockers?: Array<{ external_id?: string }> }).blockers,
    ).toContainEqual(expect.objectContaining({ external_id: 'remote-blocker' }));

    h.setTaskStatus('remote-blocker', { isDone: true, tfsId: 'done' });
    const accepted = await complete(h, taskId, [{ text: 'A', done: true }]);
    expect(accepted.response.status).toBe(200);

    const second = await createTask(h, 'Remote dependency before claim');
    const secondId = second.task_id as string;
    const secondExternal = second.external!.external_id as string;
    await prepare(h, secondId, [{ text: 'B', done: false }]);
    h.upsertTask(
      taskFixture({
        id: 'remote-blocker-2',
        projectId: PROJECT,
        content: 'Remote blocker 2',
        tfsId: 'start',
      }),
    );
    h.dependencies.set(secondExternal, new Set(['remote-blocker-2']));
    const claimRefused = await claim(h, secondId);
    expect(claimRefused.response.status).toBe(409);
    expect(claimRefused.body.message).toBe('TB_NOT_READY');
    expect(
      (claimRefused.body.data as { reasons?: string[] }).reasons,
    ).toContain('blocker_open');
  });

  it('refuses completion when project paging cannot prove the graph is complete', async () => {
    const h = await connected({ writeEnabled: true, scopes: [STATUS_SCOPE] });
    const first = await createTask(h, 'Repeated page token');
    const firstId = first.task_id as string;
    await prepare(h, firstId, [{ text: 'A', done: false }]);
    expect((await claim(h, firstId)).response.status).toBe(200);
    h.taskQueryMode = 'repeat-token';
    const repeated = await complete(h, firstId, [{ text: 'A', done: true }]);
    expect(repeated.response.status).toBe(409);
    expect(repeated.body.message).toBe('TB_GRAPH_INCOMPLETE');
    expect((repeated.body.data as { reason?: string }).reason).toBe('pagination_loop');

    h.taskQueryMode = 'empty-with-token';
    const empty = await complete(h, firstId, [{ text: 'A', done: true }]);
    expect(empty.response.status).toBe(409);
    expect(empty.body.message).toBe('TB_GRAPH_INCOMPLETE');
    expect((empty.body.data as { reason?: string }).reason).toBe('empty_page');

    h.taskQueryMode = 'normal';
    const accepted = await complete(h, firstId, [{ text: 'A', done: true }]);
    expect(accepted.response.status).toBe(200);
  });

  it('refuses claim and completion when dependency rows or pagination are unreliable', async () => {
    const h = await connected({ writeEnabled: true, scopes: [STATUS_SCOPE] });
    const created = await createTask(h, 'Unreliable dependencies');
    const taskId = created.task_id as string;
    await prepare(h, taskId, [{ text: 'A', done: false }]);

    h.dependencyQueryMode = 'malformed';
    const malformed = await claim(h, taskId);
    expect(malformed.response.status).toBe(409);
    expect(malformed.body.message).toBe('TB_NOT_READY');
    expect(
      (malformed.body.data as { reasons: string[] }).reasons,
    ).toContain('dependency_check_unavailable');

    h.dependencyQueryMode = 'repeat-token';
    const repeated = await claim(h, taskId);
    expect(repeated.response.status).toBe(409);
    expect(repeated.body.message).toBe('TB_NOT_READY');

    h.dependencyQueryMode = 'normal';
    expect((await claim(h, taskId)).response.status).toBe(200);
    h.dependencyQueryMode = 'empty-with-token';
    const completion = await complete(h, taskId, [{ text: 'A', done: true }]);
    expect(completion.response.status).toBe(409);
    expect(completion.body.message).toBe('TB_GRAPH_INCOMPLETE');
  });

  it('reads live dependencies only for claimable candidates in a ready list', async () => {
    const h = await connected({ writeEnabled: true, scopes: [STATUS_SCOPE] });
    const reads = (tool: string) => h.mcpCalls.filter((call) => call.tool === tool).length;
    // Tasks Teambition knows but Memhub never prepared cannot be ready.
    for (const id of ['unbound-1', 'unbound-2', 'unbound-3']) {
      h.upsertTask(taskFixture({ id, content: id, tfsId: 'start' }));
    }
    h.upsertTask(taskFixture({ id: 'candidate', content: 'Candidate', tfsId: 'start' }));
    const prepared = await h.post('issue', 'a', {
      operation: 'prepare',
      agent_id: 'agent-a',
      teambition: { project_id: PROJECT, external_id: 'candidate' },
      issue: { kind: 'enhancement', triage: 'ready-for-agent', stage: 'todo', acceptance: [{ text: 'A', done: false }] },
      request_id: requestId('prepare'),
    });
    expect(prepared.response.status).toBe(200);

    const dependencyReads = reads('teambition.task.dependency-query');
    const taskReads = reads('teambition.task.query');
    const listReady = () =>
      h.post('issue', 'a', {
        operation: 'list',
        agent_id: 'agent-a',
        teambition: { project_id: PROJECT },
        ready: true,
        all: true,
        page_size: 2,
      });
    const ready = await listReady();
    expect(ready.response.status).toBe(200);
    const items = ready.body.data!.items as Array<Record<string, unknown>>;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ ready: true, readiness: { basis: 'status_map' } });
    // The pages are still followed to the end, but only the candidate pays
    // for the live dependency read.
    expect(reads('teambition.project.task-query')).toBeGreaterThanOrEqual(3);
    expect(reads('teambition.task.dependency-query')).toBe(dependencyReads + 1);
    expect(reads('teambition.task.query')).toBe(taskReads);

    // An open predecessor added in Teambition still removes the candidate,
    // which proves the full dependency check is kept for claimable tasks.
    h.upsertTask(
      taskFixture({ id: 'open-predecessor', content: 'Open predecessor', tfsId: 'start' }),
    );
    h.dependencies.set('candidate', new Set(['open-predecessor']));
    const blocked = await listReady();
    expect(blocked.response.status).toBe(200);
    expect(blocked.body.data!.items).toEqual([]);
    expect(reads('teambition.task.dependency-query')).toBe(dependencyReads + 2);
    expect(reads('teambition.task.query')).toBe(taskReads + 1);
  });

  it('reconciles a create whose response was lost without creating a duplicate', async () => {
    const h = await connected({ writeEnabled: true, scopes: [STATUS_SCOPE] });
    h.failNext.set('teambition.task.create', 'lost');
    const body = {
      operation: 'create',
      agent_id: 'agent-a',
      teambition: { project_id: PROJECT },
      title: 'Lost create',
      issue: { stage: 'todo' },
      request_id: 'lost-create',
    };
    const first = await h.post('issue', 'a', body);
    expect(first.response.status).toBe(409);
    expect(first.body.message).toBe('TB_WRITE_INDETERMINATE');

    // The task exists but its status was never sent. The marker alone must
    // not turn that into success: the retry stays indeterminate and names
    // the part that is missing.
    const retry = await h.post('issue', 'a', body);
    expect(retry.response.status).toBe(409);
    expect(retry.body.message).toBe('TB_WRITE_INDETERMINATE');
    expect(retry.body.data).toMatchObject({ reconciliation: 'partial', pending: ['status'] });
    expect(
      h.mcpCalls.filter((call) => call.tool === 'teambition.task.create'),
    ).toHaveLength(1);
    expect(
      h.mcpCalls.filter((call) => call.tool === 'teambition.task.update-status'),
    ).toHaveLength(0);

    // The caller completes the missing status explicitly; the original
    // request then reconciles as applied without another create.
    const externalId = retry.body.data!.external_id as string;
    const task = [...h.tasks.values()].flat().find((item) => item.id === externalId)!;
    const fixed = await h.post('issue', 'a', {
      operation: 'update',
      agent_id: 'agent-a',
      teambition: { project_id: PROJECT, external_id: externalId, updated: task.updated },
      expected_revision: 0,
      issue: { stage: 'todo' },
      request_id: requestId('update'),
    });
    expect(fixed.response.status).toBe(200);
    expect(fixed.body.data!.external!.tfs_id).toBe('start');

    const confirmed = await h.post('issue', 'a', body);
    expect(confirmed.response.status).toBe(200);
    expect(confirmed.body.data!.title).toBe('Lost create');
    expect(confirmed.body.data!.external!.tfs_id).toBe('start');
    expect(
      h.mcpCalls.filter((call) => call.tool === 'teambition.task.create'),
    ).toHaveLength(1);

    const reused = await h.post('issue', 'a', {
      ...body,
      title: 'Different intent',
    });
    expect(reused.response.status).toBe(409);
    expect(reused.body.message).toBe('TB_REQUEST_ID_REUSED');
  });

  it('reconciles an update whose response was lost and does not write twice', async () => {
    const h = await connected({ writeEnabled: true, scopes: [STATUS_SCOPE] });
    const created = await createTask(h, 'Lost update');
    const taskId = created.task_id as string;
    await prepare(h, taskId, [{ text: 'A', done: false }]);
    const claimed = await claim(h, taskId);
    expect(claimed.response.status).toBe(200);
    const updated = claimed.body.data!.external!.updated as string;

    h.failNext.set('teambition.task.update', 'lost');
    const body = {
      operation: 'update',
      agent_id: 'agent-a',
      task_id: taskId,
      title: 'Lost update applied',
      expected_revision: 1,
      teambition: { updated },
      request_id: 'lost-update',
    };
    const first = await h.post('issue', 'a', body);
    // The lost response is reconciled from the live task before returning.
    // Success is based on the read-back, and the retry cannot write again.
    expect(first.response.status).toBe(200);
    expect(first.body.data!.title).toBe('Lost update applied');

    const retry = await h.post('issue', 'a', body);
    expect(retry.response.status).toBe(200);
    expect(retry.body.data!.title).toBe('Lost update applied');
    const executorAssignments = h.mcpCalls.filter(
      (call) => call.tool === 'teambition.task.update' && call.args.executorId !== undefined,
    );
    const startDateAssignments = h.mcpCalls.filter(
      (call) => call.tool === 'teambition.task.update' && call.args.startDate !== undefined,
    );
    expect(
      h.mcpCalls.filter(
        (call) =>
          call.tool === 'teambition.task.update' &&
          call.args.executorId === undefined &&
          call.args.startDate === undefined,
      ),
    ).toHaveLength(1);
    expect(executorAssignments).toHaveLength(1);
    expect(startDateAssignments).toHaveLength(1);
  });

  it('reconciles a lost comment response and refuses when comment read-back is unavailable', async () => {
    const h = await connected({ writeEnabled: true, scopes: [STATUS_SCOPE] });
    const created = await createTask(h, 'Lost comment');
    const taskId = created.task_id as string;
    await prepare(h, taskId, [{ text: 'A', done: false }]);
    const claimed = await claim(h, taskId);
    expect(claimed.response.status).toBe(200);
    const updated = claimed.body.data!.external!.updated as string;

    h.failNext.set('teambition.task.comment', 'lost');
    const lost = await h.post('issue', 'a', {
      operation: 'comment',
      agent_id: 'agent-a',
      task_id: taskId,
      body: 'lost comment',
      expected_revision: 1,
      teambition: { updated },
      request_id: 'lost-comment',
    });
    expect(lost.response.status).toBe(200);
    expect(
      h.mcpCalls.filter((call) => call.tool === 'teambition.task.comment'),
    ).toHaveLength(1);

    h.capabilities.commentQuery = false;
    h.failNext.set('teambition.task.comment', 'timeout');
    const timedOut = await h.post('issue', 'a', {
      operation: 'comment',
      agent_id: 'agent-a',
      task_id: taskId,
      body: 'timeout comment',
      expected_revision: 1,
      teambition: { updated },
      request_id: 'timeout-comment',
    });
    expect(timedOut.response.status).toBe(409);
    expect(timedOut.body.message).toBe('TB_RECONCILIATION_UNSUPPORTED');

    const retry = await h.post('issue', 'a', {
      operation: 'comment',
      agent_id: 'agent-a',
      task_id: taskId,
      body: 'timeout comment',
      expected_revision: 1,
      teambition: { updated },
      request_id: 'timeout-comment',
    });
    expect(retry.response.status).toBe(409);
    expect(retry.body.message).toBe('TB_RECONCILIATION_UNSUPPORTED');
    expect(
      h.mcpCalls.filter((call) => call.tool === 'teambition.task.comment'),
    ).toHaveLength(2);
    expect(h.comments.get(created.external!.external_id as string) ?? []).toHaveLength(1);
  });

  it('re-checks permissions on a repeated request instead of returning a cached result', async () => {
    const h = await connected({ writeEnabled: true, scopes: [STATUS_SCOPE] });
    const body = {
      operation: 'create',
      agent_id: 'agent-a',
      teambition: { project_id: PROJECT },
      title: 'Permission retry',
      issue: { stage: 'todo' },
      request_id: 'permission-retry',
    };
    const first = await h.post('issue', 'a', body);
    expect(first.response.status).toBe(200);

    h.members.delete('usr-a');
    const retry = await h.post('issue', 'a', body);
    expect(retry.response.status).toBe(403);
    expect(retry.body.message).toBe('NOT_TEAM_MEMBER');
    h.members.add('usr-a');
  });

  it('keeps image creates local with uploads off and uploads them through one comment with uploads on', async () => {
    for (const attachmentWriteEnabled of [false, true]) {
      const h = await connected({
        writeEnabled: true,
        attachmentWriteEnabled,
        scopes: [STATUS_SCOPE],
      });
      const created = await h.post('issue', 'a', {
        operation: 'create',
        agent_id: 'agent-a',
        teambition: { project_id: PROJECT },
        title: 'Unsupported image',
        images: [{ name: 'a.png', data_base64: PNG }],
        description_parts: [{ image: 1, alt: 'A' }],
        issue: { stage: 'todo' },
        request_id: requestId('create-image'),
      });
      expect(created.response.status).toBe(200);
      const view = created.body.data!;
      const externalId = view.external!.external_id as string;
      // The Teambition note keeps its placeholder: images are never claimed
      // to be embedded in the description.
      expect(fixture(h, externalId).note).toContain('[图片: a.png]');
      expect(fixture(h, externalId).note).not.toContain('/attachments/');
      expect(view.description).toContain('/attachments/');
      expect(view.attachments!.local).toHaveLength(1);
      expect(h.putCalls).toHaveLength(attachmentWriteEnabled ? 1 : 0);
      const comments = h.comments.get(externalId) ?? [];
      if (attachmentWriteEnabled) {
        const activity = h.activities.get(externalId)!.find((row) => row.action === 'comment')!;
        expect(h.mcpCalls.filter((call) => call.tool === 'teambition.task.upload-token-create')).toEqual([
          {
            token: 'access-a',
            tool: 'teambition.task.upload-token-create',
            args: { taskId: externalId, fileName: 'a.png', fileSize: 8, fileType: 'image/png' },
          },
        ]);
        // The official adapter PUTs the raw bytes without any header.
        expect(h.putCalls[0]).toMatchObject({ size: 8, contentType: null, headerNames: [] });
        expect(comments).toHaveLength(1);
        expect(comments[0]!.files).toEqual([FILE_A]);
        expect(comments[0]!.content).toContain('Memhub 任务图片附件（1）');
        expect(JSON.parse(activity.content)).toMatchObject({
          comment: comments[0]!.content,
          files: [FILE_A],
        });
        expect(view.attachments!.remote).toEqual([
          {
            name: 'a.png',
            state: 'applied',
            attachment_id: FILE_A,
            comment_id: activity.id,
          },
        ]);
        // File metadata is read for that one comment only.
        expect(callsTo(h, 'teambition.task.file-query')).toEqual([
          {
            token: 'access-a',
            tool: 'teambition.task.file-query',
            args: { taskId: externalId, activityId: activity.id, fileIds: FILE_A, needSign: false },
          },
        ]);
        expect(view.warnings).not.toContain('TB_ATTACHMENT_WRITE_DISABLED');
      } else {
        expect(h.mcpCalls.some((call) => call.tool === 'teambition.task.upload-token-create')).toBe(false);
        expect(h.mcpCalls.some((call) => call.tool === 'teambition.task.comment')).toBe(false);
        expect(comments).toHaveLength(0);
        expect(view.attachments!.remote).toEqual([
          { name: 'a.png', state: 'disabled', reason: 'attachment_write_disabled' },
        ]);
        expect(view.warnings).toContain('TB_ATTACHMENT_WRITE_DISABLED');
      }
    }
  });

  it('traces the caller session after disabling Teambition without returning remote content', async () => {
    const h = await connected({ writeEnabled: true, scopes: [STATUS_SCOPE] });
    const created = await createTask(h, 'Trace me');
    const taskId = created.task_id as string;
    const context = await h.post('context', 'a', {
      agent_id: 'agent-a',
      task_id: taskId,
      session_id: 'sess-trace',
    });
    expect(context.response.status).toBe(200);

    h.restart({ enabled: false });
    const trace = await h.post('trace', 'a', {
      task_id: taskId,
      agent_id: 'agent-a',
    });
    expect(trace.response.status).toBe(200);
    expect(trace.body.data!.trace_source).toBe('local');
    expect(trace.body.data!.teambition_enabled).toBe(false);
    expect(trace.body.data!.title).toBe('');
    expect(trace.body.data!.description).toBe('');
    expect(trace.body.data!.trace!.sessions).toEqual([
      expect.objectContaining({ session_id: 'sess-trace' }),
    ]);

    h.agents.get('agent-a')!.owner_user_id = 'usr-b';
    const denied = await h.post('trace', 'a', {
      task_id: taskId,
      agent_id: 'agent-a',
    });
    expect(denied.response.status).toBe(403);
    expect(denied.body.message).toBe('TB_AGENT_NOT_OWNED');

    const otherTeam = await h.app.request(`${API_PREFIX}/teambition/trace`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Tdai-Service-Id': INSTANCE,
        'X-Tdai-User-Key': 'key-a',
      },
      body: JSON.stringify({ team_id: 'team-other', task_id: taskId, agent_id: 'agent-a' }),
    });
    expect(otherTeam.status).toBe(403);
    expect((await otherTeam.json()).message).toBe('TB_AGENT_NOT_OWNED');
  });
});
