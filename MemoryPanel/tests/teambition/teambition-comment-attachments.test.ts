import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import {
  PanelTeambitionError,
  type TeambitionIssueView,
  type TeambitionWriteService,
  type TeambitionWriteServiceFactory,
} from '../../src/panel/teambition/contracts.js';
import { OfficialTeambitionWriteService } from '../../src/panel/teambition/official-mcp-write.js';
import {
  DEFAULT_UPDATED,
  ORG,
  PROJECT,
  TEAM,
  UPLOAD_ORIGIN,
  createTeambitionHarness,
  taskFixture,
  type HarnessOptions,
  type HarnessUser,
  type TeambitionHarness,
  type TbTaskFixture,
} from './harness.js';

/**
 * Comment attachments on Teambition: `mem:comment-task` with body and images.
 * Everything runs against the simulated Teambition of the harness; the real
 * routes, collaboration service and official write adapter are exercised.
 */
const STATUS_SCOPE = {
  teamId: TEAM,
  organizationId: ORG,
  projectIds: [PROJECT],
  statusMap: { start: 'todo', done: 'done', cancelled: 'cancelled' },
};
const PNG_A = Buffer.from('89504e470d0a1a0a', 'hex').toString('base64');
const PNG_B = Buffer.from('89504e470d0a1a0a00000000', 'hex').toString('base64');
const PARENT = 'task-parent-done';
const PARENT_NOTE = 'PARENT NOTE: unchanged';
const IMAGE_A = { name: 'a.png', data_base64: PNG_A };
const IMAGE_B = { name: 'b.png', data_base64: PNG_B };
/** Official file ids the harness assigns to the first two uploads. */
const FILE_A = 'a00000000000000000000001';
const FILE_B = 'a00000000000000000000002';

const harnesses: TeambitionHarness[] = [];
let requestCounter = 0;
function requestId(prefix: string): string {
  requestCounter += 1;
  return `${prefix}-${requestCounter}`;
}

async function connected(options: HarnessOptions = {}) {
  const h = createTeambitionHarness({
    sharedTasks: [
      taskFixture({
        id: PARENT,
        content: 'Completed parent',
        note: PARENT_NOTE,
        isDone: true,
        tfsId: 'done',
      }),
    ],
    scopes: [STATUS_SCOPE],
    writeEnabled: true,
    attachmentWriteEnabled: true,
    ...options,
  });
  harnesses.push(h);
  for (const user of ['a', 'b'] as HarnessUser[]) {
    const response = await h.callback(await h.start(user));
    expect(response.headers.get('location')).toBe('/#/?teambition=connected');
  }
  const bound = await h.post('bind', 'a', {
    agent_id: 'agent-a',
    project_id: PROJECT,
    external_id: PARENT,
    updated: DEFAULT_UPDATED,
  });
  expect(bound.response.status).toBe(200);
  return { h, taskId: bound.body.data!.task_id as string };
}

function calls(h: TeambitionHarness, tool: string) {
  return h.mcpCalls.filter((call) => call.tool === tool);
}

function commentRequest(taskId: string, overrides: Record<string, unknown> = {}) {
  return {
    operation: 'comment',
    agent_id: 'agent-a',
    task_id: taskId,
    body: 'Progress with screenshots',
    expected_revision: 0,
    teambition: { updated: DEFAULT_UPDATED },
    request_id: requestId('comment'),
    images: [IMAGE_A],
    ...overrides,
  };
}

function issueView(result: Awaited<ReturnType<TeambitionHarness['post']>>) {
  expect(result.response.status).toBe(200);
  return result.body.data as unknown as TeambitionIssueView;
}

async function getTask(h: TeambitionHarness, taskId: string) {
  return issueView(
    await h.post('issue', 'a', { operation: 'get', agent_id: 'agent-a', task_id: taskId }),
  );
}

function commentActivity(h: TeambitionHarness) {
  const rows = h.activities.get(PARENT) ?? [];
  return rows.filter((row) => row.action === 'comment');
}

function parentTask(h: TeambitionHarness): TbTaskFixture {
  const task = h.tasks.get('tb-a')!.find((item) => item.id === PARENT);
  if (!task) throw new Error('parent fixture missing');
  return task;
}

afterEach(() => {
  for (const h of harnesses.splice(0)) h.dispose();
});

describe('Teambition comment attachments', () => {
  it('posts body and images as one comment under the plain-comment permission and version rules', async () => {
    const { h, taskId } = await connected();
    const before = await getTask(h, taskId);
    expect(before.work_item).toBeNull();
    expect(before.issue.revision).toBe(0);
    expect(before.external.mapped_stage).toBe('done');
    expect(before.external.is_done).toBe(true);

    // Same preconditions as a text-only comment on a task without a work item.
    const noRevision = await h.post('issue', 'a', commentRequest(taskId, { expected_revision: undefined }));
    expect(noRevision.response.status).toBe(400);
    expect(noRevision.body.message).toBe('TB_EXPECTED_REVISION_REQUIRED');
    const stale = await h.post(
      'issue',
      'a',
      commentRequest(taskId, { teambition: { updated: '2026-12-01T00:00:00.000Z' } }),
    );
    expect(stale.response.status).toBe(409);
    expect(stale.body.message).toBe('TB_REMOTE_CHANGED');
    const foreign = await h.post(
      'issue',
      'b',
      commentRequest(taskId, { agent_id: 'agent-b', images: [IMAGE_A, IMAGE_B] }),
    );
    expect(foreign.response.status).toBe(403);
    expect(foreign.body.message).toBe('TB_AGENT_NOT_BOUND');
    expect(calls(h, 'teambition.task.upload-token-create')).toHaveLength(0);
    expect(calls(h, 'teambition.task.comment')).toHaveLength(0);

    const body = commentRequest(taskId, { images: [IMAGE_A, IMAGE_B] });
    const posted = issueView(await h.post('issue', 'a', body));
    expect(calls(h, 'teambition.task.upload-token-create').map((call) => call.args)).toEqual([
      { taskId: PARENT, fileName: 'a.png', fileSize: 8, fileType: 'image/png' },
      { taskId: PARENT, fileName: 'b.png', fileSize: 12, fileType: 'image/png' },
    ]);
    expect(calls(h, 'teambition.task.upload-token-create').every((call) => call.token === 'access-a')).toBe(true);
    // The official adapter PUTs the raw bytes without any header; the MIME
    // type only travels in the credential request.
    expect(h.putCalls.map((put) => [put.size, put.headerNames])).toEqual([
      [8, []],
      [12, []],
    ]);
    const commentCalls = calls(h, 'teambition.task.comment');
    expect(commentCalls).toHaveLength(1);
    expect(commentCalls[0]!.args.fileTokens).toEqual(['file-token-1', 'file-token-2']);
    expect(commentCalls[0]!.args.content).toMatch(/^Progress with screenshots\n\nmemhub:op:[0-9a-f]{16}$/);
    const activity = commentActivity(h);
    expect(activity).toHaveLength(1);
    expect(JSON.parse(activity[0]!.content)).toMatchObject({
      comment: commentCalls[0]!.args.content,
      // The live feed lists comment files as bare ids.
      attachments: [],
      files: [FILE_A, FILE_B],
    });
    expect(posted.work_item).toBeNull();
    expect(posted.issue.revision).toBe(0);
    expect(posted.attachments!.local.map((item) => item.name).sort()).toEqual(['a.png', 'b.png']);
    expect(posted.attachments!.remote).toEqual([
      { name: 'a.png', state: 'applied', attachment_id: FILE_A, comment_id: activity[0]!.id },
      { name: 'b.png', state: 'applied', attachment_id: FILE_B, comment_id: activity[0]!.id },
    ]);
    // Metadata is read for that one comment only, by its activity id.
    expect(calls(h, 'teambition.task.file-query').map((call) => call.args)).toEqual([
      { taskId: PARENT, activityId: activity[0]!.id, fileIds: `${FILE_A},${FILE_B}`, needSign: false },
    ]);
    expect(readFileSync(h.config.collaborationStorePath, 'utf8')).not.toContain('SECRET-SIGNATURE');
    expect(posted.warnings).not.toContain('TB_ATTACHMENT_WRITE_DISABLED');
    // Comment images never touch the description: the note is not rewritten
    // and no local description replaces it.
    expect(calls(h, 'teambition.task.update')).toHaveLength(0);
    expect(parentTask(h).note).toBe(PARENT_NOTE);
    expect(posted.description).toBe(PARENT_NOTE);

    const fileQueryCount = calls(h, 'teambition.task.file-query').length;
    const got = await getTask(h, taskId);
    expect(got.description).toBe(PARENT_NOTE);
    expect(got.issue.comments.filter((comment) => comment.kind === 'comment')).toEqual([
      {
        id: activity[0]!.id,
        author_id: 'tb-a',
        body: 'Progress with screenshots',
        created_at: activity[0]!.createTime,
        kind: 'comment',
        files: [FILE_A, FILE_B].map((id) => ({
          id,
          download_url: `/api/v1/task/${taskId}/comment-attachments/${activity[0]!.id}/${id}`,
        })),
      },
    ]);
    // Reading the task never queries file metadata for historical comments.
    expect(calls(h, 'teambition.task.file-query')).toHaveLength(fileQueryCount);

    // The same request_id replays the receipt without a second comment.
    const retry = issueView(await h.post('issue', 'a', body));
    expect(retry.attachments!.remote).toEqual(posted.attachments!.remote);
    expect(calls(h, 'teambition.task.upload-token-create')).toHaveLength(2);
    expect(h.putCalls).toHaveLength(2);
    expect(calls(h, 'teambition.task.comment')).toHaveLength(1);
    const reused = await h.post('issue', 'a', { ...body, body: 'Another body' });
    expect(reused.response.status).toBe(409);
    expect(reused.body.message).toBe('TB_REQUEST_ID_REUSED');
    expect(calls(h, 'teambition.task.comment')).toHaveLength(1);
  });

  it('reconciles a lost comment response by marker without posting twice', async () => {
    const { h, taskId } = await connected();
    h.failNext.set('teambition.task.comment', 'lost');
    const posted = issueView(await h.post('issue', 'a', commentRequest(taskId)));
    expect(calls(h, 'teambition.task.comment')).toHaveLength(1);
    expect(commentActivity(h)).toHaveLength(1);
    expect(posted.attachments!.remote).toEqual([
      {
        name: 'a.png',
        state: 'applied',
        attachment_id: FILE_A,
        comment_id: commentActivity(h)[0]!.id,
      },
    ]);
    const retry = issueView(
      await h.post('issue', 'a', commentRequest(taskId, { request_id: 'lost-comment-retry' })),
    );
    expect(retry.attachments!.remote[0]!.state).toBe('applied');
    expect(calls(h, 'teambition.task.comment')).toHaveLength(2);
  });

  it('keeps an upload timeout indeterminate and never re-uploads or comments on retry', async () => {
    const { h, taskId } = await connected();
    h.failNext.set('attachment-upload', 'timeout');
    const body = commentRequest(taskId);
    const first = await h.post('issue', 'a', body);
    expect(first.response.status).toBe(409);
    expect(first.body.message).toBe('TB_ATTACHMENT_INDETERMINATE');
    expect(first.body.data).toMatchObject({
      cause: 'TB_ATTACHMENT_INDETERMINATE',
      detail: 'put_timeout',
      attachments: [{ name: 'a.png', state: 'indeterminate', reason: 'TB_ATTACHMENT_INDETERMINATE', detail: 'put_timeout' }],
    });
    expect(calls(h, 'teambition.task.comment')).toHaveLength(0);
    expect(commentActivity(h)).toHaveLength(0);
    const view = await getTask(h, taskId);
    expect(view.attachments!.remote).toEqual([
      { name: 'a.png', state: 'indeterminate', reason: 'TB_ATTACHMENT_INDETERMINATE', detail: 'put_timeout' },
    ]);
    expect(view.attachments!.remote[0]!.state).not.toBe('disabled');

    const retry = await h.post('issue', 'a', body);
    expect(retry.response.status).toBe(409);
    expect(retry.body.message).toBe('TB_WRITE_INDETERMINATE');
    expect(calls(h, 'teambition.task.upload-token-create')).toHaveLength(1);
    expect(calls(h, 'teambition.task.comment')).toHaveLength(0);
  });

  it('reports a refused upload as not applied with a bounded diagnostic and never comments', async () => {
    const { h, taskId } = await connected();
    h.failNext.set('attachment-upload', 'error');
    const body = commentRequest(taskId);
    const refused = await h.post('issue', 'a', body);
    expect(refused.response.status).toBe(409);
    expect(refused.body.message).toBe('TB_ATTACHMENT_NOT_APPLIED');
    expect(refused.body.data).toMatchObject({
      cause: 'TB_ATTACHMENT_UPLOAD_REJECTED',
      detail: 'put_rejected',
      attachments: [
        {
          name: 'a.png',
          state: 'not_uploaded',
          reason: 'TB_ATTACHMENT_UPLOAD_REJECTED',
          detail: 'put_rejected',
        },
      ],
    });
    expect(calls(h, 'teambition.task.comment')).toHaveLength(0);
    const view = await getTask(h, taskId);
    expect(view.attachments!.remote).toEqual([
      { name: 'a.png', state: 'disabled', reason: 'TB_ATTACHMENT_UPLOAD_REJECTED', detail: 'put_rejected' },
    ]);
    expect(view.attachments!.local).toHaveLength(1);
    // The retry of a failed receipt repeats the refusal without a new credential.
    const retry = await h.post('issue', 'a', body);
    expect(retry.response.status).toBe(409);
    expect(retry.body.message).toBe('TB_ATTACHMENT_NOT_APPLIED');
    expect(calls(h, 'teambition.task.upload-token-create')).toHaveLength(1);
    expect(calls(h, 'teambition.task.comment')).toHaveLength(0);
    // No credential, signature or object-store URL reaches a response or the store.
    for (const text of [JSON.stringify(refused.body), readFileSync(h.config.collaborationStorePath, 'utf8')]) {
      expect(text).not.toContain('file-token-1');
      expect(text).not.toContain('signature');
      expect(text).not.toContain(UPLOAD_ORIGIN);
    }
  });

  it('saves comment images locally only while attachment writes are off', async () => {
    const { h, taskId } = await connected({ attachmentWriteEnabled: false });
    const posted = issueView(await h.post('issue', 'a', commentRequest(taskId)));
    expect(calls(h, 'teambition.task.upload-token-create')).toHaveLength(0);
    expect(h.putCalls).toHaveLength(0);
    const commentCalls = calls(h, 'teambition.task.comment');
    expect(commentCalls).toHaveLength(1);
    expect(commentCalls[0]!.args.fileTokens).toBeUndefined();
    expect(JSON.parse(commentActivity(h)[0]!.content).files).toEqual([]);
    expect(calls(h, 'teambition.task.file-query')).toHaveLength(0);
    expect(posted.attachments!.local).toHaveLength(1);
    expect(posted.attachments!.remote).toEqual([
      { name: 'a.png', state: 'disabled', reason: 'attachment_write_disabled' },
    ]);
    expect(posted.warnings).toContain('TB_ATTACHMENT_WRITE_DISABLED');
    expect(posted.description).toBe(PARENT_NOTE);
  });

  it('never uploads images an earlier operation saved, only those of the current request', async () => {
    const { h, taskId } = await connected({ attachmentWriteEnabled: false });
    const earlier = issueView(
      await h.post('issue', 'a', commentRequest(taskId, { body: 'Earlier, local only' })),
    );
    expect(earlier.attachments!.remote[0]!.state).toBe('disabled');

    h.restart({ attachmentWriteEnabled: true });
    const current = issueView(
      await h.post('issue', 'a', commentRequest(taskId, { body: 'Now with upload', images: [IMAGE_B] })),
    );
    expect(calls(h, 'teambition.task.upload-token-create').map((call) => call.args.fileName)).toEqual(['b.png']);
    expect(h.putCalls).toHaveLength(1);
    expect(calls(h, 'teambition.task.comment')).toHaveLength(2);
    expect(current.attachments!.remote).toEqual([
      { name: 'a.png', state: 'disabled', reason: 'attachment_write_disabled' },
      {
        name: 'b.png',
        state: 'applied',
        attachment_id: FILE_A,
        comment_id: commentActivity(h)[1]!.id,
      },
    ]);
    expect(JSON.parse(commentActivity(h)[0]!.content).files).toEqual([]);
    // Only the current request's image was uploaded and queried.
    expect(calls(h, 'teambition.task.file-query').map((call) => call.args.fileIds)).toEqual([FILE_A]);
  });

  it('treats missing or duplicated file metadata as unverified instead of success', async () => {
    const missing = await connected();
    missing.h.beforeTool.set('teambition.task.activity', () => {
      const row = commentActivity(missing.h)[0]!;
      const envelope = JSON.parse(row.content) as { files: string[] };
      // An id the file query cannot resolve leaves the image unverified.
      envelope.files = ['f00000000000000000000009'];
      row.content = JSON.stringify(envelope);
    });
    const missingBody = commentRequest(missing.taskId);
    const unverified = await missing.h.post('issue', 'a', missingBody);
    expect(unverified.response.status).toBe(409);
    expect(unverified.body.message).toBe('TB_ATTACHMENT_INDETERMINATE');
    expect(unverified.body.data).toMatchObject({
      attachments: [{ name: 'a.png', state: 'indeterminate', reason: 'TB_ATTACHMENT_UNVERIFIED' }],
    });
    expect(calls(missing.h, 'teambition.task.comment')).toHaveLength(1);
    const missingRetry = await missing.h.post('issue', 'a', missingBody);
    expect(missingRetry.response.status).toBe(409);
    expect(missingRetry.body.message).toBe('TB_ATTACHMENT_INDETERMINATE');
    expect(calls(missing.h, 'teambition.task.comment')).toHaveLength(1);
    expect(calls(missing.h, 'teambition.task.upload-token-create')).toHaveLength(1);

    const duplicated = await connected();
    duplicated.h.beforeTool.set('teambition.task.activity', () => {
      const row = commentActivity(duplicated.h)[0]!;
      const envelope = JSON.parse(row.content) as { files: string[] };
      // The same file id is listed for both images; it can confirm only one.
      envelope.files = [FILE_A, FILE_A];
      row.content = JSON.stringify(envelope);
    });
    const twice = await duplicated.h.post(
      'issue',
      'a',
      commentRequest(duplicated.taskId, { images: [IMAGE_A, IMAGE_B] }),
    );
    expect(twice.response.status).toBe(409);
    expect(twice.body.message).toBe('TB_ATTACHMENT_INDETERMINATE');
    const view = await getTask(duplicated.h, duplicated.taskId);
    expect(view.attachments!.remote).toEqual([
      expect.objectContaining({ name: 'a.png', state: 'applied', attachment_id: FILE_A }),
      { name: 'b.png', state: 'indeterminate', reason: 'TB_ATTACHMENT_UNVERIFIED' },
    ]);
  });

  it('turns an indeterminate upload into success on a read-only retry once file metadata is readable', async () => {
    const { h, taskId } = await connected();
    // The comment and its files exist, but Teambition cannot answer the file
    // query yet, so the first attempt can only report the images as unverified.
    h.capabilities.fileQuery = false;
    const body = commentRequest(taskId);
    const first = await h.post('issue', 'a', body);
    expect(first.response.status).toBe(409);
    expect(first.body.message).toBe('TB_ATTACHMENT_INDETERMINATE');
    expect(first.body.data).toMatchObject({
      attachments: [{ name: 'a.png', state: 'indeterminate', reason: 'TB_ATTACHMENT_UNVERIFIED' }],
    });
    const activity = commentActivity(h);
    expect(activity).toHaveLength(1);
    expect(JSON.parse(activity[0]!.content).files).toEqual([FILE_A]);

    h.capabilities.fileQuery = true;
    const retry = issueView(await h.post('issue', 'a', body));
    expect(retry.attachments!.remote).toEqual([
      { name: 'a.png', state: 'applied', attachment_id: FILE_A, comment_id: activity[0]!.id },
    ]);
    // Reconciliation only read: no new credential, upload or comment.
    expect(calls(h, 'teambition.task.upload-token-create')).toHaveLength(1);
    expect(h.putCalls).toHaveLength(1);
    expect(calls(h, 'teambition.task.comment')).toHaveLength(1);
    const queries = calls(h, 'teambition.task.file-query');
    // One initial read-back, one automatic read-only reconciliation after the
    // uncertain result, and one successful retry when metadata is available.
    expect(queries).toHaveLength(3);
    expect(queries[2]!.args).toEqual({
      taskId: PARENT,
      activityId: activity[0]!.id,
      fileIds: FILE_A,
      needSign: false,
    });
    expect(queries.every((call) => call.token === 'access-a')).toBe(true);
    expect(readFileSync(h.config.collaborationStorePath, 'utf8')).not.toContain('SECRET-SIGNATURE');
    // A further retry replays the applied receipt without reading files again.
    const replay = issueView(await h.post('issue', 'a', body));
    expect(replay.attachments!.remote).toEqual(retry.attachments!.remote);
    expect(calls(h, 'teambition.task.file-query')).toHaveLength(3);
  });

  it('keeps the comment displayable while file metadata is unreadable', async () => {
    const { h, taskId } = await connected();
    h.capabilities.fileQuery = false;
    const body = commentRequest(taskId);
    expect((await h.post('issue', 'a', body)).response.status).toBe(409);
    const view = await getTask(h, taskId);
    expect(view.issue.comments.filter((comment) => comment.kind === 'comment')).toEqual([
      {
        id: commentActivity(h)[0]!.id,
        author_id: 'tb-a',
        body: 'Progress with screenshots',
        created_at: commentActivity(h)[0]!.createTime,
        kind: 'comment',
        files: [{
          id: FILE_A,
          download_url: `/api/v1/task/${taskId}/comment-attachments/${commentActivity(h)[0]!.id}/${FILE_A}`,
        }],
      },
    ]);
    expect(view.attachments!.remote).toEqual([
      { name: 'a.png', state: 'indeterminate', reason: 'TB_ATTACHMENT_UNVERIFIED' },
    ]);
    expect(view.warnings).toContain('TB_ATTACHMENT_INDETERMINATE');
  });

  it('stops a multi-image batch when the personal grant changes between uploads and posts no comment', async () => {
    const { h, taskId } = await connected();
    h.beforeTool.set('attachment-upload', async () => {
      await h.post('disconnect', 'a', {});
    });
    const stopped = await h.post('issue', 'a', commentRequest(taskId, { images: [IMAGE_A, IMAGE_B] }));
    expect(stopped.response.status).toBe(403);
    expect(stopped.body.message).toBe('TB_NOT_CONNECTED');
    expect(calls(h, 'teambition.task.upload-token-create')).toHaveLength(1);
    expect(h.putCalls).toHaveLength(1);
    expect(calls(h, 'teambition.task.comment')).toHaveLength(0);
    expect(commentActivity(h)).toHaveLength(0);
  });

  it('only lets callTool reach the upload credential when attachment writes are enabled', async () => {
    const probe = { code: undefined as string | undefined };
    const probing: TeambitionWriteServiceFactory = (callTool) => {
      const inner = new OfficialTeambitionWriteService(callTool, {
        fetch: async () => {
          throw new Error('this test must never PUT');
        },
      });
      const service: TeambitionWriteService = {
        createTask: (input) => inner.createTask(input),
        updateTask: (input) => inner.updateTask(input),
        readComments: (taskId) => inner.readComments(taskId),
        readDependencies: (taskId) => inner.readDependencies(taskId),
        updateStatus: (input) => inner.updateStatus(input),
        createDependency: (input) => inner.createDependency(input),
        uploadAttachment: (input) => inner.uploadAttachment(input),
        readAttachment: (attachmentId) => inner.readAttachment(attachmentId),
        commentTask: async (input) => {
          try {
            await callTool('teambition.task.upload-token-create', {
              taskId: input.taskId,
              fileName: 'probe.png',
              fileSize: 8,
              fileType: 'image/png',
            });
            probe.code = undefined;
          } catch (error) {
            probe.code = error instanceof PanelTeambitionError ? error.code : String(error);
          }
          return inner.commentTask(input);
        },
      };
      return service;
    };

    const off = await connected({ attachmentWriteEnabled: false, writeFactory: probing });
    const refused = issueView(await off.h.post('issue', 'a', commentRequest(off.taskId, { images: undefined })));
    expect(probe.code).toBe('TB_TOOL_NOT_ALLOWED');
    expect(refused.attachments!.remote).toEqual([]);

    probe.code = 'not-run';
    const on = await connected({ attachmentWriteEnabled: true, writeFactory: probing });
    issueView(await on.h.post('issue', 'a', commentRequest(on.taskId, { images: undefined })));
    expect(probe.code).toBeUndefined();
    expect(on.h.uploads).toHaveLength(1);
    expect(on.h.putCalls).toHaveLength(0);
  });
});
