import { TaskSourceError } from "../types.js";
import {
  createTbMcpCaller,
  isRecord,
  toSafeUpstreamError,
  unwrapTbToolResult,
} from "./mcp.js";
import type {
  TbAuthorization,
  TbGrantResolver,
  TbMcpCaller,
  TbProject,
  TbQueryLimits,
  TbQueryScope,
  TbReadOnlyTool,
  TbTaskDetail,
  TbTaskPage,
  TbTaskRef,
  TbTaskSnapshot,
  TbUser,
} from "./types.js";

const DEFAULT_LIMITS: TbQueryLimits = {
  maxPageSize: 100,
  maxPages: 20,
  maxItems: 1000,
  maxPageTokenLength: 2000,
};

const LIMIT_BOUNDS = {
  maxPageSize: [1, 500],
  maxPages: [1, 100],
  maxItems: [1, 10000],
  maxPageTokenLength: [1, 4000],
} as const;

const DEFAULT_PAGE_SIZE = 50;
/** Allow normal line breaks and tabs in text, reject other control characters. */
const FORBIDDEN_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

export class TbQueryService {
  private readonly authorization: TbAuthorization;
  private readonly allowedProjectIds: Set<string>;
  private readonly limits: TbQueryLimits;

  constructor(
    private readonly caller: TbMcpCaller,
    authorization: TbAuthorization,
    limits: Partial<TbQueryLimits> = {},
  ) {
    if (typeof caller !== "function") {
      throw new TaskSourceError("tb_caller_invalid", "Teambition MCP caller is not callable");
    }
    this.authorization = validateAuthorization(authorization);
    this.allowedProjectIds = new Set(this.authorization.projectIds);
    this.limits = resolveLimits(limits);
  }

  /** Verify the credential belongs to the granted organization and user. */
  async whoAmI(): Promise<TbUser> {
    const payload = await this.call("teambition.user.me", {});
    const organizationId = requireNonEmptyString(payload, "orgId");
    const userId = requireNonEmptyString(payload, "userId");
    const isDisabled = requireBoolean(payload, "isDisabled");
    if (organizationId !== this.authorization.organizationId) {
      throw new TaskSourceError("tb_org_mismatch", "Teambition organization is not authorized for this team");
    }
    if (userId !== this.authorization.tbUserId) {
      throw new TaskSourceError("tb_user_mismatch", "Teambition user is not the user of this grant");
    }
    if (isDisabled) {
      throw new TaskSourceError("tb_user_disabled", "Teambition user is disabled");
    }
    return { organizationId, userId, isDisabled: false };
  }

  async getProject(projectId: string): Promise<TbProject> {
    this.assertAuthorizedProject(projectId);
    await this.whoAmI();
    return this.fetchProject(projectId);
  }

  private async fetchProject(projectId: string): Promise<TbProject> {
    const payload = await this.call("teambition.project.query", { projectId });
    const rows = requireArray(payload, "result", 100);
    if (rows.length === 0) {
      throw new TaskSourceError("tb_project_not_found", "Teambition project was not found");
    }
    if (rows.length > 1) {
      throw new TaskSourceError("tb_project_ambiguous", "Teambition returned multiple projects for one id");
    }
    const row = requireRecord(rows[0]);
    const id = requireNonEmptyString(row, "id");
    const organizationId = requireNonEmptyString(row, "organizationId");
    const isArchived = requireBoolean(row, "isArchived");
    const isSuspended = requireBoolean(row, "isSuspended");
    const name = requireNonEmptyString(row, "name", 1000);
    const uniqueIdPrefix = requireString(row, "uniqueIdPrefix", 100);
    if (id !== projectId || organizationId !== this.authorization.organizationId) {
      throw new TaskSourceError("tb_project_mismatch", "Teambition project does not match the authorized scope");
    }
    if (isArchived || isSuspended) {
      throw new TaskSourceError("tb_project_unavailable", "Teambition project is archived or suspended");
    }
    return { id, organizationId, name, uniqueIdPrefix, isArchived: false, isSuspended: false };
  }

  async listTasks(
    projectId: string,
    page: { pageSize?: number; pageToken?: string } = {},
  ): Promise<TbTaskPage> {
    this.assertAuthorizedProject(projectId);
    const pageSize = this.resolvePageSize(page.pageSize);
    const pageToken = this.resolvePageToken(page.pageToken);
    await this.whoAmI();
    const result = await this.fetchTaskPage(projectId, pageSize, pageToken);
    return { ...result, pages: 1, truncated: false };
  }

  async listAllTasks(
    projectId: string,
    options: { pageSize?: number } = {},
  ): Promise<TbTaskPage> {
    this.assertAuthorizedProject(projectId);
    const pageSize = this.resolvePageSize(options.pageSize);
    await this.whoAmI();

    const items: TbTaskRef[] = [];
    const seenTaskIds = new Set<string>();
    const seenPageTokens = new Set<string>();
    let pageToken: string | undefined;
    let pages = 0;
    let nextPageToken: string | null = null;
    let truncated = false;

    while (pages < this.limits.maxPages) {
      const page = await this.fetchTaskPage(projectId, pageSize, pageToken);
      pages += 1;
      nextPageToken = page.nextPageToken;
      if (nextPageToken !== null && seenPageTokens.has(nextPageToken)) {
        throw new TaskSourceError("tb_pagination_loop", "Teambition repeated a pagination token");
      }
      if (nextPageToken !== null) seenPageTokens.add(nextPageToken);
      for (const item of page.items) {
        if (seenTaskIds.has(item.id)) {
          throw new TaskSourceError("tb_duplicate_task", "Teambition returned duplicate tasks across pages");
        }
        seenTaskIds.add(item.id);
        if (items.length < this.limits.maxItems) items.push(item);
        else truncated = true;
      }
      if (nextPageToken === null) break;
      if (truncated || items.length >= this.limits.maxItems) {
        truncated = true;
        break;
      }
      pageToken = nextPageToken;
    }

    if (pages >= this.limits.maxPages && nextPageToken !== null) truncated = true;
    return {
      items,
      nextPageToken: truncated ? nextPageToken : null,
      hasMore: truncated,
      truncated,
      pages,
    };
  }

  async getTask(taskId: string, expected?: TbTaskSnapshot): Promise<TbTaskDetail> {
    const id = requireRequestId(taskId);
    if (expected) this.assertAuthorizedProject(expected.projectId);
    await this.whoAmI();
    const payload = await this.call("teambition.task.query", { taskId: id });
    const rows = requireArray(payload, "result", 100);
    if (rows.length === 0) {
      throw new TaskSourceError("tb_task_not_found", "Teambition task was not found");
    }
    if (rows.length > 1) {
      throw new TaskSourceError("tb_task_ambiguous", "Teambition returned multiple tasks for one id");
    }
    const row = requireRecord(rows[0]);
    const recordId = requireNonEmptyString(row, "id");
    const returnedTaskId = requireNonEmptyString(row, "taskId");
    const projectId = requireNonEmptyString(row, "projectId");
    if (returnedTaskId !== id || recordId !== returnedTaskId) {
      throw new TaskSourceError("tb_task_mismatch", "Teambition returned a different task");
    }
    this.assertAuthorizedProject(projectId);
    // Binding must not target a task whose project is archived or suspended.
    await this.fetchProject(projectId);
    const detail = parseTaskDetail(row, recordId, returnedTaskId, projectId);
    if (detail.isArchived === true) {
      throw new TaskSourceError("tb_task_unavailable", "Teambition task is archived");
    }

    if (expected) {
      if (expected.taskId !== returnedTaskId || expected.projectId !== projectId) {
        throw new TaskSourceError("tb_detail_mismatch", "Teambition task does not match the selected task");
      }
      if (expected.id !== undefined && expected.id !== recordId) {
        throw new TaskSourceError("tb_detail_mismatch", "Teambition task record changed");
      }
      if (
        expected.uniqueId !== undefined &&
        expected.uniqueId !== detail.uniqueId
      ) {
        throw new TaskSourceError("tb_detail_mismatch", "Teambition task unique id changed");
      }
      if (
        expected.updated !== undefined &&
        expected.updated !== detail.updated
      ) {
        throw new TaskSourceError("tb_detail_changed", "Teambition task changed since it was listed");
      }
    }
    return detail;
  }

  private assertAuthorizedProject(projectId: string): void {
    if (!isResourceId(projectId) || !this.allowedProjectIds.has(projectId)) {
      throw new TaskSourceError("tb_project_not_authorized", "Teambition project is not authorized for this team");
    }
  }

  private resolvePageSize(value: number | undefined): number {
    if (value === undefined) return Math.min(DEFAULT_PAGE_SIZE, this.limits.maxPageSize);
    if (!Number.isInteger(value) || value < 1 || value > this.limits.maxPageSize) {
      throw new TaskSourceError("tb_invalid_page_size", "Teambition page size is invalid");
    }
    return value;
  }

  private resolvePageToken(value: string | undefined): string | undefined {
    if (value === undefined || value === "") return undefined;
    if (typeof value !== "string" || !value.trim() || value.length > this.limits.maxPageTokenLength) {
      throw new TaskSourceError("tb_invalid_page_token", "Teambition page token is invalid");
    }
    return value;
  }

  private async fetchTaskPage(
    projectId: string,
    pageSize: number,
    pageToken: string | undefined,
  ): Promise<{ items: TbTaskRef[]; nextPageToken: string | null; hasMore: boolean }> {
    const args: Record<string, unknown> = { projectId, pageSize };
    if (pageToken !== undefined) args.pageToken = pageToken;
    const payload = await this.call("teambition.project.task-query", args);
    if (payload.code !== undefined && payload.code !== 200) {
      throw new TaskSourceError("tb_upstream_error", "Teambition returned a non-200 response");
    }
    const rows = requireArray(payload, "result", pageSize);
    const items = rows.map((row) => parseTaskRef(requireRecord(row), projectId));
    const seen = new Set<string>();
    for (const item of items) {
      if (seen.has(item.id)) {
        throw new TaskSourceError("tb_duplicate_task", "Teambition returned duplicate tasks in one page");
      }
      seen.add(item.id);
    }
    const nextPageToken = normalizeNextPageToken(payload.nextPageToken, this.limits.maxPageTokenLength);
    return { items, nextPageToken, hasMore: nextPageToken !== null };
  }

  private async call(
    tool: TbReadOnlyTool,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    let raw: unknown;
    try {
      raw = await this.caller(tool, args);
    } catch (err) {
      throw toSafeUpstreamError(err);
    }
    return unwrapTbToolResult(raw);
  }
}

/**
 * Build a query service for one Memhub user from that user's own grant.
 *
 * The grant is resolved by `teamId + memhubUserId + organizationId`. A missing
 * grant rejects the call; there is no team-wide or shared credential to fall
 * back to. Resolver failures propagate unchanged so the server can report its
 * own store errors. The returned transport is wrapped in the read-only caller,
 * and every query re-verifies the credential against the granted tbUserId.
 */
export async function createUserTbQueryService(
  scope: TbQueryScope,
  resolveGrant: TbGrantResolver,
): Promise<TbQueryService> {
  if (typeof resolveGrant !== "function") {
    throw new TaskSourceError("tb_grant_resolver_invalid", "Teambition grant resolver is not callable");
  }
  const frozenScope = validateScope(scope);
  const grant = await resolveGrant(frozenScope);
  if (grant === null || grant === undefined) {
    throw new TaskSourceError("tb_grant_not_found", "Teambition grant was not found for this user");
  }
  if (
    !isRecord(grant) ||
    !isResourceId(grant.tbUserId) ||
    typeof grant.transport?.call !== "function"
  ) {
    throw new TaskSourceError("tb_grant_invalid", "Teambition grant is invalid");
  }
  return new TbQueryService(createTbMcpCaller(grant.transport), {
    ...frozenScope,
    tbUserId: grant.tbUserId,
  });
}

function validateScope(scope: TbQueryScope): TbQueryScope {
  if (
    !isRecord(scope) ||
    !isResourceId(scope.teamId) ||
    !isResourceId(scope.memhubUserId) ||
    !isResourceId(scope.organizationId) ||
    !Array.isArray(scope.projectIds)
  ) {
    throw new TaskSourceError("tb_authorization_invalid", "Teambition authorization is invalid");
  }
  const seen = new Set<string>();
  for (const projectId of scope.projectIds) {
    if (!isResourceId(projectId) || seen.has(projectId)) {
      throw new TaskSourceError("tb_authorization_invalid", "Teambition authorization is invalid");
    }
    seen.add(projectId);
  }
  return Object.freeze({
    teamId: scope.teamId,
    memhubUserId: scope.memhubUserId,
    organizationId: scope.organizationId,
    projectIds: Object.freeze([...scope.projectIds]),
  });
}

function validateAuthorization(authorization: TbAuthorization): TbAuthorization {
  const scope = validateScope(authorization);
  if (!isResourceId(authorization.tbUserId)) {
    throw new TaskSourceError("tb_authorization_invalid", "Teambition authorization is invalid");
  }
  return Object.freeze({ ...scope, tbUserId: authorization.tbUserId });
}

function resolveLimits(input: Partial<TbQueryLimits>): TbQueryLimits {
  const limits = { ...DEFAULT_LIMITS, ...input };
  for (const key of Object.keys(LIMIT_BOUNDS) as Array<keyof typeof LIMIT_BOUNDS>) {
    const [min, max] = LIMIT_BOUNDS[key];
    const value = limits[key];
    if (!Number.isInteger(value) || value < min || value > max) {
      throw new TaskSourceError("tb_limits_invalid", "Teambition query limits are invalid");
    }
  }
  return Object.freeze(limits);
}

function parseTaskRef(row: Record<string, unknown>, expectedProjectId: string): TbTaskRef {
  const projectId = requireNonEmptyString(row, "projectId");
  if (projectId !== expectedProjectId) {
    throw new TaskSourceError("tb_task_project_mismatch", "Teambition returned a task from another project");
  }
  return {
    id: requireNonEmptyString(row, "id"),
    projectId,
    content: requireString(row, "content", 100000),
    note: optionalNullableText(row, "note", 20000) ?? null,
    startDate: optionalNullableDate(row, "startDate") ?? null,
    dueDate: optionalNullableDate(row, "dueDate") ?? null,
    updated: requireNonEmptyString(row, "updated"),
    executorId: optionalNullableId(row, "executorId") ?? null,
    isArchived: requireBoolean(row, "isArchived"),
    isDone: requireBoolean(row, "isDone"),
    tfsId: optionalNullableId(row, "tfsId") ?? null,
    uniqueId: normalizeUniqueId(row.uniqueId),
    ancestorIds: optionalStringArray(row, "ancestorIds") ?? [],
  };
}

function parseTaskDetail(
  row: Record<string, unknown>,
  id: string,
  taskId: string,
  projectId: string,
): TbTaskDetail {
  const detail: TbTaskDetail = { id, taskId, projectId, parentTaskId: null };
  const parentTaskId = optionalNullableId(row, "parentTaskId");
  if (parentTaskId !== undefined) detail.parentTaskId = parentTaskId;
  if (row.content !== undefined) detail.content = requireString(row, "content", 100000);
  if (row.note !== undefined) detail.note = optionalNullableText(row, "note", 20000) ?? null;
  if (row.startDate !== undefined) detail.startDate = optionalNullableDate(row, "startDate") ?? null;
  if (row.dueDate !== undefined) detail.dueDate = optionalNullableDate(row, "dueDate") ?? null;
  if (row.accomplishTime !== undefined) {
    detail.accomplishTime = optionalNullableDate(row, "accomplishTime") ?? null;
  }
  if (row.updated !== undefined) detail.updated = requireNonEmptyString(row, "updated");
  if (row.executorId !== undefined) detail.executorId = optionalNullableId(row, "executorId") ?? null;
  if (row.isArchived !== undefined) detail.isArchived = requireBoolean(row, "isArchived");
  if (row.isDone !== undefined) detail.isDone = requireBoolean(row, "isDone");
  if (row.tfsId !== undefined) detail.tfsId = optionalNullableId(row, "tfsId") ?? null;
  if (row.uniqueId !== undefined) detail.uniqueId = normalizeUniqueId(row.uniqueId);
  if (row.ancestorIds !== undefined) detail.ancestorIds = optionalStringArray(row, "ancestorIds") ?? [];
  return detail;
}

function requireRequestId(value: string): string {
  if (!isResourceId(value)) {
    throw new TaskSourceError("tb_invalid_task_id", "Teambition task id is invalid");
  }
  return value;
}

function requireRecord(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new TaskSourceError("tb_invalid_payload", "Teambition returned an invalid payload");
  }
  return value;
}

function requireArray(row: Record<string, unknown>, key: string, maxItems: number): unknown[] {
  const value = row[key];
  if (!Array.isArray(value) || value.length > maxItems) throw invalidPayload(key);
  return value;
}

function requireNonEmptyString(row: Record<string, unknown>, key: string, maxLength = 200): string {
  const value = row[key];
  if (!isNonEmptyString(value, maxLength)) throw invalidPayload(key);
  return value;
}

function requireString(row: Record<string, unknown>, key: string, maxLength: number): string {
  const value = row[key];
  if (typeof value !== "string" || value.length > maxLength || FORBIDDEN_CONTROL.test(value)) {
    throw invalidPayload(key);
  }
  return value;
}

function requireBoolean(row: Record<string, unknown>, key: string): boolean {
  const value = row[key];
  if (typeof value !== "boolean") throw invalidPayload(key);
  return value;
}

function optionalNullableId(
  row: Record<string, unknown>,
  key: string,
): string | null | undefined {
  const value = row[key];
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  if (!isResourceId(value)) throw invalidPayload(key);
  return value;
}

function optionalNullableText(
  row: Record<string, unknown>,
  key: string,
  maxLength: number,
): string | null | undefined {
  const value = row[key];
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "string" || value.length > maxLength || FORBIDDEN_CONTROL.test(value)) {
    throw invalidPayload(key);
  }
  return value;
}

/**
 * Schedule values are passed through as Teambition returned them. The pilot
 * only confirmed that `startDate` and `dueDate` exist, not their exact
 * format, so the raw string is preserved and anything else is rejected
 * rather than guessed into a date.
 */
function optionalNullableDate(
  row: Record<string, unknown>,
  key: string,
): string | null | undefined {
  const value = row[key];
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  if (typeof value !== "string" || value.length > 100 || FORBIDDEN_CONTROL.test(value)) {
    throw invalidPayload(key);
  }
  return value;
}

function normalizeUniqueId(value: unknown): string {
  if (typeof value === "number" && Number.isInteger(value)) return String(value);
  if (isResourceId(value)) return value;
  throw invalidPayload("uniqueId");
}

function optionalStringArray(
  row: Record<string, unknown>,
  key: string,
  maxItems = 100,
): string[] | undefined {
  const value = row[key];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length > maxItems) throw invalidPayload(key);
  return value.map((item, index) => {
    if (!isResourceId(item)) throw invalidPayload(`${key}[${index}]`);
    return item;
  });
}

function normalizeNextPageToken(value: unknown, maxLength: number): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || !value.trim() || value.length > maxLength) {
    throw invalidPayload("nextPageToken");
  }
  return value;
}

function isNonEmptyString(value: unknown, maxLength: number): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= maxLength &&
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

function isResourceId(value: unknown): value is string {
  return isNonEmptyString(value, 200) && !/\s/.test(value);
}

function invalidPayload(key: string): TaskSourceError {
  return new TaskSourceError(
    "tb_invalid_payload",
    `Teambition returned an invalid payload (field: ${key})`,
  );
}
