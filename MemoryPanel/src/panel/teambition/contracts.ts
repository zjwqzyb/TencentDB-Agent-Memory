export const TEAMBITION_READ_SCOPES = ['user:read', 'project:read', 'task:read'] as const;

/** Task writes need this scope on top of the read scopes (official `requiredScopes`). */
export const TEAMBITION_TASK_WRITE_SCOPE = 'task:write' as const;

/**
 * Every scope Memhub may request or accept from Teambition. `project:write`
 * is deliberately absent: Memhub manages tasks inside configured projects
 * and never manages the projects themselves.
 */
export const TEAMBITION_ALLOWED_SCOPES = [
  ...TEAMBITION_READ_SCOPES,
  TEAMBITION_TASK_WRITE_SCOPE,
] as const;

/**
 * Scopes a stored personal grant may carry: unique, inside the allowed set
 * and keeping every read scope. A grant without all read scopes is invalid.
 */
export function isTeambitionGrantScopes(value: unknown): value is string[] {
  if (!Array.isArray(value) || value.length === 0) return false;
  const allowed = new Set<string>(TEAMBITION_ALLOWED_SCOPES);
  return (
    new Set(value).size === value.length &&
    value.every((scope) => typeof scope === 'string' && allowed.has(scope)) &&
    TEAMBITION_READ_SCOPES.every((scope) => value.includes(scope))
  );
}

export type TeambitionTokenScopeStatus =
  | 'missing'
  | 'as_requested'
  | 'narrowed'
  | 'invalid_shape'
  | 'invalid_grant'
  | 'exceeds_request';

/** Safe failure metadata for personal OAuth. Never put identities or payloads here. */
export interface TeambitionDiagnostic {
  stage:
    | 'token_http'
    | 'token_response'
    | 'token_scope'
    | 'mcp_initialize'
    | 'mcp_initialized'
    | 'mcp_tool_call'
    | 'mcp_tool_result';
  httpStatus?: number | 'no_response';
  tokenScope?: TeambitionTokenScopeStatus;
}

/**
 * Classify a token scope without retaining its value. A missing scope remains
 * read-only; scopes outside the request remain invalid.
 */
export function classifyTeambitionTokenScopes(
  payloadScope: unknown,
  requested: readonly string[],
): TeambitionTokenScopeStatus {
  if (payloadScope === undefined) return 'missing';
  if (typeof payloadScope !== 'string') return 'invalid_shape';
  const granted = payloadScope.split(/\s+/).filter(Boolean);
  if (!granted || !isTeambitionGrantScopes(granted)) return 'invalid_grant';
  if (granted.some((scope) => !requested.includes(scope))) return 'exceeds_request';
  return granted.length === requested.length &&
    requested.every((scope) => granted.includes(scope))
    ? 'as_requested'
    : 'narrowed';
}

/**
 * Scope list Memhub records for a token response. `requested` is the upper
 * bound: the server may grant fewer scopes but never one Memhub did not ask
 * for. A missing `scope` field counts as read-only, because the server did
 * not confirm `task:write`; Memhub never infers write access from silence.
 */
export function parseTeambitionTokenScopes(
  payloadScope: unknown,
  requested: readonly string[],
): string[] {
  if (payloadScope === undefined) return [...TEAMBITION_READ_SCOPES];
  const granted = typeof payloadScope === 'string'
    ? payloadScope.split(/\s+/).filter(Boolean)
    : null;
  if (
    !granted ||
    !isTeambitionGrantScopes(granted) ||
    granted.some((scope) => !requested.includes(scope))
  ) {
    throw new PanelTeambitionError('TB_OAUTH_SCOPE_INVALID', 403);
  }
  return granted;
}

export const TEAMBITION_READ_ONLY_TOOLS = new Set([
  'teambition.user.me',
  'teambition.project.query',
  'teambition.project.member-query',
  'teambition.project.role-query',
  'teambition.project.task-query',
  'teambition.task.query',
  /** Full workflow statuses for one task; read-only input for status mapping validation. */
  'teambition.task.tfs-query',
  /** Statuses the caller may move a task to; verified read-only in the pilot. */
  'teambition.task.tfs-available',
  'teambition.task.activity',
  'teambition.task.dependency-query',
  'teambition.task.file-query',
  // Statuses Teambition currently allows a task to move to. A read, but it
  // serves the completion transition and is called under the write grant.
  'teambition.task.tfs-available',
]);

/**
 * Official tool that issues an upload credential for a task comment
 * attachment. It requires `task:write`, so it belongs to the write
 * transport only and is never callable through a read-only grant.
 */
export const TEAMBITION_ATTACHMENT_WRITE_TOOLS = new Set([
  'teambition.task.upload-token-create',
]);

export interface TeambitionQueryScope {
  teamId: string;
  memhubUserId: string;
  organizationId: string;
  projectIds: readonly string[];
}

export interface TeambitionQueryGrant {
  tbUserId: string;
  /** Scopes the personal grant actually holds. `task:write` is present only when TB granted it. */
  scopes: readonly string[];
  transport: {
    call(tool: string, args: Record<string, unknown>): Promise<unknown>;
  };
  /**
   * Present only when Panel writes are enabled and this grant holds
   * `task:write`. It uses the same personal token with the write-tool
   * allowlist, so a read-only grant cannot write.
    */
  writeTransport?: {
    call(tool: string, args: Record<string, unknown>): Promise<unknown>;
  };
}

export interface TeambitionUserView {
  userId: string;
  organizationId: string;
  isDisabled: false;
}

/** List snapshot that a binding must still match when it is read back. */
export interface TeambitionTaskSnapshot {
  taskId: string;
  projectId: string;
  updated?: string;
}

/** Fields of the Core task detail that Panel consumes. Content stays in memory. */
export interface TeambitionTaskDetail {
  id: string;
  taskId: string;
  projectId: string;
  content?: string;
  note?: string | null;
  /** Task schedule as returned by TB. Only the server can mirror a claim or completion time. */
  startDate?: string | null;
  dueDate?: string | null;
  /**
   * Teambition system completion time. It is set only by Teambition's own
   * completion flow and is empty until then. `undefined` means the detail
   * did not carry the field (list rows, older Core); `null` means Teambition
   * returned no value. Never written by Memhub.
   */
  accomplishTime?: string | null;
  updated?: string;
  /** Teambition executor (a TB person), never the Memhub Agent assignee. */
  executorId?: string | null;
  isArchived?: boolean;
  isDone?: boolean;
  tfsId?: string | null;
  uniqueId?: string;
  ancestorIds?: string[];
  parentTaskId?: string | null;
}

/** Structural subset of Core's TeambitionQuery service, keeping Panel decoupled from Core HTTP. */
export interface TeambitionQueryService {
  whoAmI(): Promise<TeambitionUserView>;
  getProject(projectId: string): Promise<unknown>;
  listTasks(
    projectId: string,
    page?: { pageSize?: number; pageToken?: string },
  ): Promise<unknown>;
  getTask(taskId: string, expected?: TeambitionTaskSnapshot): Promise<unknown>;
}

export type CreateUserTbQueryService = (
  scope: TeambitionQueryScope,
  resolveGrant: (scope: TeambitionQueryScope) => Promise<TeambitionQueryGrant | null>,
) => Promise<TeambitionQueryService>;

export class PanelTeambitionError extends Error {
  constructor(
    readonly code: string,
    readonly status = 400,
    readonly callbackReason = 'request_failed',
    readonly details: Record<string, unknown> | null = null,
    readonly diagnostic?: TeambitionDiagnostic,
  ) {
    super(code);
    this.name = 'PanelTeambitionError';
  }
}

export interface TeambitionCaller {
  instanceId: string;
  userKey: string;
  teamId: string;
}

export interface TeambitionConnectionView {
  configured: boolean;
  connected: boolean;
  /** The team's default Teambition project, when the team is integrated. */
  default_project_id?: string;
  /** Current page-managed configuration version, including disconnected records. */
  configuration_revision?: number;
  /** Stable association generation used by clients to invalidate old bindings. */
  association_generation?: number;
  /**
   * Panel task writes are enabled and the member is connected, but the
   * personal grant lacks `task:write` (authorized before writes were enabled,
   * or Teambition narrowed it). The member must authorize again before any
   * write; reads keep working.
   */
  write_reauthorization_required?: true;
}

export interface TeambitionStatusNamesView {
  /** The team's current default project, or null when names are unavailable. */
  project_id: string | null;
  /** Display names keyed by real Teambition status ids. */
  status_names: Record<string, string>;
}

/**
 * In-process task-source contract. Unlike the connection view, it deliberately
 * carries the full project scope for server-side authorization.
 */
export interface TeambitionTaskSourceSnapshot {
  taskSource: 'native' | 'teambition';
  projectId: string | null;
  allowedProjectIds: string[];
  associationGeneration?: number;
  configurationRevision?: number;
}

export type TeambitionManagementSource = 'deployment' | 'page' | 'none';

export type TeambitionCandidateStatus =
  | 'authorization_pending'
  | 'validated'
  | 'confirmed'
  | 'failed'
  | 'cancelled';

export interface TeambitionCandidateFailure {
  code: string;
  message: string;
}

export interface TeambitionCandidateProject {
  id: string;
  organization_id: string;
  name: string;
  unique_id_prefix: string;
}

export interface TeambitionCandidateView {
  candidate_id: string;
  version: number;
  status: TeambitionCandidateStatus;
  project: TeambitionCandidateProject | null;
  requested_organization_id: string | null;
  created_at: string;
  expires_at: string;
  validated_at: string | null;
  failure: TeambitionCandidateFailure | null;
}

export interface TeambitionManagementStatus
  extends Omit<TeambitionConnectionView, 'default_project_id'> {
  oauth_available: boolean;
  can_manage: boolean;
  management_source: TeambitionManagementSource;
  default_project_id: string | null;
  candidate: TeambitionCandidateView | null;
  configuration_revision?: number;
  association_generation?: number;
  project?: TeambitionCandidateProject | null;
  /** Original deployment project list. Read-only and exposed only to team managers. */
  project_ids?: string[];
}

export interface TeambitionNativeActivationTask {
  task_id: string;
  title: string;
  stage: string;
  assignee_agent_id: string | null;
  session_ids: string[];
}

export interface TeambitionActivationPreview {
  configuration_revision: number;
  management_source: TeambitionManagementSource;
  project: TeambitionCandidateProject;
  default_project_id: string;
  status_map: Record<string, string>;
  native_tasks: {
    total: number;
    claimed: TeambitionNativeActivationTask[];
    unclaimed_bound: TeambitionNativeActivationTask[];
    participation_associations: number;
  };
  sessions: {
    total: number;
    items: Array<{
      task_id: string;
      agent_id: string;
      user_id: string;
      session_id: string;
    }>;
  };
  impact: {
    native_task_entry: 'hidden';
    native_task_writes: 'rejected';
    default_project_id: string;
    allowed_project_ids: string[];
    history: 'preserved';
    member_authorization: 'each_member_separately';
  };
}

export interface TeambitionActivationResult {
  configuration_revision: number;
  management_source: 'page';
  previous_revision: number;
  association_generation: number;
  invalidated_association_generation: number;
  project: Pick<TeambitionCandidateProject, 'id' | 'organization_id'>;
  default_project_id: string;
  allowed_project_ids: string[];
  audit: TeambitionConfigurationAuditView;
}

export interface TeambitionAssociationSessionHandoff {
  required: true;
  selection_required: true;
  historical_context_available: true;
  write_binding_policy: 'current_generation_only' | 'rebind_required';
}

export interface TeambitionChangeTargetPreview {
  current_project: Pick<TeambitionCandidateProject, 'id' | 'organization_id'>;
  target_project: TeambitionCandidateProject;
  authorization_mode: 'reused_personal_grant' | 'candidate';
  target_verified_at: string;
  task_source_unchanged: true;
}

export interface TeambitionChangeProjectResult {
  configuration_revision: number;
  previous_revision: number;
  management_source: 'page';
  project: TeambitionCandidateProject;
  default_project_id: string;
  allowed_project_ids: string[];
  task_source: 'teambition';
  authorization_mode: 'reused_personal_grant' | 'candidate';
  association_generation: number;
  invalidated_association_generation: number;
  session_handoff: TeambitionAssociationSessionHandoff;
  audit: TeambitionConfigurationAuditView;
}

export interface TeambitionDisconnectResult {
  configuration_revision: number;
  previous_revision: number;
  management_source: 'page';
  task_source: 'native';
  project: Pick<TeambitionCandidateProject, 'id' | 'organization_id'>;
  association_generation: number;
  invalidated_association_generation: number;
  grants_removed: number;
  session_handoff: TeambitionAssociationSessionHandoff;
  audit: TeambitionConfigurationAuditView;
}

export interface TeambitionManagementMigrationMarkerView {
  source: 'deployment';
  from_project_ids: string[];
  request_id: string;
}

export interface TeambitionManagementMigrationPendingWrite {
  confirmation_id: string;
  request_id: string;
  operation: TeambitionIssueOperation;
  task_id: string | null;
  agent_id: string;
  user_id: string;
  state: 'pending' | 'indeterminate';
  updated_at: string;
  reconciliation: {
    state: 'verified' | 'unknown' | 'not_attempted';
    reason?: string;
  };
}

export interface TeambitionManagementMigrationPendingWriteAudit {
  project_id: string;
  confirmation_id: string;
  confirmation_request_id: string;
  reason: string | null;
  state_digest: string;
  claim_digest: string;
  pending_digest: string;
  confirmed_at: string;
  pending_writes: TeambitionManagementMigrationPendingWrite[];
}

export interface TeambitionManagementMigrationProjectCheck {
  project_id: string;
  active_claims: Array<{
    task_id: string;
    external_id: string;
    agent_id: string;
    user_id: string;
    state: 'claimed';
    claimed_at: string;
    updated_at: string;
  }>;
  pending_writes: TeambitionManagementMigrationPendingWrite[];
  old_session_count: number;
}

export interface TeambitionManagementMigrationStatusMappingView {
  state: 'published' | 'draft' | 'unpublished';
  revision: number;
  status_map: Record<string, string>;
  deployment_status_map: Record<string, string>;
  draft_status_map: Record<string, string> | null;
  differences: Array<{
    status_id: string;
    deployment_stage: string | null;
    shared_stage: string | null;
  }>;
  invalid_defaults: Array<{
    stage: string;
    status_id: string;
    reason: 'status_not_in_shared_mapping' | 'stage_changed';
  }>;
}

export interface TeambitionManagementMigrationPreview {
  management_source: 'deployment';
  organization_id: string;
  project_ids: string[];
  default_project_id: string | null;
  project: TeambitionCandidateProject;
  target_project_id: string;
  removed_project_ids: string[];
  project_checks: TeambitionManagementMigrationProjectCheck[];
  status_mapping: TeambitionManagementMigrationStatusMappingView;
}

export interface TeambitionManagementMigrationResult {
  management_source: 'page';
  configuration_revision: number;
  previous_revision: number;
  organization_id: string;
  project_id: string;
  project_name: string;
  default_project_id: string;
  allowed_project_ids: string[];
  removed_project_ids: string[];
  migration_marker: TeambitionManagementMigrationMarkerView;
  status_mapping: {
    state: 'published' | 'draft' | 'unpublished';
    revision: number;
    status_map: Record<string, string>;
  };
  audit: TeambitionConfigurationAuditView;
}

export interface TeambitionManagementRollbackDefaultStatusChange {
  stage: string;
  previous_status_id: string | null;
  next_status_id: string | null;
  reason: 'deployment_default_changed' | 'shared_mapping_changed' | 'target_changed';
}

export interface TeambitionManagementRollbackNativeTaskCheck {
  claimed: Array<{
    task_id: string;
    title: string;
    stage: string;
    assignee_agent_id: string;
  }>;
  unclaimed_bound_count: number;
  session_count: number;
}

export interface TeambitionManagementRollbackPreview {
  management_source: 'page';
  page_state: 'active' | 'disconnected';
  configuration_revision: number;
  association_generation: number;
  page_project_id: string;
  page_project_in_deployment_scope: boolean;
  leaving_project_ids: string[];
  migration_marker: TeambitionManagementMigrationMarkerView;
  deployment: {
    organization_id: string;
    project_ids: string[];
    default_project_id: string | null;
    status_mapping_revision: number;
    status_map: Record<string, string>;
  };
  project_checks: TeambitionManagementMigrationProjectCheck[];
  native_task_checks: TeambitionManagementRollbackNativeTaskCheck;
  default_status_changes: TeambitionManagementRollbackDefaultStatusChange[];
  history: {
    configuration_audit_count: number;
    old_sessions_preserved: true;
  };
  rollback_available: boolean;
  blocking: {
    active_claims: boolean;
    unconfirmed_pending_writes: boolean;
    configuration_changed: boolean;
    deployment_scope_changed: boolean;
    status_mapping_changed: boolean;
  };
}

export interface TeambitionManagementRollbackResult {
  management_source: 'deployment';
  task_source: 'teambition';
  configuration_revision: number;
  previous_revision: number;
  association_generation: number;
  invalidated_association_generation: number;
  organization_id: string;
  project_ids: string[];
  default_project_id: string | null;
  grants_removed: number;
  session_handoff: TeambitionAssociationSessionHandoff;
  audit: TeambitionConfigurationAuditView;
}

export interface TeambitionConfigurationAuditView {
  request_id: string;
  instance_id: string;
  team_id: string;
  memhub_user_id: string;
  action:
    | 'activate'
    | 'change_project'
    | 'disconnect'
    | 'migrate_management'
    | 'rollback_management';
  organization_id: string;
  project_id: string;
  before_revision: number;
  after_revision: number;
  result: 'applied' | 'failed';
  error_code?: string;
  pending_write_confirmations?: TeambitionManagementMigrationPendingWriteAudit[];
  pending_write_reason?: string;
  created_at: string;
}

export interface TeambitionBindInput {
  agentId: string;
  projectId: string;
  externalId: string;
  /** `updated` of the listed task; the live task must still carry this value. */
  updated: string;
  /** Optional Codex session to link for workbench traceability. */
  sessionId?: string;
}

export interface TeambitionContextInput {
  agentId: string;
  taskId: string;
  /** Optional Codex session to link for workbench traceability. */
  sessionId?: string;
}

/** Resolve one historical task-* identity inside the caller's Teambition team. */
export interface TeambitionResolveInput {
  agentId: string;
  /** Historical Memhub task-* identity. A task-tb- ID is rejected here; use context for it. */
  taskId: string;
  /** Optional Codex session to link for workbench traceability. */
  sessionId?: string;
}

/**
 * Identity contract shared with the MCP adapter. After this response the
 * caller's own Agent link exists, so `context` succeeds for the same task_id.
 */
export interface TeambitionResolvedTaskView {
  task_id: string;
  project_id: string;
  external_id: string;
  legacy_task_id: string;
}

/**
 * The personal authorization a live read-back was performed with. `createdAt`
 * survives token refreshes and changes on every new authorization, so a local
 * disconnect or re-authorization during the read-back is detected.
 */
export interface TeambitionAuthorizationIdentity {
  tbUserId: string;
  createdAt: string;
}

/**
 * Session task view shared by bind and context. `title` and `description`
 * come from the caller's own live Teambition read-back, never from storage.
 */
export interface TeambitionBoundTaskView {
  task_id: string;
  team_id: string;
  title: string;
  description: string;
  source_type: 'external';
  external: {
    provider: 'teambition';
    project_id: string;
    external_id: string;
    updated: string;
  };
  agent_id: string;
  /** When this user bound the task with this Agent (ISO 8601). */
  bound_at: string;
  /** The live task changed after the verified snapshot used at bind time. */
  remote_changed: boolean;
}

export type TeambitionIssueStage =
  | 'backlog'
  | 'todo'
  | 'in_progress'
  | 'in_review'
  | 'done'
  | 'cancelled';

export const TEAMBITION_ISSUE_OPERATIONS = [
  'list',
  'get',
  'prepare',
  'create',
  'update',
  'comment',
  'dependency',
  'claim',
  'release',
  'complete',
] as const;

export type TeambitionIssueOperation = (typeof TEAMBITION_ISSUE_OPERATIONS)[number];

export interface TeambitionAcceptanceItem {
  text: string;
  done: boolean;
}

export interface TeambitionIssueView {
  task_id: string;
  team_id: string;
  title: string;
  description: string;
  status: string;
  source_type: 'external';
  created_at: string;
  updated_at: string;
  external: {
    provider: 'teambition';
    project_id: string;
    external_id: string;
    updated: string;
    /** Teambition executor id. It is a TB person and is distinct from `assignee_agent_id`. */
    executor_id: string | null;
    tfs_id: string | null;
    is_done: boolean;
    is_archived: boolean;
    /** Read-only Teambition schedule; `null` when Teambition reports no value. */
    start_date: string | null;
    due_date: string | null;
    /**
     * Teambition system completion time (`accomplishTime`) as last read.
     * `null` when Teambition has not completed the task or the detail did
     * not carry the field; `execution.teambition.actual_end` tells which.
     */
    accomplish_time: string | null;
    /**
     * The Teambition stage this server can actually recognise from the live
     * task (status map, else the isDone/isArchived flags). `null` when the
     * status is unmapped or the view was built from local records only. It is
     * never derived from `work_item.stage`, which is the local Agent state.
     */
    mapped_stage: TeambitionIssueStage | null;
    url: string | null;
    link_state: 'verified' | 'unverified';
  };
  /** Memhub-side Agent work item. Missing means the task is never claimable. */
  work_item: {
    kind: 'spec' | 'enhancement' | 'bug';
    triage: string;
    stage: TeambitionIssueStage;
    labels: string[];
    assignee_agent_id: string | null;
    milestone: string;
    acceptance: TeambitionAcceptanceItem[];
    blocked_by: string[];
    revision: number;
  } | null;
  issue: {
    kind: 'spec' | 'enhancement' | 'bug';
    stage: TeambitionIssueStage;
    triage: string;
    labels: string[];
    parent_id: string | null;
    blocked_by: string[];
    assignee_agent_id: string | null;
    milestone: string;
    acceptance: TeambitionAcceptanceItem[];
    evidence: string;
    revision: number;
    comments: Array<{
      id: string;
      author_id: string;
      body: string;
      created_at: string;
      kind: 'comment' | 'event';
      /**
       * Comment attachments as listed by the live activity feed. Reading a
       * task never resolves historical file metadata one comment at a time.
       */
      files?: Array<{
        id: string;
        name?: string;
        size?: number;
        mime_type?: string;
        /** Protected Memhub route; no Teambition signed URL is exposed. */
        download_url: string;
      }>;
    }>;
  };
  unresolved_blockers: string[];
  children: Array<{ task_id: string; title: string; stage: TeambitionIssueStage }>;
  progress: { done: number; cancelled: number; total: number };
  ready: boolean;
  readiness: { ready: boolean; reasons: string[]; basis: 'status_map' | 'basic' };
  claim: {
    agent_id: string;
    state: 'claimed';
    claimed_at: string;
    updated_at: string;
  } | null;
  acceptance: {
    state: 'accepted';
    /**
      * Agent's first valid claim time of this execution, kept after
      * completion. `null` for a record written before it was kept when no
      * claim of the same Agent matches.
      */
    started_at: string | null;
    submitted_at: string;
    items: TeambitionAcceptanceItem[];
    writeback: {
      state: 'applied' | 'disabled' | 'failed' | 'indeterminate';
      at: string;
      comment_id?: string;
      detail?: string;
    };
    /** Result of mirroring this completion time into Teambition's dueDate field. */
    due_date_assignment: TeambitionDueDateAssignmentView;
    /** Teambition business completion, reported apart from the summary. */
    transition: TeambitionTransitionView;
  } | null;
  /**
   * Agent execution times kept by Memhub and what Teambition can hold for
   * them. The Agent times are Memhub records in UTC; Teambition has no
   * actual start field and only exposes a system completion time.
   */
  execution: TeambitionExecutionView;
  trace: {
    bound_at: string[];
    sessions: Array<{ session_id: string; bound_at: string; last_seen_at: string }>;
    claims: Array<{
      agent_id: string;
      state: string;
      /** First valid claim time of this execution. */
      claimed_at: string;
      /** Time of the latest claim state change. */
      at: string;
      release?: {
        user_id: string;
        agent_id: string;
        role: TeambitionClaimRelease['role'];
        reason?: string;
        request_id: string;
      };
    }>;
    acceptances: Array<{
      agent_id: string;
      started_at?: string;
      at: string;
      writeback: string;
      evidence?: string;
      items?: TeambitionAcceptanceItem[];
      accomplish_time?: TeambitionAccomplishObservation;
      summary_times?: TeambitionSummaryTimesState;
      due_date_assignment?: TeambitionDueDateAssignmentView;
      transition?: TeambitionTransitionView;
    }>;
    operations: Array<{ operation: string; state: string; at: string }>;
  };
  attachments: {
    local: Array<{ id: string; name: string; size: number; url: string }>;
    remote: Array<{
      name: string;
      state: 'applied' | 'disabled' | 'indeterminate';
      attachment_id?: string;
      /** Comment that carries the file on Teambition. Images are never inlined into the task note. */
      comment_id?: string;
      /** Bounded diagnostic of a refused upload, e.g. `put_rejected`. */
      detail?: string;
      url?: string;
      reason?: string;
    }>;
  };
  /**
   * Due-date sync of a completion transition that had no Memhub acceptance
   * record. Completion operations also report it under `acceptance`.
   */
  due_date_assignment?: TeambitionDueDateAssignmentView;
  warnings: string[];
  remote_changed: boolean;
  untrusted_content: true;
  write: { enabled: boolean; reason?: string };
}

export interface TeambitionIssueList {
  items: TeambitionIssueView[];
  nextPageToken: string | null;
  limit: number;
  offset: 0;
  total: null;
}

/** One independent live read of Teambition's `accomplishTime`. */
export interface TeambitionAccomplishObservation {
  /**
   * `observed`: a parseable value. `not_set`: Teambition returned no value.
   * `invalid`: a value that is not an ISO 8601 timestamp with offset.
   * `unknown`: the detail did not carry the field. `unavailable`: the
   * read-back itself failed, so nothing is known about the remote value.
   */
  state: 'observed' | 'not_set' | 'invalid' | 'unknown' | 'unavailable';
  /** Raw Teambition value, only when `state` is `observed`. */
  value: string | null;
  reason?: string;
  checkedAt: string | null;
}

/**
 * Whether the Agent start/end times embedded in the acceptance summary were
 * read back from the Teambition comment. `applied` requires the comment's
 * two time lines to match the local records exactly; a comment id or marker
 * alone only proves the comment exists, never that the times were verified.
 */
export interface TeambitionSummaryTimesState {
  state: 'applied' | 'disabled' | 'indeterminate' | 'unverified' | 'not_written';
  detail?: string;
  commentId?: string;
}

export type TeambitionTransitionState =
  | 'applied'
  | 'skipped'
  | 'unavailable'
  | 'failed'
  | 'indeterminate';

/**
 * Outcome of moving the Teambition task to its completion status after the
 * acceptance summary was confirmed. `applied` requires an independent
 * read-back of the target status. `skipped` means no transition was sent;
 * `unavailable` and `failed` are definite outcomes where nothing was
 * applied; `indeterminate` means the call went out and must be reconciled.
 */
export interface TeambitionTransitionView {
  state: TeambitionTransitionState;
  at: string;
  /** The completion taskflow status that was selected, or `null`. */
  status_id: string | null;
  /** Error code when a Teambition or transport error decided the outcome. */
  code?: string;
  /** Fixed snake_case cause, e.g. `status_changed` or `summary_indeterminate`. */
  detail?: string;
}

export interface TeambitionExecutionView {
  /** First valid claim time of the current execution, UTC ISO 8601. */
  agent_started_at: string | null;
  /** Acceptance time, UTC ISO 8601. `null` until the task is completed. */
  agent_completed_at: string | null;
  /**
   * The user and personal Teambition account that claimed this execution.
   * It is visible only to the same Memhub user, Agent and current Teambition
   * account. Historical claims without an identity remain `null`.
   */
  claimant: TeambitionExecutionClaimantView | null;
  timezone: 'UTC';
  teambition: {
    /** No official tool exposes or accepts an actual start time. */
    actual_start: { state: 'unsupported'; reason: 'teambition_no_actual_start_field' };
    actual_end: {
      state: TeambitionAccomplishObservation['state'];
      value: string | null;
      reason?: string;
      checked_at: string | null;
    };
    summary_times: {
      state: TeambitionSummaryTimesState['state'];
      detail?: string;
      comment_id?: string;
    };
  };
}

export type TeambitionExecutorAssignmentState =
  | 'applied'
  | 'already_assigned'
  | 'conflict'
  | 'skipped'
  | 'failed'
  | 'indeterminate';

export interface TeambitionExecutorAssignmentView {
  state: TeambitionExecutorAssignmentState;
  /** Fixed snake_case cause, e.g. `write_disabled` or `executor_readback_failed`. */
  detail?: string;
}

export interface TeambitionExecutionClaimantView {
  agent_id: string;
  tb_user_id: string;
  assignment: TeambitionExecutorAssignmentView;
  /** Result of mirroring the claim time into Teambition's startDate field. */
  start_date_assignment: TeambitionStartDateAssignmentView;
}

export interface TeambitionClaimRecord {
  taskId: string;
  teamId: string;
  /** Claim request that created this record. Absent on old records. */
  requestId?: string;
  agentId: string;
  userId: string;
  /**
   * Identity shared by every team that points at the same Teambition task.
   * Absent on records written before cross-team claims were introduced.
   */
  scopeKey?: string;
  /** Personal Teambition account that made this claim. Absent on old records. */
  tbUserId?: string;
  /** Result of mirroring that account as the Teambition task executor. */
  executorAssignment?: TeambitionExecutorAssignmentRecord;
  /** Result of mirroring the claim time into Teambition's startDate field. */
  startDateAssignment?: TeambitionScheduleDateRecord;
  state: 'claimed' | 'released' | 'accepted';
  claimedAt: string;
  updatedAt: string;
  /** Who ended the claim and why. Present once the claim is no longer claimed. */
  release?: TeambitionClaimRelease;
}

export interface TeambitionClaimRelease {
  /** The claimant for a self release, else an owner or administrator of the claiming team. */
  userId: string;
  agentId: string;
  role: 'claimant' | 'owner' | 'admin';
  reason?: string;
  requestId: string;
}

export interface TeambitionExecutorAssignmentRecord {
  state: TeambitionExecutorAssignmentState;
  at: string;
  detail?: string;
}

export type TeambitionScheduleDateState =
  | 'applied'
  | 'already_assigned'
  | 'skipped'
  | 'failed'
  | 'indeterminate';

export interface TeambitionScheduleDateRecord {
  state: TeambitionScheduleDateState;
  /** Claim time this operation intended to write, in UTC ISO 8601. */
  value: string;
  /**
   * Due date observed before the startDate write. It is used only to verify
   * that this operation did not change the unrelated field.
   */
  dueDate?: string | null;
  at: string;
  detail?: string;
}

export interface TeambitionStartDateAssignmentView {
  state: TeambitionScheduleDateState;
  /** Claim time this operation intended to write, in UTC ISO 8601. */
  value: string;
  detail?: string;
}

export type TeambitionDueDateAssignmentState =
  | 'applied'
  | 'already_assigned'
  | 'skipped'
  | 'failed'
  | 'indeterminate';

export interface TeambitionDueDateAssignmentRecord {
  state: TeambitionDueDateAssignmentState;
  /**
   * Completion time this operation intended to write, in Teambition's raw
   * ISO 8601 form. It is null when no trusted completion time was available.
   */
  value: string | null;
  at: string;
  detail?: string;
}

export interface TeambitionDueDateAssignmentView {
  state: TeambitionDueDateAssignmentState;
  value: string | null;
  detail?: string;
}

export interface TeambitionAcceptanceRecord {
  taskId: string;
  teamId: string;
  requestId: string;
  /** Claim request this acceptance closed. Absent on old records. */
  claimRequestId?: string;
  agentId: string;
  userId: string;
  state: 'accepted';
  /** Claim time embedded in the summary. Absent on records written before it was kept. */
  startedAt?: string;
  submittedAt: string;
  items: TeambitionAcceptanceItem[];
  /** Raw evidence stays in Memhub and is never written to Teambition. */
  evidence: string;
  evidenceSha256: string;
  /** Fixed safe template that was sent, or would be sent, to Teambition. */
  summary: string;
  remoteUpdated: string;
  writeback: {
    state: 'applied' | 'disabled' | 'failed' | 'indeterminate';
    at: string;
    commentId?: string;
    detail?: string;
  };
  /** Last independent live read of Teambition's completion time. */
  accomplishTime?: TeambitionAccomplishObservation;
  /** Read-back result of the summary time lines. */
  summaryTimes?: TeambitionSummaryTimesState;
  /** Business completion transition of this acceptance, absent on records written before it existed. */
  transition?: TeambitionTransitionView;
  /** Due-date sync of this acceptance, absent on records written before it existed. */
  dueDateAssignment?: TeambitionDueDateAssignmentRecord;
}

export interface TeambitionWorkItemRecord {
  taskId: string;
  teamId: string;
  kind: 'spec' | 'enhancement' | 'bug';
  triage: string;
  stage: TeambitionIssueStage;
  labels: string[];
  assigneeAgentId: string | null;
  milestone: string;
  acceptance: TeambitionAcceptanceItem[];
  blockedBy: string[];
  revision: number;
  createdByUserId: string;
  createdByAgentId: string;
  createdAt: string;
  updatedAt: string;
}

export interface TeambitionSessionRecord {
  key: string;
  taskId: string;
  teamId: string;
  userId: string;
  agentId: string;
  sessionId: string;
  boundAt: string;
  lastSeenAt: string;
}

export interface TeambitionAttachmentRecord {
  taskId: string;
  teamId: string;
  name: string;
  localFileId: string;
  sha256: string;
  /** Byte size of the local copy, compared with the file Teambition reports. */
  size?: number;
  /**
   * The operation that saved this attachment (`receipt.key`, unique per
   * instance, team, user, Agent and request_id) and the image's position in
   * that request. Together they match an expected image one-to-one; only
   * that operation may confirm the upload.
   */
  operationKey?: string;
  position?: number;
  state: 'applied' | 'disabled' | 'indeterminate';
  attachmentId?: string;
  /** The Teambition comment that carries this file, once a read-back confirmed it. */
  commentId?: string;
  /** Bounded diagnostic of a refused upload (e.g. `put_rejected`). Never a URL or token. */
  detail?: string;
  url?: string;
  reason?: string;
  createdAt: string;
  updatedAt: string;
}

export type TeambitionOperationState =
  | 'pending'
  | 'applied'
  | 'indeterminate'
  | 'failed';

export interface TeambitionOperationReceipt {
  key: string;
  requestId: string;
  operation: TeambitionIssueOperation;
  taskId?: string;
  teamId: string;
  userId: string;
  agentId: string;
  /** Teambition account the request ran under. A retry under another account is refused. */
  tbUserId?: string;
  digest: string;
  state: TeambitionOperationState;
  /** Identifiers only. Titles, bodies, comments and evidence are never stored here. */
  resultRef?: {
    taskId?: string;
    commentId?: string;
    remoteUpdated?: string;
  };
  errorCode?: string;
  reconciliation?:
    | 'not_found'
    | 'ambiguous'
    | 'unsupported'
    | 'verified'
    | 'partial';
  /** Local outcome for replay of a create/update with a status transition. */
  dueDateAssignment?: TeambitionDueDateAssignmentRecord;
  /** Reconciliation marker embedded in remote content. */
  marker?: string;
  /** Hashes and target identifiers only; never field content. */
  intent?: {
    /** The claim executor write was sent; retries reconcile instead of resending. */
    executorAssignmentAttempted?: true;
    /** The claim startDate write was sent; retries reconcile instead of resending. */
    startDateAssignmentAttempted?: true;
    /** This write moved a task from not-done to a done status. */
    completionTransitionAttempted?: true;
    /** The completion dueDate write was sent; retries reconcile instead of resending. */
    dueDateAssignmentAttempted?: true;
    /** Pin reconciliation to this completion, even after a reopen. */
    completionTimeSha256?: string;
    startDateSha256?: string;
    contentSha256?: string;
    noteSha256?: string;
    parentExternalId?: string | null;
    statusId?: string;
    /** The stage the status resolved to when the request was first accepted. */
    stage?: TeambitionIssueStage;
    /** External ids only, used to reconcile a dependency write. */
    dependsOn?: string[];
    /** Names, content hashes and positions of the images this operation must get confirmed. */
    attachments?: Array<{ name: string; sha256: string; position: number }>;
  };
  startedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface TeambitionLocalDescription {
  taskId: string;
  teamId: string;
  /** Memhub-side description with local attachment links. */
  description: string;
  /** SHA-256 of the remote note this rendering was confirmed against. */
  remoteNoteSha256?: string;
  updatedAt: string;
}

export interface TeambitionCommentView {
  id: string;
  taskId: string;
  authorId: string;
  content: string;
  createdAt: string;
  /**
   * Files attached to the comment as Teambition reports them. `undefined`
   * means the adapter could not read them back; such a comment never
   * confirms an upload.
   */
  files?: Array<{ id: string; name: string; size?: number; mimeType?: string }>;
  /**
   * Official file ids the comment lists without metadata. They are resolved
   * for one comment at a time with `readCommentFiles`; they never confirm an
   * upload by themselves.
   */
  fileIds?: string[];
}

export interface TeambitionDependencyView {
  taskId: string;
  dependsOnTaskId: string;
}

export interface TeambitionTraceView extends TeambitionIssueView {
  trace_source: 'local';
  teambition_enabled: boolean;
}

/**
 * The personal authorization and query service a collaboration request runs
 * with. It is created per request so a refreshed token is always used, and it
 * never exposes the token itself.
 */
export interface TeambitionAuthorizedAccess {
  caller: TeambitionCaller;
  memhubUserId: string;
  scope: TeambitionQueryScope & {
    instanceId: string;
    statusMap?: Record<string, string>;
  };
  query: TeambitionQueryService;
  authorization: TeambitionAuthorizationIdentity;
  /** False when Panel writes are disabled or the personal grant lacks `task:write`. */
  write: boolean;
  callTool(tool: string, args: Record<string, unknown>): Promise<unknown>;
  /** Read-only tool calls, available even when Panel writes are disabled. */
  callReadTool(tool: string, args: Record<string, unknown>): Promise<unknown>;
  assertAgentOwned(agentId: string): Promise<void>;
  readTask(taskId: string, expected?: TeambitionTaskSnapshot): Promise<TeambitionTaskDetail>;
  binding(taskId: string): import('./binding-store.js').TeambitionBindingRecord | null;
  upsertBinding(input: import('./binding-store.js').TeambitionBindingUpsert): Promise<import('./binding-store.js').TeambitionBindingRecord>;
  projectAllowed(projectId: string): void;
  grantIdentity(): TeambitionAuthorizationIdentity;
  /** Live team and membership role of the caller, read again on every call. */
  teamManagement(): Promise<TeambitionTeamManagement>;
  /**
    * Fails when the personal grant was removed or replaced after this access
    * was created, e.g. during a lock wait or a remote read-back.
    */
  assertGrantUnchanged(): void;
  /**
   * Fails when the effective team project changed after this access was
   * created, e.g. while a write waited for the team source lock.
   */
  assertSourceUnchanged(): void;
}

export interface TeambitionTeamManagement {
  canManage: boolean;
  role: 'owner' | 'admin' | 'member';
}

export interface TeambitionWriteResult {
  taskId?: string;
  commentId?: string;
  updated?: string;
  attachmentId?: string;
  /** Upload credential of a comment attachment, consumed by `commentTask.fileTokens`. */
  fileToken?: string;
  url?: string;
  raw?: unknown;
}

/** Normalized write surface. The default adapter maps it to the official MCP tools. */
export interface TeambitionWriteService {
  createTask(input: {
    projectId: string;
    content: string;
    note?: string;
    parentTaskId?: string;
  }): Promise<TeambitionWriteResult>;
  updateTask(input: {
    taskId: string;
    content?: string;
    note?: string;
    /** `null` removes the parent; `undefined` leaves it unchanged. */
    parentTaskId?: string | null;
    expectedUpdated: string;
  }): Promise<TeambitionWriteResult>;
  assignExecutor(input: {
    taskId: string;
    executorId: string;
    expectedUpdated: string;
  }): Promise<TeambitionWriteResult>;
  setStartDate(input: {
    taskId: string;
    startDate: string;
    expectedUpdated: string;
  }): Promise<TeambitionWriteResult>;
  setDueDate(input: {
    taskId: string;
    dueDate: string;
    expectedUpdated: string;
  }): Promise<TeambitionWriteResult>;
  commentTask(input: {
    taskId: string;
    content: string;
    /** Tokens returned by `uploadAttachment` for this very comment only. */
    fileTokens?: string[];
    expectedUpdated?: string;
  }): Promise<TeambitionWriteResult>;
  readComments(taskId: string): Promise<TeambitionCommentView[]>;
  /**
   * Metadata of the given files of one comment, read with the official
   * file query. Only the requested ids are returned, carrying id, name and
   * size only. It fails when Teambition cannot answer; callers treat that as
   * unverified rather than as a confirmed or missing file.
   */
  readCommentFiles(
    taskId: string,
    commentId: string,
    fileIds: string[],
  ): Promise<NonNullable<TeambitionCommentView['files']>>;
  readDependencies(taskId: string): Promise<TeambitionDependencyView[]>;
  updateStatus(input: {
    taskId: string;
    statusId: string;
    expectedUpdated: string;
  }): Promise<TeambitionWriteResult>;
  createDependency(input: {
    taskId: string;
    dependsOnTaskId: string;
    expectedUpdated?: string;
  }): Promise<TeambitionWriteResult>;
  uploadAttachment(input: {
    taskId: string;
    name: string;
    dataBase64: string;
    mimeType?: string;
  }): Promise<TeambitionWriteResult>;
  readAttachment(input: {
    taskId: string;
    activityId: string;
    fileId: string;
  }): Promise<{
    data: Uint8Array<ArrayBuffer>;
    name: string;
    size: number;
    mimeType: string;
  }>;
}

export type TeambitionWriteServiceFactory = (
  callTool: (tool: string, args: Record<string, unknown>) => Promise<unknown>,
) => TeambitionWriteService;

const CONFLICT_CODES = new Set([
  'tb_detail_changed',
  'tb_detail_mismatch',
  'tb_task_unavailable',
  'tb_project_unavailable',
  'tb_binding_stale',
  'tb_migration_target_unavailable',
]);

/** HTTP status for a `tb_*` code from Core or a `TB_*` code from Panel. */
export function statusForTeambitionCode(code: string): number {
  const value = code.toLowerCase();
  if (CONFLICT_CODES.has(value)) return 409;
  if (value.includes('not_found')) return 404;
  if (value.includes('not_mapped')) return 404;
  if (
    value.includes('not_authorized') ||
    value.includes('not_connected') ||
    value.includes('not_owned') ||
    value.includes('not_bound') ||
    value.includes('cross_project') ||
    value.includes('identity_changed') ||
    value.includes('mismatch') ||
    value.includes('rejected')
  ) {
    return 403;
  }
  return 502;
}

/** Maps Core `tb_*` errors to Panel codes; other errors are returned as-is. */
export function normalizeTeambitionError(err: unknown): unknown {
  if (err instanceof PanelTeambitionError) return err;
  if (
    err &&
    typeof err === 'object' &&
    'code' in err &&
    typeof err.code === 'string' &&
    err.code.startsWith('tb_')
  ) {
    return new PanelTeambitionError(err.code.toUpperCase(), statusForTeambitionCode(err.code));
  }
  return err;
}
