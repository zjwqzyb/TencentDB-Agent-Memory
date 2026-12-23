/**
 * Teambition read-only query contracts.
 *
 * Phase 1 calls only the four official MCP tools verified against the live
 * gateway. The module never builds an HTTP client and never holds credentials:
 * the trusted server injects the official MCP transport. It is intentionally
 * absent from TaskSourceRegistry, so snapshot import cannot reach it.
 *
 * Access is personal: every query service is bound to one Memhub user and one
 * Teambition user. The server resolves the user's own grant and this module
 * re-verifies the injected credential on every call.
 */

export const TB_READ_ONLY_TOOLS = [
  "teambition.user.me",
  "teambition.project.query",
  "teambition.project.task-query",
  "teambition.task.query",
  "teambition.task.tfs-available",
] as const;

export type TbReadOnlyTool = (typeof TB_READ_ONLY_TOOLS)[number];

/** Argument shapes verified against the official MCP tools. */
export interface TbToolArgsMap {
  "teambition.user.me": Record<string, never>;
  "teambition.project.query": { projectId: string };
  "teambition.project.task-query": {
    projectId: string;
    pageSize: number;
    pageToken?: string;
  };
  "teambition.task.query": { taskId: string };
  /** Statuses the calling user may move the task to, per the read-only pilot. */
  "teambition.task.tfs-available": { taskId: string };
}

/**
 * Low-level official MCP call. The trusted server constructs it with its own
 * credentials and endpoint; this module only forwards validated tool names and
 * arguments.
 */
export interface TbMcpTransport {
  call(tool: string, args: Record<string, unknown>): Promise<unknown>;
}

/** Guarded caller used by TbQueryService. */
export type TbMcpCaller = (
  tool: TbReadOnlyTool,
  args: Record<string, unknown>,
) => Promise<unknown>;

/**
 * Trusted scope of one user's access, derived from server configuration.
 *
 * The server must authenticate the caller, verify active membership in
 * `teamId`, and look up grants by `teamId + memhubUserId + organizationId`.
 * There is no team-wide or shared credential: a user without a personal grant
 * is rejected. This module verifies the Teambition organization, user and
 * project scope; it does not replace the team membership check.
 */
export interface TbQueryScope {
  readonly teamId: string;
  /** Authenticated Memhub user. Never taken from request bodies. */
  readonly memhubUserId: string;
  readonly organizationId: string;
  /** Projects this team may query. An empty list denies every project. */
  readonly projectIds: readonly string[];
}

/** A personal grant resolved by the trusted server for one TbQueryScope. */
export interface TbGrant {
  /** Teambition user the credential belongs to; whoAmI must return this id. */
  readonly tbUserId: string;
  /** Official MCP transport carrying this user's credential. */
  readonly transport: TbMcpTransport;
}

/**
 * Look up the personal grant for a scope. Must return `null` when the user has
 * not authorized Teambition; the caller then rejects without any fallback.
 */
export type TbGrantResolver = (scope: TbQueryScope) => Promise<TbGrant | null>;

/** Scope plus the trusted Teambition identity bound to the personal grant. */
export interface TbAuthorization extends TbQueryScope {
  readonly tbUserId: string;
}

export interface TbUser {
  organizationId: string;
  userId: string;
  isDisabled: false;
}

export interface TbProject {
  id: string;
  organizationId: string;
  name: string;
  uniqueIdPrefix: string;
  isArchived: false;
  isSuspended: false;
}

export interface TbTaskRef {
  id: string;
  projectId: string;
  content: string;
  note: string | null;
  /** Read-only Teambition schedule. Never sent back by a write. */
  startDate: string | null;
  dueDate: string | null;
  updated: string;
  executorId: string | null;
  isArchived: boolean;
  isDone: boolean;
  tfsId: string | null;
  uniqueId: string;
  ancestorIds: string[];
}

/** Detail fields beyond id/taskId/projectId are optional until verified. */
export interface TbTaskDetail {
  id: string;
  taskId: string;
  projectId: string;
  parentTaskId: string | null;
  content?: string;
  note?: string | null;
  /** Read-only Teambition schedule. Never sent back by a write. */
  startDate?: string | null;
  dueDate?: string | null;
  /**
   * Teambition system completion time, set by its own completion flow and
   * empty until then. Read-only: no official tool accepts an actual time.
   */
  accomplishTime?: string | null;
  updated?: string;
  executorId?: string | null;
  isArchived?: boolean;
  isDone?: boolean;
  tfsId?: string | null;
  uniqueId?: string;
  ancestorIds?: string[];
}

export interface TbTaskPage {
  items: TbTaskRef[];
  nextPageToken: string | null;
  hasMore: boolean;
  truncated: boolean;
  pages: number;
}

/** List snapshot used to detect remote changes before binding a task. */
export interface TbTaskSnapshot {
  taskId: string;
  projectId: string;
  id?: string;
  uniqueId?: string;
  updated?: string;
}

export interface TbQueryLimits {
  readonly maxPageSize: number;
  readonly maxPages: number;
  readonly maxItems: number;
  readonly maxPageTokenLength: number;
}
