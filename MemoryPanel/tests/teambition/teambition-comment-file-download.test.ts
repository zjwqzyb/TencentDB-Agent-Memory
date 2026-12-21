import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { teambitionTaskId } from '../../src/panel/teambition/binding-store.js';
import type { TeambitionIssueView } from '../../src/panel/teambition/contracts.js';
import {
  DEFAULT_UPDATED,
  INSTANCE,
  ORG,
  PROJECT,
  TEAM,
  createTeambitionHarness,
  taskFixture,
  type HarnessUser,
  type TeambitionHarness,
} from './harness.js';

const TASK = 'task-comment-download';
const FILE = 'a00000000000000000000001';
const PNG = Buffer.from('89504e470d0a1a0a', 'hex');
const harnesses: TeambitionHarness[] = [];

function headers(user: HarnessUser) {
  return {
    'X-Tdai-Service-Id': INSTANCE,
    'X-Tdai-User-Key': user === 'a' ? 'key-a' : 'key-b',
  };
}

async function connected() {
  const h = createTeambitionHarness({
    sharedTasks: [
      taskFixture({
        id: TASK,
        content: 'Comment download task',
        note: 'Unchanged note',
        isDone: true,
        tfsId: 'done',
      }),
    ],
    scopes: [{
      teamId: TEAM,
      organizationId: ORG,
      projectIds: [PROJECT],
      statusMap: { start: 'todo', done: 'done', cancelled: 'cancelled' },
    }],
    writeEnabled: true,
    attachmentWriteEnabled: true,
  });
  harnesses.push(h);
  for (const user of ['a', 'b'] as HarnessUser[]) {
    const response = await h.callback(await h.start(user));
    expect(
      response.status,
      `${await response.clone().text()} ${JSON.stringify(h.logs)}`,
    ).toBe(302);
    expect(response.headers.get('location')).toBe('/#/?teambition=connected');
  }
  const bound = await h.post('bind', 'a', {
    agent_id: 'agent-a',
    project_id: PROJECT,
    external_id: TASK,
    updated: DEFAULT_UPDATED,
  });
  expect(bound.response.status).toBe(200);
  const taskId = bound.body.data!.task_id as string;
  const posted = await h.post('issue', 'a', {
    operation: 'comment',
    agent_id: 'agent-a',
    task_id: taskId,
    body: 'Screenshot for review',
    expected_revision: 0,
    teambition: { updated: DEFAULT_UPDATED },
    request_id: 'download-comment',
    images: [{ name: 'proof.png', data_base64: PNG.toString('base64') }],
  });
  expect(posted.response.status).toBe(200);
  return { h, taskId };
}

async function get(h: TeambitionHarness, user: HarnessUser, taskId: string) {
  const result = await h.post('issue', user, {
    operation: 'get',
    agent_id: user === 'a' ? 'agent-a' : 'agent-b',
    task_id: taskId,
  });
  expect(result.response.status).toBe(200);
  return result.body.data as unknown as TeambitionIssueView;
}

function calls(h: TeambitionHarness, tool: string) {
  return h.mcpCalls.filter((call) => call.tool === tool);
}

function download(h: TeambitionHarness, user: HarnessUser, url: string) {
  return h.app.request(url, { headers: headers(user) });
}

afterEach(() => {
  for (const h of harnesses.splice(0)) h.dispose();
});

describe('Teambition comment attachment list and personal download', () => {
  it('lists IDs without N+1 metadata queries and proxies bytes under the caller grant', async () => {
    const { h, taskId } = await connected();
    const activity = h.activities.get(TASK)!.find((row) => row.action === 'comment')!;
    const writesBefore = h.mcpCalls.filter((call) =>
      ['teambition.task.create', 'teambition.task.update', 'teambition.task.comment'].includes(call.tool),
    ).length;
    const fileQueries = calls(h, 'teambition.task.file-query').length;
    const view = await get(h, 'a', taskId);
    const comment = view.issue.comments.find((item) => item.kind === 'comment')!;
    const url = `/api/v1/task/${taskId}/comment-attachments/${activity.id}/${FILE}`;
    expect(comment.files).toEqual([{ id: FILE, download_url: url }]);
    expect(comment.files![0]).not.toHaveProperty('downloadUrl');
    // The activity feed already carries the ID. Reading a task never performs
    // one signed or unsigned metadata query per historical comment.
    expect(calls(h, 'teambition.task.file-query')).toHaveLength(fileQueries);
    expect(h.mcpCalls.filter((call) =>
      ['teambition.task.create', 'teambition.task.update', 'teambition.task.comment'].includes(call.tool),
    )).toHaveLength(writesBefore);

    const response = await download(h, 'a', url);
    expect(response.status, await response.clone().text()).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/octet-stream');
    expect(response.headers.get('content-disposition')).toContain('proof.png');
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(Buffer.from(await response.arrayBuffer())).toEqual(PNG);
    expect(calls(h, 'teambition.task.file-query').at(-1)!.args).toMatchObject({
      taskId: TASK,
      activityId: activity.id,
      fileIds: FILE,
      needSign: true,
    });
    expect(h.getCalls).toHaveLength(1);
    expect(h.getCalls[0]!.headerNames).toEqual([]);
    expect(readFileSync(h.config.collaborationStorePath, 'utf8')).not.toContain('SECRET-SIGNATURE');
    expect(readFileSync(h.bindingPath, 'utf8')).not.toContain('SECRET-SIGNATURE');

    // Another authorized member still needs their own Agent/task binding.
    const denied = await download(h, 'b', url);
    expect(denied.status).toBe(403);
    expect((await denied.json()).message).toBe('TB_ATTACHMENT_ACCESS_DENIED');
    const bound = await h.post('bind', 'b', {
      agent_id: 'agent-b',
      project_id: PROJECT,
      external_id: TASK,
      updated: DEFAULT_UPDATED,
    });
    expect(bound.response.status).toBe(200);
    expect(bound.body.data!.task_id).toBe(taskId);
    const own = await download(h, 'b', url);
    expect(own.status).toBe(200);
    expect(Buffer.from(await own.arrayBuffer())).toEqual(PNG);
    expect(calls(h, 'teambition.task.file-query').at(-1)!.token).toBe('access-b');
  });

  it('rejects another team and rechecks a removed personal grant on every download', async () => {
    const { h, taskId } = await connected();
    const activity = h.activities.get(TASK)!.find((row) => row.action === 'comment')!;
    const url = `/api/v1/task/${taskId}/comment-attachments/${activity.id}/${FILE}`;
    const foreignTask = teambitionTaskId({
      instanceId: INSTANCE,
      teamId: 'team-other',
      organizationId: ORG,
      projectId: PROJECT,
      externalId: TASK,
    });
    const foreign = await download(
      h,
      'a',
      `/api/v1/task/${foreignTask}/comment-attachments/${activity.id}/${FILE}`,
    );
    expect(foreign.status).toBe(404);
    expect(await foreign.clone().text()).toContain('TB_ATTACHMENT_NOT_FOUND');
    expect((await foreign.json()).message).toBe('TB_ATTACHMENT_NOT_FOUND');

    const disconnected = await h.post('disconnect', 'a', {});
    expect(disconnected.response.status).toBe(200);
    const rejected = await download(h, 'a', url);
    expect(rejected.status).toBe(403);
    expect((await rejected.json()).message).toBe('TB_NOT_CONNECTED');
  });

  it('reads existing comment files while all Teambition writes are disabled', async () => {
    const { h, taskId } = await connected();
    h.restart({ writeEnabled: false, attachmentWriteEnabled: false });
    const view = await get(h, 'a', taskId);
    const file = view.issue.comments.find((comment) => comment.kind === 'comment')!.files![0]!;
    const response = await download(h, 'a', file.download_url);
    expect(response.status, await response.clone().text()).toBe(200);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(PNG);
    expect(calls(h, 'teambition.task.comment')).toHaveLength(1);
    expect(h.putCalls).toHaveLength(1);
  });

  it('leaves a timed-out download retryable without issuing another write', async () => {
    const { h, taskId } = await connected();
    const view = await get(h, 'a', taskId);
    const file = view.issue.comments.find((comment) => comment.kind === 'comment')!.files![0]!;
    h.failNext.set('attachment-download', 'timeout');
    const failed = await download(h, 'a', file.download_url);
    expect(failed.status, await failed.clone().text()).toBe(504);
    expect((await failed.json()).message).toBe('TB_ATTACHMENT_DOWNLOAD_INDETERMINATE');
    const retried = await download(h, 'a', file.download_url);
    expect(retried.status).toBe(200);
    expect(Buffer.from(await retried.arrayBuffer())).toEqual(PNG);
    expect(calls(h, 'teambition.task.comment')).toHaveLength(1);
    expect(h.putCalls).toHaveLength(1);
  });
});
