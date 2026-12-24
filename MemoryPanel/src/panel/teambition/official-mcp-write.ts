import {
  PanelTeambitionError,
  type TeambitionCommentView,
  type TeambitionDependencyView,
  type TeambitionWriteResult,
  type TeambitionWriteService,
} from './contracts.js';
import {
  attachmentFileName,
  attachmentFileType,
  decodeAttachmentBase64,
  parseTeambitionUploadGrant,
  putTeambitionAttachment,
  type TeambitionAttachmentUploadOptions,
} from './attachment-upload.js';
import { downloadTeambitionAttachment } from './attachment-download.js';
import { isTeambitionFileId, parseTeambitionCommentContent } from './comment-text.js';
import { unwrapTeambitionToolResult } from './official-mcp.js';
import { predecessorsOf, readTeambitionDependencyEdges } from './dependency-graph.js';

export const TEAMBITION_WRITE_TOOLS = new Set([
  'teambition.task.create',
  'teambition.task.update',
  'teambition.task.update-parent',
  'teambition.task.comment',
  'teambition.task.activity',
  'teambition.task.update-status',
  'teambition.task.dependency-create',
  'teambition.task.dependency-query',
]);

/** The official comment tool accepts between 1 and 30 file tokens per call. */
const MAX_COMMENT_FILE_TOKENS = 30;

/**
 * Default write adapter for the official MCP endpoint.
 *
 * The official tools do not accept an `expectedUpdated` precondition. The
 * collaboration service therefore re-reads the task immediately before a
 * write and verifies the result afterwards. That reduces stale writes but is
 * not an atomic compare-and-swap: a remote change between the read and the
 * write can still win, and the read-back reports the mismatch instead of
 * claiming success.
 */
export class OfficialTeambitionWriteService implements TeambitionWriteService {
  constructor(
    private readonly callTool: (
      tool: string,
      args: Record<string, unknown>,
    ) => Promise<unknown>,
   private readonly uploadOptions: TeambitionAttachmentUploadOptions = {},
  ) {}

  async createTask(input: {
    projectId: string;
    content: string;
    note?: string;
    parentTaskId?: string;
  }): Promise<TeambitionWriteResult> {
    return normalizeWrite(
      await this.callTool('teambition.task.create', {
        projectId: input.projectId,
        content: input.content,
        ...(input.note === undefined ? {} : { note: input.note }),
        ...(input.parentTaskId ? { parentTaskId: input.parentTaskId } : {}),
      }),
    );
  }

  async updateTask(input: {
    taskId: string;
    content?: string;
    note?: string;
    parentTaskId?: string | null;
    expectedUpdated: string;
  }): Promise<TeambitionWriteResult> {
    if (input.parentTaskId !== undefined) {
      if (input.parentTaskId === null || !input.parentTaskId) {
        throw new PanelTeambitionError('TB_WRITE_UNSUPPORTED', 501, 'request_failed', {
          reason: 'parent_detach_unsupported',
        });
      }
      if (input.content !== undefined || input.note !== undefined) {
        throw new PanelTeambitionError('TB_WRITE_UNSUPPORTED', 501, 'request_failed', {
          reason: 'parent_update_must_be_standalone',
        });
      }
      return normalizeWrite(
        await this.callTool('teambition.task.update-parent', {
          taskId: input.taskId,
          targetId: input.parentTaskId,
        }),
      );
    }
    return normalizeWrite(
      await this.callTool('teambition.task.update', {
        taskId: input.taskId,
        ...(input.content === undefined ? {} : { content: input.content }),
        ...(input.note === undefined ? {} : { note: input.note }),
      }),
    );
  }

  /**
   * Separate from `updateTask` so the generic update surface cannot carry the
   * executor. The official API has no compare-and-swap precondition; callers
   * must verify the live task immediately before and after this call.
   */
  async assignExecutor(input: {
    taskId: string;
    executorId: string;
    expectedUpdated: string;
  }): Promise<TeambitionWriteResult> {
    return normalizeWrite(
      await this.callTool('teambition.task.update', {
        taskId: input.taskId,
        executorId: input.executorId,
      }),
    );
  }

  /**
   * Separate from `updateTask` so the generic update surface cannot carry the
   * schedule field. The official API has no compare-and-swap precondition;
   * callers must verify the live task immediately before and after this call.
   */
  async setStartDate(input: {
    taskId: string;
    startDate: string;
    expectedUpdated: string;
  }): Promise<TeambitionWriteResult> {
    return normalizeWrite(
      await this.callTool('teambition.task.update', {
        taskId: input.taskId,
        startDate: input.startDate,
      }),
    );
  }

  /**
   * Separate from `updateTask` so the generic update surface cannot carry the
   * schedule field. The official API has no compare-and-swap precondition;
   * callers must verify the live task immediately before and after this call.
   */
  async setDueDate(input: {
    taskId: string;
    dueDate: string;
    expectedUpdated: string;
  }): Promise<TeambitionWriteResult> {
    return normalizeWrite(
      await this.callTool('teambition.task.update', {
        taskId: input.taskId,
        dueDate: input.dueDate,
      }),
    );
  }

  async commentTask(input: {
    taskId: string;
    content: string;
    fileTokens?: string[];
    expectedUpdated?: string;
  }): Promise<TeambitionWriteResult> {
    const fileTokens =
      input.fileTokens === undefined ? undefined : normalizeFileTokens(input.fileTokens);
    return normalizeWrite(
      await this.callTool('teambition.task.comment', {
        taskId: input.taskId,
        content: input.content,
        ...(fileTokens === undefined ? {} : { fileTokens }),
      }),
    );
  }

  async readComments(taskId: string): Promise<TeambitionCommentView[]> {
    const comments: TeambitionCommentView[] = [];
    const seenIds = new Set<string>();
    const seenTokens = new Set<string>();
    let pageToken: string | undefined;
    let pages = 0;
    for (;;) {
      const payload = unwrapTeambitionToolResult(
        await this.callTool('teambition.task.activity', {
          taskId,
          // The upstream default can still mix in activities such as create.
          // Ask for comments and filter again before trusting a row.
          actions: 'comment',
          pageSize: 100,
          ...(pageToken === undefined ? {} : { pageToken }),
        }),
      );
      if (payload.error === 'unsupported') {
        throw new PanelTeambitionError('TB_RECONCILIATION_UNSUPPORTED', 409);
      }
      if (payload.error) throw new PanelTeambitionError('TB_WRITE_FAILED', 502);
      assertToolSuccess(payload);
      if (!Array.isArray(payload.result)) {
        throw new PanelTeambitionError('TB_MCP_INVALID_RESPONSE', 502);
      }
      const next = payload.nextPageToken;
      if (next !== undefined && next !== null && next !== '') {
        if (typeof next !== 'string') {
          throw new PanelTeambitionError('TB_MCP_INVALID_RESPONSE', 502);
        }
        if (payload.result.length === 0) {
          throw new PanelTeambitionError('TB_GRAPH_INCOMPLETE', 409, 'request_failed', {
            reason: 'empty_comment_page',
          });
        }
        if (seenTokens.has(next)) {
          throw new PanelTeambitionError('TB_GRAPH_INCOMPLETE', 409, 'request_failed', {
            reason: 'comment_pagination_loop',
          });
        }
      }
      pages += 1;
      if (pages > 100) {
        throw new PanelTeambitionError('TB_GRAPH_INCOMPLETE', 409, 'request_failed', {
          reason: 'comment_page_limit',
        });
      }
      for (const [index, item] of payload.result.entries()) {
        const activity = item as Record<string, unknown>;
        if (!activity || typeof activity !== 'object' || Array.isArray(activity)) {
          throw invalidComment(index);
        }
        // Never treat create/update/status activities as comments, even when
        // the upstream ignores the actions filter.
        if (activity.action !== 'comment') continue;
        const id = activity.id;
        const content = activity.content;
        const authorId = activity.creatorId;
        const createdAt = activity.createTime;
        const boundToObjectId = activity.boundToObjectId;
        const boundToObjectType = activity.boundToObjectType;
        if (
          typeof id !== 'string' ||
          !id ||
          typeof content !== 'string' ||
          typeof authorId !== 'string' ||
          typeof createdAt !== 'string' ||
          boundToObjectId !== taskId ||
          boundToObjectType !== 'task'
        ) {
          throw invalidComment(index);
        }
        if (seenIds.has(id)) {
          throw new PanelTeambitionError('TB_MCP_INVALID_RESPONSE', 502, 'request_failed', {
            index,
            reason: 'duplicate_comment_id',
            comment_id: id,
          });
        }
        seenIds.add(id);
        const official = parseTeambitionCommentContent(content);
        comments.push({
          id,
          taskId,
          authorId,
          content,
          createdAt,
          // Only an official envelope carries files; plain text has none.
          // Bare ids stay unresolved here so that reading a task never turns
          // into a file query for every historical comment.
          ...(official
            ? { files: official.files, ...(official.fileIds ? { fileIds: official.fileIds } : {}) }
            : {}),
        });
      }
      if (next === undefined || next === null || next === '') break;
      seenTokens.add(next);
      pageToken = next;
    }
    return comments;
  }

  /**
   * Metadata of the files one comment carries. The live activity feed lists
   * them as bare ids, so they are read with `teambition.task.file-query` for
   * that comment only. Only requested ids are accepted, and only id, name
   * and size leave this method: signed links and other fields are dropped.
   * The live query reports both name and size; a row without them cannot be
   * matched by name and size and is left out, so the image stays unverified.
   */
  async readCommentFiles(
    taskId: string,
    commentId: string,
    fileIds: string[],
  ): Promise<NonNullable<TeambitionCommentView['files']>> {
    const wanted = [...new Set(fileIds.filter(isTeambitionFileId))];
    if (!wanted.length) return [];
    return this.queryCommentFiles(taskId, commentId, wanted, false);
  }

  private async queryCommentFiles(
    taskId: string,
    commentId: string,
    wanted: string[],
    needSign: boolean,
  ): Promise<Array<NonNullable<TeambitionCommentView['files']>[number] & { downloadUrl?: string }>> {
    const payload = unwrapTeambitionToolResult(
      await this.callTool('teambition.task.file-query', {
        taskId,
        activityId: commentId,
        fileIds: wanted.join(','),
        needSign,
      }),
    );
    assertToolSuccess(payload);
    const result = payload.result;
    if (!Array.isArray(result)) {
      throw new PanelTeambitionError('TB_MCP_INVALID_RESPONSE', 502, 'request_failed', {
        reason: 'file_query_result_invalid',
      });
    }
    const files: Array<NonNullable<TeambitionCommentView['files']>[number] & { downloadUrl?: string }> = [];
    const seen = new Set<string>();
    for (const item of result) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const file = item as Record<string, unknown>;
      const id = file.id;
      if (typeof id !== 'string' || !wanted.includes(id) || seen.has(id)) continue;
      const name = [file.fileName, file.name].find(
        (value): value is string => typeof value === 'string' && value.trim() !== '',
      );
      const size = [file.fileSize, file.size].find(
        (value): value is number =>
          typeof value === 'number' && Number.isSafeInteger(value) && value >= 0,
      );
      if (name === undefined || size === undefined) continue;
      seen.add(id);
      const mimeType = [file.mimeType, file.contentType].find(
        (value): value is string => typeof value === 'string' && value.trim() !== '',
      );
      const downloadUrl = file.downloadUrl;
      files.push({
        id,
        name,
        size,
        ...(mimeType === undefined ? {} : { mimeType: mimeType.trim().toLowerCase() }),
        ...(needSign && typeof downloadUrl === 'string' ? { downloadUrl } : {}),
      });
    }
    return files;
  }

  async readDependencies(taskId: string): Promise<TeambitionDependencyView[]> {
    const edges = await readTeambitionDependencyEdges(this.callTool, [taskId]);
    return predecessorsOf(edges, taskId).map((edge) => ({
      taskId,
      dependsOnTaskId: edge.fromId,
    }));
  }

  async updateStatus(input: {
    taskId: string;
    statusId: string;
    expectedUpdated: string;
  }): Promise<TeambitionWriteResult> {
    return normalizeWrite(
      await this.callTool('teambition.task.update-status', {
        taskId: input.taskId,
        taskflowstatusId: input.statusId,
      }),
    );
  }

  async createDependency(input: {
    taskId: string;
    dependsOnTaskId: string;
    expectedUpdated?: string;
  }): Promise<TeambitionWriteResult> {
    return normalizeWrite(
      await this.callTool('teambition.task.dependency-create', {
        fromTaskId: input.dependsOnTaskId,
        toTaskId: input.taskId,
        kind: 'F->S',
      }),
    );
  }

  /**
   * Upload one file for a task comment through the official tools:
   * `upload-token-create`, one restricted PUT, then return the token for
   * `commentTask({ fileTokens })`. Nothing is attached until that comment is
   * written, so the caller must verify the comment's files on read-back.
   */
  async uploadAttachment(input: {
    taskId: string;
    name: string;
    dataBase64: string;
    mimeType?: string;
  }): Promise<TeambitionWriteResult> {
    const name = attachmentFileName(input.name);
    const data = decodeAttachmentBase64(input.dataBase64, this.uploadOptions.maxBytes);
    const fileType = attachmentFileType(name, input.mimeType);
    const payload = unwrapTeambitionToolResult(
      await this.callTool('teambition.task.upload-token-create', {
        taskId: input.taskId,
        fileName: name,
        fileSize: data.byteLength,
        fileType,
      }),
    );
    assertToolSuccess(payload);
    const grant = parseTeambitionUploadGrant(payload, fileType);
    await putTeambitionAttachment(grant, data, this.uploadOptions);
    return {
      taskId: input.taskId,
      fileToken: grant.fileToken,
      // Deliberately excludes the grant: no token, URL, form data or object key.
      raw: { taskId: input.taskId, fileName: name, fileSize: data.byteLength, fileType, uploaded: true },
    };
  }

  async readAttachment(input: {
    taskId: string;
    activityId: string;
    fileId: string;
  }): Promise<{
    data: Uint8Array<ArrayBuffer>;
    name: string;
    size: number;
    mimeType: string;
  }> {
    if (!isTeambitionFileId(input.fileId)) {
      throw new PanelTeambitionError('TB_ATTACHMENT_INVALID', 400);
    }
    const comments = await this.readComments(input.taskId);
    const comment = comments.find((candidate) => candidate.id === input.activityId);
    const belongs = comment?.fileIds?.includes(input.fileId) ||
      comment?.files?.some((file) => file.id === input.fileId);
    if (!comment || !belongs) {
      throw new PanelTeambitionError('TB_ATTACHMENT_NOT_FOUND', 404);
    }
    let files: Awaited<ReturnType<OfficialTeambitionWriteService['queryCommentFiles']>>;
    try {
      files = await this.queryCommentFiles(
        input.taskId,
        input.activityId,
        [input.fileId],
        true,
      );
    } catch (error) {
      if (
        error instanceof PanelTeambitionError &&
        ['TB_AUTH_REQUIRED', 'TB_AUTH_REJECTED', 'TB_NOT_CONNECTED'].includes(error.code)
      ) {
        throw error;
      }
      throw new PanelTeambitionError('TB_ATTACHMENT_DOWNLOAD_REJECTED', 502, 'request_failed', {
        reason: 'file_query_failed',
      });
    }
    const file = files.find((candidate) => candidate.id === input.fileId);
    if (!file || file.size === undefined || !file.mimeType || !file.downloadUrl) {
      throw new PanelTeambitionError('TB_ATTACHMENT_NOT_FOUND', 404);
    }
    const size = file.size;
    const mimeType = file.mimeType;
    const downloadUrl = file.downloadUrl;
    return downloadTeambitionAttachment(
      { ...file, size, mimeType, downloadUrl },
      this.uploadOptions,
    );
  }
}

function normalizeWrite(raw: unknown): TeambitionWriteResult {
  const payload = unwrapTeambitionToolResult(raw);
  assertToolSuccess(payload);
  const commentId = payload.commentId ?? payload.id;
  const providerResult =
    payload.providerResult && typeof payload.providerResult === 'object'
      ? (payload.providerResult as Record<string, unknown>)
      : null;
  const fieldsPhase = Array.isArray(payload.phases)
    ? payload.phases.find((phase) => {
        if (!phase || typeof phase !== 'object') return false;
        return (phase as Record<string, unknown>).name === 'fields';
      })
    : undefined;
  const fieldsResult =
    fieldsPhase && typeof fieldsPhase === 'object'
      ? (fieldsPhase as { result?: Record<string, unknown> }).result
      : undefined;
  const updated =
    typeof payload.updated === 'string'
      ? payload.updated
      : typeof providerResult?.updated === 'string'
        ? providerResult.updated
        : typeof fieldsResult?.updated === 'string'
          ? fieldsResult.updated
          : undefined;
  return {
    ...(typeof payload.taskId === 'string' ? { taskId: payload.taskId } : {}),
    ...(typeof commentId === 'string' ? { commentId } : {}),
    ...(updated === undefined ? {} : { updated }),
    ...(typeof payload.attachmentId === 'string' ? { attachmentId: payload.attachmentId } : {}),
    ...(typeof payload.url === 'string' ? { url: payload.url } : {}),
    raw: payload,
  };
}

/**
 * Statuses Teambition currently lets this task move to, as the official
 * `tfs-available` tool reports them. Only ids leave this function. A status
 * definition Teambition marks as deleted is not an option, and a current
 * status marked deleted says the task's status no longer exists.
 */
export async function readTeambitionAvailableStatuses(
  callTool: (tool: string, args: Record<string, unknown>) => Promise<unknown>,
  taskId: string,
): Promise<{
  currentStatusId: string;
  /** `true` when Teambition marks the task's current status as deleted. */
  currentStatusDeleted: boolean;
  statusIds: string[];
}> {
  const payload = unwrapTeambitionToolResult(
    await callTool('teambition.task.tfs-available', { taskId }),
  );
  assertToolSuccess(payload);
  const current = statusDefinition(payload.currentStatus, 'currentStatus');
  const result = payload.result;
  if (!Array.isArray(result)) {
    throw new PanelTeambitionError('TB_MCP_INVALID_RESPONSE', 502, 'request_failed', {
      reason: 'tfs_available_result_invalid',
    });
  }
  const statusIds: string[] = [];
  for (const [index, item] of result.entries()) {
    const definition = statusDefinition(item, `result.${index}`);
    if (definition.deleted) continue;
    if (!statusIds.includes(definition.id)) statusIds.push(definition.id);
  }
  return {
    currentStatusId: current.id,
    currentStatusDeleted: current.deleted,
    statusIds,
  };
}

function statusDefinition(value: unknown, field: string): { id: string; deleted: boolean } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new PanelTeambitionError('TB_MCP_INVALID_RESPONSE', 502, 'request_failed', {
      field,
      reason: 'tfs_available_status_invalid',
    });
  }
  const definition = value as Record<string, unknown>;
  const id = definition.id;
  const isDeleted = definition.isDeleted;
  // A status without an id cannot be selected or compared, and a flag of
  // another type cannot be trusted; both make the whole response unusable.
  if (
    typeof id !== 'string' ||
    !id ||
    id.length > 200 ||
    (isDeleted !== undefined && typeof isDeleted !== 'boolean')
  ) {
    throw new PanelTeambitionError('TB_MCP_INVALID_RESPONSE', 502, 'request_failed', {
      field,
      reason: 'tfs_available_status_invalid',
    });
  }
  return { id, deleted: isDeleted === true };
}

/** Map the official error envelope to Panel codes and reject non-200 codes. */
function assertToolSuccess(payload: Record<string, unknown>): void {
  const error = payload.error;
  if (typeof error === 'string') {
    if (error === 'version_conflict') {
      throw new PanelTeambitionError('TB_REMOTE_CHANGED', 409, 'request_failed', {
        current_updated: typeof payload.currentUpdated === 'string' ? payload.currentUpdated : null,
      });
    }
    if (error === 'unsupported') throw new PanelTeambitionError('TB_WRITE_UNSUPPORTED', 501);
    if (error === 'not_found') throw new PanelTeambitionError('TB_TASK_NOT_FOUND', 404);
    if (error === 'permission_denied') throw new PanelTeambitionError('TB_WRITE_REJECTED', 403);
    throw new PanelTeambitionError('TB_WRITE_FAILED', 502);
  }
  if (payload.code !== undefined && payload.code !== 200) {
    throw new PanelTeambitionError('TB_WRITE_FAILED', 502);
  }
}

function normalizeFileTokens(tokens: string[]): string[] {
  if (
    tokens.length === 0 ||
    tokens.length > MAX_COMMENT_FILE_TOKENS ||
    tokens.some((token) => typeof token !== 'string' || !token || token.length > 8192)
  ) {
    throw new PanelTeambitionError('TB_ATTACHMENT_INVALID', 400, 'request_failed', {
      reason: 'file_tokens_invalid',
    });
  }
  return [...tokens];
}

function invalidComment(index: number): PanelTeambitionError {
  return new PanelTeambitionError('TB_MCP_INVALID_RESPONSE', 502, 'request_failed', {
    index,
    reason: 'comment_activity_invalid',
  });
}
