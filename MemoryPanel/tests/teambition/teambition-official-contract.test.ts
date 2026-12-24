import { describe, expect, it } from 'vitest';
import {
  parseTeambitionDependencyEdge,
  readTeambitionDependencyEdges,
} from '../../src/panel/teambition/dependency-graph.js';
import { OfficialTeambitionWriteService } from '../../src/panel/teambition/official-mcp-write.js';

function toolResult(structuredContent: Record<string, unknown>) {
  return { structuredContent };
}

function commentActivity(overrides: Record<string, unknown> = {}) {
  return {
    id: 'comment-1',
    action: 'comment',
    boundToObjectId: 'task-1',
    boundToObjectType: 'task',
    content: 'hello',
    message: '',
    creatorId: 'tb-a',
    createTime: '2026-12-18T08:00:00.000Z',
    updateTime: '2026-12-18T08:00:00.000Z',
    ...overrides,
  };
}

describe('official Teambition MCP contract', () => {
  it('reads every activity page, asks for comments, and ignores other activities', async () => {
    const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
    const service = new OfficialTeambitionWriteService(async (tool, args) => {
      calls.push({ tool, args });
      if (args.pageToken === undefined) {
        return toolResult({
          result: [
            commentActivity(),
            commentActivity({
              id: 'activity-create',
              action: 'create',
              content: '',
              message: 'created',
            }),
          ],
          nextPageToken: '20',
        });
      }
      return toolResult({
        result: [
          commentActivity({ id: 'comment-2', content: 'second' }),
          commentActivity({ id: 'activity-update', action: 'update.content' }),
        ],
        nextPageToken: '',
      });
    });

    const comments = await service.readComments('task-1');
    expect(comments).toEqual([
      {
        id: 'comment-1',
        taskId: 'task-1',
        authorId: 'tb-a',
        content: 'hello',
        createdAt: '2026-12-18T08:00:00.000Z',
      },
      expect.objectContaining({ id: 'comment-2', content: 'second' }),
    ]);
    expect(calls).toEqual([
      {
        tool: 'teambition.task.activity',
        args: { taskId: 'task-1', actions: 'comment', pageSize: 100 },
      },
      {
        tool: 'teambition.task.activity',
        args: {
          taskId: 'task-1',
          actions: 'comment',
          pageSize: 100,
          pageToken: '20',
        },
      },
    ]);
  });

  it('fails closed on malformed comment activities and broken pagination', async () => {
    const malformed = new OfficialTeambitionWriteService(async () =>
      toolResult({
        result: [commentActivity({ content: { comment: 'not a string' } })],
        nextPageToken: '',
      }),
    );
    await expect(malformed.readComments('task-1')).rejects.toMatchObject({
      code: 'TB_MCP_INVALID_RESPONSE',
    });

    const repeated = new OfficialTeambitionWriteService(async () =>
      toolResult({ result: [commentActivity()], nextPageToken: '0' }),
    );
    await expect(repeated.readComments('task-1')).rejects.toMatchObject({
      code: 'TB_GRAPH_INCOMPLETE',
      details: { reason: 'comment_pagination_loop' },
    });

    const empty = new OfficialTeambitionWriteService(async (_tool, args) =>
      toolResult({
        result: args.pageToken === undefined ? [commentActivity()] : [],
        nextPageToken: '20',
      }),
    );
    await expect(empty.readComments('task-1')).rejects.toMatchObject({
      code: 'TB_GRAPH_INCOMPLETE',
      details: { reason: 'empty_comment_page' },
    });
  });

  it('reads every dependency page and preserves predecessor/successor direction', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const service = new OfficialTeambitionWriteService(async (_tool, args) => {
      calls.push(args);
      if (args.pageToken === undefined) {
        return toolResult({
          result: [
            {
              id: 'dep-1',
              fromId: 'predecessor',
              toId: 'task-1',
              kind: 'F->S',
            },
          ],
          nextPageToken: '50',
        });
      }
      return toolResult({
        result: [
          {
            id: 'dep-2',
            fromId: 'task-1',
            toId: 'successor',
            kind: 'S->F',
          },
        ],
        nextPageToken: '',
      });
    });

    const edges = await readTeambitionDependencyEdges(service['callTool'], ['task-1']);
    expect(edges).toEqual([
      { id: 'dep-1', fromId: 'predecessor', toId: 'task-1', kind: 'F->S' },
      { id: 'dep-2', fromId: 'task-1', toId: 'successor', kind: 'S->F' },
    ]);
    expect(await service.readDependencies('task-1')).toEqual([
      { taskId: 'task-1', dependsOnTaskId: 'predecessor' },
    ]);
    expect(calls[0]).toMatchObject({
      taskId: 'task-1',
      includeArchived: true,
      pageSize: 100,
    });
  });

  it('rejects malformed dependencies, self edges and repeated page tokens', async () => {
    expect(() =>
      parseTeambitionDependencyEdge({
        id: 'dep-bad',
        fromId: 'task-1',
        toId: 'task-2',
        kind: 'finish-to-start',
      }),
    ).toThrow(expect.objectContaining({ code: 'TB_MCP_INVALID_RESPONSE' }));
    expect(() =>
      parseTeambitionDependencyEdge({
        id: 'dep-self',
        fromId: 'task-1',
        toId: 'task-1',
        kind: 'F->S',
      }),
    ).toThrow(expect.objectContaining({ code: 'TB_MCP_INVALID_RESPONSE' }));

    const repeated = async () =>
      toolResult({
        result: [
          {
            id: 'dep-repeat',
            fromId: 'task-2',
            toId: 'task-1',
            kind: 'F->S',
          },
        ],
        nextPageToken: '0',
      });
    await expect(
      readTeambitionDependencyEdges(repeated, ['task-1']),
    ).rejects.toMatchObject({
      code: 'TB_GRAPH_INCOMPLETE',
      details: { reason: 'dependency_pagination_loop' },
    });
  });

  it('sends only official write arguments and maps the official comment id', async () => {
    const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
    const service = new OfficialTeambitionWriteService(async (tool, args) => {
      calls.push({ tool, args });
      if (tool === 'teambition.task.comment') {
        return toolResult({
          id: 'comment-official-id',
          creatorId: 'tb-a',
          boundToObjectId: 'task-1',
          boundToObjectType: 'task',
          createTime: '2026-12-18T08:00:00.000Z',
          content: { title: '', comment: 'hello' },
        });
      }
      if (tool === 'teambition.task.update-status') {
        return toolResult({
          taskId: 'task-1',
          updatedFields: ['status'],
          providerResult: { taskflowstatusId: 'status-1', updated: 'v2' },
        });
      }
      if (tool === 'teambition.task.dependency-create') {
        return toolResult({
          result: {
            id: 'dep-1',
            fromId: 'task-2',
            toId: 'task-1',
            kind: 'F->S',
          },
        });
      }
      return toolResult({
        taskId: 'task-1',
        phases: [{ name: 'fields', result: { updated: 'v1' } }],
      });
    });

    const fields = await service.updateTask({
      taskId: 'task-1',
      content: 'title',
      expectedUpdated: 'must-not-be-sent',
    });
    expect(fields.updated).toBe('v1');
    await service.updateTask({
      taskId: 'task-1',
      parentTaskId: 'parent-1',
      expectedUpdated: 'must-not-be-sent',
    });
    await service.updateStatus({
      taskId: 'task-1',
      statusId: 'status-1',
      expectedUpdated: 'must-not-be-sent',
    });
    const comment = await service.commentTask({
      taskId: 'task-1',
      content: 'hello',
      expectedUpdated: 'must-not-be-sent',
    });
    await service.createDependency({
      taskId: 'task-1',
      dependsOnTaskId: 'task-2',
      expectedUpdated: 'must-not-be-sent',
    });

    expect(comment.commentId).toBe('comment-official-id');
    expect(calls.map((call) => call.args)).toEqual([
      { taskId: 'task-1', content: 'title' },
      { taskId: 'task-1', targetId: 'parent-1' },
      { taskId: 'task-1', taskflowstatusId: 'status-1' },
      { taskId: 'task-1', content: 'hello' },
      { fromTaskId: 'task-2', toTaskId: 'task-1', kind: 'F->S' },
    ]);
  });

  it('sends an executor assignment with only the official task update arguments', async () => {
    const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
    const service = new OfficialTeambitionWriteService(async (tool, args) => {
      calls.push({ tool, args });
      return toolResult({
        taskId: 'task-1',
        phases: [{ name: 'fields', result: { updated: 'v2' } }],
      });
    });
    const result = await service.assignExecutor({
      taskId: 'task-1',
      executorId: 'tb-a',
      expectedUpdated: 'must-not-be-sent',
    });

    expect(result.updated).toBe('v2');
    expect(calls).toEqual([
      {
        tool: 'teambition.task.update',
        args: { taskId: 'task-1', executorId: 'tb-a' },
      },
    ]);
  });

  it('sends a startDate assignment with only the official task update arguments', async () => {
    const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
    const service = new OfficialTeambitionWriteService(async (tool, args) => {
      calls.push({ tool, args });
      return toolResult({
        taskId: 'task-1',
        phases: [{ name: 'fields', result: { updated: 'v3' } }],
      });
    });
    const result = await service.setStartDate({
      taskId: 'task-1',
      startDate: '2026-12-23T06:00:00.000Z',
      expectedUpdated: 'must-not-be-sent',
    });

    expect(result.updated).toBe('v3');
    expect(calls).toEqual([
      {
        tool: 'teambition.task.update',
        args: { taskId: 'task-1', startDate: '2026-12-23T06:00:00.000Z' },
      },
    ]);
  });

  it('sends a dueDate assignment with only the official task update arguments', async () => {
    const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
    const service = new OfficialTeambitionWriteService(async (tool, args) => {
      calls.push({ tool, args });
      return toolResult({
        taskId: 'task-1',
        phases: [{ name: 'fields', result: { updated: 'v4' } }],
      });
    });
    const result = await service.setDueDate({
      taskId: 'task-1',
      dueDate: '2026-12-24T06:40:00.000Z',
      expectedUpdated: 'must-not-be-sent',
    });

    expect(result.updated).toBe('v4');
    expect(calls).toEqual([
      {
        tool: 'teambition.task.update',
        args: { taskId: 'task-1', dueDate: '2026-12-24T06:40:00.000Z' },
      },
    ]);
  });

  it('rejects detaching or mixing a parent update before calling the MCP', async () => {
    let calls = 0;
    const service = new OfficialTeambitionWriteService(async () => {
      calls += 1;
      return toolResult({});
    });

    await expect(
      service.updateTask({
        taskId: 'task-1',
        parentTaskId: null,
        expectedUpdated: 'v1',
      }),
    ).rejects.toMatchObject({
      code: 'TB_WRITE_UNSUPPORTED',
      details: { reason: 'parent_detach_unsupported' },
    });
    await expect(
      service.updateTask({
        taskId: 'task-1',
        parentTaskId: 'parent-1',
        content: 'must-not-be-sent',
        expectedUpdated: 'v1',
      }),
    ).rejects.toMatchObject({
      code: 'TB_WRITE_UNSUPPORTED',
      details: { reason: 'parent_update_must_be_standalone' },
    });
    expect(calls).toBe(0);
  });

  it('refuses an invalid attachment identity before calling any tool', async () => {
    let calls = 0;
    const service = new OfficialTeambitionWriteService(async () => {
      calls += 1;
      return toolResult({});
    });
    await expect(service.readAttachment({
      taskId: 'task-1',
      activityId: 'activity-1',
      fileId: 'attachment-1',
    })).rejects.toMatchObject({
      code: 'TB_ATTACHMENT_INVALID',
    });
    expect(calls).toBe(0);
  });

  it('rejects a non-200 upstream code instead of treating the payload as success', async () => {
    const service = new OfficialTeambitionWriteService(async () =>
      toolResult({ code: 500, errorMessage: 'failed', result: [] }),
    );
    await expect(service.readComments('task-1')).rejects.toMatchObject({
      code: 'TB_WRITE_FAILED',
    });
    await expect(
      service.commentTask({ taskId: 'task-1', content: 'hello' }),
    ).rejects.toMatchObject({ code: 'TB_WRITE_FAILED' });
  });
});
