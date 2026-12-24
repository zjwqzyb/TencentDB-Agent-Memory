import type {
  TeambitionAuthorizedAccess,
  TeambitionCaller,
  TeambitionIssueStage,
  TeambitionManagementSource,
} from './contracts.js';
import { PanelTeambitionError } from './contracts.js';
import { unwrapTeambitionToolResult } from './official-mcp.js';
import type { TeambitionStatusMapping } from './status-target.js';
import {
  statusDefaultImpact,
  statusMappingDiff,
} from './status-mapping-migration.js';
import type { FileTeambitionStatusMappingStore } from './status-mapping-store.js';

const STAGES = new Set(['backlog', 'todo', 'in_progress', 'in_review', 'done', 'cancelled']);
const ID = /^[^\s]{1,200}$/;
const WORKFLOW_PAGE_SIZE = 50;
const WORKFLOW_MAX_PAGES = 5;
const WORKFLOW_MAX_TASK_QUERIES = 50;
const WORKFLOW_QUERY_BATCH_SIZE = 5;
const WORKFLOW_VERIFICATION_TIMEOUT_MS = 10_000;

export type TeambitionProjectManagementVerifier = (input: {
  caller: TeambitionCaller;
  access: TeambitionAuthorizedAccess;
  tbUserId: string;
  organizationId: string;
  projectId: string;
}) => Promise<boolean>;

export interface TeambitionStatusMappingContext {
  memhubUserId: string;
  canManage: boolean;
  managementSource: TeambitionManagementSource;
  scope: {
    organizationId: string;
    projectId: string | null;
    statusMap: Record<string, string>;
  } | null;
  teamDefaults?: Partial<Record<TeambitionIssueStage, string>>;
}

export interface TeambitionStatusMappingView {
  configured: boolean;
  can_manage: boolean;
  management_source: TeambitionManagementSource;
  project_id: string | null;
  published: boolean;
  revision: number;
  status_map: Record<string, string>;
  draft?: boolean;
  draft_status_map?: Record<string, TeambitionIssueStage> | null;
  deployment_status_map?: Record<string, TeambitionIssueStage>;
  differences?: TeambitionStatusMappingMigrationDifference[];
  invalid_defaults?: TeambitionStatusMappingMigrationInvalidDefault[];
}

export interface TeambitionStatusMappingPublishResult extends TeambitionStatusMappingView {
  previous_revision: number;
}

export interface TeambitionStatusMappingVerifyResult {
  project_id: string;
  revision: number;
  verified: true;
}

export interface TeambitionStatusMappingAuditView {
  request_id: string;
  instance_id: string;
  team_id: string;
  organization_id: string;
  project_id: string;
  memhub_user_id: string;
  action: 'publish';
  before_revision: number;
  after_revision: number;
  result: 'applied' | 'failed';
  error_code?: string;
  created_at: string;
}

export interface TeambitionStatusMappingMigrationDifference {
  status_id: string;
  deployment_stage: TeambitionIssueStage | null;
  shared_stage: TeambitionIssueStage | null;
}

export interface TeambitionStatusMappingMigrationInvalidDefault {
  stage: TeambitionIssueStage;
  status_id: string;
  reason: 'status_not_in_shared_mapping' | 'stage_changed';
}

export interface TeambitionStatusMappingMigrationView {
  state: 'published' | 'draft' | 'unpublished';
  revision: number;
  status_map: Record<string, TeambitionIssueStage>;
  draft_status_map: Record<string, TeambitionIssueStage> | null;
  deployment_status_map: Record<string, TeambitionIssueStage>;
  differences: TeambitionStatusMappingMigrationDifference[];
  invalid_defaults: TeambitionStatusMappingMigrationInvalidDefault[];
}

export interface TeambitionStatusMappingMigrationValidation {
  state: 'published' | 'draft' | 'unpublished';
  revision: number;
  status_map: Record<string, TeambitionIssueStage>;
  draft_status_map: Record<string, TeambitionIssueStage> | null;
}

/** View and publication of the status mapping shared by page-managed teams. */
export class PanelTeambitionStatusMappingService {
  constructor(private readonly deps: {
    store: FileTeambitionStatusMappingStore;
    context: (caller: TeambitionCaller) => Promise<TeambitionStatusMappingContext>;
    access: (caller: TeambitionCaller) => Promise<TeambitionAuthorizedAccess>;
    projectManagementVerifier?: TeambitionProjectManagementVerifier;
    now?: () => number;
  }) {}

  private nowIso(): string {
    return new Date((this.deps.now ?? Date.now)()).toISOString();
  }

  async view(caller: TeambitionCaller): Promise<TeambitionStatusMappingView> {
    const context = await this.deps.context(caller);
    if (!context.scope) {
      return {
        configured: false,
        can_manage: context.canManage,
        management_source: context.managementSource,
        project_id: null,
        published: false,
        revision: 0,
        status_map: {},
      };
    }
    if (!context.scope.projectId) {
      return {
        configured: true,
        can_manage: context.canManage,
        management_source: context.managementSource,
        project_id: null,
        published: false,
        revision: 0,
        status_map: context.scope.statusMap,
      };
    }
    if (context.managementSource !== 'page') {
      return {
        configured: true,
        can_manage: context.canManage,
        management_source: context.managementSource,
        project_id: context.scope.projectId,
        published: false,
        revision: 0,
        status_map: context.scope.statusMap,
      };
    }
    const migration = await this.viewForMigration({
      instanceId: caller.instanceId,
      teamId: caller.teamId,
      organizationId: context.scope.organizationId,
      projectId: context.scope.projectId,
      teamDefaults: context.teamDefaults,
    });
    const record = this.deps.store.get(
      caller.instanceId,
      context.scope.organizationId,
      context.scope.projectId,
    );
    return {
      configured: true,
      can_manage: context.canManage,
      management_source: context.managementSource,
      project_id: context.scope.projectId,
      published: !!record,
      revision: record?.revision ?? 0,
      status_map: record?.statusMap ?? {},
      draft: migration.state === 'draft',
      draft_status_map: migration.draft_status_map,
      deployment_status_map: migration.deployment_status_map,
      differences: migration.differences,
      invalid_defaults: migration.invalid_defaults,
    };
  }

  async viewForMigration(input: {
    instanceId: string;
    teamId: string;
    organizationId: string;
    projectId: string;
    deploymentStatusMap?: TeambitionStatusMapping;
    teamDefaults?: Partial<Record<TeambitionIssueStage, string>>;
  }): Promise<TeambitionStatusMappingMigrationView> {
    const published = this.deps.store.get(
      input.instanceId,
      input.organizationId,
      input.projectId,
    );
    const draft = this.deps.store.getDraft(
      input.instanceId,
      input.teamId,
      input.organizationId,
      input.projectId,
    );
    const state = published ? 'published' : draft ? 'draft' : 'unpublished';
    const statusMap = published?.statusMap ?? {};
    const draftStatusMap = published ? null : draft?.statusMap ?? null;
    const deploymentStatusMap = normalizeStatusMap(
      input.deploymentStatusMap ?? draft?.statusMap ?? statusMap,
    );
    const effectiveMapping = state === 'published' ? statusMap : draftStatusMap ?? {};
    const differences = state === 'published'
      ? statusMappingDiff(deploymentStatusMap, statusMap).map((entry) => ({
          status_id: entry.statusId,
          deployment_stage: entry.legacyStage,
          shared_stage: entry.sharedStage,
        }))
      : [];
    const invalidDefaults = state === 'unpublished'
      ? []
      : statusDefaultImpact(
          deploymentStatusMap,
          effectiveMapping,
          input.teamDefaults ?? {},
        ).map((entry): TeambitionStatusMappingMigrationInvalidDefault => ({
          stage: entry.stage,
          status_id: entry.statusId,
          reason: entry.state === 'missing_in_shared'
            ? 'status_not_in_shared_mapping'
            : 'stage_changed',
        }));

    return {
      state,
      revision: published?.revision ?? 0,
      status_map: statusMap,
      draft_status_map: draftStatusMap,
      deployment_status_map: deploymentStatusMap,
      differences,
      invalid_defaults: invalidDefaults,
    };
  }

  async stageMigrationDraft(input: {
    instanceId: string;
    teamId: string;
    organizationId: string;
    projectId: string;
    deploymentStatusMap: TeambitionStatusMapping;
    requestId: string;
    teamDefaults?: Partial<Record<TeambitionIssueStage, string>>;
  }): Promise<TeambitionStatusMappingMigrationView> {
    await this.deps.store.stageDraft({
      instanceId: input.instanceId,
      teamId: input.teamId,
      organizationId: input.organizationId,
      projectId: input.projectId,
      statusMap: normalizeStatusMap(input.deploymentStatusMap),
      requestId: input.requestId,
      now: this.nowIso(),
    });
    return this.viewForMigration({
      instanceId: input.instanceId,
      teamId: input.teamId,
      organizationId: input.organizationId,
      projectId: input.projectId,
      deploymentStatusMap: input.deploymentStatusMap,
      teamDefaults: input.teamDefaults,
    });
  }

  async validateMigrationCommit(input: {
    instanceId: string;
    teamId: string;
    organizationId: string;
    projectId: string;
    expectedRevision: number;
    alreadyLocked?: boolean;
  }): Promise<TeambitionStatusMappingMigrationValidation> {
    const read = (): TeambitionStatusMappingMigrationValidation => {
      const snapshot = this.deps.store.getMigrationSnapshot(
        input.instanceId,
        input.teamId,
        input.organizationId,
        input.projectId,
      );
      const published = snapshot.published;
      if (published) {
        if (published.revision !== input.expectedRevision) {
          throw new PanelTeambitionError('TB_STATUS_MAPPING_CHANGED', 409, 'request_failed', {
            current_revision: published.revision,
          });
        }
        return {
          state: 'published',
          revision: published.revision,
          status_map: { ...published.statusMap },
          draft_status_map: null,
        };
      }
      if (input.expectedRevision !== 0) {
        throw new PanelTeambitionError('TB_STATUS_MAPPING_CHANGED', 409, 'request_failed', {
          current_revision: 0,
        });
      }
      return {
        state: snapshot.draft ? 'draft' : 'unpublished',
        revision: 0,
        status_map: {},
        draft_status_map: snapshot.draft ? { ...snapshot.draft.statusMap } : null,
      };
    };
    if (input.alreadyLocked) return read();
    return this.withMappingCommitLock(read);
  }

  async withMappingCommitLock<T>(update: () => T | Promise<T>): Promise<T> {
    return this.deps.store.withMappingLock(update);
  }

  async verify(
    caller: TeambitionCaller,
    input: {
      expectedRevision: number;
      statusMap: Record<string, string>;
    },
  ): Promise<TeambitionStatusMappingVerifyResult> {
    const statusMap = normalizeStatusMap(input.statusMap);
    const context = await this.deps.context(caller);
    const { organizationId, projectId } = this.requirePageManagedScope(context);
    const revision = this.deps.store.get(
      caller.instanceId,
      organizationId,
      projectId,
    )?.revision ?? 0;
    if (revision !== input.expectedRevision) {
      throw new PanelTeambitionError('TB_STATUS_MAPPING_CHANGED', 409, 'request_failed', {
        current_revision: revision,
      });
    }

    await this.verifyLive(caller, context, statusMap);

    const currentRevision = this.deps.store.get(
      caller.instanceId,
      organizationId,
      projectId,
    )?.revision ?? 0;
    if (currentRevision !== revision) {
      throw new PanelTeambitionError('TB_STATUS_MAPPING_CHANGED', 409, 'request_failed', {
        current_revision: currentRevision,
      });
    }
    return {
      project_id: projectId,
      revision,
      verified: true,
    };
  }

  async publish(
    caller: TeambitionCaller,
    input: {
      expectedRevision: number;
      requestId: string;
      statusMap: Record<string, string>;
    },
  ): Promise<TeambitionStatusMappingPublishResult> {
    const context = await this.deps.context(caller);
    try {
      if (!context.canManage) {
        throw new PanelTeambitionError('TB_MANAGEMENT_FORBIDDEN', 403);
      }
      if (context.managementSource !== 'page') {
        throw new PanelTeambitionError('TB_STATUS_MAPPING_PAGE_MANAGED_REQUIRED', 409);
      }
      if (!context.scope?.projectId) {
        throw new PanelTeambitionError('TB_PROJECT_NOT_AUTHORIZED', 403);
      }
      const projectId = context.scope.projectId;
      const organizationId = context.scope.organizationId;
      const statusMap = normalizeStatusMap(input.statusMap);
      const replay = this.deps.store.replay({
        requestId: input.requestId,
        instanceId: caller.instanceId,
        teamId: caller.teamId,
        organizationId,
        projectId,
        memhubUserId: context.memhubUserId,
        expectedRevision: input.expectedRevision,
        statusMap,
      });
      if (replay.result === 'conflict') {
        throw new PanelTeambitionError('TB_REQUEST_CONFLICT', 409, 'request_failed');
      }
      if (replay.result === 'applied') {
        return {
          configured: true,
          can_manage: true,
          management_source: 'page',
          project_id: projectId,
          published: true,
          revision: replay.record.revision,
          previous_revision: replay.previousRevision,
          status_map: { ...replay.record.statusMap },
        };
      }
      if (replay.result === 'failed') {
        throw new PanelTeambitionError(
          replay.errorCode,
          replay.errorStatus,
          replay.errorCallbackReason,
          replay.errorDetails,
        );
      }
      await this.verifyLive(caller, context, statusMap);
      const { record, previousRevision } = await this.deps.store.publish({
        instanceId: caller.instanceId,
        teamId: caller.teamId,
        organizationId,
        projectId,
        expectedRevision: input.expectedRevision,
        statusMap,
        memhubUserId: context.memhubUserId,
        requestId: input.requestId,
        now: this.nowIso(),
      });
      return {
        configured: true,
        can_manage: true,
        management_source: 'page',
        project_id: projectId,
        published: true,
        revision: record.revision,
        previous_revision: previousRevision,
        status_map: { ...record.statusMap },
      };
    } catch (err) {
      if (
        err instanceof PanelTeambitionError &&
        context.scope?.projectId &&
        context.managementSource === 'page'
      ) {
        try {
          await this.deps.store.appendFailure({
            instanceId: caller.instanceId,
          teamId: caller.teamId,
            organizationId: context.scope.organizationId,
            projectId: context.scope.projectId,
            memhubUserId: context.memhubUserId,
            requestId: input.requestId,
          expectedRevision: input.expectedRevision,
          statusMap: normalizeStatusMap(input.statusMap),
            errorCode: err.code,
          errorStatus: err.status,
          errorCallbackReason: err.callbackReason,
          errorDetails: err.details,
            now: this.nowIso(),
          });
        } catch {
          // The original rejection remains authoritative; audit persistence is best-effort.
        }
      }
      throw err;
    }
  }

  async audit(
    caller: TeambitionCaller,
    input: { requestId?: string },
  ): Promise<{ items: TeambitionStatusMappingAuditView[] }> {
    const context = await this.deps.context(caller);
    if (!context.scope?.projectId) {
      throw new PanelTeambitionError('TB_PROJECT_NOT_AUTHORIZED', 403);
    }
    if (!context.canManage) {
      throw new PanelTeambitionError('TB_MANAGEMENT_FORBIDDEN', 403);
    }
    const items = this.deps.store.auditsFor(
      caller.instanceId,
      caller.teamId,
      context.scope.organizationId,
      context.scope.projectId,
      input.requestId,
    );
    return {
      items: items.map((item) => ({
        request_id: item.requestId,
        instance_id: item.instanceId,
        team_id: item.teamId,
        organization_id: item.organizationId,
        project_id: item.projectId,
        memhub_user_id: item.memhubUserId,
        action: item.action,
        before_revision: item.beforeRevision,
        after_revision: item.afterRevision,
        result: item.result,
        ...(item.errorCode === undefined ? {} : { error_code: item.errorCode }),
        created_at: item.createdAt,
      })),
    };
  }

  private async verifyWorkflowStatuses(
    access: TeambitionAuthorizedAccess,
    projectId: string,
    statusMap: Record<string, TeambitionIssueStage>,
  ): Promise<void> {
    const requiredStatusIds = new Set(Object.keys(statusMap));
    const legalStatusIds = new Set<string>();
    const seenTaskIds = new Set<string>();
    const seenPageTokens = new Set<string>();
    const deadline = performance.now() + WORKFLOW_VERIFICATION_TIMEOUT_MS;
    let pageToken: string | undefined;
    let pages = 0;

    let listedTaskCount = 0;
    let queriedTaskCount = 0;
    while (pages < WORKFLOW_MAX_PAGES && queriedTaskCount < WORKFLOW_MAX_TASK_QUERIES) {
      const remainingMs = deadline - performance.now();
      if (remainingMs <= 0) {
        throw this.workflowUnverified('status_query_timeout');
      }
      const page = await this.withWorkflowTimeout(
        access.query.listTasks(projectId, { pageSize: WORKFLOW_PAGE_SIZE, pageToken }),
        remainingMs,
        'task_page_timeout',
      );
      if (!isRecord(page) || !Array.isArray(page.items) || page.items.length > WORKFLOW_PAGE_SIZE) {
        throw this.workflowUnverified('status_shape_unrecognized');
      }
      pages += 1;
      const taskIds: string[] = [];
      for (const item of page.items) {
        if (!isRecord(item)) {
          throw this.workflowUnverified('status_shape_unrecognized');
        }
        const taskId = item.id;
        const itemProjectId = item.projectId;
        if (
          typeof taskId !== 'string' ||
          !ID.test(taskId) ||
          typeof itemProjectId !== 'string' ||
          itemProjectId !== projectId ||
          seenTaskIds.has(taskId)
        ) {
          throw this.workflowUnverified('status_shape_unrecognized');
        }
        seenTaskIds.add(taskId);
        taskIds.push(taskId);
        listedTaskCount += 1;
      }

      if (taskIds.length > 0) {
        const firstTaskId = taskIds[0]!;
        const firstRemainingMs = deadline - performance.now();
        if (firstRemainingMs <= 0) {
          throw this.workflowUnverified('status_query_timeout');
        }
        const firstRaw = await this.withWorkflowTimeout(
          access.callReadTool('teambition.task.tfs-query', { taskId: firstTaskId }),
          firstRemainingMs,
          'status_query_timeout',
        );
        this.mergeWorkflowStatuses(firstRaw, legalStatusIds);
        queriedTaskCount += 1;
        if (this.coversStatuses(legalStatusIds, requiredStatusIds)) return;
      }

      for (
        let offset = 1;
        offset < taskIds.length && queriedTaskCount < WORKFLOW_MAX_TASK_QUERIES;
        offset += WORKFLOW_QUERY_BATCH_SIZE
      ) {
        const remainingSlots = WORKFLOW_MAX_TASK_QUERIES - queriedTaskCount;
        const batch = taskIds
          .slice(offset, offset + WORKFLOW_QUERY_BATCH_SIZE)
          .slice(0, remainingSlots);
        const remainingQueryMs = deadline - performance.now();
        if (remainingQueryMs <= 0) {
          throw this.workflowUnverified('status_query_timeout');
        }
        const rawResults = await Promise.all(batch.map((taskId) =>
          this.withWorkflowTimeout(
            access.callReadTool('teambition.task.tfs-query', { taskId }),
            remainingQueryMs,
            'status_query_timeout',
          ),
        ));
        for (const raw of rawResults) {
          this.mergeWorkflowStatuses(raw, legalStatusIds);
        }
        queriedTaskCount += batch.length;
        if (this.coversStatuses(legalStatusIds, requiredStatusIds)) return;
      }

      const nextPageToken = page.nextPageToken;
      if (nextPageToken === null || nextPageToken === '') {
        break;
      }
      if (
        typeof nextPageToken !== 'string' ||
        !nextPageToken ||
        seenPageTokens.has(nextPageToken)
      ) {
        throw this.workflowUnverified(nextPageToken === undefined
          ? 'status_shape_unrecognized'
          : 'pagination_loop');
      }
      seenPageTokens.add(nextPageToken);
      pageToken = nextPageToken;
    }

    if (pages >= WORKFLOW_MAX_PAGES && pageToken !== undefined) {
      throw this.workflowUnverified('task_page_limit_exceeded');
    }
    if (listedTaskCount === 0) {
      throw this.workflowUnverified('no_task_available');
    }
    if (queriedTaskCount >= WORKFLOW_MAX_TASK_QUERIES) {
      throw this.workflowUnverified('task_query_limit_exceeded');
    }
    const missing = Object.keys(statusMap).filter((statusId) => !legalStatusIds.has(statusId));
    if (missing.length > 0) {
      throw new PanelTeambitionError('TB_STATUS_WORKFLOW_UNVERIFIED', 409, 'request_failed', {
        reason: 'status_not_offered_by_workflow',
        missing_status_ids: missing,
      });
    }
  }

  private mergeWorkflowStatuses(
    raw: unknown,
    legalStatusIds: Set<string>,
  ): void {
    const payload = unwrapTeambitionToolResult(raw);
    if (!isRecord(payload) || payload.code !== 200 || !Array.isArray(payload.result)) {
      throw this.workflowUnverified('status_shape_unrecognized');
    }
    let taskflowId: string | null = null;
    for (const status of payload.result) {
      if (!isRecord(status)) {
        throw this.workflowUnverified('status_shape_unrecognized');
      }
      if (status.isDeleted === true) continue;
      if (typeof status.isDeleted !== 'boolean') {
        throw this.workflowUnverified('status_shape_unrecognized');
      }
      const statusId = status.id;
      const statusTaskflowId = status.taskflowId;
      if (
        typeof statusId !== 'string' ||
        !ID.test(statusId) ||
        typeof statusTaskflowId !== 'string' ||
        !ID.test(statusTaskflowId)
      ) {
        throw this.workflowUnverified('status_shape_unrecognized');
      }
      if (taskflowId === null) taskflowId = statusTaskflowId;
      else if (taskflowId !== statusTaskflowId) {
        throw this.workflowUnverified('status_shape_unrecognized');
      }
      legalStatusIds.add(statusId);
    }
  }

  private coversStatuses(
    legalStatusIds: ReadonlySet<string>,
    requiredStatusIds: ReadonlySet<string>,
  ): boolean {
    if (requiredStatusIds.size === 0) return true;
    for (const statusId of requiredStatusIds) {
      if (!legalStatusIds.has(statusId)) return false;
    }
    return true;
  }

  private workflowUnverified(reason: string): PanelTeambitionError {
    return new PanelTeambitionError('TB_STATUS_WORKFLOW_UNVERIFIED', 409, 'request_failed', {
      reason,
    });
  }

  private async withWorkflowTimeout<T>(
    promise: Promise<T>,
    timeoutMs: number,
    reason: string,
  ): Promise<T> {
    void promise.catch(() => undefined);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(this.workflowUnverified(reason));
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private requirePageManagedScope(
    context: TeambitionStatusMappingContext,
  ): { organizationId: string; projectId: string } {
    if (!context.canManage) {
      throw new PanelTeambitionError('TB_MANAGEMENT_FORBIDDEN', 403);
    }
    if (context.managementSource !== 'page') {
      throw new PanelTeambitionError('TB_STATUS_MAPPING_PAGE_MANAGED_REQUIRED', 409);
    }
    if (!context.scope?.projectId) {
      throw new PanelTeambitionError('TB_PROJECT_NOT_AUTHORIZED', 403);
    }
    return {
      organizationId: context.scope.organizationId,
      projectId: context.scope.projectId,
    };
  }

  private async verifyLive(
    caller: TeambitionCaller,
    initialContext: TeambitionStatusMappingContext,
    statusMap: Record<string, TeambitionIssueStage>,
  ): Promise<void> {
    const { organizationId, projectId } = this.requirePageManagedScope(initialContext);
    const access = await this.deps.access(caller);
    this.assertAccessMatches(access, caller, initialContext, organizationId, projectId);
    if (Object.keys(statusMap).length > 0) {
      await this.verifyWorkflowStatuses(access, projectId, statusMap);
    }
    if (!this.deps.projectManagementVerifier) {
      throw new PanelTeambitionError('TB_PROJECT_MANAGEMENT_UNVERIFIED', 403, 'request_failed', {
        reason: 'project_management_evidence_unavailable',
      });
    }
    const verified = await this.deps.projectManagementVerifier({
      caller,
      access,
      tbUserId: access.authorization.tbUserId,
      organizationId,
      projectId,
    });
    if (!verified) {
      throw new PanelTeambitionError('TB_PROJECT_MANAGEMENT_UNVERIFIED', 403, 'request_failed', {
        reason: 'project_management_permission_not_granted',
      });
    }
    const currentContext = await this.deps.context(caller);
    this.assertContextUnchanged(initialContext, currentContext, organizationId, projectId);
    this.assertAccessMatches(access, caller, initialContext, organizationId, projectId);
    access.assertGrantUnchanged();
    access.assertSourceUnchanged();
  }

  private assertAccessMatches(
    access: TeambitionAuthorizedAccess,
    caller: TeambitionCaller,
    context: TeambitionStatusMappingContext,
    organizationId: string,
    projectId: string,
  ): void {
    if (
      access.caller.instanceId !== caller.instanceId ||
      access.caller.userKey !== caller.userKey ||
      access.caller.teamId !== caller.teamId ||
      access.memhubUserId !== context.memhubUserId ||
      access.scope.instanceId !== caller.instanceId ||
      access.scope.teamId !== caller.teamId ||
      access.scope.memhubUserId !== context.memhubUserId ||
      access.scope.organizationId !== organizationId ||
      !access.scope.projectIds.includes(projectId)
    ) {
      throw new PanelTeambitionError('TB_PROJECT_NOT_AUTHORIZED', 403);
    }
  }

  private assertContextUnchanged(
    expected: TeambitionStatusMappingContext,
    current: TeambitionStatusMappingContext,
    organizationId: string,
    projectId: string,
  ): void {
    if (!current.canManage) {
      throw new PanelTeambitionError('TB_MANAGEMENT_FORBIDDEN', 403);
    }
    if (current.managementSource !== 'page') {
      throw new PanelTeambitionError('TB_STATUS_MAPPING_PAGE_MANAGED_REQUIRED', 409);
    }
    if (
      current.memhubUserId !== expected.memhubUserId ||
      !current.scope ||
      current.scope.organizationId !== organizationId ||
      current.scope.projectId !== projectId
    ) {
      throw new PanelTeambitionError('TB_PROJECT_NOT_AUTHORIZED', 403);
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeStatusMap(value: Record<string, string>): Record<string, TeambitionIssueStage> {
  const result: Record<string, TeambitionIssueStage> = {};
  for (const [statusId, stage] of Object.entries(value)) {
    if (!ID.test(statusId) || typeof stage !== 'string' || !STAGES.has(stage)) {
      throw new PanelTeambitionError('TB_STATUS_MAPPING_INVALID', 400, 'request_failed', {
        status_id: statusId,
      });
    }
    result[statusId] = stage as TeambitionIssueStage;
  }
  return result;
}
