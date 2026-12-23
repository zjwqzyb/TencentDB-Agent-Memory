import type {
  TeambitionAuthorizedAccess,
  TeambitionCaller,
  TeambitionIssueStage,
  TeambitionManagementSource,
} from './contracts.js';
import { PanelTeambitionError } from './contracts.js';
import { unwrapTeambitionToolResult } from './official-mcp.js';
import {
  availableStatusIds,
  type TeambitionStatusMapping,
} from './status-target.js';
import {
  statusDefaultImpact,
  statusMappingDiff,
} from './status-mapping-migration.js';
import type { FileTeambitionStatusMappingStore } from './status-mapping-store.js';

const STAGES = new Set(['backlog', 'todo', 'in_progress', 'in_review', 'done', 'cancelled']);
const ID = /^[^\s]{1,200}$/;

export type TeambitionProjectManagementVerifier = (input: {
  caller: TeambitionCaller;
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
      const access = await this.deps.access(caller);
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
        tbUserId: access.authorization.tbUserId,
        organizationId,
        projectId,
      });
      if (!verified) {
        throw new PanelTeambitionError('TB_PROJECT_MANAGEMENT_UNVERIFIED', 403, 'request_failed', {
          reason: 'project_management_permission_not_granted',
        });
      }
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
    const page = await access.query.listTasks(projectId, { pageSize: 100 }) as {
      items?: Array<{ id?: unknown }>;
    };
    const first = page.items?.[0];
    const taskId = typeof first?.id === 'string' ? first.id : null;
    if (!taskId) {
      throw new PanelTeambitionError('TB_STATUS_WORKFLOW_UNVERIFIED', 409, 'request_failed', {
        reason: 'no_task_available',
      });
    }
    const raw = await access.callReadTool('teambition.task.tfs-available', {
      taskId,
    });
    const payload = unwrapTeambitionToolResult(raw);
    const available = availableStatusIds(payload);
    if (!available) {
      throw new PanelTeambitionError('TB_STATUS_WORKFLOW_UNVERIFIED', 409, 'request_failed', {
        reason: 'status_shape_unrecognized',
      });
    }
    const missing = Object.keys(statusMap).filter((statusId) => !available.options.includes(statusId));
    if (missing.length > 0) {
      throw new PanelTeambitionError('TB_STATUS_WORKFLOW_UNVERIFIED', 409, 'request_failed', {
        reason: 'status_not_offered_by_workflow',
        missing_status_ids: missing,
      });
    }
  }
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
