import { createHash } from 'node:crypto';
import type { Logger } from '../infra/logger.js';
import type { PanelTeambitionConfig } from '../config/panel-config.js';
import {
  attachmentDir,
  attachmentUrl,
  listAttachments,
  saveAttachment,
} from '../http/task-attachment-store.js';
import {
  FileTeambitionCollaborationStore,
  TeambitionClaimLockError,
  teambitionClaimScopeKey,
  teambitionOperationKey,
} from './collaboration-store.js';
import { TeambitionStoreLockError, withStoreFileLock } from './store-file-lock.js';
import { commentAttachmentUrl } from './attachment-download.js';
import {
  displayCommentText,
  parseTeambitionCommentContent,
  stripMemhubMarker,
} from './comment-text.js';
import {
  availableStatusIds,
  describeStatusShape,
  resolveStatusTarget,
  statusCandidates,
  type TeambitionStatusMapping,
  type TeambitionStatusTarget,
} from './status-target.js';
import type { FileTeambitionStatusDefaultsStore } from './status-defaults-store.js';
import {
  TEAMBITION_PROVIDER,
  teambitionTaskId,
  type TeambitionAgentLink,
  type TeambitionBindingRecord,
  type TeambitionBindingStore,
} from './binding-store.js';
import {
  OfficialTeambitionWriteService,
  readTeambitionAvailableStatuses,
} from './official-mcp-write.js';
import { unwrapTeambitionToolResult } from './official-mcp.js';
import {
  predecessorsOf,
  readTeambitionDependencyEdges,
  type TeambitionDependencyEdge,
} from './dependency-graph.js';
import {
  normalizeTeambitionError,
  PanelTeambitionError,
  type TeambitionAcceptanceItem,
  type TeambitionAcceptanceRecord,
  type TeambitionAccomplishObservation,
  type TeambitionAttachmentRecord,
  type TeambitionAuthorizedAccess,
  type TeambitionCaller,
  type TeambitionClaimRecord,
  type TeambitionClaimRelease,
  type TeambitionCommentView,
  type TeambitionDueDateAssignmentRecord,
  type TeambitionExecutorAssignmentRecord,
  type TeambitionScheduleDateRecord,
  type TeambitionIssueList,
  type TeambitionIssueStage,
  type TeambitionIssueView,
  type TeambitionLocalDescription,
  type TeambitionManagementMigrationProjectCheck,
  type TeambitionManagementMigrationPendingWrite,
  type TeambitionOperationReceipt,
  type TeambitionSessionRecord,
  type TeambitionSummaryTimesState,
  type TeambitionTaskDetail,
  type TeambitionTransitionView,
  type TeambitionTraceView,
  type TeambitionWorkItemRecord,
  type TeambitionWriteService,
  type TeambitionWriteServiceFactory,
} from './contracts.js';
import type { TeambitionIssueListFilter, TeambitionIssueRequest } from './issue-request.js';
import {
  changeConfirmationToken,
  type TeambitionChangeImpactConfirmationView,
  type TeambitionChangeImpactPreview,
  type TeambitionChangePendingOperationView,
  type TeambitionChangeTaskView,
} from './change-impact.js';
import {
  FileTeambitionChangeConfirmationStore,
  confirmationRecordKey,
  confirmationView,
} from './change-confirmation-store.js';

const TASK_ID = /^task-tb-[0-9a-f]{32}$/;
const CLAIMABLE_STAGES = new Set<TeambitionIssueStage>(['backlog', 'todo']);
const CLOSED_STAGES = new Set<TeambitionIssueStage>(['done', 'cancelled']);
const MAX_LIST_PAGES = 100;
const MAX_LIST_ITEMS = 1000;
const MAX_BLOCKER_READS = 50;
const MAX_SUMMARY_LENGTH = 2000;
/** Agent execution times in the acceptance summary, one line each. */
const SUMMARY_START_LINE = '开始（UTC）: ';
const SUMMARY_END_LINE = '结束（UTC）: ';
/**
 * The only shape accepted as a Teambition completion time. A value without
 * an offset cannot be placed on a timeline, so it is reported as invalid
 * instead of being guessed into a timezone.
 */
const ISO_8601_WITH_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
/** Grant identities that must propagate; they are never a mere failed read-back. */
const GRANT_LOST_CODES = new Set([
  'TB_NOT_CONNECTED',
  'TB_AUTH_REQUIRED',
  'TB_AUTH_REJECTED',
  'TB_GRANT_CHANGED',
]);
/** Outcomes where Teambition itself refused the write, so nothing was applied. */
const UPSTREAM_REJECTED = new Set([
  'TB_REMOTE_CHANGED',
  'TB_WRITE_UNSUPPORTED',
  'TB_TASK_NOT_FOUND',
  'TB_WRITE_REJECTED',
  'TB_WRITE_FAILED',
]);
/** Unconfirmed outcomes the operations report with their own precise code. */
const SPECIFIC_INDETERMINATE = new Set([
  'TB_WRITE_INDETERMINATE',
  'TB_WRITE_NOT_APPLIED',
  'TB_ATTACHMENT_INDETERMINATE',
  'TB_RECONCILIATION_UNSUPPORTED',
]);
/** Transport failures, which Core reports as `tb_upstream_error`. */
// Record reasons while an upload is prepared, sent and confirmed.
const ATTACHMENT_PENDING = 'TB_ATTACHMENT_PENDING';
const ATTACHMENT_INDETERMINATE = 'TB_ATTACHMENT_INDETERMINATE';
const ATTACHMENT_NOT_APPLIED = 'TB_ATTACHMENT_NOT_APPLIED';
const ATTACHMENT_UNVERIFIED = 'TB_ATTACHMENT_UNVERIFIED';
// Attachment outcomes reported with their own code after an upstream write
// may have been applied. The receipt stays indeterminate, so a retry
// reconciles instead of replaying, while the caller learns what is unconfirmed.
const PRECISE_ATTACHMENT_OUTCOMES = new Set([
  ATTACHMENT_NOT_APPLIED,
  'TB_ATTACHMENT_WRITE_UNSUPPORTED',
]);
// Outcomes of a credential request or upload that Teambition did not confirm.
// They stay reconcilable and are never turned into a definite "not applied".
const UPLOAD_INDETERMINATE = new Set([
  ATTACHMENT_INDETERMINATE,
  'TB_UPSTREAM_UNAVAILABLE',
  'TB_UPSTREAM_ERROR',
  'TB_MCP_UPSTREAM_ERROR',
  'TB_MCP_INVALID_RESPONSE',
  'TB_MCP_RESPONSE_TOO_LARGE',
]);
// Upload refusals that describe the caller or the deployment rather than the
// file. They are reported as received instead of being folded into an
// attachment outcome.
const UPLOAD_PASSTHROUGH = new Set([
  'TB_ATTACHMENT_WRITE_UNSUPPORTED',
  'TB_AUTH_REQUIRED',
  'TB_AUTH_REJECTED',
  'TB_WRITE_REAUTH_REQUIRED',
  'TB_WRITE_DISABLED',
  'TB_WRITE_REJECTED',
  'TB_TOOL_NOT_ALLOWED',
  'TB_TASK_NOT_FOUND',
]);
// Upload refusals that are definite and specific to the file. They are kept
// as the attachment reason so a request can be traced back to its cause,
// and they count as "not applied" exactly like the generic code.
const DEFINITE_UPLOAD_REJECTION = new Set(['TB_ATTACHMENT_UPLOAD_REJECTED', 'TB_ATTACHMENT_INVALID']);
// A diagnostic is kept only when it is a plain identifier. Teambition or
// transport text never reaches an attachment record or an error detail.
const SAFE_DIAGNOSTIC = /^[a-z0-9_]{1,64}$/;
const TRANSPORT_FAILURE = new Set([
  'TB_UPSTREAM_UNAVAILABLE',
  'TB_UPSTREAM_ERROR',
  'TB_MCP_UPSTREAM_ERROR',
  'TB_MCP_INVALID_RESPONSE',
]);
const SAFE_ERROR_CODE = /^[A-Z0-9_]{1,64}$/;
const SAFE_RECONCILIATION_REASON = new Set([
  'not_found',
  'ambiguous',
  'unsupported',
  'verified',
  'partial',
]);

function commentAttachmentViews(
  comment: TeambitionCommentView,
  taskId: string,
): NonNullable<TeambitionIssueView['issue']['comments'][number]['files']> {
  const metadata = new Map((comment.files ?? []).map((file) => [file.id, file]));
  const ids = [...new Set([...(comment.fileIds ?? []), ...(comment.files ?? []).map((file) => file.id)])];
  return ids.map((id) => {
    const file = metadata.get(id);
    return {
      id,
      ...(file?.name ? { name: file.name } : {}),
      ...(file?.size === undefined ? {} : { size: file.size }),
      ...(file?.mimeType ? { mime_type: file.mimeType } : {}),
      download_url: commentAttachmentUrl(taskId, comment.id, id),
    };
  });
}

interface ResolvedTarget {
  record: TeambitionBindingRecord;
  link: TeambitionAgentLink | null;
}

interface ReadinessResult {
  ready: boolean;
  reasons: string[];
  basis: 'status_map' | 'basic';
  blockers: Array<{
    taskId: string | null;
    externalId: string | null;
    stage: TeambitionIssueStage | null;
  }>;
}

export interface TeambitionManagementRollbackProjectCheckState {
  check: TeambitionManagementMigrationProjectCheck;
  stateDigest: string;
  claimDigest: string;
  pendingDigest: string;
}

type TeambitionOperationRecord = TeambitionOperationReceipt & {
  projectId?: string;
};

export interface PanelTeambitionCollaborationDependencies {
  config: PanelTeambitionConfig;
  access: (caller: TeambitionCaller) => Promise<TeambitionAuthorizedAccess>;
  authenticateMember: (caller: TeambitionCaller) => Promise<string>;
  assertAgentOwned: (caller: TeambitionCaller, agentId: string) => Promise<void>;
  bindingStore: TeambitionBindingStore;
  /** Team default writeback statuses, read on every status write. */
  statusDefaults: Pick<FileTeambitionStatusDefaultsStore, 'get'>;
  logger: Logger;
  attachmentRoot: string;
  /** Outbound fetch for attachment uploads. Defaults to the global fetch. */
  fetch?: typeof fetch;
  now?: () => number;
  writeFactory?: TeambitionWriteServiceFactory;
}

/**
 * Teambition collaboration: work items, claims, acceptance, write receipts,
 * attachments and traceability. Every write is personally authorized,
 * re-read immediately before it is sent and read back afterwards. The official
 * API has no compare-and-swap precondition, so this narrows the race but does
 * not eliminate it. An unconfirmed write is never reported as success.
 */
export class PanelTeambitionCollaborationService {
  private readonly config: PanelTeambitionConfig;
  private readonly access: (caller: TeambitionCaller) => Promise<TeambitionAuthorizedAccess>;
  private readonly authenticateMember: (caller: TeambitionCaller) => Promise<string>;
  private readonly assertAgentOwned: (
    caller: TeambitionCaller,
    agentId: string,
  ) => Promise<void>;
  private readonly bindingStore: TeambitionBindingStore;
  private readonly statusDefaults: Pick<FileTeambitionStatusDefaultsStore, 'get'>;
  private readonly logger: Logger;
  private readonly attachmentRoot: string;
  private readonly fetchImpl: typeof fetch | undefined;
  private readonly now: () => number;
  private readonly writeFactory: TeambitionWriteServiceFactory;
  private readonly store: FileTeambitionCollaborationStore;
  private readonly locks = new Map<string, Promise<void>>();
  private changeConfirmationStore: FileTeambitionChangeConfirmationStore | undefined;

  constructor(dependencies: PanelTeambitionCollaborationDependencies) {
    this.config = dependencies.config;
    this.access = dependencies.access;
    this.authenticateMember = dependencies.authenticateMember;
    this.assertAgentOwned = dependencies.assertAgentOwned;
    this.bindingStore = dependencies.bindingStore;
    this.statusDefaults = dependencies.statusDefaults;
    this.logger = dependencies.logger;
    this.attachmentRoot = dependencies.attachmentRoot;
    this.fetchImpl = dependencies.fetch;
    this.now = dependencies.now ?? Date.now;
    this.writeFactory = dependencies.writeFactory ?? ((callTool) =>
      new OfficialTeambitionWriteService(
        callTool,
        this.fetchImpl === undefined ? {} : { fetch: this.fetchImpl },
      ));
    this.store = new FileTeambitionCollaborationStore(
      dependencies.config.collaborationStorePath,
    );
  }

  async issue(
    caller: TeambitionCaller,
    request: TeambitionIssueRequest,
  ): Promise<TeambitionIssueView | TeambitionIssueList> {
    const access = await this.access(caller);
    await access.assertAgentOwned(request.agentId);
    if (request.projectId) access.projectAllowed(request.projectId);
    this.store.refresh();
    switch (request.operation) {
      case 'list':
        return this.listIssues(access, request);
      case 'get':
        return this.getIssue(access, request);
      case 'create':
        return this.withTeamSourceLock(caller, async () => {
          access.assertSourceUnchanged();
          return this.runWrite(access, request, (receipt, writeStarted) =>
            this.createIssue(access, request, receipt, writeStarted),
          );
        });
      default:
      break;
    }
    // Every write on an existing task shares one lock per internal task_id, so
    // internal and external identifiers cannot run past each other, and the
    // same request_id is reconciled before a new write is attempted.
    return this.withTaskLock(this.lockKey(access, request), async () => {
      // Membership, Agent ownership and the personal grant may have changed
      // while this request waited for the lock.
      await access.assertAgentOwned(request.agentId);
      access.assertGrantUnchanged();
      access.assertSourceUnchanged();
      return this.withTeamSourceLock(caller, async () => {
        access.assertSourceUnchanged();
        return this.runWrite(access, request, (receipt, writeStarted) =>
          this.writeIssue(access, request, receipt, writeStarted),
        );
      });
    });
  }

  /**
   * Serializes a team's Teambition writes with changes to that team's
   * effective project. The lock is file-based and shared by Panel processes;
   * other teams use their own lock and are never blocked by this team.
   */
  async withTeamSourceLock<T>(
    caller: Pick<TeambitionCaller, 'instanceId' | 'teamId'>,
    update: () => T | Promise<T>,
  ): Promise<T> {
    const identity = createHash('sha256')
      .update(JSON.stringify([caller.instanceId, caller.teamId]))
      .digest('hex')
      .slice(0, 32);
    const lockPath = `${this.config.collaborationStorePath}.source-locks/${identity}.lock`;
    let enteredUpdate = false;
    try {
      return await withStoreFileLock(this.config.collaborationStorePath, lockPath, async () => {
        enteredUpdate = true;
        return update();
      });
    } catch (error) {
      if (!enteredUpdate && error instanceof TeambitionStoreLockError) {
        throw new PanelTeambitionError('TB_SOURCE_LOCK_BUSY', 503);
      }
      throw error;
    }
  }

  private writeIssue(
    access: TeambitionAuthorizedAccess,
    request: TeambitionIssueRequest,
    receipt: TeambitionOperationReceipt,
    writeStarted: () => void,
  ): Promise<TeambitionIssueView> {
    switch (request.operation) {
      case 'prepare':
        return this.prepareIssue(access, request);
      case 'update':
        return this.updateIssue(access, request, receipt, writeStarted);
      case 'comment':
        return this.commentIssue(access, request, receipt, writeStarted);
      case 'dependency':
        return this.addDependencies(access, request, receipt, writeStarted);
      case 'claim':
        return this.claimIssue(access, request, receipt, writeStarted);
      case 'release':
        return this.releaseIssue(access, request);
      case 'complete':
        return this.completeIssue(access, request, receipt, writeStarted);
      default:
        throw new PanelTeambitionError('TB_OPERATION_UNSUPPORTED', 400);
    }
  }

  /**
   * Lock and receipt identity. The internal id is deterministic for an
   * (instance, team, organization, project, external id) tuple, so a request
   * that names the task by `teambition.external_id` locks the same key as one
   * that names it by `task_id`.
   */
  private targetTaskId(
    access: TeambitionAuthorizedAccess,
    request: TeambitionIssueRequest,
  ): string | undefined {
    if (request.taskId) return request.taskId;
    if (!request.externalId || !request.projectId) return undefined;
    return teambitionTaskId({
      instanceId: access.caller.instanceId,
      teamId: access.caller.teamId,
      organizationId: access.scope.organizationId,
      projectId: request.projectId,
      externalId: request.externalId,
    });
  }

  private targetBindingRecord(
    access: TeambitionAuthorizedAccess,
    request: TeambitionIssueRequest,
  ): TeambitionBindingRecord | null {
    const taskId = this.targetTaskId(access, request);
    if (taskId) return access.binding(taskId);
    if (!request.projectId || !request.externalId) return null;
    return this.virtualRecord(access, request.projectId, request.externalId, null);
  }

  private lockKey(access: TeambitionAuthorizedAccess, request: TeambitionIssueRequest): string {
    const record = this.targetBindingRecord(access, request);
    return record
      ? this.claimScopeKey(record)
      : this.targetTaskId(access, request) ?? request.externalId ?? '';
  }

  /**
   * Local revision precondition. A first `prepare` may omit the revision; every
   * other write on an existing task must name the revision it read, and a task
   * without a work item counts as revision 0.
   */
  private assertRevision(
    request: TeambitionIssueRequest,
    taskId: string | undefined,
    record: TeambitionBindingRecord | null,
  ): void {
    if (request.operation === 'create') return;
    const workItem = taskId ? this.store.getWorkItem(taskId) : null;
    const current = workItem?.revision ?? 0;
    // A lost concurrent claim is reported as "already claimed" by the winner,
    // which is the actionable outcome, before its own revision conflict.
    if (request.operation === 'claim') {
      if (record) this.assertNoForeignClaim(record, request.agentId);
      else if (taskId) this.assertNoForeignClaimById(taskId, request.agentId);
    }
    if (request.expectedRevision === undefined) {
      if (request.operation === 'prepare' && !workItem) return;
      throw new PanelTeambitionError('TB_EXPECTED_REVISION_REQUIRED', 400, 'request_failed', {
        current_revision: current,
      });
    }
    if (request.expectedRevision !== current) {
      throw new PanelTeambitionError('TB_REVISION_CONFLICT', 409, 'request_failed', {
        current_revision: current,
        expected_revision: request.expectedRevision,
      });
    }
  }

  /** Local-only trace. Works when the Teambition integration is disabled. */
  async trace(caller: TeambitionCaller, input: {
    agentId: string;
    taskId: string;
  }): Promise<TeambitionTraceView> {
    if (!TASK_ID.test(input.taskId)) {
      throw new PanelTeambitionError('INVALID_TASK_ID', 400);
    }
    const userId = await this.authenticateMember(caller);
    await this.assertAgentOwned(caller, input.agentId);
    let record: TeambitionBindingRecord | null;
    try {
      record = this.bindingStore.get(input.taskId);
    } catch {
      throw new PanelTeambitionError('TB_COLLABORATION_STORE_INVALID', 500);
    }
    if (!record || record.instanceId !== caller.instanceId || record.teamId !== caller.teamId) {
      throw new PanelTeambitionError('TB_BINDING_NOT_FOUND', 404);
    }
    const link =
      record.links.find(
        (item) => item.userId === userId && item.agentId === input.agentId,
      ) ?? null;
    if (!link) throw new PanelTeambitionError('TB_AGENT_NOT_BOUND', 403);
    this.store.refresh();
    const view = await this.buildView({
      access: null,
      caller,
      record,
      link,
      detail: {
        id: record.externalId,
        taskId: record.externalId,
        projectId: record.projectId,
        parentTaskId: record.parentExternalId,
        content: '',
        note: null,
        updated: link.updated,
        isArchived: false,
        isDone: false,
        tfsId: null,
      },
      agentId: input.agentId,
      userId,
      includeChildren: false,
      readinessMode: 'snapshot',
      includeContent: false,
    });
    return {
      ...view,
      trace_source: 'local',
      teambition_enabled: this.config.enabled,
    };
  }

  /**
   * Read-only preview of what leaving one configured project would affect.
   * It never changes the effective team source. The caller's own pending
   * receipts are reconciled with their original request ids; other members'
   * receipts stay unknown because their personal grants cannot be borrowed.
   */
  async changeImpactPreview(
    caller: TeambitionCaller,
    input: { projectId?: string } = {},
  ): Promise<TeambitionChangeImpactPreview> {
    const access = await this.requireChangeManager(caller);
    return this.buildChangeImpactPreview(access, input.projectId);
  }

  /** Records an explicit acknowledgement of still-unknown writes, without applying them. */
  async confirmChangeImpact(
    caller: TeambitionCaller,
    input: {
      confirmationId: string;
      projectId?: string;
      reason?: string;
      requestId: string;
    },
  ): Promise<TeambitionChangeImpactConfirmationView> {
    const access = await this.requireChangeManager(caller);
    const current = await this.buildChangeImpactPreview(access, input.projectId);
    if (input.confirmationId !== current.confirmation.id) {
      throw new PanelTeambitionError('TB_CHANGE_STATE_CHANGED', 409, 'request_failed', {
        current_state_digest: current.confirmation.state_digest,
      });
    }
    if (current.claims.blocking) {
      throw new PanelTeambitionError('TB_CHANGE_CLAIMS_ACTIVE', 409, 'request_failed', {
        claimed: current.claims.items,
      });
    }
    const reason = input.reason?.trim() ?? null;
    if (current.pending_operations.total > 0 && (!reason || reason.length > 500)) {
      throw new PanelTeambitionError('TB_CHANGE_REASON_REQUIRED', 400);
    }
    const record = {
      key: confirmationRecordKey({
        instanceId: access.caller.instanceId,
        teamId: access.caller.teamId,
        userId: access.memhubUserId,
        requestId: input.requestId,
      }),
      confirmationId: current.confirmation.id,
      requestId: input.requestId,
      instanceId: access.caller.instanceId,
      teamId: access.caller.teamId,
      userId: access.memhubUserId,
      projectId: current.project.id,
      reason,
      stateDigest: current.confirmation.state_digest,
      claimDigest: current.confirmation.claim_digest,
      pendingDigest: current.confirmation.pending_digest,
      pendingOperations: current.pending_operations.items.map((item) => ({
        request_id: item.request_id,
        operation: item.operation,
        task_id: item.task_id,
        state: item.state === 'applied' || item.state === 'failed' ? 'indeterminate' : item.state,
      })),
      createdAt: new Date(this.now()).toISOString(),
    };
    try {
      const saved = await this.changeConfirmations.save(record);
      return confirmationView(saved);
    } catch (error) {
      if (error instanceof PanelTeambitionError) throw error;
      throw new PanelTeambitionError('TB_CHANGE_CONFIRMATION_STORE_INVALID', 500);
    }
  }

  async changeConfirmationRecords(
    caller: TeambitionCaller,
    input: { confirmationId?: string; requestId?: string },
  ): Promise<{ items: TeambitionChangeImpactConfirmationView[] }> {
    await this.requireChangeManager(caller);
    try {
      const records = input.confirmationId
        ? [this.changeConfirmations.getByConfirmationId(input.confirmationId)]
        : input.requestId
          ? [this.changeConfirmations.get(input.requestId)]
          : this.changeConfirmations.list(caller.instanceId, caller.teamId);
      return {
        items: records
          .filter((record): record is NonNullable<typeof record> =>
            !!record && record.instanceId === caller.instanceId && record.teamId === caller.teamId,
          )
          .map(confirmationView),
      };
    } catch {
      throw new PanelTeambitionError('TB_CHANGE_CONFIRMATION_STORE_INVALID', 500);
    }
  }

  /**
   * Local, fail-closed impact for management rollback. The caller's own grant
   * is used when available to reconcile pending receipts; unavailable or
   * unauthorized reconciliation remains explicit in the returned evidence.
   */
  async rollbackImpactPreview(
    caller: TeambitionCaller,
    projectIds: string[],
  ): Promise<TeambitionManagementMigrationProjectCheck[]> {
    const states = await this.rollbackImpactCheckStates(caller, projectIds);
    return states.map(({ check }) => check);
  }

  async rollbackImpactCheckStates(
    caller: TeambitionCaller,
    projectIds: string[],
  ): Promise<TeambitionManagementRollbackProjectCheckState[]> {
    try {
      this.store.refresh();
      const records = this.bindingStore.list().filter((record) =>
        record.instanceId === caller.instanceId &&
        record.teamId === caller.teamId
      );
      const operations = this.store
        .listOperationsForTeam(caller.instanceId, caller.teamId)
        .filter((operation) => operation.state === 'pending' || operation.state === 'indeterminate');
      const operationsForProject = (projectId: string) => operations.filter((operation) => {
        const explicitProjectId = (operation as { projectId?: string }).projectId;
        if (explicitProjectId !== undefined) return explicitProjectId === projectId;
        if (!operation.taskId) return true;
        const binding = this.bindingStore.get(operation.taskId);
        return binding ? binding.projectId === projectId : true;
      });
      const access = projectIds.some((projectId) => operationsForProject(projectId).length > 0)
        ? await this.rollbackReconciliationAccess(caller)
        : null;
      return Promise.all(projectIds.map(async (projectId) => {
        const projectRecords = records.filter((record) => record.projectId === projectId);
        const projectOperations = operationsForProject(projectId);
        const operationViews: TeambitionChangePendingOperationView[] = [];
        for (const operation of projectOperations) {
          operationViews.push(await this.rollbackOperationView(
            access,
            operation,
            projectId,
          ));
        }
        const pendingWrites: TeambitionManagementMigrationPendingWrite[] = [];
        for (const operation of operationViews) {
          if (operation.state !== 'pending' && operation.state !== 'indeterminate') continue;
          pendingWrites.push({
            confirmation_id: '',
            request_id: operation.request_id,
            operation: operation.operation,
            task_id: operation.task_id,
            agent_id: operation.agent_id,
            user_id: operation.user_id,
            state: operation.state,
            updated_at: operation.updated_at,
            reconciliation: { ...operation.reconciliation },
          });
        }
        const activeClaims = projectRecords.flatMap((record) =>
          this.effectiveClaims(record)
            .filter((claim) => claim.teamId === caller.teamId && claim.state === 'claimed')
            .map((claim) => ({
              task_id: record.taskId,
              external_id: record.externalId,
              agent_id: claim.agentId,
              user_id: claim.userId,
              state: 'claimed' as const,
              claimed_at: claim.claimedAt,
              updated_at: claim.updatedAt,
            })),
        );
        const oldSessionCount = projectRecords.reduce(
          (total, record) =>
            total + this.store.listSessionsForTask(record.taskId, record.teamId).length,
          0,
        );
        const claimDigest = sha256(JSON.stringify([
          caller.instanceId,
          caller.teamId,
          projectId,
          activeClaims,
        ]));
        const pendingDigest = sha256(JSON.stringify([
          caller.instanceId,
          caller.teamId,
          projectId,
          pendingWrites.map((item) => ({
            request_id: item.request_id,
            state: item.state,
            updated_at: item.updated_at,
            reconciliation: item.reconciliation,
          })),
        ]));
        const stateDigest = sha256(JSON.stringify([
          caller.instanceId,
          caller.teamId,
          projectId,
          projectRecords.map((record) => ({
            task_id: record.taskId,
            links: record.links,
            sessions: this.store.listSessionsForTask(record.taskId, record.teamId),
            claims: activeClaims.filter((claim) => claim.task_id === record.taskId),
            work_item_revision: this.store.getWorkItem(record.taskId)?.revision ?? null,
          })),
          pendingWrites,
        ]));
        if (!this.config.secret) throw new PanelTeambitionError('TB_OAUTH_DISABLED', 503);
        const confirmationId = changeConfirmationToken({
          instanceId: caller.instanceId,
          teamId: caller.teamId,
          projectId,
          stateDigest,
          claimDigest,
          pendingDigest,
          secret: this.config.secret,
        });
        for (const write of pendingWrites) {
          write.confirmation_id = confirmationId;
        }
        return {
          check: {
            project_id: projectId,
            active_claims: activeClaims,
            pending_writes: pendingWrites,
            old_session_count: oldSessionCount,
          },
          stateDigest,
          claimDigest,
          pendingDigest,
        };
      }));
    } catch {
      throw new PanelTeambitionError('TB_COLLABORATION_STORE_INVALID', 500);
    }
  }

  private async rollbackReconciliationAccess(
    caller: TeambitionCaller,
  ): Promise<TeambitionAuthorizedAccess | null> {
    try {
      const access = await this.access(caller);
      const management = await access.teamManagement();
      return management.canManage ? access : null;
    } catch {
      return null;
    }
  }

  private async rollbackOperationView(
    access: TeambitionAuthorizedAccess | null,
    operation: TeambitionOperationReceipt,
    projectId: string,
  ): Promise<TeambitionChangePendingOperationView> {
    if (!access) {
      return this.changeOperationView(operation, {
        state: 'not_attempted',
        reason: 'authorization_required',
      });
    }
    if (!access.scope.projectIds.includes(projectId)) {
      return this.changeOperationView(operation, {
        state: 'not_attempted',
        reason: 'project_not_authorized',
      });
    }
    return this.reconcileChangeOperation(access, operation);
  }

  private get changeConfirmations(): FileTeambitionChangeConfirmationStore {
    try {
      this.changeConfirmationStore ??= new FileTeambitionChangeConfirmationStore(
        `${this.config.collaborationStorePath.replace(/\.json$/, '')}.change-confirmations.json`,
      );
      return this.changeConfirmationStore;
    } catch {
      throw new PanelTeambitionError('TB_CHANGE_CONFIRMATION_STORE_INVALID', 500);
    }
  }

  private async requireChangeManager(
    caller: TeambitionCaller,
  ): Promise<TeambitionAuthorizedAccess> {
    const access = await this.access(caller);
    const management = await access.teamManagement();
    if (!management.canManage) {
      throw new PanelTeambitionError('TB_MANAGEMENT_FORBIDDEN', 403);
    }
    return access;
  }

  private async buildChangeImpactPreview(
    access: TeambitionAuthorizedAccess,
    requestedProjectId?: string,
  ): Promise<TeambitionChangeImpactPreview> {
    const allowedProjectIds = [...new Set(access.scope.projectIds)];
    if (requestedProjectId && !allowedProjectIds.includes(requestedProjectId)) {
      throw new PanelTeambitionError('TB_CHANGE_PROJECT_OUT_OF_SCOPE', 403, 'request_failed', {
        allowed_project_ids: allowedProjectIds,
      });
    }
    if (!requestedProjectId && allowedProjectIds.length > 1) {
      throw new PanelTeambitionError('TB_CHANGE_PROJECT_AMBIGUOUS', 409, 'request_failed', {
        allowed_project_ids: allowedProjectIds,
      });
    }
    const projectId = requestedProjectId ?? allowedProjectIds[0];
    if (!projectId) throw new PanelTeambitionError('TB_NOT_CONFIGURED', 503);

    let records: TeambitionBindingRecord[];
    let operationReceipts;
    try {
      records = this.bindingStore
        .list()
        .filter((record) =>
          record.instanceId === access.caller.instanceId &&
          record.teamId === access.caller.teamId &&
          record.projectId === projectId,
        )
        .sort((left, right) => left.externalId.localeCompare(right.externalId));
      this.store.refresh();
      operationReceipts = this.store
        .listOperationsForTeam(access.caller.instanceId, access.caller.teamId)
        .filter((receipt) => receipt.state === 'pending' || receipt.state === 'indeterminate')
        .filter((receipt) => {
          const explicitProjectId = (receipt as TeambitionOperationRecord).projectId;
          if (explicitProjectId !== undefined) return explicitProjectId === projectId;
          if (!receipt.taskId) return true;
          const binding = this.bindingStore.get(receipt.taskId);
          return binding ? binding.projectId === projectId : true;
        });
    } catch {
      throw new PanelTeambitionError('TB_COLLABORATION_STORE_INVALID', 500);
    }

    const operationViews: TeambitionChangePendingOperationView[] = [];
    for (const receipt of operationReceipts) {
      const view = await this.reconcileChangeOperation(access, receipt);
      operationViews.push(view);
    }
    const pendingOperations = operationViews.filter(
      (operation) => operation.state === 'pending' || operation.state === 'indeterminate',
    );
    const reconciledOperations = operationViews.filter(
      (operation) => operation.state === 'applied' || operation.state === 'failed',
    );
    const operationsByTask = new Map<string, TeambitionChangePendingOperationView[]>();
    for (const operation of pendingOperations) {
      if (!operation.task_id) continue;
      const list = operationsByTask.get(operation.task_id) ?? [];
      list.push(operation);
      operationsByTask.set(operation.task_id, list);
    }

    const taskViews: TeambitionChangeTaskView[] = records.map((record) => {
      const allClaims = this.effectiveClaims(record);
      const ownActiveClaims = allClaims.filter(
        (claim) => claim.teamId === record.teamId && claim.state === 'claimed',
      );
      const otherActiveClaims = allClaims.filter(
        (claim) => claim.teamId !== record.teamId && claim.state === 'claimed',
      );
      return {
        task_id: record.taskId,
        external_id: record.externalId,
        project_id: record.projectId,
        legacy_task_ids: [...(record.legacyTaskIds ?? [])],
        links: record.links.map((link) => ({
          user_id: link.userId,
          agent_id: link.agentId,
          bound_at: link.boundAt,
        })),
        sessions: this.store.listSessionsForTask(record.taskId, record.teamId).map((session) => ({
          user_id: session.userId,
          agent_id: session.agentId,
          session_id: session.sessionId,
          bound_at: session.boundAt,
          last_seen_at: session.lastSeenAt,
        })),
        claims: ownActiveClaims.map((claim) => ({
          task_id: record.taskId,
          external_id: record.externalId,
          agent_id: claim.agentId,
          user_id: claim.userId,
          state: 'claimed' as const,
          claimed_at: claim.claimedAt,
          updated_at: claim.updatedAt,
        })),
        other_team_active_claims: otherActiveClaims.length,
        pending_operations: operationsByTask.get(record.taskId) ?? [],
      };
    });

    const claimItems = taskViews.flatMap((task) => task.claims);
    const otherTeamActiveCount = taskViews.reduce(
      (total, task) => total + task.other_team_active_claims,
      0,
    );
    const issuedAt = new Date(this.now()).toISOString();
    const claimDigest = sha256(JSON.stringify([
      access.caller.instanceId,
      access.caller.teamId,
      projectId,
      claimItems,
      otherTeamActiveCount,
    ]));
    const pendingDigest = sha256(JSON.stringify([
      access.caller.instanceId,
      access.caller.teamId,
      projectId,
      pendingOperations.map((item) => ({
        request_id: item.request_id,
        state: item.state,
        updated_at: item.updated_at,
      })),
    ]));
    const stateDigest = sha256(JSON.stringify([
      access.caller.instanceId,
      access.caller.teamId,
      projectId,
      taskViews.map((task) => ({
        task_id: task.task_id,
        links: task.links,
        sessions: task.sessions,
        claims: task.claims,
        other_team_active_claims: task.other_team_active_claims,
        work_item_revision: this.store.getWorkItem(task.task_id)?.revision ?? null,
      })),
      pendingOperations,
    ]));
    if (!this.config.secret) throw new PanelTeambitionError('TB_OAUTH_DISABLED', 503);
    const confirmationId = changeConfirmationToken({
      instanceId: access.caller.instanceId,
      teamId: access.caller.teamId,
      projectId,
      stateDigest,
      claimDigest,
      pendingDigest,
      secret: this.config.secret,
    });
    return {
      project: {
        id: projectId,
        organization_id: access.scope.organizationId,
      },
      allowed_project_ids: allowedProjectIds,
      tasks: {
        total: taskViews.length,
        items: taskViews,
      },
      claims: {
        blocking: claimItems.length > 0,
        items: claimItems,
        other_team_active_count: otherTeamActiveCount,
      },
      pending_operations: {
        total: pendingOperations.length,
        items: pendingOperations,
      },
      reconciled_operations: {
        total: reconciledOperations.length,
        items: reconciledOperations,
      },
      confirmation: {
        id: confirmationId,
        project_id: projectId,
        required: pendingOperations.length > 0,
        allowed: claimItems.length === 0,
        reason_required: pendingOperations.length > 0,
        state_digest: stateDigest,
        claim_digest: claimDigest,
        pending_digest: pendingDigest,
        issued_at: issuedAt,
      },
      untrusted_content: true,
    };
  }

  private async reconcileChangeOperation(
    access: TeambitionAuthorizedAccess,
    receipt: TeambitionOperationReceipt,
  ): Promise<TeambitionChangePendingOperationView> {
    const current = this.store.getOperation(receipt.key);
    if (!current) {
      return this.changeOperationView(receipt, {
        state: 'not_attempted',
        reason: 'receipt_missing',
      });
    }
    if (current.userId !== access.memhubUserId) {
      return this.changeOperationView(current, {
        state: 'not_attempted',
        reason: 'owner_authorization_required',
      });
    }
    if (!current.taskId) {
      return this.changeOperationView(current, {
        state: 'not_attempted',
        reason: 'target_missing',
      });
    }
    try {
      await access.assertAgentOwned(current.agentId);
    } catch {
      return this.changeOperationView(current, {
        state: 'not_attempted',
        reason: 'agent_not_authorized',
      });
    }
    let failureCode: string | null = null;
    let failureReason: string | null = null;
    try {
      await this.reconcile(access, {
        operation: current.operation,
        agentId: current.agentId,
        taskId: current.taskId,
        requestId: current.requestId,
      }, current);
    } catch (error) {
      if (error instanceof PanelTeambitionError && SAFE_ERROR_CODE.test(error.code)) {
        failureCode = error.code;
        const reconciliation = error.details?.reconciliation;
        if (
          typeof reconciliation === 'string' &&
          SAFE_RECONCILIATION_REASON.has(reconciliation)
        ) {
          failureReason = reconciliation;
        }
      } else {
        failureCode = 'reconciliation_failed';
      }
    }
    const after = this.store.getOperation(current.key) ?? current;
    const resolved = after.state === 'applied' || after.state === 'failed';
    return this.changeOperationView(after, {
      state: resolved ? 'verified' : 'unknown',
      reason: resolved
        ? after.state === 'failed' ? 'definite_failure' : undefined
        : failureReason ??
          failureCode ??
          (after.state === 'pending' ? 'still_pending' : 'still_indeterminate'),
    });
  }

  private changeOperationView(
    receipt: TeambitionOperationReceipt,
    reconciliation: TeambitionChangePendingOperationView['reconciliation'],
  ): TeambitionChangePendingOperationView {
    return {
      request_id: receipt.requestId,
      operation: receipt.operation,
      task_id: receipt.taskId ?? null,
      agent_id: receipt.agentId,
      user_id: receipt.userId,
      state: receipt.state,
      updated_at: receipt.updatedAt,
      reconciliation,
    };
  }

  private async getIssue(
    access: TeambitionAuthorizedAccess,
    request: TeambitionIssueRequest,
  ): Promise<TeambitionIssueView> {
    const target = this.resolveTarget(access, request, {
      requireLink: false,
    });
    const detail = await access.readTask(target.record.externalId);
    if (detail.projectId !== target.record.projectId) {
      throw new PanelTeambitionError('TB_BINDING_STALE', 409);
    }
    const remoteComments = await this.readIssueComments(
      access,
      target.record.externalId,
      target.record.taskId,
    );
    return this.buildView({
      access,
      caller: access.caller,
      record: target.record,
      link: target.link,
      detail,
      agentId: request.agentId,
      userId: access.memhubUserId,
      includeChildren: true,
      readinessMode: 'full',
      remoteComments: remoteComments.comments,
      commentWarnings: remoteComments.warnings,
      verifyPendingDate: true,
    });
  }

  private async readIssueComments(
    access: TeambitionAuthorizedAccess,
    taskId: string,
    internalTaskId: string,
  ): Promise<{
    comments: TeambitionIssueView['issue']['comments'];
    warnings: string[];
  }> {
    try {
      const comments = await new OfficialTeambitionWriteService(
        access.callReadTool,
      ).readComments(taskId);
      return {
        comments: comments.map((comment) => ({
          id: comment.id,
          author_id: comment.authorId,
          // Display form only. Reconciliation keeps using the raw content
          // read by `readComments`, which carries the operation marker.
          body: displayCommentText(comment.content),
          created_at: comment.createdAt,
          kind: 'comment',
          ...(comment.fileIds?.length || comment.files?.length
            ? { files: commentAttachmentViews(comment, internalTaskId) }
            : {}),
        })),
        warnings: [],
      };
    } catch (error) {
      if (
        error instanceof PanelTeambitionError &&
        (error.code === 'TB_AUTH_REQUIRED' || error.code === 'TB_AUTH_REJECTED')
      ) {
        throw error;
      }
      // A local disconnect or account change still rejects the whole response.
      // Only ordinary comment-read failures degrade to a fixed warning.
      access.assertGrantUnchanged();
      return {
        comments: [],
        warnings: ['TB_COMMENTS_UNAVAILABLE'],
      };
    }
  }

  private async prepareIssue(
    access: TeambitionAuthorizedAccess,
    request: TeambitionIssueRequest,
  ): Promise<TeambitionIssueView> {
    // Resolve and read before anything is persisted: a caller without access
    // to the live task must not leave a binding or a work item behind.
    const target = this.resolveTarget(access, request, {
      requireLink: false,
    });
    const detail = await access.readTask(target.record.externalId);
    access.assertGrantUnchanged();
    this.assertNoForeignClaim(target.record, request.agentId);
    const issue = request.issue!;
    const now = new Date(this.now()).toISOString();
    const record = target.link
      ? target.record
      : await access.upsertBinding({
          instanceId: access.caller.instanceId,
          teamId: access.caller.teamId,
          organizationId: access.scope.organizationId,
          projectId: target.record.projectId,
          externalId: target.record.externalId,
          parentExternalId: this.observedParent(detail, target.record),
          userId: access.memhubUserId,
          agentId: request.agentId,
          tbUserId: access.authorization.tbUserId,
          updated: request.updated ?? detail.updated ?? '',
          now,
        });
    const link = this.linkFor(record, access, request.agentId, true);
    // Built from the latest record under the store lock, so a claim that landed
    // during the remote read keeps its assignee and its revision stays unique.
    await this.store.updateWorkItem(target.record.taskId, (existing) => ({
      taskId: target.record.taskId,
      teamId: target.record.teamId,
      kind: issue.kind ?? existing?.kind ?? 'enhancement',
      triage: issue.triage ?? existing?.triage ?? 'needs-triage',
      stage: issue.stage ?? existing?.stage ?? 'backlog',
      labels: issue.labels ?? existing?.labels ?? [],
      assigneeAgentId: existing?.assigneeAgentId ?? null,
      milestone: issue.milestone ?? existing?.milestone ?? '',
      acceptance: mergeAcceptance(existing?.acceptance ?? [], issue.acceptance ?? []),
      // Known blockers are append-only here; removing one is not a prepare.
      blockedBy: [...new Set([...(existing?.blockedBy ?? []), ...(issue.blocked_by ?? [])])],
      revision: existing ? existing.revision + 1 : 0,
      createdByUserId: existing?.createdByUserId ?? access.memhubUserId,
      createdByAgentId: existing?.createdByAgentId ?? request.agentId,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    }));
    access.assertGrantUnchanged();
    return this.buildView({
      access,
      caller: access.caller,
      record,
      link,
      detail,
      agentId: request.agentId,
      userId: access.memhubUserId,
      includeChildren: true,
      readinessMode: 'full',
    });
  }

  private claimScopeKey(record: TeambitionBindingRecord): string {
    return teambitionClaimScopeKey({
      instanceId: record.instanceId,
      organizationId: record.organizationId,
      projectId: record.projectId,
      externalId: record.externalId,
    });
  }

  /** Every claim for the same TB task, including records owned by another team. */
  private effectiveClaims(record: TeambitionBindingRecord): TeambitionClaimRecord[] {
    const scopeKey = this.claimScopeKey(record);
    return this.store
      .listClaims()
      .filter((claim) => {
        if (claim.scopeKey) return claim.scopeKey === scopeKey;
        // Records written before scopeKey existed are classified through
        // their team-scoped binding identity.
        const binding = this.bindingStore.get(claim.taskId);
        return binding ? this.claimScopeKey(binding) === scopeKey : false;
      })
      .sort((left, right) => left.claimedAt.localeCompare(right.claimedAt));
  }

  private activeClaimFor(
    record: TeambitionBindingRecord,
    agentId?: string,
  ): TeambitionClaimRecord | null {
    return (
      this.effectiveClaims(record).find(
        (claim) =>
          claim.state === 'claimed' &&
          (agentId === undefined ||
            (claim.agentId === agentId && claim.teamId === record.teamId)),
      ) ?? null
    );
  }

  /** Only the active claimant may change the work item of a claimed task. */
  private assertNoForeignClaim(record: TeambitionBindingRecord, agentId: string): void {
    const active = this.activeClaimFor(record);
    if (active && (active.agentId !== agentId || active.teamId !== record.teamId)) {
      throw new PanelTeambitionError('TB_ALREADY_CLAIMED', 409, 'request_failed', {
        agent_id: active.agentId,
      });
    }
  }

  private assertNoForeignClaimById(taskId: string, agentId: string): void {
    const active = this.store
      .getClaims(taskId)
      .find((claim) => claim.state === 'claimed');
    if (active && active.agentId !== agentId) {
      throw new PanelTeambitionError('TB_ALREADY_CLAIMED', 409, 'request_failed', {
        agent_id: active.agentId,
      });
    }
  }

  private async createIssue(
    access: TeambitionAuthorizedAccess,
    request: TeambitionIssueRequest,
    receipt: TeambitionOperationReceipt,
    writeStarted: () => void,
  ): Promise<TeambitionIssueView> {
    this.requireWrite(access);
    const marker = this.markerFor(receipt);
    receipt.marker = marker;
    // Resolve the status before anything is sent. An unmapped stage must
    // refuse the whole create instead of leaving a task without its status.
    const statusResolution = await this.statusTarget(access, request, request.projectId!);
    const statusTarget = statusResolution.target;
    const statusId = statusTarget?.statusId;
    receipt.intent = {
      contentSha256: sha256(request.title ?? ''),
      noteSha256: sha256(this.remoteDescription(request, marker)),
      ...(statusId === undefined ? {} : { statusId }),
      ...(statusTarget?.stage === 'done' ? { completionTransitionAttempted: true } : {}),
      ...this.expectedAttachments(request),
    };
    let parentExternalId: string | null = null;
    if (request.issue?.parent_id) {
      const parent = this.resolveTarget(
        access,
        {
          operation: 'get',
          agentId: request.agentId,
          taskId: request.issue.parent_id,
          projectId: request.projectId,
        },
        { requireLink: false },
      );
      parentExternalId = parent.record.externalId;
    }
    receipt.intent = { ...receipt.intent, parentExternalId };
    const note = this.remoteDescription(request, marker);
    await this.store.saveOperation(receipt);
    const write = this.writeFactory(access.callTool);
    access.assertGrantUnchanged();
    writeStarted();
    const result = await write.createTask({
      projectId: request.projectId!,
      content: request.title!,
      note,
      ...(parentExternalId ? { parentTaskId: parentExternalId } : {}),
    });
    if (!result.taskId) {
      throw new PanelTeambitionError('TB_WRITE_INDETERMINATE', 409, 'request_failed', {
        reconciliation: 'not_found',
      });
    }
    let detail = await access.readTask(result.taskId);
    const createdDone = detail.isDone === true || this.stageFor(detail, access.scope).stage === 'done';
    if (statusId !== undefined && !(createdDone && detail.tfsId === statusId)) {
      try {
        await this.assertStatusAvailable(access, result.taskId, statusTarget!);
      } catch (error) {
        // The task exists; only its status could not be applied.
        if (!isStatusTargetRefusal(error)) throw error;
        throw new PanelTeambitionError('TB_WRITE_NOT_APPLIED', 409, 'request_failed', {
          fields: ['status'],
          reason: error.code,
          ...(error.details ?? {}),
        });
      }
      access.assertGrantUnchanged();
      const beforeTransition = detail;
      await write.updateStatus({
        taskId: detail.id,
        statusId,
        expectedUpdated: detail.updated ?? '',
      });
      detail = await access.readTask(detail.id);
      if (statusTarget?.stage === 'done' && !createdDone) {
        const sync = await this.syncDueDateAfterCompletion(access, detail, statusId, {
          receipt, write, before: beforeTransition,
        });
        detail = sync.detail;
        receipt.dueDateAssignment = sync.assignment;
      }
    }
    const mismatched = this.createMismatch(detail, {
      contentSha256: receipt.intent.contentSha256!,
      noteSha256: receipt.intent.noteSha256!,
      parentExternalId,
      projectId: request.projectId!,
      ...(statusId === undefined ? {} : { statusId }),
    });
    if (mismatched.length) {
      throw new PanelTeambitionError('TB_WRITE_NOT_APPLIED', 409, 'request_failed', {
        fields: mismatched,
      });
    }
    access.assertGrantUnchanged();
    const now = new Date(this.now()).toISOString();
    const record = await access.upsertBinding({
      instanceId: access.caller.instanceId,
      teamId: access.caller.teamId,
      organizationId: access.scope.organizationId,
      projectId: request.projectId!,
      externalId: result.taskId,
      parentExternalId,
      userId: access.memhubUserId,
      agentId: request.agentId,
      tbUserId: access.authorization.tbUserId,
      updated: detail.updated ?? '',
      now,
    });
    receipt.taskId = record.taskId;
    receipt.resultRef = {
      taskId: record.taskId,
      remoteUpdated: detail.updated ?? '',
    };
    access.assertGrantUnchanged();
    const local = await this.saveLocalDescription(
      access,
      record,
      request,
      receipt.key,
      detail.note ?? '',
    );
    const remote = await this.uploadRemoteAttachments(
      access,
      record,
      request,
      local,
      receipt,
      write,
      writeStarted,
    );
    this.assertAttachmentsSettled(record.taskId, receipt, remote);
    const link =
      this.linkFor(record, access, request.agentId, true);
    return this.buildView({
      access,
      caller: access.caller,
      record,
      link,
      detail,
      agentId: request.agentId,
      userId: access.memhubUserId,
      includeChildren: true,
      readinessMode: 'full',
      attachments: remote,
      dueDateAssignment: receipt.dueDateAssignment,
    });
  }

  private async updateIssue(
    access: TeambitionAuthorizedAccess,
    request: TeambitionIssueRequest,
    receipt: TeambitionOperationReceipt,
    writeStarted: () => void,
  ): Promise<TeambitionIssueView> {
    this.requireWrite(access);
    if (!request.updated) {
      throw new PanelTeambitionError('TB_REMOTE_VERSION_REQUIRED', 400);
    }
    if (request.issue?.parent_id === null) {
      throw new PanelTeambitionError('TB_WRITE_UNSUPPORTED', 501, 'request_failed', {
        reason: 'parent_detach_unsupported',
      });
    }
    const parentUpdate = request.issue?.parent_id !== undefined;
    const otherIssueUpdate = Object.entries(request.issue ?? {}).some(
      ([key, value]) => key !== 'parent_id' && value !== undefined,
    );
    if (
      parentUpdate &&
      (otherIssueUpdate ||
        request.title !== undefined ||
        request.description !== undefined ||
        request.images)
    ) {
      // update-parent has no versioned response contract. Keep it standalone
      // so no later phase can overwrite a task whose version is unconfirmed.
      throw new PanelTeambitionError('TB_WRITE_UNSUPPORTED', 501, 'request_failed', {
        reason: 'parent_update_must_be_standalone',
      });
    }
    const target = this.resolveTarget(access, request, {
      requireLink: true,
    });
    const before = await access.readTask(target.record.externalId);
    access.assertGrantUnchanged();
    const beforeDone = this.stageFor(before, access.scope).stage === 'done' || before.isDone === true;
    const expectedUpdated = request.updated;
    if ((before.updated ?? '') !== expectedUpdated) {
      throw new PanelTeambitionError('TB_REMOTE_CHANGED', 409, 'request_failed', {
        current_updated: before.updated ?? null,
      });
    }
    const descriptionChanged =
      request.description !== undefined || request.descriptionParts !== undefined;
    const imagesOnly = !!request.images?.length && !descriptionChanged;
    // Teambition keeps text plus placeholders. Memhub may keep verified local
    // image links, so the two renderings start from their own safe old form.
    const remoteBaseDescription = imagesOnly
      ? stripMemhubMarker(before.note ?? '')
      : undefined;
    const localBaseDescription = imagesOnly
      ? this.descriptionForView(
          this.store.getLocalDescription(target.record.taskId),
          before.note ?? '',
        )
      : undefined;
    let parentExternalId: string | undefined;
    if (request.issue?.parent_id !== undefined) {
      const parent = this.resolveTarget(
        access,
        {
          operation: 'get',
          agentId: request.agentId,
          taskId: request.issue.parent_id,
          projectId: target.record.projectId,
        },
        { requireLink: false },
      );
      parentExternalId = parent.record.externalId;
    }
    const note =
      descriptionChanged || imagesOnly
        ? this.remoteDescription(request, undefined, remoteBaseDescription)
        : undefined;
    // Resolve before the first write so an unmapped stage cannot leave a
    // half-applied update behind.
    const statusResolution = await this.statusTarget(
      access,
      request,
      target.record.projectId,
      target.record.externalId,
    );
    const statusTarget = statusResolution.target;
    const statusId = statusTarget?.statusId;
    const statusAlreadyCurrent =
      statusTarget?.stage === 'done' && beforeDone && before.tfsId === statusId;
    const localStage = statusTarget?.stage ?? request.issue?.stage;
    if (statusTarget && !statusAlreadyCurrent) {
      await this.assertStatusAvailable(
        access,
        target.record.externalId,
        statusTarget,
        statusResolution.availableStatusIds,
      );
    }
    receipt.intent = {
      contentSha256: request.title === undefined ? undefined : sha256(request.title),
      noteSha256: note === undefined ? undefined : sha256(note),
      parentExternalId: parentExternalId === undefined ? undefined : parentExternalId,
      ...(statusId === undefined ? {} : { statusId }),
      ...(statusTarget?.stage === 'done' && !beforeDone
        ? { completionTransitionAttempted: true }
        : {}),
      ...(localStage === undefined ? {} : { stage: localStage }),
      ...this.expectedAttachments(request),
    };
    // A crash after Teambition applies the write must leave enough durable
    // intent for the retry to prove every requested field.
    await this.store.saveOperation(receipt);
    const write = this.writeFactory(access.callTool);
    let updated = expectedUpdated;
    let latest = before;
    if (
      request.title !== undefined ||
      note !== undefined ||
      parentExternalId !== undefined
    ) {
      access.assertGrantUnchanged();
      writeStarted();
      const result = await write.updateTask({
        taskId: target.record.externalId,
        expectedUpdated,
        ...(request.title === undefined ? {} : { content: request.title }),
        ...(note === undefined ? {} : { note }),
        ...(parentExternalId === undefined ? {} : { parentTaskId: parentExternalId }),
      });
      const responseUpdated = result.updated;
      latest = await access.readTask(target.record.externalId);
      access.assertGrantUnchanged();
      if (statusId !== undefined) {
        const raw = result.raw;
        const phases =
          raw && typeof raw === 'object' && Array.isArray((raw as { phases?: unknown }).phases)
            ? (raw as { phases: unknown[] }).phases
            : [];
        const fieldsConfirmed = phases.some((phase) => {
          if (!phase || typeof phase !== 'object') return false;
          return (phase as Record<string, unknown>).name === 'fields';
        });
        if (!responseUpdated || result.taskId !== target.record.externalId || !fieldsConfirmed) {
          throw new PanelTeambitionError('TB_WRITE_INDETERMINATE', 409, 'request_failed', {
            reason: 'update_phase_unconfirmed',
            pending: ['status'],
          });
        }
        if ((latest.updated ?? '') !== responseUpdated) {
          throw new PanelTeambitionError('TB_REMOTE_CHANGED', 409, 'request_failed', {
            current_updated: latest.updated ?? null,
            expected_updated: responseUpdated,
          });
        }
        const mismatched = [
          ...(request.title !== undefined && latest.content !== request.title ? ['title'] : []),
          ...(note !== undefined && (latest.note ?? '') !== note ? ['note'] : []),
        ];
        if (mismatched.length) {
          throw new PanelTeambitionError('TB_WRITE_NOT_APPLIED', 409, 'request_failed', {
            fields: mismatched,
          });
        }
        updated = responseUpdated;
      } else {
        updated = responseUpdated ?? updated;
      }
    }
    if (statusId !== undefined && !statusAlreadyCurrent) {
      access.assertGrantUnchanged();
      writeStarted();
      const result = await write.updateStatus({
        taskId: target.record.externalId,
        statusId,
        expectedUpdated: updated,
      });
      updated = result.updated ?? updated;
    }
    let after = await access.readTask(target.record.externalId);
    if (
      (request.title !== undefined && after.content !== request.title) ||
      (note !== undefined && (after.note ?? '') !== note) ||
      (parentExternalId !== undefined && (after.parentTaskId ?? null) !== parentExternalId) ||
      (statusId !== undefined && (after.tfsId ?? null) !== statusId)
    ) {
      throw new PanelTeambitionError('TB_WRITE_NOT_APPLIED', 409);
    }
    access.assertGrantUnchanged();
    if (statusTarget?.stage === 'done' && !beforeDone && statusId !== undefined) {
      const sync = await this.syncDueDateAfterCompletion(access, after, statusId, {
        receipt, write, before: latest,
      });
      after = sync.detail;
      receipt.dueDateAssignment = sync.assignment;
    }
    const now = new Date(this.now()).toISOString();
    const record = await access.upsertBinding({
      instanceId: access.caller.instanceId,
      teamId: access.caller.teamId,
      organizationId: access.scope.organizationId,
      projectId: target.record.projectId,
      externalId: target.record.externalId,
      parentExternalId: after.parentTaskId ?? null,
      userId: access.memhubUserId,
      agentId: request.agentId,
      tbUserId: access.authorization.tbUserId,
      updated: after.updated ?? updated,
      now,
    });
    if (localStage) {
      const stage = localStage;
      await this.store.updateWorkItem(target.record.taskId, (current) =>
        current ? { ...current, stage, revision: current.revision + 1, updatedAt: now } : null,
      );
    }
    receipt.resultRef = {
      taskId: record.taskId,
      remoteUpdated: after.updated ?? updated,
    };
    access.assertGrantUnchanged();
    if (descriptionChanged || imagesOnly) {
      const local = await this.saveLocalDescription(
        access,
        record,
        request,
        receipt.key,
        after.note ?? '',
        localBaseDescription,
      );
      const remote = await this.uploadRemoteAttachments(
        access,
        record,
        request,
        local,
        receipt,
        write,
        writeStarted,
      );
      this.assertAttachmentsSettled(record.taskId, receipt, remote);
    }
    const link =
      this.linkFor(record, access, request.agentId, true);
    return this.buildView({
      access,
      caller: access.caller,
      record,
      link,
      detail: after,
      agentId: request.agentId,
      userId: access.memhubUserId,
      includeChildren: true,
      readinessMode: 'full',
      attachments: this.store.getAttachments(record.taskId),
      dueDateAssignment: receipt.dueDateAssignment,
    });
  }

  private async commentIssue(
    access: TeambitionAuthorizedAccess,
    request: TeambitionIssueRequest,
    receipt: TeambitionOperationReceipt,
    writeStarted: () => void,
  ): Promise<TeambitionIssueView> {
    this.requireWrite(access);
    const target = this.resolveTarget(access, request, {
      requireLink: true,
    });
    // Read before writing so an inaccessible or deleted task is refused before
    // a comment is sent, and a supplied remote version is checked up front.
    const detail = await access.readTask(target.record.externalId);
    access.assertGrantUnchanged();
    if (request.updated !== undefined && (detail.updated ?? '') !== request.updated) {
      throw new PanelTeambitionError('TB_REMOTE_CHANGED', 409, 'request_failed', {
        current_updated: detail.updated ?? null,
      });
    }
    const marker = this.markerFor(receipt);
    receipt.marker = marker;
    const content = `${request.body}\n\n${marker}`;
    receipt.intent = this.expectedAttachments(request);
    await this.store.saveOperation(receipt);
    const write = this.writeFactory(access.callTool);
    const images = request.images ?? [];
    // Images of a comment are saved as local attachments only. The task's
    // local description and its Teambition note are left untouched.
    const local = images.length
      ? (await this.saveLocalImages(access, target.record, request, receipt.key)).saved
      : [];
    const fileTokens = this.config.attachmentWriteEnabled && local.length
      ? await this.uploadCommentFiles(access, write, target.record, request, local)
      : [];
    const found = await this.postComment(write, {
      taskId: target.record.externalId,
      content,
      marker,
      ...(fileTokens.length ? { fileTokens } : {}),
      ...(request.updated ? { expectedUpdated: request.updated } : {}),
      beforeWrite: async () => {
        access.assertGrantUnchanged();
        if (fileTokens.length) {
          await this.markAttachmentRecords(target.record.taskId, local, {
            state: 'indeterminate',
            reason: ATTACHMENT_INDETERMINATE,
          });
        }
        writeStarted();
      },
      onRejected: async (code) => {
        if (!fileTokens.length) return;
        // A refusal is definite: the comment, and with it the files, was not
        // created. The local copies stay and the images are reported as not
        // applied.
        await this.markAttachmentRecords(target.record.taskId, local, {
          state: 'disabled',
          reason: code === 'TB_ATTACHMENT_WRITE_UNSUPPORTED' ? code : ATTACHMENT_NOT_APPLIED,
        });
      },
      unconfirmed: () =>
        new PanelTeambitionError('TB_WRITE_INDETERMINATE', 409, 'request_failed', {
          reconciliation: 'not_found',
        }),
      refused: () => new PanelTeambitionError('TB_WRITE_NOT_APPLIED', 409),
    });
    if (fileTokens.length) {
      await this.settleAttachmentRecords(
        target.record,
        receipt,
        await this.commentWithFiles(write, found),
        local,
      );
    }
    if (images.length) {
      this.assertAttachmentsSettled(
        target.record.taskId,
        receipt,
        this.store.getAttachments(target.record.taskId),
      );
    }
    access.assertGrantUnchanged();
    receipt.taskId = target.record.taskId;
    receipt.resultRef = {
      taskId: target.record.taskId,
      commentId: found!.id,
      remoteUpdated: detail.updated ?? '',
    };
    return this.buildView({
      access,
      caller: access.caller,
      record: target.record,
      link: target.link,
      detail,
      agentId: request.agentId,
      userId: access.memhubUserId,
      includeChildren: true,
      readinessMode: 'full',
      attachments: this.store.getAttachments(target.record.taskId),
    });
  }

  private async addDependencies(
    access: TeambitionAuthorizedAccess,
    request: TeambitionIssueRequest,
    receipt: TeambitionOperationReceipt,
    writeStarted: () => void,
  ): Promise<TeambitionIssueView> {
    this.requireWrite(access);
    if (!this.config.dependencyWriteEnabled) {
      throw new PanelTeambitionError('TB_DEPENDENCY_WRITE_UNVERIFIED', 503);
    }
    const target = this.resolveTarget(access, request, {
      requireLink: true,
    });
    if (!request.updated) {
      throw new PanelTeambitionError('TB_REMOTE_VERSION_REQUIRED', 400);
    }
    const detail = await access.readTask(target.record.externalId);
    access.assertGrantUnchanged();
    const expectedUpdated = request.updated;
    if ((detail.updated ?? '') !== expectedUpdated) {
      throw new PanelTeambitionError('TB_REMOTE_CHANGED', 409, 'request_failed', {
        current_updated: detail.updated ?? null,
      });
    }
    const blockers = request.issue!.blocked_by!;
    const blockerRecords = blockers.map((blockerId) =>
      this.resolveTarget(
        access,
        {
          operation: 'get',
          agentId: request.agentId,
          taskId: blockerId,
          projectId: target.record.projectId,
        },
        { requireLink: false },
      ).record,
    );
    await this.assertNoDependencyCycle(
      access,
      target.record.externalId,
      blockerRecords.map((blocker) => blocker.externalId),
    );
    const dependsOn = blockerRecords.map((blocker) => blocker.externalId);
    receipt.taskId = target.record.taskId;
    receipt.intent = { dependsOn };
    await this.store.saveOperation(receipt);
    const write = this.writeFactory(access.callTool);
    for (const blocker of blockerRecords) {
      access.assertGrantUnchanged();
      writeStarted();
      await write.createDependency({
        taskId: target.record.externalId,
        dependsOnTaskId: blocker.externalId,
        expectedUpdated,
      });
    }
    const edges = await readTeambitionDependencyEdges(access.callTool, [
      target.record.externalId,
    ]);
    const known = new Set(
      predecessorsOf(edges, target.record.externalId).map((edge) => edge.fromId),
    );
    for (const externalId of dependsOn) {
      if (!known.has(externalId)) {
        throw new PanelTeambitionError('TB_WRITE_INDETERMINATE', 409, 'request_failed', {
          reconciliation: 'not_found',
        });
      }
    }
    access.assertGrantUnchanged();
    const now = new Date(this.now()).toISOString();
    await this.store.updateWorkItem(target.record.taskId, (current) =>
      current
        ? {
            ...current,
            blockedBy: [...new Set([...current.blockedBy, ...blockers])],
            revision: current.revision + 1,
            updatedAt: now,
          }
        : null,
    );
    const record = await access.upsertBinding({
      instanceId: access.caller.instanceId,
      teamId: access.caller.teamId,
      organizationId: access.scope.organizationId,
      projectId: target.record.projectId,
      externalId: target.record.externalId,
      parentExternalId: this.observedParent(detail, target.record),
      userId: access.memhubUserId,
      agentId: request.agentId,
      tbUserId: access.authorization.tbUserId,
      updated: detail.updated ?? expectedUpdated,
      now,
    });
    receipt.taskId = record.taskId;
    receipt.resultRef = {
      taskId: record.taskId,
      remoteUpdated: detail.updated ?? expectedUpdated,
    };
    const link = this.linkFor(record, access, request.agentId, true);
    return this.buildView({
      access,
      caller: access.caller,
      record,
      link,
      detail,
      agentId: request.agentId,
      userId: access.memhubUserId,
      includeChildren: true,
      readinessMode: 'full',
    });
  }

  private async claimIssue(
    access: TeambitionAuthorizedAccess,
    request: TeambitionIssueRequest,
    receipt: TeambitionOperationReceipt,
    writeStarted: () => void,
  ): Promise<TeambitionIssueView> {
    const target = this.resolveTarget(access, request, {
      requireLink: false,
    });
    const detail = await access.readTask(target.record.externalId);
    access.assertGrantUnchanged();
    if (request.updated !== undefined && (detail.updated ?? '') !== request.updated) {
      throw new PanelTeambitionError('TB_REMOTE_CHANGED', 409, 'request_failed', {
        current_updated: detail.updated ?? null,
      });
    }
    const scopeKey = this.claimScopeKey(target.record);
    const active = this.activeClaimFor(target.record);
    if (active) {
      if (active.agentId === request.agentId && active.teamId === target.record.teamId) {
        if (
          active.userId !== access.memhubUserId ||
          active.tbUserId !== access.authorization.tbUserId
        ) {
          throw new PanelTeambitionError('TB_ALREADY_CLAIMED', 409, 'request_failed', {
            agent_id: active.agentId,
            reason:
              active.tbUserId === undefined ? 'tb_identity_unverified' : 'tb_identity_changed',
          });
        }
        return this.buildView({
          access,
          caller: access.caller,
          record: target.record,
          link: target.link,
          detail,
          agentId: request.agentId,
          userId: access.memhubUserId,
          includeChildren: true,
          readinessMode: 'full',
        });
      }
      throw new PanelTeambitionError('TB_ALREADY_CLAIMED', 409, 'request_failed', {
        agent_id: active.agentId,
      });
    }
    const workItem = this.store.getWorkItem(target.record.taskId);
    const readiness = await this.readiness(access, detail, workItem, null, 'full');
    if (!readiness.ready) {
      throw new PanelTeambitionError('TB_NOT_READY', 409, 'request_failed', {
        reasons: readiness.reasons,
      });
    }
    // Dependency reads can take time. Recheck the personal grant before the
    // first local mutation so a disconnected caller cannot leave a claim.
    access.assertGrantUnchanged();
    const now = new Date(this.now()).toISOString();
    // Claiming is the second way a user/Agent link is established.
    const record = target.link
      ? target.record
      : await access.upsertBinding({
          instanceId: access.caller.instanceId,
          teamId: access.caller.teamId,
          organizationId: access.scope.organizationId,
          projectId: target.record.projectId,
          externalId: target.record.externalId,
          parentExternalId: this.observedParent(detail, target.record),
          userId: access.memhubUserId,
          agentId: request.agentId,
          tbUserId: access.authorization.tbUserId,
          updated: request.updated ?? detail.updated ?? '',
          now,
        });
    const link = this.linkFor(record, access, request.agentId, true);
    let latestDetail = detail;
    let savedClaim: TeambitionClaimRecord | null = null;
    try {
      await this.store.withClaimLock(scopeKey, async () => {
        access.assertGrantUnchanged();
        const currentActive = this.activeClaimFor(target.record);
        if (currentActive) {
          if (
            currentActive.agentId === request.agentId &&
            currentActive.teamId === target.record.teamId
          ) {
            return;
          }
          throw new PanelTeambitionError('TB_ALREADY_CLAIMED', 409, 'request_failed', {
            agent_id: currentActive.agentId,
          });
        }
        const currentWorkItem = this.store.getWorkItem(target.record.taskId);
        if (!currentWorkItem) {
          throw new PanelTeambitionError('TB_NOT_READY', 409, 'request_failed', {
            reasons: ['work_item_missing'],
          });
        }
        if (currentWorkItem.revision !== request.expectedRevision) {
          throw new PanelTeambitionError('TB_REVISION_CONFLICT', 409, 'request_failed', {
            current_revision: currentWorkItem.revision,
            expected_revision: request.expectedRevision,
          });
        }
        if (currentWorkItem.assigneeAgentId !== null) {
          throw new PanelTeambitionError('TB_ALREADY_CLAIMED', 409, 'request_failed', {
            agent_id: currentWorkItem.assigneeAgentId,
          });
        }
        latestDetail = await access.readTask(record.externalId);
        access.assertGrantUnchanged();
        if (request.updated !== undefined && (latestDetail.updated ?? '') !== request.updated) {
          throw new PanelTeambitionError('TB_REMOTE_CHANGED', 409, 'request_failed', {
            current_updated: latestDetail.updated ?? null,
            expected_updated: request.updated,
          });
        }
        const currentReadiness = await this.readiness(
          access,
          latestDetail,
          currentWorkItem,
          null,
          'full',
        );
        if (!currentReadiness.ready) {
          throw new PanelTeambitionError('TB_NOT_READY', 409, 'request_failed', {
            reasons: currentReadiness.reasons,
          });
        }
        const executorAssignment = this.initialExecutorAssignment(access, latestDetail);
        const startDateAssignment = this.initialStartDateAssignment(
          access,
          latestDetail,
          now,
        );
        const claim: TeambitionClaimRecord = {
          taskId: target.record.taskId,
          teamId: target.record.teamId,
          requestId: request.requestId,
          agentId: request.agentId,
          userId: access.memhubUserId,
          tbUserId: access.authorization.tbUserId,
          scopeKey,
          executorAssignment,
          startDateAssignment,
          state: 'claimed',
          claimedAt: now,
          updatedAt: now,
        };
        await this.store.saveClaimWithWorkItem(
          target.record.taskId,
          [...this.store.getClaims(target.record.taskId), claim],
          {
            ...currentWorkItem,
            assigneeAgentId: request.agentId,
            revision: currentWorkItem.revision + 1,
            updatedAt: now,
          },
        );
        savedClaim = claim;
        latestDetail = await this.syncClaimantAssignments(
          access,
          record,
          claim,
          latestDetail,
          receipt,
          writeStarted,
        );
      });
    } catch (error) {
      if (error instanceof TeambitionClaimLockError) {
        throw new PanelTeambitionError('TB_CLAIM_LOCK_BUSY', 503);
      }
      throw error;
    }
    if (!savedClaim) {
      return this.buildView({
        access,
        caller: access.caller,
        record,
        link,
        detail: latestDetail,
        agentId: request.agentId,
        userId: access.memhubUserId,
        includeChildren: true,
        readinessMode: 'full',
      });
    }
    receipt.taskId = target.record.taskId;
    receipt.resultRef = {
      taskId: target.record.taskId,
      remoteUpdated: latestDetail.updated ?? detail.updated ?? '',
    };
    access.assertGrantUnchanged();
    return this.buildView({
      access,
      caller: access.caller,
      record,
      link,
      detail: latestDetail,
      agentId: request.agentId,
      userId: access.memhubUserId,
      includeChildren: true,
      readinessMode: 'full',
    });
  }

  private async releaseIssue(
    access: TeambitionAuthorizedAccess,
    request: TeambitionIssueRequest,
  ): Promise<TeambitionIssueView> {
    // The operator needs no task link: an owner or administrator ends a claim
    // on behalf of the team. Only their own grant reads the task.
    const target = this.resolveTarget(access, request, {
      requireLink: false,
    });
    // Access is proven by the live read before the local claim changes.
    const detail = await access.readTask(target.record.externalId);
    access.assertGrantUnchanged();
    const now = new Date(this.now()).toISOString();
    try {
      await this.store.withClaimLock(this.claimScopeKey(target.record), async () => {
        access.assertGrantUnchanged();
        const currentActive = this.activeClaimFor(target.record);
        const release = await this.authorizeRelease(access, request, currentActive);
        const workItem = this.store.getWorkItem(target.record.taskId);
        if (!workItem || workItem.revision !== request.expectedRevision) {
          throw new PanelTeambitionError('TB_REVISION_CONFLICT', 409, 'request_failed', {
            current_revision: workItem?.revision ?? 0,
            expected_revision: request.expectedRevision,
          });
        }
        const claims = this.store.getClaims(target.record.taskId);
        const index = claims.findIndex(
          (claim) =>
            claim.state === 'claimed' &&
            claim.agentId === currentActive!.agentId &&
            claim.teamId === target.record.teamId,
        );
        if (index < 0) throw new PanelTeambitionError('TB_NOT_CLAIMED', 409);
        claims[index] = { ...claims[index]!, state: 'released', updatedAt: now, release };
        await this.store.saveClaimWithWorkItem(
          target.record.taskId,
          claims,
          workItem.assigneeAgentId === currentActive!.agentId
            ? {
                ...workItem,
                assigneeAgentId: null,
                revision: workItem.revision + 1,
                updatedAt: now,
              }
            : workItem,
        );
      });
    } catch (error) {
      if (error instanceof TeambitionClaimLockError) {
        throw new PanelTeambitionError('TB_CLAIM_LOCK_BUSY', 503);
      }
      throw error;
    }
    access.assertGrantUnchanged();
    return this.buildView({
      access,
      caller: access.caller,
      record: target.record,
      link: target.link,
      detail,
      agentId: request.agentId,
      userId: access.memhubUserId,
      includeChildren: true,
      readinessMode: 'full',
    });
  }

  /**
   * The claimant may end their own claim. Anyone else must be an effective
   * owner or administrator of the claiming team, which is the caller's own
   * team, and must state a reason. Another team's claim is never theirs to end.
   */
  private async authorizeRelease(
    access: TeambitionAuthorizedAccess,
    request: TeambitionIssueRequest,
    active: TeambitionClaimRecord | null,
  ): Promise<TeambitionClaimRelease> {
    if (!active) throw new PanelTeambitionError('TB_NOT_CLAIMED', 409);
    if (active.teamId !== access.caller.teamId) {
      throw new PanelTeambitionError('TB_RELEASE_FORBIDDEN', 403, 'request_failed', {
        reason: 'other_team',
        agent_id: active.agentId,
      });
    }
    const operator = {
      userId: access.memhubUserId,
      agentId: request.agentId,
      requestId: request.requestId!,
    };
    if (active.agentId === request.agentId) {
      return {
        ...operator,
        role: 'claimant',
        ...(request.reason ? { reason: request.reason } : {}),
      };
    }
    const management = await access.teamManagement();
    if (!management.canManage) {
      throw new PanelTeambitionError('TB_RELEASE_FORBIDDEN', 403, 'request_failed', {
        reason: 'not_claimant_or_manager',
      });
    }
    if (!request.reason) {
      throw new PanelTeambitionError('TB_RELEASE_REASON_REQUIRED', 400);
    }
    return {
      ...operator,
      role: management.role === 'owner' ? 'owner' : 'admin',
      reason: request.reason,
    };
  }

  private async completeIssue(
    access: TeambitionAuthorizedAccess,
    request: TeambitionIssueRequest,
    receipt: TeambitionOperationReceipt,
    writeStarted: () => void,
  ): Promise<TeambitionIssueView> {
    const target = this.resolveTarget(access, request, {
      requireLink: true,
    });
    const workItem = this.store.getWorkItem(target.record.taskId);
    if (!workItem || !workItem.acceptance.length) {
      throw new PanelTeambitionError('TB_ACCEPTANCE_MISSING', 409);
    }
    const claims = this.effectiveClaims(target.record);
    const claimIndex = claims.findIndex(
      (claim) =>
        claim.state === 'claimed' &&
        claim.agentId === request.agentId &&
        claim.teamId === target.record.teamId,
    );
    if (claimIndex < 0) throw new PanelTeambitionError('TB_NOT_CLAIMED', 409);
    const supplied = request.issue!.acceptance!;
    if (supplied.length !== workItem.acceptance.length) {
      throw new PanelTeambitionError('TB_ACCEPTANCE_INCOMPLETE', 409);
    }
    for (const item of workItem.acceptance) {
      const match = supplied.find((candidate) => candidate.text === item.text);
      if (!match || !match.done) {
        throw new PanelTeambitionError('TB_ACCEPTANCE_INCOMPLETE', 409);
      }
    }
    const evidence = request.issue!.evidence!;
    if (!evidence.trim()) throw new PanelTeambitionError('TB_EVIDENCE_REQUIRED', 409);
    const detail = await access.readTask(target.record.externalId);
    access.assertGrantUnchanged();
    // An optional remote version names the task the caller read. The summary
    // comment moves `updated` on its own, so this check runs before anything
    // is sent and never against the post-comment value.
    if (request.updated !== undefined && (detail.updated ?? '') !== request.updated) {
      throw new PanelTeambitionError('TB_REMOTE_CHANGED', 409, 'request_failed', {
        current_updated: detail.updated ?? null,
        expected_updated: request.updated,
      });
    }
    // A statusMap entry wins over a false isDone flag: a task moved to a
    // cancelled or done taskflow status in Teambition is closed for Memhub
    // even when isDone has not been set.
    const remoteStage = this.stageFor(detail, access.scope).stage;
    if (detail.isDone || detail.isArchived || remoteStage === 'done' || remoteStage === 'cancelled') {
      throw new PanelTeambitionError('TB_TASK_CLOSED', 409, 'request_failed', {
        remote_done: detail.isDone ?? false,
        remote_archived: detail.isArchived ?? false,
        remote_stage: remoteStage,
      });
    }
    const graph = await this.collectBlockers(access, target.record.externalId, workItem);
    if (!graph.complete) {
      throw new PanelTeambitionError('TB_GRAPH_INCOMPLETE', 409, 'request_failed', {
        reason: 'dependency_check_unavailable',
      });
    }
    if (graph.blockers.some((blocker) => blocker.stage !== 'done')) {
      throw new PanelTeambitionError('TB_BLOCKERS_UNRESOLVED', 409, 'request_failed', {
        blockers: graph.blockers
          .filter((blocker) => blocker.stage !== 'done')
          .map((blocker) => ({
            task_id: blocker.taskId,
            external_id: blocker.externalId,
            stage: blocker.stage,
          })),
      });
    }
    const remoteChildren = await this.remoteChildren(access, target.record);
    if (!remoteChildren.complete) {
      throw new PanelTeambitionError('TB_GRAPH_INCOMPLETE', 409, 'request_failed', {
        reason: remoteChildren.reason ?? 'unknown',
      });
    }
    const childExternalIds = new Set([
      ...this.childrenFor(target.record).map((child) => child.externalId),
      ...remoteChildren.children.map((child) => child.id),
    ]);
    const openChildren: string[] = [];
    for (const externalId of [...childExternalIds].slice(0, MAX_BLOCKER_READS)) {
      try {
        const childDetail = await access.readTask(externalId);
        if ((childDetail.parentTaskId ?? null) !== target.record.externalId) continue;
        const childStage = this.stageFor(childDetail, access.scope).stage;
        if (childStage === null || !CLOSED_STAGES.has(childStage)) openChildren.push(externalId);
      } catch {
        openChildren.push(externalId);
      }
    }
    if (openChildren.length) {
      throw new PanelTeambitionError('TB_CHILDREN_OPEN', 409, 'request_failed', {
        task_ids: openChildren,
      });
    }
    const marker = this.markerFor(receipt);
    receipt.marker = marker;
    // Persist the deterministic marker before the first remote summary write.
    // A crash after Teambition accepted the comment can then always reconcile
    // the same request, even if the later local acceptance save never ran.
    await this.store.saveOperation(receipt);
    const completedItems = workItem.acceptance.map((item) => ({ ...item, done: true }));
    if (request.issue?.status_id !== undefined) {
      // An invalid explicit completion target is refused before the summary is
      // written, so it can never fall back to a default or leave a half request.
      const explicitStatusId = request.issue.status_id;
      const statusTarget = resolveStatusTarget({
        mapping: this.statusMapping(access),
        stage: 'done',
        explicitStatusId,
      })!;
      if (this.config.writeEnabled) {
        this.requireWrite(access);
        await this.assertStatusAvailable(access, target.record.externalId, statusTarget);
      }
    }
    let view!: TeambitionIssueView;
    try {
      await this.store.withClaimLock(this.claimScopeKey(target.record), async () => {
        access.assertGrantUnchanged();
        const currentClaims = this.effectiveClaims(target.record);
        const currentClaim = currentClaims.find(
          (claim) =>
            claim.state === 'claimed' &&
            claim.agentId === request.agentId &&
            claim.teamId === target.record.teamId,
        );
        if (!currentClaim) throw new PanelTeambitionError('TB_NOT_CLAIMED', 409);
        const currentWorkItem = this.store.getWorkItem(target.record.taskId);
        if (!currentWorkItem || currentWorkItem.revision !== workItem.revision) {
          throw new PanelTeambitionError('TB_REVISION_CONFLICT', 409, 'request_failed', {
            current_revision: currentWorkItem?.revision ?? 0,
            expected_revision: workItem.revision,
          });
        }
        const now = new Date(this.now()).toISOString();
        const startedAt = currentClaim.claimedAt;
        // The end is the acceptance time. A clock that went backwards would
        // place it before the claim, so the completion is refused instead of
        // recording an impossible interval.
        const startedMs = Date.parse(startedAt);
        if (
          !Number.isFinite(Date.parse(now)) ||
          !Number.isFinite(startedMs) ||
          Date.parse(now) < startedMs
        ) {
          throw new PanelTeambitionError('TB_CLOCK_SKEW', 409, 'request_failed', {
            started_at: startedAt,
            completed_at: now,
          });
        }
        const summary = this.acceptanceSummary({
          taskId: target.record.taskId,
          agentId: request.agentId,
          startedAt,
          completedAt: now,
          acceptance: completedItems,
          evidence,
          marker,
        });
        let writeback: TeambitionAcceptanceRecord['writeback'];
        let foundComment: TeambitionCommentView | null = null;
        let write: TeambitionWriteService | undefined;
        if (!this.config.writeEnabled) {
          writeback = { state: 'disabled', at: now, detail: 'write_disabled' };
        } else {
          this.requireWrite(access);
          access.assertGrantUnchanged();
          write = this.writeFactory(access.callTool);
          try {
            writeStarted();
            const result = await write.commentTask({
              taskId: target.record.externalId,
              content: summary,
              expectedUpdated: detail.updated ?? target.link?.updated,
            });
            const comments = await write.readComments(target.record.externalId);
            const found =
              comments.find((comment) => comment.id === result.commentId) ??
              comments.find((comment) => comment.content.includes(marker));
            foundComment = found ?? null;
            writeback = found
              ? { state: 'applied', at: now, commentId: found.id }
              : {
                  state: 'indeterminate',
                  at: now,
                  detail: 'comment_not_found_after_write',
                };
          } catch (error) {
            writeback = {
              state: 'indeterminate',
              at: now,
              detail: error instanceof PanelTeambitionError ? error.code : 'TB_WRITE_FAILED',
            };
          }
        }
        access.assertGrantUnchanged();
        const summaryTimes = this.summaryTimesState(
          { startedAt, submittedAt: now },
          writeback,
          foundComment,
        );
        // The business completion is a separate write, attempted only after the
        // summary is confirmed. Teambition's completion time is then read from
        // the task as it stands after that transition, under the same grant. A
        // failed read says nothing about the writes, which `writeback` and
        // `transition` report on their own.
        const completion =
          writeback.state === 'applied' && write
            ? await this.transitionToDone(
                access,
                target.record,
                request,
                target.record.externalId,
                detail,
                write,
                receipt,
                startedAt,
              )
            : {
                transition: {
                  state: 'skipped' as const,
                  at: new Date(this.now()).toISOString(),
                  status_id: null,
                  detail: this.config.writeEnabled
                    ? `summary_${writeback.state}`
                    : 'write_disabled',
                },
                detail,
                accomplishment: this.observeAccomplishTime(
                  detail,
                  new Date(this.now()).toISOString(),
                  startedAt,
                ),
                dueDateAssignment: {
                  state: 'skipped' as const,
                  value: null,
                  at: new Date(this.now()).toISOString(),
                  detail: this.config.writeEnabled
                    ? `summary_${writeback.state}`
                    : 'write_disabled',
                },
              };
        // Every branch above, including the ones that sent nothing, must still
        // run under the grant this request started with before anything is saved.
        access.assertGrantUnchanged();
        const acceptance: TeambitionAcceptanceRecord = {
          taskId: target.record.taskId,
          teamId: target.record.teamId,
          requestId: request.requestId!,
          ...(currentClaim.requestId === undefined
            ? {}
            : { claimRequestId: currentClaim.requestId }),
          agentId: request.agentId,
          userId: access.memhubUserId,
          state: 'accepted',
          startedAt,
          submittedAt: now,
          items: completedItems,
          evidence,
          evidenceSha256: sha256(evidence),
          summary,
          remoteUpdated: completion.detail.updated ?? detail.updated ?? target.link?.updated ?? '',
          writeback,
          accomplishTime: completion.accomplishment,
          summaryTimes,
          transition: completion.transition,
          dueDateAssignment:
            completion.dueDateAssignment ?? {
              state: 'skipped',
              value: null,
              at: now,
              detail: 'due_date_not_attempted',
            },
        };
        const ownClaims = this.store.getClaims(target.record.taskId);
        const ownClaimIndex = ownClaims.findIndex(
          (claim) =>
            claim.state === 'claimed' &&
            claim.agentId === request.agentId &&
            claim.teamId === target.record.teamId,
        );
        if (ownClaimIndex < 0) throw new PanelTeambitionError('TB_NOT_CLAIMED', 409);
        ownClaims[ownClaimIndex] = {
          ...ownClaims[ownClaimIndex]!,
          state: 'accepted',
          updatedAt: now,
        };
        await this.store.saveCompletion(
          target.record.taskId,
          [
            ...this.store
              .getAcceptances(target.record.taskId)
              .filter((item) => item.requestId !== request.requestId),
            acceptance,
          ],
          ownClaims,
          {
            ...currentWorkItem,
            // Local execution state only. The Teambition business status is
            // not closed by an Agent acceptance.
            stage: 'done',
            acceptance: completedItems,
            revision: currentWorkItem.revision + 1,
            updatedAt: now,
          },
        );
        receipt.taskId = target.record.taskId;
        receipt.resultRef = {
          taskId: target.record.taskId,
          commentId: writeback.commentId,
          remoteUpdated: acceptance.remoteUpdated,
        };
        view = await this.buildView({
          access,
          caller: access.caller,
          record: target.record,
          link: target.link,
          detail: completion.detail,
          agentId: request.agentId,
          userId: access.memhubUserId,
          includeChildren: true,
          readinessMode: 'full',
          acceptance,
          accomplishObservation: completion.accomplishment,
        });
      });
    } catch (error) {
      if (error instanceof TeambitionClaimLockError) {
        throw new PanelTeambitionError('TB_CLAIM_LOCK_BUSY', 503);
      }
      throw error;
    }
    return view;
  }

  /**
   * Move the task to its completion status once the summary is confirmed.
   * The task is read again right before the transition: the comment moved
   * `updated`, which is expected, but anything else that changed makes this
   * completion stale. Only a status this team maps to `done` and Teambition
   * currently offers may be used, and it must be the only one. The result is
   * read back independently; a status id alone does not prove the business
   * task is done, so `isDone` has to confirm it.
   */
  private async transitionToDone(
    access: TeambitionAuthorizedAccess,
    record: TeambitionBindingRecord,
    request: TeambitionIssueRequest,
    externalId: string,
    before: TeambitionTaskDetail,
    write: TeambitionWriteService,
    receipt: TeambitionOperationReceipt,
    startedAt: string,
  ): Promise<{
    transition: TeambitionTransitionView;
    /** Task as last read; the view is built from it. */
    detail: TeambitionTaskDetail;
    accomplishment: TeambitionAccomplishObservation;
    dueDateAssignment?: TeambitionDueDateAssignmentRecord;
  }> {
    const at = () => new Date(this.now()).toISOString();
    const codeOf = (error: unknown) =>
      error instanceof PanelTeambitionError ? error.code : 'TB_WRITE_FAILED';
    const observe = (detail: TeambitionTaskDetail) =>
      this.observeAccomplishTime(detail, at(), startedAt);
    const settle = (
      transition: Omit<TeambitionTransitionView, 'at'>,
      detail: TeambitionTaskDetail,
      accomplishment: TeambitionAccomplishObservation = observe(detail),
    ) => ({ transition: { ...transition, at: at() }, detail, accomplishment });
    const unavailable = (detail: TeambitionTaskDetail, code: string, reason: string) =>
      settle({ state: 'unavailable', status_id: null, code, detail: reason }, detail);

    let latest: TeambitionTaskDetail;
    try {
      latest = await access.readTask(externalId);
      access.assertGrantUnchanged();
    } catch (error) {
      if (error instanceof PanelTeambitionError && GRANT_LOST_CODES.has(error.code)) {
        throw error;
      }
      // Nothing after the comment was read, so the completion time is
      // unknown rather than the pre-comment value.
      return settle(
        {
          state: 'unavailable',
          status_id: null,
          code: codeOf(error),
          detail: 'read_before_transition_failed',
        },
        before,
        { state: 'unavailable', value: null, reason: codeOf(error), checkedAt: at() },
      );
    }
    // A write that may have been applied leaves the completion time unknown
    // until a read confirms it; the last confirmed read is what the view shows.
    const unconfirmed = (statusId: string, code: string, reason: string) =>
      settle(
        { state: 'indeterminate', status_id: statusId, code, detail: reason },
        latest,
        { state: 'unavailable', value: null, reason: code, checkedAt: at() },
      );
    const stale = this.completionStaleReason(latest, before, access);
    if (stale) {
      return settle(
        { state: 'failed', status_id: null, code: 'TB_REMOTE_CHANGED', detail: stale },
        latest,
      );
    }
    let available: Awaited<ReturnType<typeof readTeambitionAvailableStatuses>>;
    try {
      available = await readTeambitionAvailableStatuses(access.callTool, externalId);
      access.assertGrantUnchanged();
    } catch (error) {
      if (error instanceof PanelTeambitionError && GRANT_LOST_CODES.has(error.code)) {
        throw error;
      }
      return unavailable(latest, codeOf(error), 'tfs_available_failed');
    }
    // The offered transitions start from the status the task had before the
    // comment. Another change in between makes this view stale.
    if (available.currentStatusDeleted) {
      return settle(
        {
          state: 'failed',
          status_id: null,
          code: 'TB_REMOTE_CHANGED',
          detail: 'current_status_deleted',
        },
        latest,
      );
    }
    if (available.currentStatusId !== (latest.tfsId ?? null)) {
      return settle(
        {
          state: 'failed',
          status_id: null,
          code: 'TB_REMOTE_CHANGED',
          detail: 'current_status_mismatch',
        },
        latest,
      );
    }
    let target: TeambitionStatusTarget;
    try {
      target = resolveStatusTarget({
        mapping: this.statusMapping(access),
        stage: 'done',
        explicitStatusId: request.issue?.status_id,
        teamDefaultStatusId: this.teamDefaultStatusId(access, record.projectId, 'done'),
        availableStatusIds: available.statusIds,
      })!;
    } catch (error) {
      if (!(error instanceof PanelTeambitionError)) throw error;
      return unavailable(
        latest,
        error.code,
        error.code === 'TB_STATUS_MAPPING_UNAVAILABLE'
          ? 'no_done_status_mapped'
          : error.code === 'TB_STATUS_TARGET_UNAVAILABLE'
            ? 'no_done_status_available'
            : error.code === 'TB_STATUS_AMBIGUOUS'
              ? 'ambiguous_done_status'
              : 'status_target_invalid',
      );
    }
    if (!available.statusIds.includes(target.statusId)) {
      return unavailable(
        latest,
        'TB_STATUS_TARGET_UNAVAILABLE',
        target.source === 'team_default'
          ? 'default_status_unavailable'
          : target.source === 'explicit'
            ? 'explicit_status_unavailable'
            : 'no_done_status_available',
      );
    }
    const statusId = target.statusId;
    // Record the target before the write so a retry reconciles against it
    // instead of sending a second transition.
    receipt.intent = { ...receipt.intent, statusId, completionTransitionAttempted: true };
    await this.store.saveOperation(receipt);
    try {
      access.assertGrantUnchanged();
      await write.updateStatus({
        taskId: externalId,
        statusId,
        expectedUpdated: latest.updated ?? '',
      });
    } catch (error) {
      if (error instanceof PanelTeambitionError && GRANT_LOST_CODES.has(error.code)) {
        throw error;
      }
      const code = codeOf(error);
      return UPSTREAM_REJECTED.has(code)
        ? settle(
            {
              state: 'failed',
              status_id: statusId,
              code,
              detail: 'update_status_rejected',
            },
            latest,
          )
        : unconfirmed(statusId, code, 'update_status_unconfirmed');
    }
    let after: TeambitionTaskDetail;
    try {
      after = await access.readTask(externalId);
      access.assertGrantUnchanged();
    } catch (error) {
      if (error instanceof PanelTeambitionError && GRANT_LOST_CODES.has(error.code)) {
        throw error;
      }
      return unconfirmed(statusId, codeOf(error), 'read_after_transition_failed');
    }
    if (!this.completionConfirmed(after, statusId, access)) {
      const reason =
        (after.tfsId ?? null) !== statusId
          ? 'status_not_applied_after_write'
          : after.isDone === false
            ? 'status_isdone_conflict'
            : 'status_isdone_unknown';
      return settle({ state: 'indeterminate', status_id: statusId, detail: reason }, after);
    }
    const dueDate = await this.syncDueDateAfterCompletion(access, after, statusId, {
      receipt, write, before: latest, startedAt,
    });
    return {
      transition: { state: 'applied', status_id: statusId, at: at() },
      detail: dueDate.detail,
      accomplishment: observe(dueDate.detail),
      dueDateAssignment: dueDate.assignment,
    };
  }

  /**
   * Mirror Teambition's own completion time into the task-level due date.
   * The value is never inferred from the moment Panel discovers it: without a
   * valid `accomplishTime`, the write is skipped and reported as not synced.
   */
  async syncDueDateAfterCompletion(
    access: TeambitionAuthorizedAccess,
    after: TeambitionTaskDetail,
    statusId: string,
    context: {
      receipt: TeambitionOperationReceipt;
      write: TeambitionWriteService;
      before: TeambitionTaskDetail;
      startedAt?: string;
    } | {
      watchedTaskId: string;
      beforeWrite: () => void;
    },
  ): Promise<{
    assignment: TeambitionDueDateAssignmentRecord;
    detail: TeambitionTaskDetail;
  }> {
    const at = () => new Date(this.now()).toISOString();
    const observation = this.observeAccomplishTime(
      after, at(), 'startedAt' in context ? context.startedAt ?? null : null,
    );
    const value = observation.state === 'observed' ? observation.value : null;
    const result = (
      state: TeambitionDueDateAssignmentRecord['state'],
      reason?: string,
      detail = after,
    ) => ({
      assignment: { state, value, at: at(), ...(reason ? { detail: reason } : {}) },
      detail,
    });
    if (!this.completionConfirmed(after, statusId, access)) {
      return result('skipped', 'completion_not_confirmed');
    }
    if (!value) return result('skipped', 'accomplish_time_' + observation.state);
    if (observation.reason === 'before_agent_start') {
      return result('skipped', 'accomplish_time_before_start');
    }
    if (!access.write || !after.updated) {
      return result('skipped', access.write ? 'remote_version_missing' : 'write_disabled');
    }
    const completionTimeSha256 = sha256(String(Date.parse(value)));
    if ('receipt' in context) {
      // A status receipt version is not the authoritative task detail version.
      if (after.id !== context.before.id || after.projectId !== context.before.projectId ||
          !this.sameScheduleValue(after.startDate, context.before.startDate) ||
          !this.sameScheduleValue(after.dueDate, context.before.dueDate) ||
          (after.executorId ?? null) !== (context.before.executorId ?? null)) {
        return result('skipped', 'remote_changed_after_transition');
      }
      if (this.sameScheduleValue(context.before.accomplishTime, value)) {
        return result('skipped', 'stale_accomplish_time');
      }
    } else {
      // A server operation may have timed out after sending this exact date.
      // The watcher must not turn a read-only reconciliation into a second write.
      this.store.refresh();
      if (this.store.listOperations(context.watchedTaskId).some(
        (op) => op.intent?.completionTimeSha256 === completionTimeSha256,
      )) return result('skipped', 'completion_handled_by_memhub');
    }
    if (this.sameScheduleValue(after.dueDate, value)) return result('already_assigned');

    // TB's update tool has no conditional version parameter. Refuse any
    // intervening edit we can observe, and send only the dueDate field.
    let current: TeambitionTaskDetail;
    try {
      current = await access.readTask(after.id);
    } catch (error) {
      if (error instanceof PanelTeambitionError && GRANT_LOST_CODES.has(error.code)) throw error;
      return result('skipped', 'pre_write_read_failed');
    }
    if (current.id !== after.id || current.projectId !== after.projectId ||
        current.updated !== after.updated || !this.completionConfirmed(current, statusId, access) ||
        !this.sameScheduleValue(current.accomplishTime, value) ||
        !this.sameScheduleValue(current.dueDate, after.dueDate) ||
        !this.sameScheduleValue(current.startDate, after.startDate) ||
        (current.executorId ?? null) !== (after.executorId ?? null)) {
      return result('skipped', 'remote_changed_before_due_date', current);
    }
    access.assertSourceUnchanged();
    access.assertGrantUnchanged();
    if ('receipt' in context) {
      context.receipt.intent = {
        ...context.receipt.intent,
        dueDateAssignmentAttempted: true,
        completionTimeSha256,
        startDateSha256: scheduleFingerprint(after.startDate),
      };
      await this.store.saveOperation(context.receipt);
    } else {
      context.beforeWrite();
    }
    const write = 'write' in context ? context.write : this.writeFactory(access.callTool);
    let responseUpdated: string | undefined;
    try {
      access.assertGrantUnchanged();
      const response = await write.setDueDate({
        taskId: after.id, dueDate: value, expectedUpdated: after.updated,
      });
      if (response.taskId !== undefined && response.taskId !== after.id) {
        return result('failed', 'due_date_task_mismatch');
      }
      responseUpdated = response.updated;
    } catch (error) {
      if (error instanceof PanelTeambitionError && GRANT_LOST_CODES.has(error.code)) throw error;
      if (error instanceof PanelTeambitionError && UPSTREAM_REJECTED.has(error.code)) {
        return result('failed', error.code.toLowerCase());
      }
      return result('indeterminate', 'due_date_response_unconfirmed');
    }
    let latest: TeambitionTaskDetail;
    try {
      latest = await access.readTask(after.id);
      access.assertGrantUnchanged();
    } catch (error) {
      if (error instanceof PanelTeambitionError && GRANT_LOST_CODES.has(error.code)) throw error;
      return result('indeterminate', 'due_date_readback_unavailable');
    }
    if (latest.id !== after.id || latest.projectId !== after.projectId ||
        !this.completionConfirmed(latest, statusId, access) ||
        !this.sameScheduleValue(latest.accomplishTime, value)) {
      return result('indeterminate', 'completion_changed_after_write', latest);
    }
    if (!this.sameScheduleValue(latest.startDate, after.startDate)) {
      return result('failed', 'start_date_changed', latest);
    }
    if ((latest.executorId ?? null) !== (after.executorId ?? null)) {
      return result('failed', 'executor_changed_after_due_date', latest);
    }
    if (latest.dueDate === undefined) return result('indeterminate', 'due_date_unknown_after_write', latest);
    if (!this.sameScheduleValue(latest.dueDate, value)) {
      return result('failed', 'due_date_not_applied', latest);
    }
    if (responseUpdated !== undefined && latest.updated !== responseUpdated) {
      let confirmed: TeambitionTaskDetail;
      try {
        confirmed = await access.readTask(after.id);
        access.assertGrantUnchanged();
      } catch (error) {
        if (error instanceof PanelTeambitionError && GRANT_LOST_CODES.has(error.code)) throw error;
        return result('indeterminate', 'due_date_readback_unconfirmed', latest);
      }
      if (
        confirmed.updated !== latest.updated ||
        confirmed.id !== latest.id ||
        confirmed.projectId !== latest.projectId ||
        !this.completionConfirmed(confirmed, statusId, access) ||
        !this.sameScheduleValue(confirmed.accomplishTime, value) ||
        !this.sameScheduleValue(confirmed.startDate, after.startDate) ||
        !this.sameScheduleValue(confirmed.dueDate, value) ||
        (confirmed.executorId ?? null) !== (after.executorId ?? null)
      ) {
        return result('indeterminate', 'due_date_readback_unstable', confirmed);
      }
      return result('applied', undefined, confirmed);
    }
    return result('applied', undefined, latest);
  }

  /** Read-only recovery. A later completion must never verify an older request. */
  private dueDateAssignmentAfterReadback(
    access: TeambitionAuthorizedAccess,
    detail: TeambitionTaskDetail,
    receipt: TeambitionOperationReceipt,
  ): TeambitionDueDateAssignmentRecord | undefined {
    const intent = receipt.intent;
    if (!intent?.completionTransitionAttempted || !intent.statusId) return undefined;
    if (receipt.dueDateAssignment && receipt.dueDateAssignment.state !== 'indeterminate') {
      return receipt.dueDateAssignment;
    }
    const at = new Date(this.now()).toISOString();
    if (!intent.dueDateAssignmentAttempted) {
      return { state: 'skipped', value: null, at, detail: 'due_date_not_attempted' };
    }
    const observed = this.observeAccomplishTime(detail, at, null);
    if (!this.completionConfirmed(detail, intent.statusId, access) || observed.state !== 'observed' ||
        !observed.value || sha256(String(Date.parse(observed.value))) !== intent.completionTimeSha256) {
      return { state: 'indeterminate', value: null, at, detail: 'completion_unconfirmed_on_retry' };
    }
    const value = observed.value;
    if (detail.dueDate === undefined || scheduleFingerprint(detail.startDate) !== intent.startDateSha256) {
      return { state: 'indeterminate', value, at, detail: 'schedule_unconfirmed_on_retry' };
    }
    return this.sameScheduleValue(detail.dueDate, value)
      ? { state: 'applied', value, at }
      : { state: 'indeterminate', value, at, detail: 'due_date_unconfirmed_on_retry' };
  }

  /**
   * Why the task no longer looks as it did before the summary was written.
   * The comment changes `updated` only; a changed status, closure, title,
   * note, project or parent means another writer got in between.
   */
  private completionStaleReason(
    latest: TeambitionTaskDetail,
    before: TeambitionTaskDetail,
    access: TeambitionAuthorizedAccess,
  ): string | null {
    const stage = this.stageFor(latest, access.scope).stage;
    if (latest.isDone || latest.isArchived || stage === 'done' || stage === 'cancelled') {
      return 'task_closed';
    }
    if ((latest.tfsId ?? null) !== (before.tfsId ?? null)) return 'status_changed';
    if ((latest.content ?? '') !== (before.content ?? '')) return 'title_changed';
    if ((latest.note ?? '') !== (before.note ?? '')) return 'note_changed';
    if (latest.projectId !== before.projectId) return 'project_changed';
    if ((latest.parentTaskId ?? null) !== (before.parentTaskId ?? null)) return 'parent_changed';
    return null;
  }

  /** Whether an independent read proves the completion status was applied. */
  private completionConfirmed(
    detail: TeambitionTaskDetail,
    statusId: string,
    access: TeambitionAuthorizedAccess,
  ): boolean {
    return (
      (detail.tfsId ?? null) === statusId &&
      detail.isDone === true &&
      detail.isArchived !== true &&
      this.stageFor(detail, access.scope).stage === 'done'
    );
  }

  private async runWrite(
    access: TeambitionAuthorizedAccess,
    request: TeambitionIssueRequest,
    write: (
      receipt: TeambitionOperationReceipt,
      writeStarted: () => void,
    ) => Promise<TeambitionIssueView>,
  ): Promise<TeambitionIssueView> {
    let upstreamWriteStarted = false;
    const requestId = request.requestId!;
    const key = teambitionOperationKey({
      instanceId: access.caller.instanceId,
      teamId: access.caller.teamId,
      userId: access.memhubUserId,
      agentId: request.agentId,
      requestId,
    });
    const digest = this.digest(request);
    const existing = this.store.getOperation(key);
    if (existing) {
      if (
        existing.userId !== access.memhubUserId ||
        existing.agentId !== request.agentId ||
        existing.teamId !== access.caller.teamId
      ) {
        throw new PanelTeambitionError('TB_REQUEST_SCOPE_MISMATCH', 403);
      }
      // The receipt also belongs to the Teambition account that ran it. A
      // retry after switching accounts must not reconcile or replay it. A
      // receipt from before accounts were recorded cannot prove which
      // account ran it, so it is kept but never replayed or claimed.
      if (existing.tbUserId !== access.authorization.tbUserId) {
        throw new PanelTeambitionError('TB_REQUEST_SCOPE_MISMATCH', 403, 'request_failed', {
          reason:
            existing.tbUserId === undefined ? 'tb_identity_unverified' : 'tb_identity_changed',
        });
      }
      if (existing.digest !== digest) {
        throw new PanelTeambitionError('TB_REQUEST_ID_REUSED', 409);
      }
      if (existing.state === 'applied') return this.replay(access, request, existing);
      if (existing.state === 'pending' || existing.state === 'indeterminate') {
        try {
          return await this.reconcile(access, request, existing);
        } catch (error) {
          if (
            request.operation === 'complete' &&
            error instanceof PanelTeambitionError &&
            ['TB_WRITE_INDETERMINATE', 'TB_RECONCILIATION_UNSUPPORTED'].includes(error.code)
          ) {
            const taskId = existing.taskId ?? request.taskId ?? '';
            const acceptance = this.store
              .getAcceptances(taskId)
              .find((item) => item.requestId === request.requestId);
            if (acceptance) return this.replay(access, request, existing);
            throw error;
          }
          throw error;
        }
      }
      const errorCode = existing.errorCode ?? 'TB_WRITE_FAILED';
      throw new PanelTeambitionError(
        errorCode,
        errorCode === 'TB_ATTACHMENT_WRITE_UNSUPPORTED' ? 501 : 409,
      );
    }
    const targetTaskId = this.targetTaskId(access, request);
    this.assertRevision(
      request,
      targetTaskId,
      this.targetBindingRecord(access, request),
    );
    const now = new Date(this.now()).toISOString();
    const receipt: TeambitionOperationRecord = {
      key,
      requestId,
      operation: request.operation,
      taskId: targetTaskId,
      teamId: access.caller.teamId,
      userId: access.memhubUserId,
      agentId: request.agentId,
      tbUserId: access.authorization.tbUserId,
      digest,
      state: 'pending',
      createdAt: now,
      updatedAt: now,
      startedAt: now,
      ...(request.projectId ? { projectId: request.projectId } : {}),
    };
    await this.store.saveOperation(receipt);
    let pendingStartDateClaim: TeambitionIssueView | undefined;
    try {
      const view = await write(receipt, () => {
        upstreamWriteStarted = true;
      });
      if (
        (request.operation === 'complete' &&
          (view.acceptance?.writeback.state === 'indeterminate' ||
            view.acceptance?.transition?.state === 'indeterminate' ||
            view.acceptance?.due_date_assignment.state === 'indeterminate')) ||
        ((request.operation === 'create' || request.operation === 'update') &&
          view.due_date_assignment?.state === 'indeterminate') ||
        (request.operation === 'claim' &&
          (view.execution.claimant?.assignment.state === 'indeterminate' ||
            view.execution.claimant?.start_date_assignment.state === 'indeterminate'))
      ) {
        const unconfirmed: TeambitionOperationReceipt = {
          ...receipt,
          state: 'indeterminate',
          updatedAt: new Date(this.now()).toISOString(),
        };
        await this.store.saveOperation(unconfirmed);
        if (
          request.operation === 'claim' &&
          receipt.intent?.startDateAssignmentAttempted &&
          view.execution.claimant?.start_date_assignment.state === 'indeterminate'
        ) {
          pendingStartDateClaim = view;
        }
        try {
          return await this.reconcile(access, request, unconfirmed);
        } catch (error) {
          if (
            error instanceof PanelTeambitionError &&
            ['TB_WRITE_INDETERMINATE', 'TB_RECONCILIATION_UNSUPPORTED'].includes(error.code)
          ) {
            return view;
          }
          throw error;
        }
      }
      await this.store.saveOperation({
        ...receipt,
        state: 'applied',
        updatedAt: new Date(this.now()).toISOString(),
      });
      return view;
    } catch (error) {
      // The claim and its indeterminate receipt are already durable. A failed
      // reconciliation is not another write failure. Only a transport outage
      // can fall back to the still-authorized, unchanged claim from this request.
      if (pendingStartDateClaim) {
        if (!(error instanceof PanelTeambitionError) || !TRANSPORT_FAILURE.has(error.code)) {
          throw error;
        }
        await access.assertAgentOwned(request.agentId);
        access.assertGrantUnchanged();
        access.assertSourceUnchanged();
        const { record } = this.resolveTarget(
          access,
          { ...request, taskId: pendingStartDateClaim.task_id },
          { requireLink: true },
        );
        const claim = this.activeClaimFor(record, request.agentId);
        if (
          claim?.requestId !== requestId ||
          claim.taskId !== pendingStartDateClaim.task_id ||
          claim.userId !== access.memhubUserId ||
          claim.tbUserId !== access.authorization.tbUserId ||
          claim.startDateAssignment?.state !== 'indeterminate' ||
          this.store.getWorkItem(record.taskId)?.revision !== pendingStartDateClaim.issue.revision
        ) {
          throw error;
        }
        return {
          ...pendingStartDateClaim,
          warnings: [...pendingStartDateClaim.warnings, 'TB_START_DATE_INDETERMINATE'],
        };
      }
      const code = error instanceof PanelTeambitionError ? error.code : 'TB_WRITE_FAILED';
      // Once an upstream write was issued, anything short of an explicit
      // upstream rejection leaves the outcome unknown and must be reconciled
      // on retry. That includes a grant removed during the read-back.
      const indeterminate = upstreamWriteStarted
        ? !UPSTREAM_REJECTED.has(code)
        : SPECIFIC_INDETERMINATE.has(code) || TRANSPORT_FAILURE.has(code);
      await this.store.saveOperation({
        ...receipt,
        state: indeterminate ? 'indeterminate' : 'failed',
        errorCode: code,
        updatedAt: new Date(this.now()).toISOString(),
      });
      if (
        indeterminate &&
        upstreamWriteStarted &&
        code !== 'TB_WRITE_NOT_APPLIED' &&
        ![
          'TB_NOT_CONNECTED',
          'TB_AUTH_REQUIRED',
          'TB_AUTH_REJECTED',
          'TB_GRANT_CHANGED',
          'TB_WRITE_REAUTH_REQUIRED',
        ].includes(code)
      ) {
        return this.reconcile(access, request, {
          ...receipt,
          state: 'indeterminate',
          errorCode: code,
        });
      }
      if (indeterminate && upstreamWriteStarted) {
        if (!SPECIFIC_INDETERMINATE.has(code) && !PRECISE_ATTACHMENT_OUTCOMES.has(code)) {
          throw new PanelTeambitionError('TB_WRITE_INDETERMINATE', 409, 'request_failed', {
            cause: code,
          });
        }
      }
      if (TRANSPORT_FAILURE.has(code)) {
        throw new PanelTeambitionError('TB_WRITE_INDETERMINATE', 409, 'request_failed', {
          cause: code,
        });
      }
      throw error;
    }
  }

  private async replay(
    access: TeambitionAuthorizedAccess,
    request: TeambitionIssueRequest,
    receipt: TeambitionOperationReceipt,
  ): Promise<TeambitionIssueView> {
    if (request.operation === 'claim' || request.operation === 'release') {
      const target = this.resolveTarget(access, request, {
        requireLink: request.operation === 'claim',
      });
      const detail = await access.readTask(target.record.externalId);
      return this.buildView({
        access,
        caller: access.caller,
        record: target.record,
        link: target.link,
        detail,
        agentId: request.agentId,
        userId: access.memhubUserId,
        includeChildren: true,
        readinessMode: 'full',
      });
    }
    if (request.operation === 'complete') {
      const acceptance = this.store
        .getAcceptances(receipt.taskId ?? request.taskId ?? '')
        .find((item) => item.requestId === request.requestId);
      const target = this.resolveTarget(access, request, {
        requireLink: true,
      });
      const detail = await access.readTask(target.record.externalId);
      return this.buildView({
        access,
        caller: access.caller,
        record: target.record,
        link: target.link,
        detail,
        agentId: request.agentId,
        userId: access.memhubUserId,
        includeChildren: true,
        readinessMode: 'full',
        acceptance: acceptance ?? undefined,
      });
    }
    const taskId = receipt.taskId ?? request.taskId;
    if (!taskId) throw new PanelTeambitionError('TB_WRITE_INDETERMINATE', 409);
    const record = access.binding(taskId);
    if (!record) throw new PanelTeambitionError('TB_BINDING_NOT_FOUND', 404);
    const link =
      this.linkFor(record, access, request.agentId, true);
    const detail = await access.readTask(record.externalId);
    return this.buildView({
      access,
      caller: access.caller,
      record,
      link,
      detail,
      agentId: request.agentId,
      userId: access.memhubUserId,
      includeChildren: true,
      readinessMode: 'full',
      dueDateAssignment: receipt.dueDateAssignment,
    });
  }

  private async reconcile(
    access: TeambitionAuthorizedAccess,
    request: TeambitionIssueRequest,
    receipt: TeambitionOperationReceipt,
  ): Promise<TeambitionIssueView> {
    if (request.operation === 'create') {
      const marker = receipt.marker;
      if (!marker) {
        throw new PanelTeambitionError('TB_WRITE_INDETERMINATE', 409, 'request_failed', {
          reconciliation: 'not_found',
        });
      }
      const matches: TeambitionTaskDetail[] = [];
      let pageToken: string | undefined;
      let pages = 0;
      do {
        const page = await this.taskPage(access, request.projectId!, 100, pageToken);
        pages += 1;
        for (const item of page.items) {
          if (typeof item.note === 'string' && item.note.includes(marker)) matches.push(item);
        }
        pageToken = page.nextPageToken ?? undefined;
        if (pages >= MAX_LIST_PAGES) {
          throw new PanelTeambitionError('TB_WRITE_INDETERMINATE', 409, 'request_failed', {
            reconciliation: 'ambiguous',
          });
        }
      } while (pageToken !== undefined);
      if (matches.length === 0) {
        throw new PanelTeambitionError('TB_WRITE_INDETERMINATE', 409, 'request_failed', {
          reconciliation: 'not_found',
        });
      }
      if (matches.length > 1) {
        throw new PanelTeambitionError('TB_WRITE_AMBIGUOUS', 409, 'request_failed', {
          reconciliation: 'ambiguous',
        });
      }
      const detail = await access.readTask(matches[0]!.id);
      access.assertGrantUnchanged();
      const now = new Date(this.now()).toISOString();
      const record = await access.upsertBinding({
        instanceId: access.caller.instanceId,
        teamId: access.caller.teamId,
        organizationId: access.scope.organizationId,
        projectId: request.projectId!,
        externalId: detail.id,
        parentExternalId: detail.parentTaskId ?? null,
        userId: access.memhubUserId,
        agentId: request.agentId,
        tbUserId: access.authorization.tbUserId,
        updated: detail.updated ?? '',
        now,
      });
      // The marker identifies the task this request created. It does not prove
      // that every part of the create reached Teambition, so the same fields
      // are verified here as in the immediate read-back. Anything else stays
      // indeterminate instead of being reported as applied.
      const intent = receipt.intent;
      const mismatched = intent
        ? this.createMismatch(detail, {
            contentSha256: intent.contentSha256!,
            noteSha256: intent.noteSha256!,
            parentExternalId: intent.parentExternalId ?? null,
            projectId: request.projectId!,
            ...(intent.statusId === undefined ? {} : { statusId: intent.statusId }),
          })
        : ['intent'];
      const dueDateAssignment = this.dueDateAssignmentAfterReadback(access, detail, receipt);
      // Task fields are confirmed first; unconfirmed images are reported
      // alongside so the caller sees everything this create still lacks. When
      // only images are missing, the attachment error below is more precise.
      await this.reconcileAttachmentComment(access, record, receipt);
      const records = this.store.getAttachments(record.taskId);
      const pending = [...mismatched];
      if (dueDateAssignment?.state === 'indeterminate') pending.push('due_date');
      if (pending.length && this.unsettledAttachments(receipt, records).length) {
        pending.push('attachments');
      }
      if (pending.length) {
        await this.store.saveOperation({
          ...receipt,
          taskId: record.taskId,
          reconciliation: 'partial',
          updatedAt: now,
        });
        throw new PanelTeambitionError('TB_WRITE_INDETERMINATE', 409, 'request_failed', {
          reconciliation: 'partial',
          task_id: record.taskId,
          external_id: detail.id,
          pending,
        });
      }
      this.assertAttachmentsSettled(record.taskId, receipt, records);
      await this.store.saveOperation({
        ...receipt,
        state: 'applied',
        taskId: record.taskId,
        reconciliation: 'verified',
        dueDateAssignment,
        resultRef: { taskId: record.taskId, remoteUpdated: detail.updated ?? '' },
        updatedAt: now,
      });
      const link =
        this.linkFor(record, access, request.agentId, true);
      return this.buildView({
        access,
        caller: access.caller,
        record,
        link,
        detail,
        agentId: request.agentId,
        userId: access.memhubUserId,
        includeChildren: true,
        readinessMode: 'full',
        dueDateAssignment,
      });
    }
    if (request.operation === 'update') {
      const taskId = receipt.taskId ?? request.taskId;
      if (!taskId) throw new PanelTeambitionError('TB_WRITE_INDETERMINATE', 409);
      const record = access.binding(taskId);
      if (!record) throw new PanelTeambitionError('TB_BINDING_NOT_FOUND', 404);
      const detail = await access.readTask(record.externalId);
      const intent = receipt.intent;
      if (!intent || Object.keys(intent).length === 0) {
        throw new PanelTeambitionError('TB_WRITE_INDETERMINATE', 409, 'request_failed', {
          reconciliation: 'partial',
          pending: ['intent'],
        });
      }
      const matches =
        (!intent.contentSha256 || sha256(detail.content ?? '') === intent.contentSha256) &&
        (!intent.noteSha256 || sha256(detail.note ?? '') === intent.noteSha256) &&
        (intent.parentExternalId === undefined ||
          (detail.parentTaskId ?? null) === intent.parentExternalId) &&
        (!intent.statusId || (detail.tfsId ?? null) === intent.statusId);
      const dueDateAssignment = this.dueDateAssignmentAfterReadback(access, detail, receipt);
      if (dueDateAssignment?.state === 'indeterminate') {
        await this.store.saveOperation({
          ...receipt,
          reconciliation: 'partial',
          updatedAt: new Date(this.now()).toISOString(),
        });
        throw new PanelTeambitionError('TB_WRITE_INDETERMINATE', 409, 'request_failed', {
          reconciliation: 'partial',
          pending: ['due_date'],
        });
      }
      if (!matches) {
        throw new PanelTeambitionError('TB_WRITE_INDETERMINATE', 409, 'request_failed', {
          reconciliation: 'not_found',
        });
      }
      if (
        receipt.intent?.statusId !== undefined &&
        receipt.intent.stage === undefined &&
        request.issue?.stage === undefined
      ) {
        throw new PanelTeambitionError('TB_WRITE_INDETERMINATE', 409, 'request_failed', {
          reconciliation: 'partial',
          pending: ['stage'],
        });
      }
      const link =
        this.linkFor(record, access, request.agentId, true);
      await this.reconcileAttachmentComment(access, record, receipt);
      this.assertAttachmentsSettled(record.taskId, receipt, this.store.getAttachments(record.taskId));
      // A stage change is mirrored into the local work item in the direct
      // path; a confirmed retry must leave the same local state behind.
      const stage = request.issue?.stage ?? receipt.intent?.stage;
      if (stage) {
        await this.store.updateWorkItem(record.taskId, (current) =>
          current && current.stage !== stage
            ? {
                ...current,
                stage,
                revision: current.revision + 1,
                updatedAt: new Date(this.now()).toISOString(),
              }
            : null,
        );
      }
      await this.store.saveOperation({
        ...receipt,
        state: 'applied',
        taskId: record.taskId,
        reconciliation: 'verified',
        dueDateAssignment,
        resultRef: { taskId: record.taskId, remoteUpdated: detail.updated ?? '' },
        updatedAt: new Date(this.now()).toISOString(),
      });
      return this.buildView({
        access,
        caller: access.caller,
        record,
        link,
        detail,
        agentId: request.agentId,
        userId: access.memhubUserId,
        includeChildren: true,
        readinessMode: 'full',
        dueDateAssignment,
      });
    }
    if (request.operation === 'comment' || request.operation === 'complete') {
      const marker = receipt.marker ?? this.markerFor(receipt);
      receipt.marker = marker;
      const taskId = receipt.taskId ?? request.taskId;
      if (!taskId) throw new PanelTeambitionError('TB_WRITE_INDETERMINATE', 409);
      const record = access.binding(taskId);
      if (!record) throw new PanelTeambitionError('TB_BINDING_NOT_FOUND', 404);
      this.linkFor(record, access, request.agentId, true);
      const reconcileConfirmedComment = async (): Promise<TeambitionIssueView> => {
        if (request.operation === 'complete') {
          const lockedReceipt = this.store.getOperation(receipt.key);
          if (
            !lockedReceipt ||
            lockedReceipt.requestId !== receipt.requestId ||
            lockedReceipt.digest !== receipt.digest ||
            lockedReceipt.userId !== receipt.userId ||
            lockedReceipt.agentId !== receipt.agentId ||
            lockedReceipt.teamId !== receipt.teamId
          ) {
            throw new PanelTeambitionError('TB_REQUEST_SCOPE_MISMATCH', 403);
          }
          if (lockedReceipt.state === 'applied') {
            return this.replay(access, request, lockedReceipt);
          }
          if (lockedReceipt.state === 'failed') {
            throw new PanelTeambitionError(lockedReceipt.errorCode ?? 'TB_WRITE_FAILED', 409);
          }
          receipt = lockedReceipt;
        }
        const write = this.writeFactory(access.callReadTool);
        let comments;
        try {
          comments = await write.readComments(record.externalId);
        } catch (error) {
          if (
            error instanceof PanelTeambitionError &&
            error.code === 'TB_RECONCILIATION_UNSUPPORTED'
          ) {
            throw new PanelTeambitionError('TB_RECONCILIATION_UNSUPPORTED', 409, 'request_failed', {
              reconciliation: 'unsupported',
            });
          }
          throw new PanelTeambitionError('TB_WRITE_INDETERMINATE', 409, 'request_failed', {
            reconciliation: 'not_found',
          });
        }
        const found = comments.find((comment) => comment.content.includes(marker));
        if (!found) {
          throw new PanelTeambitionError('TB_WRITE_INDETERMINATE', 409, 'request_failed', {
            reconciliation: 'not_found',
          });
        }
        if (request.operation === 'comment' && receipt.intent?.attachments?.length) {
          // The comment exists; its files must confirm every image before the
          // retry can be reported as applied.
          await this.settleAttachmentRecords(
            record,
            receipt,
            await this.commentWithFiles(write, found),
            this.store.getAttachments(record.taskId),
          );
          this.assertAttachmentsSettled(
            record.taskId,
            receipt,
            this.store.getAttachments(record.taskId),
          );
        }
        const link =
          this.linkFor(record, access, request.agentId, true);
        // The comment is confirmed from the live feed. The local acceptance
        // record is saved once, after the completion time was read under the
        // same grant; a retry that fails before that only reconciles again.
        const detail = await access.readTask(record.externalId);
        access.assertGrantUnchanged();
        let accomplishment: TeambitionAccomplishObservation | undefined;
        if (request.operation === 'complete') {
          const acceptances = this.store.getAcceptances(record.taskId);
          let index = acceptances.findIndex((item) => item.requestId === request.requestId);
          // A transition this request sent is only read back here, never sent
          // again. The target on the receipt is what it aimed at; until a read
          // proves it, the receipt stays indeterminate for another look.
          const statusId = receipt.intent?.statusId;
          if (index < 0) {
            const restored = this.restoreCompletionRecord(
              access,
              record,
              request,
              receipt,
              found,
              detail,
              statusId,
            );
            acceptances.push(restored.acceptance);
            await this.store.saveCompletion(
              record.taskId,
              acceptances,
              restored.claims,
              restored.workItem,
            );
            index = acceptances.length - 1;
          }
          if (statusId !== undefined && !this.completionConfirmed(detail, statusId, access)) {
            if (index >= 0) {
              acceptances[index] = {
                ...acceptances[index]!,
                transition: {
                  state: 'indeterminate' as const,
                  at: new Date(this.now()).toISOString(),
                  status_id: statusId,
                  detail: 'status_unconfirmed_on_retry',
                },
              };
              this.store.saveAcceptances(record.taskId, acceptances);
            }
            throw new PanelTeambitionError('TB_WRITE_INDETERMINATE', 409, 'request_failed', {
              reconciliation: 'not_found',
              pending: ['status'],
            });
          }
          if (index >= 0) {
            const confirmed = {
              ...acceptances[index]!,
              writeback: {
                state: 'applied' as const,
                at: new Date(this.now()).toISOString(),
                commentId: found.id,
              },
            };
            const now = new Date(this.now()).toISOString();
            accomplishment = this.observeAccomplishTime(
              detail,
              now,
              this.startedAtFor(confirmed, this.store.getClaims(record.taskId)),
            );
            const previous = confirmed.dueDateAssignment;
            const dueDateAssignment = previous && previous.state !== 'indeterminate'
              ? previous
              : this.dueDateAssignmentAfterReadback(access, detail, receipt) ?? previous;
            if (dueDateAssignment?.state === 'indeterminate') {
              // Keep the original completion evidence if this task has since reopened.
              throw new PanelTeambitionError('TB_WRITE_INDETERMINATE', 409, 'request_failed', {
                reconciliation: 'partial',
                pending: ['due_date'],
              });
            }
            acceptances[index] = {
              ...confirmed,
              // The comment is confirmed; its time lines are judged on their own.
              summaryTimes: this.summaryTimesState(confirmed, confirmed.writeback, found),
              accomplishTime: accomplishment,
              dueDateAssignment,
              ...(statusId === undefined
                ? {}
                : {
                    transition: {
                      state: 'applied' as const,
                      at: now,
                      status_id: statusId,
                      detail: 'reconciled' as const,
                    },
                  }),
            };
            await this.store.saveAcceptances(record.taskId, acceptances);
          }
        }
        await this.store.saveOperation({
          ...receipt,
          state: 'applied',
          taskId: record.taskId,
          reconciliation: 'verified',
          resultRef: { taskId: record.taskId, commentId: found.id },
          updatedAt: new Date(this.now()).toISOString(),
        });
        return this.buildView({
          access,
          caller: access.caller,
          record,
          link,
          detail,
          agentId: request.agentId,
          userId: access.memhubUserId,
          includeChildren: true,
          readinessMode: 'full',
          acceptance: this.store
            .getAcceptances(record.taskId)
            .find((item) => item.requestId === request.requestId),
          accomplishObservation: accomplishment,
        });
      };
      if (request.operation === 'complete') {
        try {
          return await this.store.withClaimLock(this.claimScopeKey(record), () =>
            reconcileConfirmedComment(),
          );
        } catch (error) {
          if (error instanceof TeambitionClaimLockError) {
            throw new PanelTeambitionError('TB_CLAIM_LOCK_BUSY', 503);
          }
          throw error;
        }
      }
      return reconcileConfirmedComment();
    }
    // Local-only writes and dependency writes are confirmed from the state they
    // were supposed to produce, so a retry never repeats them.
    const taskId = receipt.taskId ?? this.targetTaskId(access, request);
    if (!taskId) throw new PanelTeambitionError('TB_WRITE_INDETERMINATE', 409);
    const record = access.binding(taskId);
    if (!record) throw new PanelTeambitionError('TB_BINDING_NOT_FOUND', 404);
    const link =
      request.operation === 'release'
        ? this.linkFor(record, access, request.agentId, false)
        : this.linkFor(record, access, request.agentId, true);
    const detail = await access.readTask(record.externalId);
    access.assertGrantUnchanged();
    let confirmed = true;
    let executorAssignmentSettled = true;
    let startDateAssignmentSettled = true;
    if (request.operation === 'prepare') {
      confirmed = this.store.getWorkItem(taskId) !== null;
    } else if (request.operation === 'claim') {
      const claimed =
        this.effectiveClaims(record)
          .find(
            (claim) =>
              claim.requestId === receipt.requestId &&
              claim.taskId === record.taskId &&
              claim.teamId === receipt.teamId &&
              claim.userId === access.memhubUserId &&
              claim.agentId === request.agentId &&
              claim.tbUserId === access.authorization.tbUserId,
          );
      confirmed = claimed !== undefined;
      if (claimed && confirmed && claimed.executorAssignment?.state === 'indeterminate') {
        executorAssignmentSettled = await this.reconcileExecutorAssignment(
          access,
          claimed,
          detail,
          receipt.intent?.executorAssignmentAttempted === true,
        );
      }
      if (claimed && confirmed && claimed.startDateAssignment?.state === 'indeterminate') {
        startDateAssignmentSettled = await this.reconcileStartDateAssignment(
          access,
          claimed,
          detail,
          receipt.intent?.startDateAssignmentAttempted === true,
        );
      }
    } else if (request.operation === 'release') {
      confirmed = this.effectiveClaims(record).some(
        (claim) =>
          claim.teamId === record.teamId &&
          claim.release?.requestId === receipt.requestId &&
          claim.release.userId === receipt.userId &&
          claim.release.agentId === receipt.agentId,
      );
    } else if (request.operation === 'dependency') {
      const expected = receipt.intent?.dependsOn;
      if (!Array.isArray(expected)) {
        throw new PanelTeambitionError('TB_WRITE_INDETERMINATE', 409, 'request_failed', {
          reconciliation: 'partial',
          pending: ['intent'],
        });
      }
      const edges = await readTeambitionDependencyEdges(access.callReadTool, [record.externalId]);
      const known = new Set(
        predecessorsOf(edges, record.externalId).map((edge) => edge.fromId),
      );
      confirmed = expected.every((externalId) => known.has(externalId));
    }
    if (!confirmed || !executorAssignmentSettled || !startDateAssignmentSettled) {
      throw new PanelTeambitionError('TB_WRITE_INDETERMINATE', 409, 'request_failed', {
        reconciliation: 'not_found',
        ...(
          executorAssignmentSettled && startDateAssignmentSettled
            ? {}
            : {
                pending: [
                  ...(executorAssignmentSettled ? [] : ['executor_assignment']),
                  ...(startDateAssignmentSettled ? [] : ['start_date_assignment']),
                ],
              }
        ),
      });
    }
    await this.store.saveOperation({
      ...receipt,
      state: 'applied',
      taskId: record.taskId,
      reconciliation: 'verified',
      updatedAt: new Date(this.now()).toISOString(),
    });
    return this.buildView({
      access,
      caller: access.caller,
      record,
      link,
      detail,
      agentId: request.agentId,
      userId: access.memhubUserId,
      includeChildren: true,
      readinessMode: 'full',
    });
  }

  /**
   * Rebuild the local half of a completion whose summary was confirmed in
   * Teambition but whose final local save never ran. The retry request supplies
   * the same acceptance and evidence because its digest was checked. The
   * confirmed comment and the original claim supply the Agent times. Nothing
   * here sends another summary or business-status write.
   */
  private restoreCompletionRecord(
    access: TeambitionAuthorizedAccess,
    record: TeambitionBindingRecord,
    request: TeambitionIssueRequest,
    receipt: TeambitionOperationReceipt,
    found: TeambitionCommentView,
    detail: TeambitionTaskDetail,
    statusId: string | undefined,
  ): {
    acceptance: TeambitionAcceptanceRecord;
    claims: TeambitionClaimRecord[];
    workItem: TeambitionWorkItemRecord;
  } {
    const incomplete = (pending: string[]): PanelTeambitionError =>
      new PanelTeambitionError('TB_WRITE_INDETERMINATE', 409, 'request_failed', {
        reconciliation: 'partial',
        pending,
      });

    const workItem = this.store.getWorkItem(record.taskId);
    if (!workItem || !workItem.acceptance.length) throw incomplete(['work_item']);
    const supplied = request.issue?.acceptance ?? [];
    const evidence = request.issue?.evidence ?? '';
    if (
      supplied.length !== workItem.acceptance.length ||
      !workItem.acceptance.every((item) => {
        const match = supplied.find((candidate) => candidate.text === item.text);
        return match?.done === true;
      }) ||
      !evidence.trim()
    ) {
      throw incomplete(['acceptance']);
    }

    const claims = this.store.getClaims(record.taskId);
    const claim = claims.find(
      (item) =>
        item.agentId === request.agentId &&
        item.teamId === record.teamId &&
        item.userId === access.memhubUserId &&
        ['claimed', 'accepted'].includes(item.state),
    );
    const claimUpdatedMs = claim ? Date.parse(claim.updatedAt) : Number.NaN;
    const receiptCreatedMs = Date.parse(receipt.createdAt);
    const receiptUpdatedMs = Date.parse(receipt.updatedAt);
    if (
      !claim ||
      !Number.isFinite(Date.parse(claim.claimedAt)) ||
      !Number.isFinite(claimUpdatedMs) ||
      !Number.isFinite(receiptCreatedMs) ||
      !Number.isFinite(receiptUpdatedMs) ||
      Date.parse(claim.claimedAt) > receiptCreatedMs ||
      claimUpdatedMs > receiptUpdatedMs
    ) {
      throw incomplete(['claim']);
    }

    const times = this.summaryTimesOf(found);
    const submittedAt = times.completedAt;
    const submittedMs = Date.parse(submittedAt ?? '');
    if (
      !times.startedAt ||
      !submittedAt ||
      !Number.isFinite(submittedMs) ||
      times.startedAt !== claim.claimedAt ||
      submittedMs < Date.parse(claim.claimedAt)
    ) {
      throw incomplete(['summary_times']);
    }

    const now = new Date(this.now()).toISOString();
    const completedItems = workItem.acceptance.map((item) => ({ ...item, done: true }));
    const writeback = {
      state: 'applied' as const,
      at: now,
      commentId: found.id,
    };
    const statusConfirmed =
      statusId === undefined || this.completionConfirmed(detail, statusId, access);
    const acceptance: TeambitionAcceptanceRecord = {
      taskId: record.taskId,
      teamId: record.teamId,
      requestId: request.requestId!,
      agentId: request.agentId,
      userId: access.memhubUserId,
      state: 'accepted',
      startedAt: claim.claimedAt,
      submittedAt,
      items: completedItems,
      evidence,
      evidenceSha256: sha256(evidence),
      summary: found.content,
      remoteUpdated: detail.updated ?? '',
      writeback,
      accomplishTime: this.observeAccomplishTime(detail, now, claim.claimedAt),
      summaryTimes: this.summaryTimesState(
        { startedAt: claim.claimedAt, submittedAt },
        writeback,
        found,
      ),
      transition:
        statusId === undefined
          ? {
              state: 'skipped' as const,
              at: now,
              status_id: null,
              detail: 'status_intent_missing',
            }
          : {
              state: statusConfirmed ? ('applied' as const) : ('indeterminate' as const),
              at: now,
              status_id: statusId,
              detail: statusConfirmed
                ? ('reconciled' as const)
                : ('status_unconfirmed_on_retry' as const),
            },
    };
    const nextClaims = claims.map((item) =>
      item === claim
        ? { ...item, state: 'accepted' as const, updatedAt: submittedAt }
        : item,
    );
    const alreadyCompleted =
      workItem.stage === 'done' && workItem.acceptance.every((item) => item.done);
    const nextWorkItem: TeambitionWorkItemRecord = {
      ...workItem,
      stage: 'done',
      acceptance: completedItems,
      revision: alreadyCompleted ? workItem.revision : workItem.revision + 1,
      updatedAt: submittedAt,
    };
    return { acceptance, claims: nextClaims, workItem: nextWorkItem };
  }

  private activeClaim(
    record: TeambitionBindingRecord,
    agentId: string,
  ): TeambitionClaimRecord | null {
    return this.activeClaimFor(record, agentId);
  }

  private async syncClaimantAssignments(
    access: TeambitionAuthorizedAccess,
    record: TeambitionBindingRecord,
    claim: TeambitionClaimRecord,
    detail: TeambitionTaskDetail,
    receipt: TeambitionOperationReceipt,
    writeStarted: () => void,
  ): Promise<TeambitionTaskDetail> {
    let latestDetail = detail;
    if (claim.executorAssignment?.state === 'indeterminate') {
      const write = this.writeFactory(access.callTool);
      receipt.intent = {
        ...receipt.intent,
        executorAssignmentAttempted: true,
      };
      await this.store.saveOperation({
        ...receipt,
        state: 'pending',
        updatedAt: new Date(this.now()).toISOString(),
      });
      let assignmentAfterError: Omit<TeambitionExecutorAssignmentRecord, 'at'> | undefined;
      try {
        access.assertGrantUnchanged();
        writeStarted();
        await write.assignExecutor({
          taskId: record.externalId,
          executorId: access.authorization.tbUserId,
          expectedUpdated: latestDetail.updated ?? '',
        });
      } catch (error) {
        if (error instanceof PanelTeambitionError && GRANT_LOST_CODES.has(error.code)) {
          throw error;
        }
        assignmentAfterError = this.executorAssignmentAfterError(error);
        await this.saveExecutorAssignment(record.taskId, claim, {
          ...assignmentAfterError,
          at: new Date(this.now()).toISOString(),
        });
      }
      if (assignmentAfterError?.state !== 'failed') {
        try {
          latestDetail = await access.readTask(record.externalId);
          access.assertGrantUnchanged();
          await this.saveExecutorAssignment(record.taskId, claim, {
            ...this.executorAssignmentAfterReadback(
              latestDetail,
              access.authorization.tbUserId,
            ),
            at: new Date(this.now()).toISOString(),
          });
        } catch (error) {
          if (error instanceof PanelTeambitionError && GRANT_LOST_CODES.has(error.code)) {
            throw error;
          }
          await this.saveExecutorAssignment(record.taskId, claim, {
            state: 'indeterminate',
            at: new Date(this.now()).toISOString(),
            detail: 'executor_readback_unavailable',
          });
        }
      }
    }

    if (claim.startDateAssignment?.state === 'indeterminate') {
      const write = this.writeFactory(access.callTool);
      receipt.intent = {
        ...receipt.intent,
        startDateAssignmentAttempted: true,
      };
      await this.store.saveOperation({
        ...receipt,
        state: 'pending',
        updatedAt: new Date(this.now()).toISOString(),
      });
      let assignmentAfterError: Omit<TeambitionScheduleDateRecord, 'at'> | undefined;
      try {
        access.assertGrantUnchanged();
        writeStarted();
        await write.setStartDate({
          taskId: record.externalId,
          startDate: claim.claimedAt,
          expectedUpdated: latestDetail.updated ?? '',
        });
      } catch (error) {
        if (error instanceof PanelTeambitionError && GRANT_LOST_CODES.has(error.code)) {
          throw error;
        }
        assignmentAfterError = this.startDateAssignmentAfterError(error);
        await this.saveStartDateAssignment(record.taskId, claim, {
          ...assignmentAfterError,
          at: new Date(this.now()).toISOString(),
        });
      }
      if (assignmentAfterError?.state !== 'failed') {
        try {
          latestDetail = await access.readTask(record.externalId);
          access.assertGrantUnchanged();
          await this.saveStartDateAssignment(record.taskId, claim, {
            ...this.startDateAssignmentAfterReadback(latestDetail, claim),
            at: new Date(this.now()).toISOString(),
          });
        } catch (error) {
          if (error instanceof PanelTeambitionError && GRANT_LOST_CODES.has(error.code)) {
            throw error;
          }
          await this.saveStartDateAssignment(record.taskId, claim, {
            ...claim.startDateAssignment,
            state: 'indeterminate',
            at: new Date(this.now()).toISOString(),
            detail: 'start_date_readback_unavailable',
          });
        }
      }
    }
    return latestDetail;
  }

  private initialExecutorAssignment(
    access: TeambitionAuthorizedAccess,
    detail: TeambitionTaskDetail,
  ): TeambitionExecutorAssignmentRecord {
    const at = new Date(this.now()).toISOString();
    if (detail.executorId === undefined) {
      return { state: 'skipped', at, detail: 'executor_unknown' };
    }
    if (!this.config.writeEnabled) {
      return { state: 'skipped', at, detail: 'write_disabled' };
    }
    if (!access.write) {
      return { state: 'skipped', at, detail: 'write_reauthorization_required' };
    }
    if (detail.executorId === null || detail.executorId === '') {
      return { state: 'indeterminate', at, detail: 'assignment_pending' };
    }
    if (detail.executorId === access.authorization.tbUserId) {
      return { state: 'already_assigned', at };
    }
    return { state: 'indeterminate', at, detail: 'assignment_pending' };
  }

  private initialStartDateAssignment(
    access: TeambitionAuthorizedAccess,
    detail: TeambitionTaskDetail,
    claimedAt: string,
  ): TeambitionScheduleDateRecord {
    const at = new Date(this.now()).toISOString();
    const assignment = {
      value: claimedAt,
      dueDate: detail.dueDate,
      at,
    };
    if (detail.executorId === undefined) {
      return { ...assignment, state: 'skipped' as const, detail: 'executor_unknown' };
    }
    if (!this.config.writeEnabled) {
      return { ...assignment, state: 'skipped' as const, detail: 'write_disabled' };
    }
    if (!access.write) {
      return { ...assignment, state: 'skipped' as const, detail: 'write_reauthorization_required' };
    }
    if (this.sameScheduleValue(detail.startDate, claimedAt)) {
      return { ...assignment, state: 'already_assigned' as const };
    }
    return { ...assignment, state: 'indeterminate' as const, detail: 'assignment_pending' };
  }

  private executorAssignmentAfterReadback(
    detail: TeambitionTaskDetail,
    tbUserId: string,
  ): Omit<TeambitionExecutorAssignmentRecord, 'at'> {
    if (detail.executorId === tbUserId) return { state: 'applied' };
    if (detail.executorId === undefined) {
      return { state: 'indeterminate', detail: 'executor_unknown' };
    }
    if (detail.executorId === null || detail.executorId === '') {
      return { state: 'indeterminate', detail: 'executor_not_set_after_write' };
    }
    return { state: 'conflict', detail: 'executor_mismatch' };
  }

  private executorAssignmentAfterError(
    error: unknown,
  ): Omit<TeambitionExecutorAssignmentRecord, 'at'> {
    if (
      error instanceof PanelTeambitionError &&
      (UPSTREAM_REJECTED.has(error.code) || error.code === 'TB_TOOL_NOT_ALLOWED')
    ) {
      return { state: 'failed', detail: error.code.toLowerCase() };
    }
    return { state: 'indeterminate', detail: 'tb_write_failed' };
  }

  private startDateAssignmentAfterReadback(
    detail: TeambitionTaskDetail,
    claim: TeambitionClaimRecord,
  ): Omit<TeambitionScheduleDateRecord, 'at'> {
    const assignment = claim.startDateAssignment;
    if (!assignment) return { state: 'failed', value: claim.claimedAt, detail: 'intent_missing' };
    if (!this.sameScheduleValue(detail.dueDate, assignment.dueDate)) {
      return { ...assignment, state: 'failed', detail: 'due_date_changed' };
    }
    if (detail.startDate === undefined) {
      return { ...assignment, state: 'indeterminate', detail: 'start_date_unknown_after_write' };
    }
    if (this.sameScheduleValue(detail.startDate, assignment.value)) {
      return { ...assignment, state: 'applied', detail: undefined };
    }
    return { ...assignment, state: 'failed', detail: 'start_date_not_applied' };
  }

  private startDateAssignmentAfterError(
    error: unknown,
  ): Omit<TeambitionScheduleDateRecord, 'at'> {
    if (
      error instanceof PanelTeambitionError &&
      (UPSTREAM_REJECTED.has(error.code) || error.code === 'TB_TOOL_NOT_ALLOWED')
    ) {
      return { state: 'failed', value: '', detail: error.code.toLowerCase() };
    }
    return { state: 'indeterminate', value: '', detail: 'tb_write_failed' };
  }

  private async saveExecutorAssignment(
    taskId: string,
    claim: TeambitionClaimRecord,
    assignment: TeambitionExecutorAssignmentRecord,
  ): Promise<void> {
    const claims = this.store.getClaims(taskId);
    const index = claims.findIndex(
      (item) =>
        item.taskId === claim.taskId &&
        item.teamId === claim.teamId &&
        item.agentId === claim.agentId &&
        item.userId === claim.userId &&
        item.tbUserId === claim.tbUserId &&
        (claim.requestId === undefined
          ? item.claimedAt === claim.claimedAt
          : item.requestId === claim.requestId),
    );
    if (index < 0) throw new Error('Teambition claim disappeared during executor assignment');
    claims[index] = { ...claims[index]!, executorAssignment: assignment, updatedAt: assignment.at };
    await this.store.saveClaims(taskId, claims);
  }

  private async saveStartDateAssignment(
    taskId: string,
    claim: TeambitionClaimRecord,
    assignment: TeambitionScheduleDateRecord,
  ): Promise<void> {
    const claims = this.store.getClaims(taskId);
    const index = claims.findIndex(
      (item) =>
        item.taskId === claim.taskId &&
        item.teamId === claim.teamId &&
        item.agentId === claim.agentId &&
        item.userId === claim.userId &&
        item.tbUserId === claim.tbUserId &&
        (claim.requestId === undefined
          ? item.claimedAt === claim.claimedAt
          : item.requestId === claim.requestId),
    );
    if (index < 0) throw new Error('Teambition claim disappeared during startDate assignment');
    claims[index] = {
      ...claims[index]!,
      startDateAssignment: { ...assignment, value: assignment.value || claim.claimedAt },
      updatedAt: assignment.at,
    };
    await this.store.saveClaims(taskId, claims);
  }

  private claimantClaim(input: {
    access: TeambitionAuthorizedAccess | null;
    userId: string;
    agentId: string;
    agentStartedAt: string | null;
    activeClaim: TeambitionClaimRecord | null;
    acceptance: TeambitionAcceptanceRecord | null;
    claims: TeambitionClaimRecord[];
  }): TeambitionClaimRecord | null {
    if (!input.access) return null;
    const tbUserId = input.access.authorization.tbUserId;
    const ownClaim = (claim: TeambitionClaimRecord) =>
      claim.userId === input.userId &&
      claim.agentId === input.agentId &&
      claim.tbUserId === tbUserId;
    if (input.activeClaim && ownClaim(input.activeClaim)) return input.activeClaim;
    if (input.acceptance?.claimRequestId) {
      return (
        input.claims.find(
          (claim) =>
            ownClaim(claim) && claim.requestId === input.acceptance?.claimRequestId,
        ) ?? null
      );
    }
    if (input.agentStartedAt === null) return null;
    return (
      input.claims.find(
        (claim) => ownClaim(claim) && claim.claimedAt === input.agentStartedAt,
      ) ?? null
    );
  }

  private async reconcileExecutorAssignment(
    access: TeambitionAuthorizedAccess,
    claim: TeambitionClaimRecord,
    detail: TeambitionTaskDetail,
    writeAttempted: boolean,
  ): Promise<boolean> {
    const afterReadback = writeAttempted
      ? this.executorAssignmentAfterReadback(detail, access.authorization.tbUserId)
      : detail.executorId === access.authorization.tbUserId
        ? { state: 'already_assigned' as const }
        : detail.executorId === undefined
          ? { state: 'skipped' as const, detail: 'executor_unknown' }
          : detail.executorId === null || detail.executorId === ''
            ? { state: 'failed' as const, detail: 'executor_not_attempted' }
            : { state: 'conflict' as const, detail: 'executor_mismatch' };
    const assignment: TeambitionExecutorAssignmentRecord = {
      ...afterReadback,
      at: new Date(this.now()).toISOString(),
    };
    await this.saveExecutorAssignment(claim.taskId, claim, assignment);
    return assignment.state !== 'indeterminate';
  }

  private async reconcileStartDateAssignment(
    access: TeambitionAuthorizedAccess,
    claim: TeambitionClaimRecord,
    detail: TeambitionTaskDetail,
    writeAttempted: boolean,
  ): Promise<boolean> {
    const assignment = claim.startDateAssignment;
    if (!assignment) return true;
    const afterReadback = writeAttempted
      ? this.startDateAssignmentAfterReadback(detail, claim)
      : this.sameScheduleValue(detail.startDate, assignment.value)
        ? { ...assignment, state: 'already_assigned' as const }
        : detail.startDate === undefined
          ? { ...assignment, state: 'skipped' as const, detail: 'start_date_unknown' }
          : { ...assignment, state: 'failed' as const, detail: 'start_date_not_attempted' };
    const nextAssignment: TeambitionScheduleDateRecord = {
      ...afterReadback,
      at: new Date(this.now()).toISOString(),
    };
    await this.saveStartDateAssignment(claim.taskId, claim, nextAssignment);
    return nextAssignment.state !== 'indeterminate';
  }

  private sameScheduleValue(
    actual: string | null | undefined,
    expected: string | null | undefined,
  ): boolean {
    if (actual === expected) return true;
    if (
      actual === undefined ||
      expected === undefined ||
      actual === null ||
      expected === null
    ) {
      return false;
    }
    const actualMs = Date.parse(actual);
    const expectedMs = Date.parse(expected);
    return Number.isFinite(actualMs) && Number.isFinite(expectedMs) && actualMs === expectedMs;
  }

  /**
   * The caller's own link for this Agent under the current Teambition
   * account. A link left by another account is never inherited.
   */
  private linkFor(
    record: TeambitionBindingRecord,
    access: TeambitionAuthorizedAccess,
    agentId: string,
    required: boolean,
  ): TeambitionAgentLink | null {
    const link =
      record.links.find(
        (item) => item.userId === access.memhubUserId && item.agentId === agentId,
      ) ?? null;
    if (link && link.tbUserId !== access.authorization.tbUserId) {
      if (required) throw new PanelTeambitionError('TB_BINDING_IDENTITY_CHANGED', 403);
      return null;
    }
    if (!link && required) throw new PanelTeambitionError('TB_AGENT_NOT_BOUND', 403);
    return link;
  }

  /**
   * Attachment reads require team membership and that this user bound the
   * task with one of their own Agents. They stay available when Teambition is
   * disabled.
   */
  async authorizeAttachment(
    taskId: string,
    caller: Omit<TeambitionCaller, 'teamId'>,
  ): Promise<{ teamId: string } | null> {
    if (!TASK_ID.test(taskId)) return null;
    let record: TeambitionBindingRecord | null;
    try {
      record = this.bindingStore.get(taskId);
    } catch {
      throw new PanelTeambitionError('TB_COLLABORATION_STORE_INVALID', 500);
    }
    if (!record || record.instanceId !== caller.instanceId) {
      return null;
    }
    const userId = await this.authenticateMember({ ...caller, teamId: record.teamId });
    if (!record.links.some((link) => link.userId === userId)) {
      throw new PanelTeambitionError('TB_ATTACHMENT_ACCESS_DENIED', 403);
    }
    return { teamId: record.teamId };
  }

  /** Download one comment file with the caller's own Teambition grant. */
  async downloadAttachment(
    caller: Omit<TeambitionCaller, 'teamId'>,
    input: { taskId: string; activityId: string; fileId: string },
  ): Promise<{
    data: Uint8Array<ArrayBuffer>;
    name: string;
    size: number;
    mimeType: string;
  }> {
    if (
      !TASK_ID.test(input.taskId) ||
      !/^[A-Za-z0-9_-]{1,200}$/.test(input.activityId) ||
      !/^[0-9a-f]{24}$/.test(input.fileId)
    ) {
      throw new PanelTeambitionError('TB_ATTACHMENT_INVALID', 400);
    }
    let record: TeambitionBindingRecord | null;
    try {
      record = this.bindingStore.get(input.taskId);
    } catch {
      throw new PanelTeambitionError('TB_COLLABORATION_STORE_INVALID', 500);
    }
    if (!record || record.instanceId !== caller.instanceId) {
      throw new PanelTeambitionError('TB_ATTACHMENT_NOT_FOUND', 404);
    }
    const access = await this.access({ ...caller, teamId: record.teamId });
    const linked = record.links.some(
      (link) =>
        link.userId === access.memhubUserId &&
        link.tbUserId === access.authorization.tbUserId,
    );
    if (!linked) throw new PanelTeambitionError('TB_ATTACHMENT_ACCESS_DENIED', 403);
    access.projectAllowed(record.projectId);
    const detail = await access.readTask(record.externalId);
    if (detail.projectId !== record.projectId) {
      throw new PanelTeambitionError('TB_ATTACHMENT_NOT_FOUND', 404);
    }
    access.assertGrantUnchanged();
    const file = await this.writeFactory(access.callReadTool).readAttachment({
      taskId: record.externalId,
      activityId: input.activityId,
      fileId: input.fileId,
    });
    // A disconnect or account replacement during either remote read invalidates
    // the response, even when the object store has already returned the bytes.
    access.assertGrantUnchanged();
    return file;
  }

  /** Called by bind/context when the Python adapter supplies a session id. */
  async recordSession(input: {
    taskId: string;
    teamId: string;
    userId: string;
    agentId: string;
    sessionId: string;
  }): Promise<void> {
    if (!TASK_ID.test(input.taskId) || !input.sessionId) return;
    const key = createHash('sha256')
      .update(
        JSON.stringify([
          input.taskId,
          input.teamId,
          input.userId,
          input.agentId,
          input.sessionId,
        ]),
      )
      .digest('hex');
    const now = new Date(this.now()).toISOString();
    const existing = this.store.getSession(key);
    const record: TeambitionSessionRecord = {
      key,
      taskId: input.taskId,
      teamId: input.teamId,
      userId: input.userId,
      agentId: input.agentId,
      sessionId: input.sessionId,
      boundAt: existing?.boundAt ?? now,
      lastSeenAt: now,
    };
    await this.store.saveSession(record);
  }

  private async listIssues(
    access: TeambitionAuthorizedAccess,
    request: TeambitionIssueRequest,
  ): Promise<TeambitionIssueList> {
    const projectId = request.projectId!;
    const pageSize = request.pageSize ?? 20;
    const first = await this.taskPage(access, projectId, pageSize, request.pageToken);
    let items = [...first.items];
    let nextPageToken = first.nextPageToken;
    if (request.all) {
      const seenTokens = new Set<string>();
      let pages = 1;
      while (nextPageToken !== null) {
        if (pages >= MAX_LIST_PAGES || items.length >= MAX_LIST_ITEMS) {
          throw new PanelTeambitionError('TB_PAGE_INCOMPLETE', 409);
        }
        if (seenTokens.has(nextPageToken)) {
          throw new PanelTeambitionError('TB_PAGINATION_LOOP', 502);
        }
        seenTokens.add(nextPageToken);
        const page = await this.taskPage(access, projectId, pageSize, nextPageToken);
        pages += 1;
        items = items.concat(page.items);
        nextPageToken = page.nextPageToken;
      }
    }
    const views: TeambitionIssueView[] = [];
    // Readiness against live dependencies costs one dependency read per task,
    // so it is only computed when the caller asked for ready tasks, and then
    // only for tasks the static rules have not already ruled out.
    const readinessMode = request.listFilter?.ready === true ? 'candidate' : 'snapshot';
    for (const item of items) {
      // List rows carry ancestors but not the direct parent; a parent filter
      // needs the detail read to know the direct parent of every candidate.
      const detail = request.listFilter?.parentId
        ? await access.readTask(item.id)
        : item;
      access.assertGrantUnchanged();
      const computed = teambitionTaskId({
        instanceId: access.caller.instanceId,
        teamId: access.caller.teamId,
        organizationId: access.scope.organizationId,
        projectId,
        externalId: item.id,
      });
      const existing = access.binding(computed);
      const record =
        existing ?? this.virtualRecord(access, projectId, item.id, item.parentTaskId ?? null);
      const link =
        existing && existing.instanceId === access.caller.instanceId && existing.teamId === access.caller.teamId
          ? this.linkFor(existing, access, request.agentId, false)
          : null;
      views.push(
        await this.buildView({
          access,
          caller: access.caller,
          record,
          link,
          detail,
          agentId: request.agentId,
          userId: access.memhubUserId,
          includeChildren: false,
          readinessMode,
        }),
      );
    }
    const filtered = views.filter((view) => matchesListFilter(view, request.listFilter));
    access.assertGrantUnchanged();
    return {
      items: filtered,
      nextPageToken: request.all ? null : nextPageToken,
      limit: pageSize,
      offset: 0,
      total: null,
    };
  }

  private async taskPage(
    access: TeambitionAuthorizedAccess,
    projectId: string,
    pageSize: number,
    pageToken?: string,
  ): Promise<{ items: TeambitionTaskDetail[]; nextPageToken: string | null }> {
    let raw: unknown;
    try {
      raw = await access.query.listTasks(projectId, {
        pageSize,
        ...(pageToken === undefined ? {} : { pageToken }),
      });
    } catch (error) {
      const normalized = normalizeTeambitionError(error);
      if (normalized instanceof PanelTeambitionError) throw normalized;
      throw error;
    }
    const page = raw as { items?: unknown; nextPageToken?: unknown };
    if (!page || !Array.isArray(page.items)) {
      throw new PanelTeambitionError('TB_MCP_INVALID_RESPONSE', 502);
    }
    return {
      items: page.items.map((item) => item as TeambitionTaskDetail),
      nextPageToken:
        page.nextPageToken === null || page.nextPageToken === undefined
          ? null
          : String(page.nextPageToken),
    };
  }

  private resolveTarget(
    access: TeambitionAuthorizedAccess,
    request: TeambitionIssueRequest,
    options: { requireLink: boolean },
  ): ResolvedTarget {
    const taskId = request.taskId;
    if (taskId) {
      const record = access.binding(taskId);
      if (
        !record ||
        record.instanceId !== access.caller.instanceId ||
        record.teamId !== access.caller.teamId
      ) {
        throw new PanelTeambitionError('TB_BINDING_NOT_FOUND', 404);
      }
      if (request.projectId && record.projectId !== request.projectId) {
        throw new PanelTeambitionError('TB_TASK_PROJECT_MISMATCH', 409);
      }
      if (request.externalId && record.externalId !== request.externalId) {
        throw new PanelTeambitionError('TB_TASK_PROJECT_MISMATCH', 409);
      }
      return { record, link: this.linkFor(record, access, request.agentId, options.requireLink) };
    }
    if (!request.externalId || !request.projectId) {
      throw new PanelTeambitionError('MISSING_TASK_ID', 400);
    }
    const computed = teambitionTaskId({
      instanceId: access.caller.instanceId,
      teamId: access.caller.teamId,
      organizationId: access.scope.organizationId,
      projectId: request.projectId,
      externalId: request.externalId,
    });
    const existing = access.binding(computed);
    if (existing) {
      return {
        record: existing,
        link: this.linkFor(existing, access, request.agentId, options.requireLink),
      };
    }
    // Not bound yet: a read-only identity. Binding happens only after the live
    // task has been read (prepare, claim) or created.
    return {
      record: this.virtualRecord(access, request.projectId, request.externalId, null),
      link: null,
    };
  }

  private virtualRecord(
    access: TeambitionAuthorizedAccess | null,
    projectId: string,
    externalId: string,
    parentExternalId: string | null,
  ): TeambitionBindingRecord {
    const now = new Date(this.now()).toISOString();
    return {
      version: 1,
      provider: TEAMBITION_PROVIDER,
      taskId: teambitionTaskId({
        instanceId: access?.caller.instanceId ?? '',
        teamId: access?.caller.teamId ?? '',
        organizationId: access?.scope.organizationId ?? '',
        projectId,
        externalId,
      }),
      instanceId: access?.caller.instanceId ?? '',
      teamId: access?.caller.teamId ?? '',
      organizationId: access?.scope.organizationId ?? '',
      projectId,
      externalId,
      parentExternalId,
      links: [],
      createdAt: now,
      updatedAt: now,
    };
  }

  private async buildView(input: {
    access: TeambitionAuthorizedAccess | null;
    caller: TeambitionCaller;
    record: TeambitionBindingRecord;
    link: TeambitionAgentLink | null;
    detail: TeambitionTaskDetail;
    agentId: string;
    userId: string;
    includeChildren: boolean;
    readinessMode: 'full' | 'snapshot' | 'candidate';
    acceptance?: TeambitionAcceptanceRecord;
    /** Overrides the completion time derived from `detail` (complete path). */
    accomplishObservation?: TeambitionAccomplishObservation;
    /** A live get can verify a delayed write without altering the stored receipt. */
    verifyPendingDate?: boolean;
    /** Due-date sync of a completion transition without an acceptance record. */
    dueDateAssignment?: TeambitionDueDateAssignmentRecord;
    attachments?: TeambitionAttachmentRecord[];
    includeContent?: boolean;
    remoteComments?: TeambitionIssueView['issue']['comments'];
    commentWarnings?: string[];
  }): Promise<TeambitionIssueView> {
    // Nothing built from a live read is returned after the grant changed.
    input.access?.assertGrantUnchanged();
    const workItem = this.store.getWorkItem(input.record.taskId);
    const claims = this.effectiveClaims(input.record);
    const activeClaim = claims.find((claim) => claim.state === 'claimed') ?? null;
    const acceptances = this.store.getAcceptances(input.record.taskId);
    const ownAcceptance =
      input.acceptance ??
      this.latestAcceptance(acceptances, input.agentId, input.userId, activeClaim);
    if (input.verifyPendingDate && input.access && ownAcceptance?.dueDateAssignment?.state === 'indeterminate') {
      const receipt = this.store.listOperations(input.record.taskId).find((entry) =>
        entry.operation === 'complete' && entry.requestId === ownAcceptance.requestId &&
        entry.agentId === input.agentId && entry.userId === input.userId &&
        entry.teamId === input.caller.teamId && entry.tbUserId === input.access?.authorization.tbUserId,
      );
      if (receipt) {
        const verified = this.dueDateAssignmentAfterReadback(input.access, input.detail, receipt);
        // getAcceptances returns a copy. A read cannot settle the stored operation.
        if (verified?.state === 'applied') ownAcceptance.dueDateAssignment = verified;
      }
    }
    // The start of the execution this view reports: the current claim, or
    // the one the reported acceptance belongs to. Older records without a
    // matching claim have no known start.
    const agentStartedAt = ownAcceptance
      ? this.startedAtFor(ownAcceptance, claims)
      : activeClaim?.claimedAt ?? null;
    const agentCompletedAt = ownAcceptance?.submittedAt ?? null;
    const claimantClaim = this.claimantClaim({
      access: input.access,
      userId: input.userId,
      agentId: input.agentId,
      agentStartedAt,
      activeClaim,
      acceptance: ownAcceptance,
      claims,
    });
    const claimant = claimantClaim?.executorAssignment
      ? {
          agent_id: claimantClaim.agentId,
          tb_user_id: claimantClaim.tbUserId!,
          assignment: {
            state: claimantClaim.executorAssignment.state,
            ...(claimantClaim.executorAssignment.detail === undefined
              ? {}
              : { detail: claimantClaim.executorAssignment.detail }),
          },
          start_date_assignment: claimantClaim.startDateAssignment
            ? {
                state: claimantClaim.startDateAssignment.state,
                value: claimantClaim.startDateAssignment.value,
                ...(claimantClaim.startDateAssignment.detail === undefined
                  ? {}
                  : { detail: claimantClaim.startDateAssignment.detail }),
              }
            : {
                state: 'skipped' as const,
                value: claimantClaim.claimedAt,
                detail: 'start_date_assignment_missing',
              },
        }
      : null;
    const viewedAt = new Date(this.now()).toISOString();
    // Only a detail that carries the field says anything about the
    // Teambition completion time; a missing field is unknown, never a
    // cached observation (the trace keeps earlier ones). The complete path
    // passes its own read-back.
    const accomplishment =
      input.accomplishObservation ??
      this.observeAccomplishTime(input.detail, viewedAt, agentStartedAt);
    const summaryTimes: TeambitionSummaryTimesState = ownAcceptance?.summaryTimes ?? {
      state: 'not_written',
    };
    const mapped = this.stageFor(input.detail, input.access?.scope ?? null);
    const stage = mapped.stage ?? workItem?.stage ?? 'todo';
    const readiness = input.access
      ? await this.readiness(
          input.access,
          input.detail,
          workItem,
          activeClaim,
          input.readinessMode,
        )
      : ({
          ready: false,
          reasons: ['teambition_disabled'],
          basis: 'basic',
          blockers: [],
        } satisfies ReadinessResult);
    const childResult = input.includeChildren
      ? await this.childViews(input.access, input.record)
      : { views: [], complete: true };
    const children = childResult.views;
    const attachments = await this.attachmentViews(input.record, input.attachments);
    const localDescription = this.store.getLocalDescription(input.record.taskId);
    const description = this.descriptionForView(
      localDescription,
      input.detail.note ?? '',
    );
    const comments = [
      ...this.eventComments(claims, acceptances),
      ...(input.remoteComments ?? []),
    ].sort((left, right) => right.created_at.localeCompare(left.created_at));
    const trace = this.traceView(input, claims, acceptances);
    const warnings: string[] = [...(input.commentWarnings ?? [])];
    if (!this.config.writeEnabled) warnings.push('TB_WRITE_DISABLED');
    if (!this.config.attachmentWriteEnabled) warnings.push('TB_ATTACHMENT_WRITE_DISABLED');
    if (attachments.remote.some((item) => item.reason === 'TB_ATTACHMENT_WRITE_UNSUPPORTED')) {
      warnings.push('TB_ATTACHMENT_WRITE_UNSUPPORTED');
    }
    if (ownAcceptance?.writeback.state === 'indeterminate') warnings.push('TB_WRITE_INDETERMINATE');
    if (agentStartedAt) warnings.push('TB_ACTUAL_START_UNSUPPORTED');
    if (accomplishment.state === 'invalid') warnings.push('TB_ACCOMPLISH_TIME_INVALID');
    if (accomplishment.state === 'unavailable') warnings.push('TB_ACCOMPLISH_TIME_UNAVAILABLE');
    if (accomplishment.reason === 'before_agent_start') {
      warnings.push('TB_ACCOMPLISH_TIME_BEFORE_START');
    }
    if (summaryTimes.state === 'unverified') warnings.push('TB_SUMMARY_TIMES_UNVERIFIED');
    const transition = ownAcceptance?.transition;
    if (transition && transition.state !== 'applied') {
      warnings.push(`TB_COMPLETION_TRANSITION_${transition.state.toUpperCase()}`);
    }
    if (transition?.state === 'applied' && accomplishment.state === 'not_set') {
      warnings.push('TB_ACCOMPLISH_TIME_NOT_SET');
    }
    const dueDateAssignment = input.dueDateAssignment ?? ownAcceptance?.dueDateAssignment;
    if (dueDateAssignment?.state === 'failed') {
      warnings.push('TB_DUE_DATE_ASSIGNMENT_FAILED');
    }
    if (dueDateAssignment?.state === 'indeterminate') {
      warnings.push('TB_DUE_DATE_ASSIGNMENT_INDETERMINATE');
    }
    if (
      dueDateAssignment?.state === 'skipped' &&
      dueDateAssignment.detail !== 'due_date_assignment_missing'
    ) {
      warnings.push('TB_DUE_DATE_NOT_SYNCED');
    }
    if (claimant?.assignment.state === 'conflict') warnings.push('TB_EXECUTOR_CONFLICT');
    if (claimant?.assignment.state === 'failed') {
      warnings.push('TB_EXECUTOR_ASSIGNMENT_FAILED');
    }
    if (claimant?.assignment.state === 'indeterminate') {
      warnings.push('TB_EXECUTOR_ASSIGNMENT_INDETERMINATE');
    }
    if (claimant?.start_date_assignment.state === 'failed') {
      warnings.push('TB_START_DATE_ASSIGNMENT_FAILED');
    }
    if (claimant?.start_date_assignment.state === 'indeterminate') {
      warnings.push('TB_START_DATE_ASSIGNMENT_INDETERMINATE');
    }
    if (attachments.remote.some((item) => item.state === 'indeterminate')) {
      warnings.push('TB_ATTACHMENT_INDETERMINATE');
    }
    if (readiness.reasons.includes('status_unmapped')) warnings.push('TB_STATUS_UNMAPPED');
    if (!childResult.complete) warnings.push('TB_GRAPH_INCOMPLETE');
    const includeContent = input.includeContent !== false;
    return {
      task_id: input.record.taskId,
      team_id: input.record.teamId,
      title: includeContent ? input.detail.content ?? '' : '',
      description: includeContent
        ? description
        : '',
      status:
        stage === 'done' ? 'completed' : stage === 'cancelled' ? 'cancelled' : 'in_progress',
      source_type: 'external',
      created_at: input.detail.updated ?? input.record.createdAt,
      updated_at: input.detail.updated ?? input.record.updatedAt,
      external: {
        provider: 'teambition',
        project_id: input.record.projectId,
        external_id: input.record.externalId,
        updated: input.detail.updated ?? input.link?.updated ?? '',
        executor_id: input.detail.executorId ?? null,
        tfs_id: input.detail.tfsId ?? null,
        is_done: input.detail.isDone ?? false,
        is_archived: input.detail.isArchived ?? false,
        start_date: input.detail.startDate ?? null,
        due_date: input.detail.dueDate ?? null,
        accomplish_time: accomplishment.state === 'observed' ? accomplishment.value : null,
        // Only a live Teambition read can establish the remote stage. Local
        // records never do, so `work_item.stage` cannot be mistaken for it.
        mapped_stage: input.access ? mapped.stage : null,
        url: this.taskUrl(input.record),
        link_state: this.taskUrl(input.record) ? 'verified' : 'unverified',
      },
      work_item: workItem
        ? {
            kind: workItem.kind,
            triage: workItem.triage,
            stage: workItem.stage,
            labels: workItem.labels,
            assignee_agent_id: workItem.assigneeAgentId,
            milestone: workItem.milestone,
            acceptance: workItem.acceptance,
            blocked_by: workItem.blockedBy,
            revision: workItem.revision,
          }
        : null,
      issue: {
        kind: workItem?.kind ?? 'enhancement',
        stage,
        triage: workItem?.triage ?? 'needs-triage',
        labels: workItem?.labels ?? [],
        // The live parent wins over the stored snapshot; callers pass this
        // internal id back as issue.parent_id.
        parent_id: this.internalParentId(
          input.record,
          this.observedParent(input.detail, input.record),
        ),
        blocked_by: [
          ...new Set([
            ...(workItem?.blockedBy ?? []),
            ...readiness.blockers.flatMap((blocker) =>
              blocker.taskId
                ? [blocker.taskId]
                : blocker.externalId
                  ? [blocker.externalId]
                  : [],
            ),
          ]),
        ],
        assignee_agent_id: workItem?.assigneeAgentId ?? null,
        milestone: workItem?.milestone ?? '',
        acceptance: workItem?.acceptance ?? [],
        evidence: ownAcceptance?.evidence ?? '',
        revision: workItem?.revision ?? 0,
        comments,
      },
      unresolved_blockers: readiness.blockers
        .filter((blocker) => blocker.taskId !== null && blocker.stage !== 'done')
        .map((blocker) => blocker.taskId as string),
      children: children.map((child) => ({
        task_id: child.taskId,
        title: child.title,
        stage: child.stage,
      })),
      progress: {
        done: children.filter((child) => child.stage === 'done').length,
        cancelled: children.filter((child) => child.stage === 'cancelled').length,
        total: children.length,
      },
      ready: readiness.ready,
      readiness: {
        ready: readiness.ready,
        reasons: readiness.reasons,
        basis: readiness.basis,
      },
      claim: activeClaim
        ? {
            agent_id: activeClaim.agentId,
            state: 'claimed',
            claimed_at: activeClaim.claimedAt,
            updated_at: activeClaim.updatedAt,
          }
        : null,
      acceptance: ownAcceptance
        ? {
            state: 'accepted',
            started_at: agentStartedAt,
            submitted_at: ownAcceptance.submittedAt,
            items: ownAcceptance.items,
            writeback: ownAcceptance.writeback,
            due_date_assignment: ownAcceptance.dueDateAssignment
              ? {
                  state: ownAcceptance.dueDateAssignment.state,
                  value: ownAcceptance.dueDateAssignment.value,
                  ...(ownAcceptance.dueDateAssignment.detail === undefined
                    ? {}
                    : { detail: ownAcceptance.dueDateAssignment.detail }),
                }
              : {
                  state: 'skipped' as const,
                  value: null,
                  detail: 'due_date_assignment_missing',
                },
            transition: transition ?? {
              state: 'skipped',
              at: ownAcceptance.submittedAt,
              status_id: null,
              detail: 'not_attempted',
            },
          }
        : null,
      execution: {
        agent_started_at: agentStartedAt,
        agent_completed_at: agentCompletedAt,
        claimant,
        timezone: 'UTC',
        teambition: {
          actual_start: { state: 'unsupported', reason: 'teambition_no_actual_start_field' },
          actual_end: {
            state: accomplishment.state,
            value: accomplishment.value,
            ...(accomplishment.reason === undefined ? {} : { reason: accomplishment.reason }),
            checked_at: accomplishment.checkedAt,
          },
          summary_times: {
            state: summaryTimes.state,
            ...(summaryTimes.detail === undefined ? {} : { detail: summaryTimes.detail }),
            ...(summaryTimes.commentId === undefined
              ? {}
              : { comment_id: summaryTimes.commentId }),
          },
        },
      },
      attachments,
      trace,
      ...(input.dueDateAssignment
        ? {
            due_date_assignment: {
              state: input.dueDateAssignment.state,
              value: input.dueDateAssignment.value,
              ...(input.dueDateAssignment.detail === undefined
                ? {}
                : { detail: input.dueDateAssignment.detail }),
            },
          }
        : {}),
      warnings,
      remote_changed: input.link
        ? (input.detail.updated ?? '') !== input.link.updated
        : false,
      untrusted_content: true,
      write: !this.config.writeEnabled
        ? { enabled: false, reason: 'write_disabled' }
        : input.access?.write
          ? { enabled: true }
          : { enabled: false, reason: 'reauthorization_required' },
    };
  }

  private async readiness(
    access: TeambitionAuthorizedAccess,
    detail: TeambitionTaskDetail,
    workItem: TeambitionWorkItemRecord | null,
    activeClaim: TeambitionClaimRecord | null,
    mode: 'full' | 'snapshot' | 'candidate',
  ): Promise<ReadinessResult> {
    const mapped = this.stageFor(detail, access.scope);
    const reasons = this.staticReadinessReasons(detail, workItem, activeClaim, mapped);
    const blockers: ReadinessResult['blockers'] = [];
    if (mode === 'snapshot') {
      reasons.push('dependency_check_required');
      if (workItem?.blockedBy.length) reasons.push('blocker_check_required');
      blockers.push(...this.knownBlockers(access, workItem));
    } else if (mode === 'candidate' && reasons.length > 0) {
      // A static rule already keeps the task unclaimable, so the live
      // dependency read cannot change the verdict and is skipped.
      blockers.push(...this.knownBlockers(access, workItem));
    } else {
      const graph = await this.collectBlockers(access, detail.id, workItem);
      if (!graph.complete) reasons.push('dependency_check_unavailable');
      blockers.push(...graph.blockers);
      for (const blocker of blockers) {
        if (blocker.stage === 'done') continue;
        if (blocker.stage === 'cancelled') reasons.push('blocker_cancelled');
        else if (blocker.stage === null) reasons.push('blocker_unknown');
        else reasons.push('blocker_open');
      }
    }
    return {
      ready: reasons.length === 0,
      reasons: [...new Set(reasons)],
      basis: mapped.basis,
      blockers,
    };
  }

  /** Reasons decided without a live dependency read; any one of them is final. */
  private staticReadinessReasons(
    detail: TeambitionTaskDetail,
    workItem: TeambitionWorkItemRecord | null,
    activeClaim: TeambitionClaimRecord | null,
    mapped: { stage: TeambitionIssueStage | null },
  ): string[] {
    const reasons: string[] = [];
    if (!workItem) reasons.push('work_item_missing');
    else {
      if (workItem.kind === 'spec') reasons.push('spec_not_claimable');
      if (workItem.triage !== 'ready-for-agent') reasons.push('triage_not_ready');
      if (workItem.assigneeAgentId !== null) reasons.push('already_assigned');
      if (!CLAIMABLE_STAGES.has(workItem.stage)) reasons.push('stage_not_claimable');
    }
    if (activeClaim) reasons.push('already_claimed');
    if (detail.isDone) reasons.push('task_done');
    if (detail.isArchived) reasons.push('task_archived');
    if (!mapped.stage) reasons.push('status_unmapped');
    else if (!CLAIMABLE_STAGES.has(mapped.stage)) reasons.push('stage_not_claimable');
    return reasons;
  }

  /** Memhub-known blockers with their live stage left unread. */
  private knownBlockers(
    access: TeambitionAuthorizedAccess,
    workItem: TeambitionWorkItemRecord | null,
  ): ReadinessResult['blockers'] {
    return (workItem?.blockedBy ?? []).map((taskId) => ({
      taskId,
      externalId: access.binding(taskId)?.externalId ?? null,
      stage: null,
    }));
  }

  private async resolveBlockers(
    access: TeambitionAuthorizedAccess,
    blockerIds: string[],
  ): Promise<ReadinessResult['blockers']> {
    const resolved: ReadinessResult['blockers'] = [];
    for (const taskId of blockerIds.slice(0, MAX_BLOCKER_READS)) {
      const record = access.binding(taskId);
      if (
        !record ||
        record.instanceId !== access.caller.instanceId ||
        record.teamId !== access.caller.teamId
      ) {
        resolved.push({ taskId, externalId: null, stage: null });
        continue;
      }
      try {
        const detail = await access.readTask(record.externalId);
        resolved.push({
          taskId,
          externalId: record.externalId,
          stage: this.stageFor(detail, access.scope).stage,
        });
      } catch {
        resolved.push({ taskId, externalId: record.externalId, stage: null });
      }
    }
    return resolved;
  }

  /**
   * Union of Memhub-known blockers and live Teambition dependencies. A remote
   * dependency that Memhub never bound is still resolved by external id, so a
   * predecessor added in Teambition cannot be missed.
   */
  private async collectBlockers(
    access: TeambitionAuthorizedAccess,
    externalTaskId: string,
    workItem: TeambitionWorkItemRecord | null,
  ): Promise<{ complete: boolean; blockers: ReadinessResult['blockers'] }> {
    const dependencyRead = await this.readRemoteDependencies(access, externalTaskId);
    const blockers = await this.resolveBlockers(access, workItem?.blockedBy ?? []);
    const knownExternal = new Set(
      blockers
        .map((blocker) => blocker.externalId)
        .filter((value): value is string => !!value),
    );
    for (const externalId of dependencyRead.predecessors) {
      if (knownExternal.has(externalId)) continue;
      try {
        const detail = await access.readTask(externalId);
        const binding = this.bindingStore
          .list()
          .find(
            (item) =>
              item.teamId === access.caller.teamId && item.externalId === externalId,
          );
        blockers.push({
          taskId: binding?.taskId ?? null,
          externalId,
          stage: this.stageFor(detail, access.scope).stage,
        });
      } catch {
        blockers.push({ taskId: null, externalId, stage: null });
      }
    }
    return { complete: dependencyRead.complete, blockers };
  }

  private async readRemoteDependencies(
    access: TeambitionAuthorizedAccess,
    externalId: string,
  ): Promise<{
    complete: boolean;
    predecessors: string[];
  }> {
    try {
      const edges = await readTeambitionDependencyEdges(access.callReadTool, [externalId]);
      return {
        complete: true,
        predecessors: [
          ...new Set(predecessorsOf(edges, externalId).map((edge) => edge.fromId)),
        ],
      };
    } catch {
      return { complete: false, predecessors: [] };
    }
  }

  /**
   * Refuse a dependency that would make the task depend on itself, directly
   * or through the live Teambition graph plus Memhub-known blockers. An
   * unreadable graph is not treated as acyclic.
   */
  private async assertNoDependencyCycle(
    access: TeambitionAuthorizedAccess,
    taskExternalId: string,
    blockers: string[],
  ): Promise<void> {
    if (blockers.includes(taskExternalId)) {
      throw new PanelTeambitionError('TB_DEPENDENCY_CYCLE', 409, 'request_failed', {
        cycle: [taskExternalId],
      });
    }
    const queue = [...new Set(blockers)];
    const visited = new Set<string>();
    while (queue.length) {
      const batch = queue
        .splice(0, MAX_BLOCKER_READS)
        .filter((current) => !visited.has(current));
      if (!batch.length) continue;
      for (const current of batch) {
        if (current === taskExternalId) {
          throw new PanelTeambitionError('TB_DEPENDENCY_CYCLE', 409, 'request_failed', {
            cycle: [taskExternalId, ...blockers],
          });
        }
        visited.add(current);
      }
      if (visited.size > MAX_BLOCKER_READS) {
        throw new PanelTeambitionError('TB_GRAPH_INCOMPLETE', 409, 'request_failed', {
          reason: 'cycle_check_limit',
        });
      }
      let edges: TeambitionDependencyEdge[];
      try {
        edges = await readTeambitionDependencyEdges(access.callReadTool, batch);
      } catch {
        throw new PanelTeambitionError('TB_GRAPH_INCOMPLETE', 409, 'request_failed', {
          reason: 'dependency_check_unavailable',
        });
      }
      for (const current of batch) {
        for (const edge of predecessorsOf(edges, current)) {
          if (edge.fromId === taskExternalId) {
            throw new PanelTeambitionError('TB_DEPENDENCY_CYCLE', 409, 'request_failed', {
              cycle: [taskExternalId, ...blockers],
            });
          }
          queue.push(edge.fromId);
        }
        const binding = this.bindingStore
          .list()
          .find(
            (item) => item.teamId === access.caller.teamId && item.externalId === current,
          );
        if (binding) {
          const workItem = this.store.getWorkItem(binding.taskId);
          for (const blockerId of workItem?.blockedBy ?? []) {
            const blockerBinding = access.binding(blockerId);
            if (blockerBinding?.externalId) queue.push(blockerBinding.externalId);
          }
        }
      }
    }
  }

  /**
   * Scan every project page for descendants of the task. A repeated token, an
   * empty page that still advertises a next page, or the page cap means the
   * graph cannot be proven complete and the caller must refuse.
   */
  private async remoteChildren(
    access: TeambitionAuthorizedAccess,
    record: TeambitionBindingRecord,
  ): Promise<{ complete: boolean; children: TeambitionTaskDetail[]; reason?: string }> {
    const seenTokens = new Set<string>();
    let pageToken: string | undefined;
    let pages = 0;
    const candidates: TeambitionTaskDetail[] = [];
    for (;;) {
      const page = await this.taskPage(access, record.projectId, 100, pageToken);
      pages += 1;
      for (const item of page.items) {
        const ancestorIds = (item as { ancestorIds?: unknown }).ancestorIds;
        const parentTaskId = (item as { parentTaskId?: unknown }).parentTaskId;
        if (
          (Array.isArray(ancestorIds) && ancestorIds.includes(record.externalId)) ||
          parentTaskId === record.externalId
        ) {
          candidates.push(item);
        }
      }
      if (page.nextPageToken === null) {
        return { complete: true, children: candidates };
      }
      if (page.items.length === 0) {
        return { complete: false, children: candidates, reason: 'empty_page' };
      }
      if (pages >= MAX_LIST_PAGES) {
        return { complete: false, children: candidates, reason: 'page_limit' };
      }
      if (seenTokens.has(page.nextPageToken)) {
        return { complete: false, children: candidates, reason: 'pagination_loop' };
      }
      seenTokens.add(page.nextPageToken);
      pageToken = page.nextPageToken;
    }
  }

  private stageFor(
    detail: TeambitionTaskDetail,
    scope: { teamId: string; statusMap?: Record<string, string> } | null,
  ): { stage: TeambitionIssueStage | null; basis: 'status_map' | 'basic' } {
    const statusMap = scope?.statusMap ?? {};
    if (detail.tfsId && statusMap[detail.tfsId]) {
      return { stage: statusMap[detail.tfsId] as TeambitionIssueStage, basis: 'status_map' };
    }
    // An explicit mapping wins over the coarse isDone flag: a cancelled
    // taskflow status must never be treated as done.
    if (detail.isDone) return { stage: 'done', basis: 'basic' };
    if (detail.isArchived) return { stage: 'cancelled', basis: 'basic' };
    return { stage: null, basis: 'basic' };
  }

  /**
   * The TB status one create/update may write. Explicit targets are checked
   * against the project mapping; otherwise the team default and then the only
   * candidate decide. Mapping order never picks a status.
   */
  private async statusTarget(
    access: TeambitionAuthorizedAccess,
    request: TeambitionIssueRequest,
    projectId: string,
    externalId?: string,
  ): Promise<{
    target: TeambitionStatusTarget | null;
    availableStatusIds?: string[];
  }> {
    const stage = request.issue?.stage;
    const mapping = this.statusMapping(access);
    const explicitStatusId = request.issue?.status_id;
    const teamDefaultStatusId = this.teamDefaultStatusId(access, projectId, stage);
    const candidates = stage ? statusCandidates(mapping, stage) : [];
    let availableStatusIds: string[] | undefined;
    if (
      externalId !== undefined &&
      explicitStatusId === undefined &&
      stage !== undefined &&
      candidates.length > 1 &&
      !(teamDefaultStatusId && candidates.includes(teamDefaultStatusId))
    ) {
      availableStatusIds = await this.readAvailableStatusIds(access, externalId, stage);
    }
    const target = resolveStatusTarget({
      mapping: this.statusMapping(access),
      stage,
      explicitStatusId,
      teamDefaultStatusId,
      ...(availableStatusIds === undefined ? {} : { availableStatusIds }),
    });
    return {
      target,
      ...(availableStatusIds === undefined ? {} : { availableStatusIds }),
    };
  }

  /** Reads the choices one operator may currently move this task into. */
  private async readAvailableStatusIds(
    access: TeambitionAuthorizedAccess,
    externalId: string,
    stage: TeambitionIssueStage,
  ): Promise<string[]> {
    let payload: Record<string, unknown>;
    try {
      payload = unwrapTeambitionToolResult(
        await access.callReadTool('teambition.task.tfs-available', { taskId: externalId }),
      );
    } catch {
      access.assertGrantUnchanged();
      throw statusChoicesUnverified(stage);
    }
    const available = availableStatusIds(payload);
    if (!available) throw statusChoicesUnverified(stage, describeStatusShape(payload));
    access.assertGrantUnchanged();
    return available.options;
  }

  /** The team's default for this stage, when it was chosen for the same project. */
  private teamDefaultStatusId(
    access: TeambitionAuthorizedAccess,
    projectId: string,
    stage: TeambitionIssueStage | undefined,
  ): string | null {
    if (!stage) return null;
    const record = this.statusDefaults.get(access.caller.instanceId, access.caller.teamId);
    if (!record || record.projectId !== projectId) return null;
    return record.defaults[stage] ?? null;
  }

  /**
   * Proves through the operator's own grant that Teambition offers the target
   * status for this task right now. The mapping cannot show the project's
   * transitions or this person's permission, so an unreadable answer refuses
   * the write instead of trusting the mapping alone.
   */
  private async assertStatusAvailable(
    access: TeambitionAuthorizedAccess,
    externalId: string,
    target: TeambitionStatusTarget,
    availableStatusOptions?: string[],
  ): Promise<void> {
    if (availableStatusOptions) {
      if (!availableStatusOptions.includes(target.statusId)) {
        throw new PanelTeambitionError('TB_STATUS_TARGET_UNAVAILABLE', 409, 'request_failed', {
          stage: target.stage,
          status_id: target.statusId,
          candidates: availableStatusOptions,
        });
      }
      access.assertGrantUnchanged();
      return;
    }
    let payload: Record<string, unknown>;
    try {
      payload = unwrapTeambitionToolResult(
        await access.callReadTool('teambition.task.tfs-available', { taskId: externalId }),
      );
    } catch {
      // A revoked grant is the more precise outcome; anything else is unverified.
      access.assertGrantUnchanged();
      throw statusTargetUnverified(target);
    }
    const available = availableStatusIds(payload);
    if (!available) throw statusTargetUnverified(target, describeStatusShape(payload));
    if (!available.options.includes(target.statusId)) {
      throw new PanelTeambitionError('TB_STATUS_TARGET_UNAVAILABLE', 409, 'request_failed', {
        stage: target.stage,
        status_id: target.statusId,
        candidates: available.options,
      });
    }
    access.assertGrantUnchanged();
  }

  private statusMapping(access: TeambitionAuthorizedAccess): TeambitionStatusMapping {
    return access.scope.statusMap ?? {};
  }

  private childrenFor(record: TeambitionBindingRecord): TeambitionBindingRecord[] {
    return this.bindingStore
      .list()
      .filter(
        (item) =>
          item.teamId === record.teamId &&
          item.projectId === record.projectId &&
          item.parentExternalId === record.externalId,
      );
  }

  private async childViews(
    access: TeambitionAuthorizedAccess | null,
    record: TeambitionBindingRecord,
  ): Promise<{
    views: Array<{ taskId: string; title: string; stage: TeambitionIssueStage }>;
    complete: boolean;
  }> {
    const local = this.childrenFor(record);
    let remote: TeambitionTaskDetail[] = [];
    let complete = true;
    if (access) {
      const scan = await this.remoteChildren(access, record);
      remote = scan.children;
      complete = scan.complete;
    }
    const externalIds = new Set([
      ...local.map((child) => child.externalId),
      ...remote.map((child) => child.id),
    ]);
    const views: Array<{ taskId: string; title: string; stage: TeambitionIssueStage }> = [];
    for (const externalId of [...externalIds].slice(0, MAX_BLOCKER_READS)) {
      const binding = local.find((child) => child.externalId === externalId);
      const workItem = binding ? this.store.getWorkItem(binding.taskId) : null;
      let title = '';
      let stage: TeambitionIssueStage | null = workItem?.stage ?? null;
      let direct = binding !== undefined;
      if (access) {
        try {
          const detail = await access.readTask(externalId);
          direct = (detail.parentTaskId ?? null) === record.externalId;
          title = detail.content ?? '';
          stage = this.stageFor(detail, access.scope).stage ?? stage;
        } catch {
          // Keep the local view; completeness is reported separately.
        }
      }
      if (!direct) continue;
      views.push({
        taskId:
          binding?.taskId ??
          teambitionTaskId({
            instanceId: access?.caller.instanceId ?? record.instanceId,
            teamId: record.teamId,
            organizationId: record.organizationId,
            projectId: record.projectId,
            externalId,
          }),
        title,
        stage: stage ?? 'todo',
      });
    }
    return { views, complete };
  }

  private async attachmentViews(
    record: TeambitionBindingRecord,
    attachments?: TeambitionAttachmentRecord[],
  ): Promise<TeambitionIssueView['attachments']> {
    const dir = attachmentDir(
      this.attachmentRoot,
      record.instanceId,
      record.teamId,
      record.taskId,
    );
    let local: TeambitionIssueView['attachments']['local'] = [];
    try {
      local = (await listAttachments(dir)).map((item) => ({
        id: item.id,
        name: item.name,
        size: item.size,
        url: attachmentUrl(record.taskId, item.id),
      }));
    } catch {
      local = [];
    }
    const records = attachments ?? this.store.getAttachments(record.taskId);
    return {
      local,
      remote: records.map((item) => ({
        name: item.name,
        state: item.state,
        ...(item.attachmentId ? { attachment_id: item.attachmentId } : {}),
        ...(item.commentId ? { comment_id: item.commentId } : {}),
        ...(item.detail ? { detail: item.detail } : {}),
        ...(item.url ? { url: item.url } : {}),
        ...(item.reason ? { reason: item.reason } : {}),
      })),
    };
  }

  private eventComments(
    claims: TeambitionClaimRecord[],
    acceptances: TeambitionAcceptanceRecord[],
  ): TeambitionIssueView['issue']['comments'] {
    const events: TeambitionIssueView['issue']['comments'] = [
      ...claims.map((claim) => ({
        id: `claim-${claim.agentId}-${claim.claimedAt}`,
        author_id: claim.agentId,
        body:
          claim.state === 'claimed'
            ? 'Agent claimed the task'
            : `Agent claim ${claim.state}`,
        created_at: claim.updatedAt,
        kind: 'event' as const,
      })),
      ...acceptances.map((acceptance) => ({
        id: `acceptance-${acceptance.agentId}-${acceptance.submittedAt}`,
        author_id: acceptance.agentId,
        body: `Agent acceptance ${acceptance.writeback.state}`,
        created_at: acceptance.submittedAt,
        kind: 'event' as const,
      })),
    ];
    return events.sort((left, right) => right.created_at.localeCompare(left.created_at));
  }

  private traceView(
    input: {
      record: TeambitionBindingRecord;
      link: TeambitionAgentLink | null;
      agentId: string;
      userId: string;
    },
    claims: TeambitionClaimRecord[],
    acceptances: TeambitionAcceptanceRecord[],
  ): TeambitionIssueView['trace'] {
    const sessions = input.link
      ? this.store.listSessions(input.record.taskId, input.userId, input.agentId)
      : [];
    const operations = this.store
      .listOperations(input.record.taskId)
      .filter(
        (receipt) => receipt.userId === input.userId && receipt.agentId === input.agentId,
      );
    return {
      bound_at: input.link ? [input.link.boundAt] : [],
      sessions: sessions.map((session) => ({
        session_id: session.sessionId,
        bound_at: session.boundAt,
        last_seen_at: session.lastSeenAt,
      })),
      claims: claims.map((claim) => ({
        agent_id: claim.agentId,
        state: claim.state,
        claimed_at: claim.claimedAt,
        at: claim.updatedAt,
        ...(claim.release
          ? {
              release: {
                user_id: claim.release.userId,
                agent_id: claim.release.agentId,
                role: claim.release.role,
                ...(claim.release.reason ? { reason: claim.release.reason } : {}),
                request_id: claim.release.requestId,
              },
            }
          : {}),
      })),
      acceptances: acceptances
        .filter(
          (acceptance) =>
            acceptance.userId === input.userId && acceptance.agentId === input.agentId,
        )
        .map((acceptance) => ({
          agent_id: acceptance.agentId,
          ...(acceptance.startedAt === undefined ? {} : { started_at: acceptance.startedAt }),
          at: acceptance.submittedAt,
          writeback: acceptance.writeback.state,
          evidence: acceptance.evidence,
          items: acceptance.items,
          ...(acceptance.accomplishTime === undefined
            ? {}
            : { accomplish_time: acceptance.accomplishTime }),
          ...(acceptance.summaryTimes === undefined
            ? {}
            : { summary_times: acceptance.summaryTimes }),
          ...(acceptance.transition === undefined ? {} : { transition: acceptance.transition }),
          ...(acceptance.dueDateAssignment === undefined
            ? {}
            : {
                due_date_assignment: {
                  state: acceptance.dueDateAssignment.state,
                  value: acceptance.dueDateAssignment.value,
                  ...(acceptance.dueDateAssignment.detail === undefined
                    ? {}
                    : { detail: acceptance.dueDateAssignment.detail }),
                },
              }),
        })),
      operations: operations.map((receipt) => ({
        operation: receipt.operation,
        state: receipt.state,
        at: receipt.updatedAt,
      })),
    };
  }

  private taskUrl(record: TeambitionBindingRecord): string | null {
    if (!this.config.taskUrlTemplate) return null;
    return this.config.taskUrlTemplate
      .replaceAll('{project_id}', encodeURIComponent(record.projectId))
      .replaceAll('{external_id}', encodeURIComponent(record.externalId));
  }

  /** Internal id of a parent named by its Teambition id, bound or not. */
  private internalParentId(
    record: TeambitionBindingRecord,
    parentExternalId: string | null,
  ): string | null {
    if (!parentExternalId) return null;
    // The store validates that every stored id equals this deterministic value.
    return teambitionTaskId({
      instanceId: record.instanceId,
      teamId: record.teamId,
      organizationId: record.organizationId,
      projectId: record.projectId,
      externalId: parentExternalId,
    });
  }

  /**
   * The parent a live read observed. `undefined` means the row did not carry
   * the field (list rows), so the stored snapshot is used; an explicit `null`
   * means Teambition reported no parent and must clear the snapshot.
   */
  private observedParent(
    detail: TeambitionTaskDetail,
    record: TeambitionBindingRecord,
  ): string | null {
    return detail.parentTaskId === undefined ? record.parentExternalId : detail.parentTaskId;
  }

  /**
   * Reconciliation marker embedded in remote content. It is derived from the
   * receipt key, which covers instance, team, user, Agent and request_id, so
   * two requests with identical content never share a marker.
   */
  private markerFor(receipt: TeambitionOperationReceipt): string {
    return `memhub:op:${sha256(`${receipt.key}:${receipt.digest}`).slice(0, 16)}`;
  }

  /**
   * Fields of a created task that differ from what the request asked for.
   * Used by the immediate read-back and again when a lost response is
   * reconciled, so a partially applied create is never reported as applied.
   */
  private createMismatch(
    detail: TeambitionTaskDetail,
    intent: {
      contentSha256: string;
      noteSha256: string;
      parentExternalId: string | null;
      projectId: string;
      statusId?: string;
    },
  ): string[] {
    const mismatched: string[] = [];
    if (sha256(detail.content ?? '') !== intent.contentSha256) mismatched.push('title');
    if (sha256(detail.note ?? '') !== intent.noteSha256) mismatched.push('note');
    if ((detail.parentTaskId ?? null) !== intent.parentExternalId) mismatched.push('parent');
    if (detail.projectId !== intent.projectId) mismatched.push('project');
    if (intent.statusId !== undefined && (detail.tfsId ?? null) !== intent.statusId) {
      mismatched.push('status');
    }
    return mismatched;
  }

  /**
   * The images this operation must get confirmed, persisted in the receipt
   * as names and content hashes only.
   */
  private expectedAttachments(
    request: TeambitionIssueRequest,
  ): { attachments?: Array<{ name: string; sha256: string; position: number }> } {
    if (!request.images?.length) return {};
    return {
      attachments: request.images.map((image, position) => ({
        name: image.name,
        sha256: image.sha256,
        position,
      })),
    };
  }

  /**
   * Expected images of one operation that this operation has not got
   * confirmed yet. A record is matched by the operation key and the image
   * position, so two identical images in one request, or the same request_id
   * used by another user, can never stand in for each other.
   */
  private unsettledAttachments(
    receipt: TeambitionOperationReceipt,
    records: TeambitionAttachmentRecord[],
  ): Array<{ name: string; state: string; reason?: string; detail?: string }> {
    const expected = receipt.intent?.attachments ?? [];
    const unsettled: Array<{ name: string; state: string; reason?: string; detail?: string }> = [];
    for (const image of expected) {
      const record = records.find(
        (item) =>
          item.operationKey === receipt.key &&
          item.position === image.position &&
          item.sha256 === image.sha256,
      );
      if (!record) {
        unsettled.push({ name: image.name, state: 'missing' });
      } else if (record.state === 'indeterminate') {
        unsettled.push({
          name: image.name,
          state: 'indeterminate',
          ...(record.reason ? { reason: record.reason } : {}),
          ...(record.detail ? { detail: record.detail } : {}),
        });
      } else if (record.state === 'disabled' && this.config.attachmentWriteEnabled) {
        // Saved while uploads were off, refused by the transport, or left
        // unattached by a refused comment. The current configuration expects
        // an upload, so the record's own reason says what is missing.
        unsettled.push({
          name: image.name,
          state: 'indeterminate',
          reason: record.reason ?? 'attachment_write_disabled',
          ...(record.detail ? { detail: record.detail } : {}),
        });
      }
    }
    return unsettled;
  }

  /**
   * An operation that carried images is only complete once every expected
   * image was saved by this very operation and reached a confirmed state.
   * Anything missing or unconfirmed keeps the receipt indeterminate and is
   * reported explicitly instead of as success.
   */
  private assertAttachmentsSettled(
    taskId: string,
    receipt: TeambitionOperationReceipt,
    records: TeambitionAttachmentRecord[],
  ): void {
    const unsettled = this.unsettledAttachments(receipt, records);
    if (!unsettled.length) return;
    if (unsettled.every((item) => item.reason === 'TB_ATTACHMENT_WRITE_UNSUPPORTED')) {
      throw new PanelTeambitionError('TB_ATTACHMENT_WRITE_UNSUPPORTED', 501, 'request_failed', {
        task_id: taskId,
        attachments: unsettled,
      });
    }
    const notApplied = unsettled.some(
      (item) =>
        item.reason === ATTACHMENT_NOT_APPLIED ||
        (item.reason !== undefined && DEFINITE_UPLOAD_REJECTION.has(item.reason)),
    );
    throw new PanelTeambitionError(
      notApplied ? 'TB_ATTACHMENT_NOT_APPLIED' : 'TB_ATTACHMENT_INDETERMINATE',
      409,
      'request_failed',
      {
        task_id: taskId,
        attachments: unsettled,
      },
    );
  }

  private remoteDescription(
    request: TeambitionIssueRequest,
    marker?: string,
    baseDescription?: string,
  ): string {
    const text = baseDescription ?? request.description ?? '';
    const imageNames = request.images?.map((image) => image.name) ?? [];
    let body = text;
    if (request.descriptionParts?.length) {
      body = request.descriptionParts
        .map((part) => {
          if (part.text !== undefined) return part.text;
          const name = imageNames[part.image! - 1] ?? 'image';
          return `[图片: ${name}]`;
        })
        .join('');
    } else if (imageNames.length) {
      body = [text, ...imageNames.map((name) => `[图片: ${name}]`)]
        .filter(Boolean)
        .join('\n\n');
    }
    return marker ? `${body}\n\n${marker}` : body;
  }

  /**
   * Saves the images of this request as local attachments and records them
   * for this operation, so a later confirmation matches every image by its
   * position and content hash. With uploads enabled a record starts as
   * pending and is confirmed only by the read-back of the comment that
   * carries the file. With uploads disabled it stays a local copy.
   */
  private async saveLocalImages(
    access: TeambitionAuthorizedAccess,
    record: TeambitionBindingRecord,
    request: TeambitionIssueRequest,
    operationKey: string,
  ): Promise<{ saved: TeambitionAttachmentRecord[]; fileIds: string[] }> {
    const { saved, fileIds } = await this.saveLocalImageFiles(access, record, request, operationKey);
    const existing = this.store.getAttachments(record.taskId);
    await this.store.saveAttachments(record.taskId, [...existing, ...saved]);
    return { saved, fileIds };
  }

  /** Writes the image bytes of this request and builds their records without storing them yet. */
  private async saveLocalImageFiles(
    access: TeambitionAuthorizedAccess,
    record: TeambitionBindingRecord,
    request: TeambitionIssueRequest,
    operationKey: string,
  ): Promise<{ saved: TeambitionAttachmentRecord[]; fileIds: string[] }> {
    const dir = attachmentDir(
      this.attachmentRoot,
      access.caller.instanceId,
      record.teamId,
      record.taskId,
    );
    const saved: TeambitionAttachmentRecord[] = [];
    const fileIds: string[] = [];
    for (const [position, image] of (request.images ?? []).entries()) {
      const info = await saveAttachment(
        dir,
        image.name,
        Buffer.from(image.dataBase64, 'base64'),
      );
      fileIds.push(info.id);
      saved.push({
        taskId: record.taskId,
        teamId: record.teamId,
        name: image.name,
        localFileId: info.id,
        sha256: image.sha256,
        size: image.size,
        operationKey,
        position,
        state: this.config.attachmentWriteEnabled ? 'indeterminate' : 'disabled',
        reason: this.config.attachmentWriteEnabled
          ? ATTACHMENT_PENDING
          : 'attachment_write_disabled',
        createdAt: info.created_at,
        updatedAt: info.created_at,
      });
    }
    return { saved, fileIds };
  }

  private async saveLocalDescription(
    access: TeambitionAuthorizedAccess,
    record: TeambitionBindingRecord,
    request: TeambitionIssueRequest,
    operationKey: string,
    remoteNote: string,
    baseDescription?: string,
  ): Promise<{ description: string; attachments: TeambitionAttachmentRecord[] }> {
    const { saved, fileIds } = await this.saveLocalImageFiles(access, record, request, operationKey);
    await this.store.saveAttachments(record.taskId, [
      ...this.store.getAttachments(record.taskId),
      ...saved,
    ]);
    let description = baseDescription ?? request.description ?? '';
    if (request.descriptionParts?.length) {
      description = request.descriptionParts
        .map((part) => {
          if (part.text !== undefined) return part.text;
          const index = part.image! - 1;
          return `![${part.alt ?? request.images![index]!.name}](${attachmentUrl(record.taskId, fileIds[index]!)})`;
        })
        .join('');
    } else if (fileIds.length) {
      description = [
        ...(description ? [description] : []),
        ...fileIds.map(
          (fileId, index) =>
            `![${request.images![index]!.name}](${attachmentUrl(record.taskId, fileId)})`,
        ),
      ].join('\n\n');
    }
    const now = new Date(this.now()).toISOString();
    await this.store.saveLocalDescription({
      taskId: record.taskId,
      teamId: record.teamId,
      description,
      remoteNoteSha256: sha256(remoteNote),
      updatedAt: now,
    });
    return { description, attachments: saved };
  }

  /**
   * Local rendering is a convenience over the live Teambition note. A new
   * record is used only while the exact remote note still matches; a legacy
   * record must at least equal the visible remote text. Otherwise the remote
   * note wins, including after a manual edit or when it was cleared.
   */
  private descriptionForView(
    local: TeambitionLocalDescription | null,
    remoteNote: string,
  ): string {
    if (!local) return remoteNote;
    if (local.remoteNoteSha256 !== undefined) {
      return sha256(remoteNote) === local.remoteNoteSha256
        ? local.description
        : remoteNote;
    }
    return local.description === stripMemhubMarker(remoteNote)
      ? local.description
      : remoteNote;
  }

  /**
   * Publishes the images of a create or update as attachments of one
   * Teambition comment on the task. The task note keeps its placeholders,
   * so nothing claims the images are embedded in the description. Only the
   * images of this request are uploaded; files stored earlier for the task
   * are never read or sent.
   */
  private async uploadRemoteAttachments(
    access: TeambitionAuthorizedAccess,
    record: TeambitionBindingRecord,
    request: TeambitionIssueRequest,
    local: { attachments: TeambitionAttachmentRecord[] },
    receipt: TeambitionOperationReceipt,
    write: TeambitionWriteService,
    writeStarted: () => void,
  ): Promise<TeambitionAttachmentRecord[]> {
    if (!local.attachments.length) return [];
    if (!this.config.attachmentWriteEnabled) return this.store.getAttachments(record.taskId);
    const fileTokens = await this.uploadCommentFiles(
      access,
      write,
      record,
      request,
      local.attachments,
    );
    const marker = receipt.marker ?? this.markerFor(receipt);
    const names = local.attachments.map((item) => item.name);
    const content = [
      `Memhub 任务图片附件（${names.length}）`,
      ...names.map((name, index) => `${index + 1}. ${name}`),
      '',
      marker,
    ].join('\n');
    const found = await this.postComment(write, {
      taskId: record.externalId,
      content,
      marker,
      fileTokens,
      beforeWrite: async () => {
        access.assertGrantUnchanged();
        await this.markAttachmentRecords(record.taskId, local.attachments, {
          state: 'indeterminate',
          reason: ATTACHMENT_INDETERMINATE,
        });
        writeStarted();
      },
      onRejected: async (code) => {
        await this.markAttachmentRecords(record.taskId, local.attachments, {
          state: 'disabled',
          reason: code === 'TB_ATTACHMENT_WRITE_UNSUPPORTED' ? code : ATTACHMENT_NOT_APPLIED,
        });
      },
      unconfirmed: () =>
        new PanelTeambitionError(ATTACHMENT_INDETERMINATE, 409, 'request_failed', {
          reconciliation: 'not_found',
        }),
      refused: () =>
        new PanelTeambitionError(ATTACHMENT_INDETERMINATE, 409, 'request_failed', {
          reason: 'comment_not_found_after_write',
        }),
    });
    await this.settleAttachmentRecords(
      record,
      receipt,
      await this.commentWithFiles(write, found),
      local.attachments,
    );
    return this.store.getAttachments(record.taskId);
  }

  /**
   * Classify Teambition's `accomplishTime` as last read. Nothing here is
   * written back: the value only exists once Teambition's own completion
   * flow has run.
   */
  observeAccomplishTime(
    detail: TeambitionTaskDetail,
    checkedAt: string | null,
    agentStartedAt: string | null,
  ): TeambitionAccomplishObservation {
    const raw = detail.accomplishTime;
    if (raw === undefined) {
      return {
        state: 'unknown',
        value: null,
        reason: 'accomplish_time_not_in_detail',
        checkedAt: null,
      };
    }
    if (raw === null || raw === '') {
      return { state: 'not_set', value: null, reason: 'teambition_not_accomplished', checkedAt };
    }
    // `Date.parse` normalises days such as 30 February into March, so the
    // calendar date is checked on its own before the value is trusted.
    const accomplishedAt =
      ISO_8601_WITH_OFFSET.test(raw) && isCalendarDate(raw) ? Date.parse(raw) : Number.NaN;
    if (!Number.isFinite(accomplishedAt)) {
      return { state: 'invalid', value: null, reason: 'unparseable', checkedAt };
    }
    const startedAt = agentStartedAt === null ? Number.NaN : Date.parse(agentStartedAt);
    return {
      state: 'observed',
      value: raw,
      ...(Number.isFinite(startedAt) && accomplishedAt < startedAt
        ? { reason: 'before_agent_start' }
        : {}),
      checkedAt,
    };
  }

  /** The two Agent time lines of one acceptance comment, read through the official envelope. */
  private summaryTimesOf(comment: TeambitionCommentView): {
    startedAt: string | null;
    completedAt: string | null;
  } {
    const text = parseTeambitionCommentContent(comment.content)?.comment ?? comment.content;
    let startedAt: string | null = null;
    let completedAt: string | null = null;
    for (const line of text.split(/\r?\n/)) {
      if (line.startsWith(SUMMARY_START_LINE)) startedAt = line.slice(SUMMARY_START_LINE.length).trim();
      else if (line.startsWith(SUMMARY_END_LINE)) {
        completedAt = line.slice(SUMMARY_END_LINE.length).trim();
      }
    }
    return { startedAt, completedAt };
  }

  /**
   * Whether the summary time lines were verified on Teambition. A confirmed
   * comment only counts when both lines equal the local records; a comment
   * id or marker by itself proves nothing about the times.
   */
  private summaryTimesState(
    acceptance: Pick<TeambitionAcceptanceRecord, 'startedAt' | 'submittedAt'>,
    writeback: TeambitionAcceptanceRecord['writeback'],
    found: TeambitionCommentView | null,
  ): TeambitionSummaryTimesState {
    if (writeback.state === 'disabled') return { state: 'disabled', detail: 'write_disabled' };
    if (writeback.state !== 'applied' || !found) {
      return { state: 'indeterminate', detail: writeback.detail ?? writeback.state };
    }
    if (!acceptance.startedAt) {
      return { state: 'unverified', detail: 'local_start_missing', commentId: found.id };
    }
    const times = this.summaryTimesOf(found);
    if (times.startedAt !== acceptance.startedAt || times.completedAt !== acceptance.submittedAt) {
      return {
        state: 'unverified',
        detail:
          times.startedAt === null && times.completedAt === null
            ? 'time_lines_missing'
            : 'time_lines_mismatch',
        commentId: found.id,
      };
    }
    return { state: 'applied', commentId: found.id };
  }

  /**
   * The latest acceptance of this Agent and user. A claim that is active
   * now starts a new execution, so no earlier completion is paired with it.
   */
  private latestAcceptance(
    acceptances: TeambitionAcceptanceRecord[],
    agentId: string,
    userId: string,
    activeClaim: TeambitionClaimRecord | null,
  ): TeambitionAcceptanceRecord | null {
    const own = acceptances.filter(
      (item) => item.agentId === agentId && item.userId === userId,
    );
    const latest = own[own.length - 1] ?? null;
    return activeClaim ? null : latest;
  }

  /**
   * Start time of the execution an acceptance belongs to. Records written
   * before the start time was kept fall back to the claim that this very
   * acceptance closed: same Agent and user, `accepted`, and updated at the
   * acceptance time. Without that exact claim the start is unknown.
   */
  private startedAtFor(
    acceptance: TeambitionAcceptanceRecord,
    claims: TeambitionClaimRecord[],
  ): string | null {
    if (acceptance.startedAt) return acceptance.startedAt;
    for (const claim of claims) {
      if (
        claim.agentId === acceptance.agentId &&
        claim.userId === acceptance.userId &&
        claim.state === 'accepted' &&
        claim.updatedAt === acceptance.submittedAt
      ) {
        return claim.claimedAt;
      }
    }
    return null;
  }

  private acceptanceSummary(input: {
    taskId: string;
    agentId: string;
    startedAt: string;
    completedAt: string;
    acceptance: TeambitionAcceptanceItem[];
    evidence: string;
    marker: string;
  }): string {
    const lines = [
      'Memhub Agent 验收通过',
      `Agent: ${input.agentId}`,
      `${SUMMARY_START_LINE}${input.startedAt}`,
      `${SUMMARY_END_LINE}${input.completedAt}`,
      `验收项: ${input.acceptance.filter((item) => item.done).length}/${input.acceptance.length}`,
      `证据: sha256:${sha256(input.evidence).slice(0, 16)}`,
      `任务: ${input.taskId}`,
    ];
    if (this.config.publicBaseUrl) {
      lines.push(
        `详情: ${this.config.publicBaseUrl}/#/workbench?task_id=${encodeURIComponent(input.taskId)}`,
      );
    }
    lines.push(input.marker);
    return lines.join('\n').slice(0, MAX_SUMMARY_LENGTH);
  }

  private requireWrite(access: TeambitionAuthorizedAccess): void {
    if (!this.config.writeEnabled) {
      throw new PanelTeambitionError('TB_WRITE_DISABLED', 503);
    }
    // A read-only personal grant is refused before anything is sent, so the
    // receipt records a definite failure instead of an unknown outcome.
    if (!access.write) {
      throw new PanelTeambitionError('TB_WRITE_REAUTH_REQUIRED', 403);
    }
  }

  /**
   * Uploads the images of this request and returns their tokens in request
   * order. A failure stops at the first image and no comment is sent, so no
   * file can be attached anymore. A refusal is definite and reported as not
   * applied; an upload Teambition did not confirm stays indeterminate so a
   * retry can reconcile it. The personal grant is checked before every
   * credential request, so a multi-image batch never continues under an
   * authorization that changed midway.
   */
  private async uploadCommentFiles(
    access: TeambitionAuthorizedAccess,
    write: TeambitionWriteService,
    record: TeambitionBindingRecord,
    request: TeambitionIssueRequest,
    local: TeambitionAttachmentRecord[],
  ): Promise<string[]> {
    if (!this.config.attachmentWriteEnabled) {
      // Only an enabled deployment may ask Teambition for an upload credential.
      throw new PanelTeambitionError('TB_ATTACHMENT_WRITE_DISABLED', 503);
    }
    const fileTokens: string[] = [];
    for (const [position, saved] of local.entries()) {
      const image = request.images![position]!;
      try {
        access.assertGrantUnchanged();
      } catch (error) {
        // Stopped before any further credential or comment: nothing of this
        // batch can still be attached.
        await this.markAttachmentRecords(record.taskId, local, {
          state: 'disabled',
          reason: ATTACHMENT_NOT_APPLIED,
        });
        throw error;
      }
      let failure: PanelTeambitionError | undefined;
      try {
        const token = (
          await write.uploadAttachment({
            taskId: record.externalId,
            name: image.name,
            dataBase64: image.dataBase64,
            mimeType: image.mimeType,
          })
        ).fileToken;
        if (token) {
          fileTokens.push(token);
          continue;
        }
        failure = uploadUnconfirmed('upload_token_missing');
      } catch (error) {
        failure =
          error instanceof PanelTeambitionError ? error : uploadUnconfirmed('TB_WRITE_FAILED');
      }
      const code = failure.code;
      const indeterminate = UPLOAD_INDETERMINATE.has(code);
      const detail = safeDiagnostic(failure);
      await this.markAttachmentRecords(record.taskId, local, {
        state: indeterminate ? 'indeterminate' : 'disabled',
        reason: indeterminate
          ? ATTACHMENT_INDETERMINATE
          : UPLOAD_PASSTHROUGH.has(code) || DEFINITE_UPLOAD_REJECTION.has(code)
            ? code
            : ATTACHMENT_NOT_APPLIED,
        ...(detail === undefined ? {} : { detail }),
      });
      if (UPLOAD_PASSTHROUGH.has(code)) throw failure;
      throw new PanelTeambitionError(
        indeterminate ? ATTACHMENT_INDETERMINATE : ATTACHMENT_NOT_APPLIED,
        409,
        'request_failed',
        {
          task_id: record.taskId,
          cause: code,
          ...(detail === undefined ? {} : { detail }),
          attachments: local.map((item, index) => ({
            name: item.name,
            state:
              index < position
                ? 'not_attached'
                : index === position && indeterminate
                  ? 'indeterminate'
                  : 'not_uploaded',
            ...(index === position
              ? { reason: code, ...(detail === undefined ? {} : { detail }) }
              : {}),
          })),
        },
      );
    }
    return fileTokens;
  }

  /** Applies a state patch to the given attachment records in the store. */
  private async markAttachmentRecords(
    taskId: string,
    records: TeambitionAttachmentRecord[],
    patch: { state: TeambitionAttachmentRecord['state']; reason: string; detail?: string },
  ): Promise<void> {
    const ids = new Set(records.map((item) => item.localFileId));
    const now = new Date(this.now()).toISOString();
    await this.store.saveAttachments(
      taskId,
      this.store
        .getAttachments(taskId)
        .map((item) =>
          ids.has(item.localFileId)
            ? { ...item, ...patch, detail: patch.detail, updatedAt: now }
            : item,
        ),
    );
  }

  /**
   * Posts one comment and returns its read-back row. A lost response is
   * reconciled by the marker instead of being sent again. A refusal is
   * definite; `onRejected` hears of it before the error propagates.
   */
  private async postComment(
    write: TeambitionWriteService,
    input: {
      taskId: string;
      content: string;
      marker: string;
      fileTokens?: string[];
      expectedUpdated?: string;
      beforeWrite: () => void | Promise<void>;
      onRejected?: (code: string) => void | Promise<void>;
      unconfirmed: () => PanelTeambitionError;
      refused: () => PanelTeambitionError;
    },
  ): Promise<TeambitionCommentView> {
    let commentId: string | undefined;
    try {
      await input.beforeWrite();
      const result = await write.commentTask({
        taskId: input.taskId,
        content: input.content,
        ...(input.fileTokens?.length ? { fileTokens: input.fileTokens } : {}),
        ...(input.expectedUpdated ? { expectedUpdated: input.expectedUpdated } : {}),
      });
      commentId = result.commentId;
    } catch (error) {
      if (isIndeterminate(error)) {
        const comments = await this.readCommentsOrFail(write, input.taskId);
        const found = comments.find((comment) => comment.content.includes(input.marker));
        if (!found) throw input.unconfirmed();
        return found;
      }
      await input.onRejected?.(
        error instanceof PanelTeambitionError ? error.code : 'TB_WRITE_FAILED',
      );
      throw error;
    }
    const comments = await this.readCommentsOrFail(write, input.taskId);
    const found =
      comments.find((comment) => comment.id === commentId) ??
      comments.find((comment) => comment.content.includes(input.marker));
    if (!found) throw input.refused();
    return found;
  }

  /**
   * The comment with the metadata of the files it carries. The live feed
   * lists comment files as bare ids, so the metadata is read for this one
   * comment only, never for every historical comment of the task. A failed
   * read keeps the files as listed without metadata: the images stay
   * unverified and can be reconciled again, while the comment itself still
   * displays.
   */
  private async commentWithFiles(
    write: TeambitionWriteService,
    found: TeambitionCommentView,
  ): Promise<TeambitionCommentView> {
    // The live envelope lists bare ids and carries no inline file objects,
    // so an empty `files` next to `fileIds` still needs the query.
    if (!found.fileIds?.length) return found;
    try {
      return {
        ...found,
        files: [
          ...(found.files ?? []),
          ...(await write.readCommentFiles(found.taskId, found.id, found.fileIds)),
        ],
      };
    } catch {
      return found;
    }
  }

  /**
   * Matches every image of this operation against the files Teambition
   * reports on the comment that carries them. A file confirms at most one
   * image, so a file id listed twice or a missing file leaves the remaining
   * images unconfirmed. Missing or unreliable file metadata is never read as
   * "not applied": those images stay indeterminate and can be reconciled
   * again. Each match keeps the reliable file id.
   */
  private async settleAttachmentRecords(
    record: TeambitionBindingRecord,
    receipt: TeambitionOperationReceipt,
    found: TeambitionCommentView,
    records: TeambitionAttachmentRecord[],
  ): Promise<void> {
    const files = found.files;
    const usedIndexes = new Set<number>();
    const usedIds = new Set<string>();
    const now = new Date(this.now()).toISOString();
    const updates = new Map<string, TeambitionAttachmentRecord>();
    for (const saved of records) {
      if (saved.operationKey !== receipt.key) continue;
      if (!files) {
        updates.set(saved.localFileId, {
          ...saved,
          state: 'indeterminate',
          reason: ATTACHMENT_UNVERIFIED,
          updatedAt: now,
        });
        continue;
      }
      let index = -1;
      for (const [fileIndex, file] of files.entries()) {
        if (!file.id || usedIndexes.has(fileIndex) || usedIds.has(file.id)) continue;
        if (file.name !== saved.name) continue;
        if (file.size !== undefined && saved.size !== undefined && file.size !== saved.size) continue;
        index = fileIndex;
        break;
      }
      if (index < 0) {
        updates.set(saved.localFileId, {
          ...saved,
          state: 'indeterminate',
          reason: ATTACHMENT_UNVERIFIED,
          updatedAt: now,
        });
        continue;
      }
      const file = files[index]!;
      usedIndexes.add(index);
      usedIds.add(file.id);
      updates.set(saved.localFileId, {
        ...saved,
        state: 'applied',
        reason: undefined,
        attachmentId: file.id,
        commentId: found.id,
        updatedAt: now,
      });
    }
    await this.store.saveAttachments(
      record.taskId,
      this.store
        .getAttachments(record.taskId)
        .map((item) => updates.get(item.localFileId) ?? item),
    );
  }

  /**
   * Confirms, on a retry, the comment that carries this operation's images.
   * Nothing is uploaded or posted again. Images still waiting for their
   * comment become "not applied" once the comment never appeared; images
   * whose comment may have been posted stay unconfirmed until a read-back
   * shows it.
   */
  private async reconcileAttachmentComment(
    access: TeambitionAuthorizedAccess,
    record: TeambitionBindingRecord,
    receipt: TeambitionOperationReceipt,
  ): Promise<void> {
    if (!receipt.intent?.attachments?.length) return;
    const pending = this.store
      .getAttachments(record.taskId)
      .filter((item) => item.operationKey === receipt.key && item.state === 'indeterminate');
    if (!pending.length) return;
    const write = this.writeFactory(access.callReadTool);
    let comments: TeambitionCommentView[];
    try {
      comments = await write.readComments(record.externalId);
    } catch (error) {
      const unsupported =
        error instanceof PanelTeambitionError && error.code === 'TB_RECONCILIATION_UNSUPPORTED';
      throw new PanelTeambitionError(ATTACHMENT_INDETERMINATE, 409, 'request_failed', {
        reconciliation: unsupported ? 'unsupported' : 'not_found',
      });
    }
    access.assertGrantUnchanged();
    const marker = receipt.marker ?? this.markerFor(receipt);
    const found = comments.find((comment) => comment.content.includes(marker));
    if (!found) {
      await this.markAttachmentRecords(
        record.taskId,
        pending.filter((item) => item.reason === ATTACHMENT_PENDING),
        { state: 'disabled', reason: ATTACHMENT_NOT_APPLIED },
      );
      return;
    }
    await this.settleAttachmentRecords(
      record,
      receipt,
      await this.commentWithFiles(write, found),
      pending,
    );
  }

  private digest(request: TeambitionIssueRequest): string {
    return createHash('sha256')
      .update(
        JSON.stringify(
          canonical({
            operation: request.operation,
            taskId: request.taskId,
            projectId: request.projectId,
            externalId: request.externalId,
            updated: request.updated,
            expectedRevision: request.expectedRevision,
            reason: request.reason,
            title: request.title,
            description: request.description,
            body: request.body,
            issue: request.issue,
            images: request.images?.map((image) => ({
              name: image.name,
              sha256: image.sha256,
            })),
            descriptionParts: request.descriptionParts,
            pageSize: request.pageSize,
            pageToken: request.pageToken,
            all: request.all,
          }),
        ),
      )
      .digest('hex');
  }

  private async readCommentsOrFail(write: TeambitionWriteService, taskId: string) {
    try {
      return await write.readComments(taskId);
    } catch (error) {
      if (
        error instanceof PanelTeambitionError &&
        error.code === 'TB_RECONCILIATION_UNSUPPORTED'
      ) {
        throw new PanelTeambitionError('TB_RECONCILIATION_UNSUPPORTED', 409, 'request_failed', {
          reconciliation: 'unsupported',
        });
      }
      throw new PanelTeambitionError('TB_WRITE_INDETERMINATE', 409, 'request_failed', {
        reconciliation: 'not_found',
      });
    }
  }

  private async withTaskLock<T>(taskId: string, fn: () => Promise<T>): Promise<T> {
    if (!taskId) return fn();
    const previous = this.locks.get(taskId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.then(() => current);
    this.locks.set(taskId, chained);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(taskId) === chained) this.locks.delete(taskId);
    }
  }
}

function mergeAcceptance(
  existing: TeambitionAcceptanceItem[],
  incoming: TeambitionAcceptanceItem[],
): TeambitionAcceptanceItem[] {
  const merged = existing.map((item) => ({ ...item }));
  for (const item of incoming) {
    const index = merged.findIndex((candidate) => candidate.text === item.text);
    if (index >= 0) {
      // Existing items cannot be removed, renamed or marked undone.
      if (merged[index]!.done && !item.done) {
        throw new PanelTeambitionError('TB_ACCEPTANCE_INCOMPLETE', 409);
      }
      merged[index] = { text: item.text, done: item.done };
    } else {
      merged.push({ text: item.text, done: item.done });
    }
  }
  return merged;
}

/** Native issue list filters applied to the Teambition view after mapping. */
function matchesListFilter(
  view: TeambitionIssueView,
  filter: TeambitionIssueListFilter | undefined,
): boolean {
  if (!filter) return true;
  if (filter.query !== undefined) {
    const needle = filter.query.toLowerCase();
    const haystack = `${view.title}\n${view.description}`.toLowerCase();
    if (!haystack.includes(needle)) return false;
  }
  if (filter.state !== undefined && filter.state !== 'all') {
    const closed = CLOSED_STAGES.has(view.issue.stage);
    if (filter.state === 'open' ? closed : !closed) return false;
  }
  if (filter.stage !== undefined && view.issue.stage !== filter.stage) return false;
  if (filter.triage !== undefined && view.issue.triage !== filter.triage) return false;
  if (filter.label !== undefined && !view.issue.labels.includes(filter.label)) return false;
  if (filter.parentId !== undefined && view.issue.parent_id !== filter.parentId) return false;
  if (filter.ready === true && !view.ready) return false;
  return true;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, item]) => item !== undefined)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, canonical(item)]),
    );
  }
  return value;
}

function scheduleFingerprint(value: string | null | undefined): string {
  if (value == null) return sha256(String(value));
  const parsed = Date.parse(value);
  return sha256(Number.isFinite(parsed) ? String(parsed) : value);
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** Whether the `YYYY-MM-DD` prefix of an ISO timestamp is a real calendar date. */
function isCalendarDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})T/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

function isIndeterminate(error: unknown): boolean {
  return (
    error instanceof PanelTeambitionError &&
    [
      'TB_WRITE_INDETERMINATE',
      'TB_UPSTREAM_UNAVAILABLE',
      'TB_MCP_UPSTREAM_ERROR',
      'TB_MCP_INVALID_RESPONSE',
    ].includes(error.code)
  );
}

const STATUS_TARGET_REFUSALS = new Set([
  'TB_STATUS_TARGET_UNAVAILABLE',
  'TB_STATUS_TARGET_UNVERIFIED',
]);

/** A definite refusal of the requested status; nothing was written to Teambition. */
function isStatusTargetRefusal(error: unknown): error is PanelTeambitionError {
  return error instanceof PanelTeambitionError && STATUS_TARGET_REFUSALS.has(error.code);
}

function statusTargetUnverified(
  target: TeambitionStatusTarget,
  shape?: Record<string, unknown>,
): PanelTeambitionError {
  return new PanelTeambitionError('TB_STATUS_TARGET_UNVERIFIED', 409, 'request_failed', {
    stage: target.stage,
    status_id: target.statusId,
    ...(shape ? { shape } : { reason: 'available_statuses_unreadable' }),
  });
}

function statusChoicesUnverified(
  stage: TeambitionIssueStage,
  shape?: Record<string, unknown>,
): PanelTeambitionError {
  return new PanelTeambitionError('TB_STATUS_TARGET_UNVERIFIED', 409, 'request_failed', {
    stage,
    ...(shape ? { shape } : { reason: 'available_statuses_unreadable' }),
  });
}

/** An upload step whose result Teambition did not confirm in a recognizable way. */
function uploadUnconfirmed(reason: string): PanelTeambitionError {
  return new PanelTeambitionError(ATTACHMENT_INDETERMINATE, 409, 'request_failed', { reason });
}

/** The transport's own reason code, kept only when it is a plain identifier. */
function safeDiagnostic(error: PanelTeambitionError): string | undefined {
  const reason = error.details?.reason;
  return typeof reason === 'string' && SAFE_DIAGNOSTIC.test(reason) ? reason : undefined;
}
