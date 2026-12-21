import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import type { TeambitionIssueView } from '../../src/panel/teambition/contracts.js';
import {
  PROJECT,
  SCOPES,
  TEAM,
  ORG,
  createTeambitionHarness,
  type HarnessUser,
  type TeambitionHarness,
  type TbActivityFixture,
} from './harness.js';

const harnesses: TeambitionHarness[] = [];
const STATUS_SCOPE = {
  teamId: TEAM,
  organizationId: ORG,
  projectIds: [PROJECT],
  statusMap: { start: 'todo', done: 'done', cancelled: 'cancelled' },
};

function activity(overrides: Partial<TbActivityFixture> = {}): TbActivityFixture {
  return {
    id: 'remote-comment-1',
    action: 'comment',
    boundToObjectId: 'task-tb-a',
    boundToObjectType: 'task',
    content: 'REMOTE-COMMENT-BODY',
    message: '',
    creatorId: 'tb-b',
    createTime: '2026-12-19T08:00:00.000Z',
    updateTime: '2026-12-19T08:00:00.000Z',
    ...overrides,
  };
}

function activityCalls(h: TeambitionHarness) {
  return h.mcpCalls.filter((call) => call.tool === 'teambition.task.activity');
}

async function connected(options: { scopes?: [typeof STATUS_SCOPE] } = {}) {
  const h = createTeambitionHarness({ scopes: options.scopes });
  harnesses.push(h);
  for (const user of ['a', 'b'] as HarnessUser[]) {
    const pending = await h.start(user);
    expect(pending.url.searchParams.get('scope')).toBe(SCOPES);
    const response = await h.callback(pending);
    expect(response.headers.get('location')).toBe('/#/?teambition=connected');
  }
  return h;
}

function issueView(result: Awaited<ReturnType<TeambitionHarness['post']>>) {
  expect(result.response.status).toBe(200);
  return result.body.data as unknown as TeambitionIssueView;
}

afterEach(() => {
  for (const h of harnesses.splice(0)) h.dispose();
});

describe('Teambition task detail comments', () => {
  it('reads real comments only in get with a read-only grant and preserves local events', async () => {
    const h = await connected({ scopes: [STATUS_SCOPE] });
    h.setTaskStatus('task-tb-a', { tfsId: 'start' });
    const prepared = issueView(await h.post('issue', 'a', {
      operation: 'prepare',
      agent_id: 'agent-a',
      teambition: { project_id: PROJECT, external_id: 'task-tb-a' },
      issue: {
        kind: 'enhancement',
        triage: 'ready-for-agent',
        stage: 'todo',
        acceptance: [{ text: 'A', done: false }],
      },
      request_id: 'comments-prepare',
    }));
    const taskId = prepared.task_id;
    issueView(await h.post('issue', 'a', {
      operation: 'claim',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: 0,
      request_id: 'comments-claim',
    }));
    const completed = issueView(await h.post('issue', 'a', {
      operation: 'complete',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: 1,
      issue: {
        acceptance: [{ text: 'A', done: true }],
        evidence: 'local-evidence',
      },
      request_id: 'comments-complete',
    }));
    expect(completed.acceptance!.writeback.state).toBe('disabled');
    expect(activityCalls(h)).toHaveLength(0);

    h.activityPageSize = 1;
    h.activities.set('task-tb-a', [
      activity({
        id: 'remote-create',
        action: 'create',
        content: '',
        createTime: '2026-12-18T08:00:00.000Z',
      }),
      activity(),
      activity({
        id: 'remote-comment-2',
        content: 'NEWER-REMOTE-COMMENT-BODY',
        createTime: '2026-12-20T08:00:00.000Z',
      }),
    ]);

    const result = await h.post('issue', 'a', {
      operation: 'get',
      agent_id: 'agent-a',
      task_id: taskId,
    });
    const view = issueView(result);
    expect(view.untrusted_content).toBe(true);
    expect(view.issue.comments.filter((comment) => comment.kind === 'comment')).toEqual([
      {
        id: 'remote-comment-2',
        author_id: 'tb-b',
        body: 'NEWER-REMOTE-COMMENT-BODY',
        created_at: '2026-12-20T08:00:00.000Z',
        kind: 'comment',
      },
      {
        id: 'remote-comment-1',
        author_id: 'tb-b',
        body: 'REMOTE-COMMENT-BODY',
        created_at: '2026-12-19T08:00:00.000Z',
        kind: 'comment',
      },
    ]);
    expect(view.issue.comments.filter((comment) => comment.kind === 'event')).toHaveLength(2);
    expect(view.acceptance!.writeback.state).toBe('disabled');
    expect(activityCalls(h)).toHaveLength(2);
    expect(activityCalls(h).every((call) => call.token === 'access-a')).toBe(true);
    expect(activityCalls(h).every((call) => call.args.taskId === 'task-tb-a')).toBe(true);
    expect(activityCalls(h).every((call) => call.args.actions === 'comment')).toBe(true);
    expect(h.mcpCalls.some((call) => call.tool === 'teambition.task.comment')).toBe(false);

    const activityCount = activityCalls(h).length;
    const list = await h.post('issue', 'a', {
      operation: 'list',
      agent_id: 'agent-a',
      teambition: { project_id: PROJECT },
      ready: true,
      all: true,
      page_size: 20,
    });
    expect(list.response.status).toBe(200);
    expect(activityCalls(h)).toHaveLength(activityCount);

    for (const path of [h.bindingPath, h.config.collaborationStorePath, h.grantPath]) {
      expect(readFileSync(path, 'utf8')).not.toContain('REMOTE-COMMENT-BODY');
      expect(readFileSync(path, 'utf8')).not.toContain('NEWER-REMOTE-COMMENT-BODY');
    }
  });

  it('returns only a fixed warning when activity is unsupported, malformed or incomplete', async () => {
    const h = await connected();
    const request = {
      operation: 'get',
      agent_id: 'agent-a',
      teambition: { project_id: PROJECT, external_id: 'task-tb-a' },
    };

    h.capabilities.commentQuery = false;
    const unsupported = issueView(await h.post('issue', 'a', request));
    expect(unsupported.warnings).toContain('TB_COMMENTS_UNAVAILABLE');
    expect(unsupported.issue.comments).toEqual([]);
    expect(unsupported.untrusted_content).toBe(true);

    h.capabilities.commentQuery = true;
    h.activities.set('task-tb-a', [activity({ content: { comment: 'invalid' } })]);
    const malformed = issueView(await h.post('issue', 'a', request));
    expect(malformed.warnings).toContain('TB_COMMENTS_UNAVAILABLE');
    expect(malformed.issue.comments).toEqual([]);
    expect(JSON.stringify(malformed.warnings)).not.toContain('REMOTE-COMMENT-BODY');

    h.activities.set('task-tb-a', [activity()]);
    h.activityQueryMode = 'repeat-token';
    const incomplete = issueView(await h.post('issue', 'a', request));
    expect(incomplete.warnings).toContain('TB_COMMENTS_UNAVAILABLE');
    expect(incomplete.issue.comments).toEqual([]);
  });

  it('still rejects the response when the personal grant changes during the activity read', async () => {
    const h = await connected();
    h.activities.set('task-tb-a', [activity()]);
    h.beforeTool.set('teambition.task.activity', async () => {
      await h.post('disconnect', 'a', {});
    });

    const result = await h.post('issue', 'a', {
      operation: 'get',
      agent_id: 'agent-a',
      teambition: { project_id: PROJECT, external_id: 'task-tb-a' },
    });
    expect(result.response.status).toBe(403);
    expect(result.body.message).toBe('TB_NOT_CONNECTED');
    expect(result.body.data).toBeNull();

    const replaced = await connected();
    replaced.activities.set('task-tb-a', [activity()]);
    replaced.beforeTool.set('teambition.task.activity', async () => {
      await replaced.post('disconnect', 'a', {});
      replaced.oauthAccount('a', 'tb-c');
      replaced.tasks.set('tb-c', [...replaced.tasks.get('tb-a')!]);
      await replaced.callback(await replaced.start('a'));
    });
    const changed = await replaced.post('issue', 'a', {
      operation: 'get',
      agent_id: 'agent-a',
      teambition: { project_id: PROJECT, external_id: 'task-tb-a' },
    });
    expect(changed.response.status).toBe(409);
    expect(changed.body.message).toBe('TB_GRANT_CHANGED');
    expect(changed.body.data).toBeNull();
  });

  it('does not query activity for an out-of-scope project', async () => {
    const h = await connected();
    h.activities.set('task-tb-a', [activity()]);
    const result = await h.post('issue', 'a', {
      operation: 'get',
      agent_id: 'agent-a',
      teambition: { project_id: 'project-b', external_id: 'task-tb-a' },
    });
    expect(result.response.status).toBe(403);
    expect(result.body.message).toBe('TB_PROJECT_NOT_AUTHORIZED');
    expect(activityCalls(h)).toHaveLength(0);
  });
});
