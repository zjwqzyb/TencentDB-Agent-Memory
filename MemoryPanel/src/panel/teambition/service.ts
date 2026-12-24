import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { PanelTeambitionConfig, PanelTeambitionTeamScope } from '../config/panel-config.js';
import type { InstanceRegistry } from '../config/instance-registry.js';
import type { Logger } from '../infra/logger.js';
import type { MetaKernelPort } from '../kernel/ports/meta-kernel-port.js';
import type { MetaCallContext } from '../kernel/types.js';
import { decryptSecret, encryptSecret } from '../auth/identity-store.js';
import {
  normalizeTeambitionError,
  PanelTeambitionError,
  classifyTeambitionTokenScopes,
  statusForTeambitionCode,
  isTeambitionGrantScopes,
  parseTeambitionTokenScopes,
  TEAMBITION_TASK_WRITE_SCOPE,
  TEAMBITION_READ_SCOPES,
  TEAMBITION_READ_ONLY_TOOLS,
  TEAMBITION_ATTACHMENT_WRITE_TOOLS,
  type CreateUserTbQueryService,
  type TeambitionCaller,
  type TeambitionAuthorizedAccess,
  type TeambitionAuthorizationIdentity,
  type TeambitionBindInput,
  type TeambitionBoundTaskView,
  type TeambitionCandidateStatus,
  type TeambitionCandidateView,
  type TeambitionCandidateProject,
  type TeambitionCandidateFailure,
  type TeambitionChangeTargetPreview,
  type TeambitionActivationPreview,
  type TeambitionActivationResult,
  type TeambitionAssociationSessionHandoff,
  type TeambitionConfigurationAuditView,
  type TeambitionChangeProjectResult,
  type TeambitionManagementSource,
  type TeambitionContextInput,
  type TeambitionConnectionView,
  type TeambitionDiagnostic,
  type TeambitionDisconnectResult,
  type TeambitionManagementStatus,
  type TeambitionIssueStage,
  type TeambitionManagementMigrationPreview,
  type TeambitionManagementMigrationProjectCheck,
  type TeambitionManagementMigrationPendingWriteAudit,
  type TeambitionManagementMigrationResult,
  type TeambitionManagementMigrationStatusMappingView,
  type TeambitionManagementRollbackDefaultStatusChange,
  type TeambitionManagementRollbackNativeTaskCheck,
  type TeambitionManagementRollbackPreview,
  type TeambitionManagementRollbackResult,
  type TeambitionQueryGrant,
  type TeambitionQueryScope,
  type TeambitionQueryService,
  type TeambitionResolveInput,
  type TeambitionResolvedTaskView,
  type TeambitionTaskDetail,
  type TeambitionTaskSnapshot,
  type TeambitionTaskSourceSnapshot,
  type TeambitionStatusNamesView,
  type TeambitionTokenScopeStatus,
  type TeambitionWriteServiceFactory,
} from './contracts.js';
import { TEAMBITION_WRITE_TOOLS } from './official-mcp-write.js';
import {
  FileTeambitionBindingStore,
  type TeambitionAgentLink,
  type TeambitionBindingRecord,
  type TeambitionBindingStore,
} from './binding-store.js';
import {
  FileTeambitionGrantStore,
  teambitionGrantKey,
  type TeambitionGrantRecord,
  type TeambitionGrantSecret,
  type TeambitionGrantStore,
} from './grant-store.js';
import {
  loadTeambitionMigrationStore,
  TeambitionMigrationError,
  type TeambitionMigrationStore,
} from './migration-store.js';
import {
  OfficialTeambitionMcpTransport,
  readTeambitionUser,
  unwrapTeambitionToolResult,
} from './official-mcp.js';
import { loadCreateUserTbQueryService } from './query-loader.js';
import { PanelTeambitionCollaborationService } from './collaboration-service.js';
import {
  FileTeambitionTeamConfigurationStore,
  type TeambitionConfigurationAuditRecord,
  type TeambitionTeamConfigurationRecord,
} from './team-configuration-store.js';
import { TeambitionStoreLockError } from './store-file-lock.js';
import { FileTeambitionStatusDefaultsStore } from './status-defaults-store.js';
import {
  PanelTeambitionStatusDefaultsService,
  type TeambitionStatusDefaultsContext,
} from './status-defaults-service.js';
import { FileTeambitionStatusMappingStore } from './status-mapping-store.js';
import {
  PanelTeambitionStatusMappingService,
  type TeambitionProjectManagementVerifier,
  type TeambitionStatusMappingContext,
} from './status-mapping-service.js';
import { createTeambitionProjectManagementVerifier } from './project-management-verifier.js';

interface ManagementMigrationProjectCheckState {
  check: TeambitionManagementMigrationProjectCheck;
  stateDigest: string;
  claimDigest: string;
  pendingDigest: string;
}

const BROWSER_COOKIE_NAME = 'tdai_tb_oauth';
const WORKBENCH_PATH = '/#/';
const MAX_PENDING = 1000;
const MAX_TOKEN_LENGTH = 16_384;
const MAX_OAUTH_RESPONSE_BYTES = 64 * 1024;
const REFRESH_AHEAD_MS = 30_000;
const LEGACY_TASK_ID_PATTERN = /^task-(?!tb-)[A-Za-z0-9_-]{1,100}$/;
const STATUS_NAME_TASK_LIMIT = 5;
const STATUS_NAME_QUERY_TIMEOUT_MS = 25_000;

interface ResolvedTeambitionConfig {
  clientId: string;
  issuer: string;
  authorizationUrl: string;
  tokenUrl: string;
  revocationUrl: string;
  mcpUrl: string;
  callbackUrl: string;
  teamScopes: Map<string, PanelTeambitionTeamScope>;
  timeoutMs: number;
}

interface PendingAuthorization {
  browserHash: string;
  instanceId: string;
  teamId: string;
  memhubUserId: string;
  userKey: string;
  organizationId: string;
  projectIds: string[];
  callbackUrl: string;
  codeVerifier: string;
  expiresAt: number;
  epoch: number;
  associationGeneration: number | null;
}

interface PendingCandidateAuthorization {
  browserHash: string;
  candidateId: string;
  version: number;
  instanceId: string;
  teamId: string;
  memhubUserId: string;
  userKey: string;
  projectId: string;
  requestedOrganizationId: string | null;
  callbackUrl: string;
  codeVerifier: string;
  expiresAt: number;
}

interface CandidateRecord {
  candidateId: string;
  version: number;
  instanceId: string;
  teamId: string;
  memhubUserId: string;
  projectId: string;
  requestedOrganizationId: string | null;
  status: TeambitionCandidateStatus;
  project: TeambitionCandidateProject | null;
  createdAt: string;
  expiresAt: number;
  validatedAt: string | null;
  failure: TeambitionCandidateFailure | null;
  tokenSet?: TokenSet;
  tbUserId?: string;
}

interface TeambitionCallbackInput {
  state?: string;
  code?: string;
  iss?: string;
  error?: string;
  browserToken?: string;
}

interface TokenSet {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: number;
  scopes: string[];
  scopeStatus: TeambitionTokenScopeStatus;
}

interface LoadedGrant {
  record: TeambitionGrantRecord;
  secret: TeambitionGrantSecret;
  grant: TeambitionQueryGrant;
}

interface StatusNameTaskRow {
  id: string;
  tfsId: unknown;
}

type PanelTeambitionScope = TeambitionQueryScope & {
  instanceId: string;
  /** Set for an integrated team; every task operation stays inside this project. */
  defaultProjectId?: string;
  statusMap?: Record<string, string>;
};

export interface PanelTeambitionDependencies {
  config: PanelTeambitionConfig;
  instanceRegistry: InstanceRegistry;
  metaKernel: MetaKernelPort;
  logger: Logger;
  fetch?: typeof fetch;
  queryFactory?: CreateUserTbQueryService;
  queryFactoryLoader?: () => Promise<CreateUserTbQueryService>;
  now?: () => number;
  grantStore?: TeambitionGrantStore;
  bindingStore?: TeambitionBindingStore;
  /** Root of the controlled task attachment store. */
  attachmentRoot?: string;
  /** Replaces the official write adapter, e.g. with a simulated one in tests. */
  writeFactory?: TeambitionWriteServiceFactory;
  /**
   * Server-side proof that the authenticated TB user may manage the target
   * project. Production may leave this unset until a reliable official
   * capability exists; the mapping publisher then refuses by default.
   */
  projectManagementVerifier?: TeambitionProjectManagementVerifier;
}

export class PanelTeambitionService {
  private readonly config: PanelTeambitionConfig;
  private readonly instanceRegistry: InstanceRegistry;
  private readonly metaKernel: MetaKernelPort;
  private readonly logger: Logger;
  private readonly fetchImpl: typeof fetch;
  private readonly queryFactory?: CreateUserTbQueryService;
  private readonly queryFactoryLoader?: () => Promise<CreateUserTbQueryService>;
  private readonly now: () => number;
  private readonly grantStoreOverride?: TeambitionGrantStore;
  private readonly bindingStoreOverride?: TeambitionBindingStore;
  private readonly attachmentRoot: string;
  private readonly writeFactory?: TeambitionWriteServiceFactory;
  private readonly projectManagementVerifier?: TeambitionProjectManagementVerifier;
  private collaborationInstance?: PanelTeambitionCollaborationService;
  private statusDefaultsInstance?: PanelTeambitionStatusDefaultsService;
  private statusMappingInstance?: PanelTeambitionStatusMappingService;
  private grantStoreInstance: TeambitionGrantStore | undefined;
  private bindingStoreInstance: TeambitionBindingStore | undefined;
  private statusDefaultsStoreInstance: FileTeambitionStatusDefaultsStore | undefined;
  private statusMappingStoreInstance: FileTeambitionStatusMappingStore | undefined;
  private configurationStoreInstance: FileTeambitionTeamConfigurationStore | undefined;
  private readonly resolvedConfig: ResolvedTeambitionConfig | null;
  private readonly pending = new Map<string, PendingAuthorization>();
  private readonly candidatePending = new Map<string, PendingCandidateAuthorization>();
  private readonly candidateStateIndex = new Map<string, {
    candidateId: string;
    expiresAt: number;
  }>();
  private readonly candidates = new Map<string, CandidateRecord>();
  private readonly candidateOwners = new Map<string, string>();
  private readonly candidateVersions = new Map<string, number>();
  private readonly authorizationEpochs = new Map<string, number>();
  private loadedQueryFactory: CreateUserTbQueryService | undefined;

  constructor(dependencies: PanelTeambitionDependencies) {
    this.config = dependencies.config;
    this.instanceRegistry = dependencies.instanceRegistry;
    this.metaKernel = dependencies.metaKernel;
    this.logger = dependencies.logger;
    this.fetchImpl = dependencies.fetch ?? fetch;
    this.queryFactory = dependencies.queryFactory;
    this.queryFactoryLoader = dependencies.queryFactoryLoader;
    this.now = dependencies.now ?? Date.now;
    this.grantStoreOverride = dependencies.grantStore;
    this.bindingStoreOverride = dependencies.bindingStore;
    this.attachmentRoot = dependencies.attachmentRoot ?? './data/task-attachments';
    this.writeFactory = dependencies.writeFactory;
    this.projectManagementVerifier = dependencies.projectManagementVerifier
      ?? createTeambitionProjectManagementVerifier();
    try {
      this.resolvedConfig = this.config.enabled ? resolveConfig(this.config) : null;
    } catch {
      // Configuration can contain internal endpoints. Do not log raw values or startup payloads.
      this.logger.warn('Teambition personal authorization is closed because configuration is invalid');
      this.resolvedConfig = null;
    }
    // Enabled: grant and binding stores are loaded now so damaged files fail
    // closed. Migration mapping is loaded per resolve against the effective
    // team configuration, because page-managed scopes change without restart.
    if (this.config.enabled) {
      void this.grantStore;
      void this.bindingStore;
    }
  }

  private get grantStore(): TeambitionGrantStore {
    this.grantStoreInstance ??= this.grantStoreOverride
      ?? new FileTeambitionGrantStore(this.config.grantStorePath);
    return this.grantStoreInstance;
  }

  private get bindingStore(): TeambitionBindingStore {
    this.bindingStoreInstance ??= this.bindingStoreOverride
      ?? new FileTeambitionBindingStore(this.config.bindingStorePath);
    return this.bindingStoreInstance;
  }

  private get configurationStore(): FileTeambitionTeamConfigurationStore {
    this.configurationStoreInstance ??= new FileTeambitionTeamConfigurationStore(
      this.config.configurationStorePath ??
        `${this.config.bindingStorePath.replace(/\.json$/, '')}.team-configuration.json`,
    );
    return this.configurationStoreInstance;
  }

  /**
   * The migration mapping is optional. When a path is configured the file is
   * read once and validated against the team scopes; an invalid file closes
   * historical resolution instead of serving a partial or contradictory map.
   */
  private loadMigrationStore(instanceId: string): TeambitionMigrationStore | null {
    if (!this.config.migrationPath || !this.resolvedConfig) return null;
    return loadTeambitionMigrationStore(
      this.config.migrationPath,
      this.effectiveTeamScopes(instanceId),
    );
  }

  /** Collaboration facade for the unified issue endpoint and trace. */
  get collaboration(): PanelTeambitionCollaborationService {
    this.collaborationInstance ??= new PanelTeambitionCollaborationService({
      config: this.config,
      access: (caller) => this.authorizedAccess(caller),
      authenticateMember: (caller) => this.authenticateMember(caller),
      assertAgentOwned: async (caller, agentId) => {
        const userId = await this.authenticateTeamMember(caller);
        await this.assertOwnedAgent(caller, userId, agentId);
      },
      bindingStore: this.bindingStore,
      statusDefaults: this.statusDefaultsStore,
      logger: this.logger,
      attachmentRoot: this.attachmentRoot,
      fetch: this.fetchImpl,
      writeFactory: this.writeFactory,
      now: this.now,
    });
    return this.collaborationInstance;
  }

  private get statusDefaultsStore(): FileTeambitionStatusDefaultsStore {
    const path =
      this.config.statusDefaultsStorePath ??
      `${this.config.bindingStorePath.replace(/\.json$/, '')}.status-defaults.json`;
    return (this.statusDefaultsStoreInstance ??= new FileTeambitionStatusDefaultsStore(path));
  }

  /** Team default writeback statuses for the management routes. */
  get statusDefaults(): PanelTeambitionStatusDefaultsService {
    this.statusDefaultsInstance ??= new PanelTeambitionStatusDefaultsService({
      store: this.statusDefaultsStore,
      context: (caller) => this.statusDefaultsContext(caller),
      now: this.now,
    });
    return this.statusDefaultsInstance;
  }

  private get statusMappingStore(): FileTeambitionStatusMappingStore {
    const path =
      this.config.statusMappingStorePath ??
      `${this.config.bindingStorePath.replace(/\.json$/, '')}.status-mapping.json`;
    return (this.statusMappingStoreInstance ??= new FileTeambitionStatusMappingStore(path));
  }

  get statusMappings(): PanelTeambitionStatusMappingService {
    this.statusMappingInstance ??= new PanelTeambitionStatusMappingService({
      store: this.statusMappingStore,
      context: (caller) => this.statusMappingContext(caller),
      access: (caller) => this.authorizedAccess(caller),
      projectManagementVerifier: this.projectManagementVerifier,
      now: this.now,
    });
    return this.statusMappingInstance;
  }

  async statusMappingContext(caller: TeambitionCaller): Promise<TeambitionStatusMappingContext> {
    if (!this.resolvedConfig || !this.config.enabled) {
      throw new PanelTeambitionError('TB_OAUTH_DISABLED', 503);
    }
    const memhubUserId = await this.authenticateTeamMember(caller);
    const management = await this.readTeamManagement(caller, memhubUserId);
    const scope = this.teamScope(caller.teamId, memhubUserId, caller.instanceId);
    const record = this.configurationStore.get(caller.instanceId, caller.teamId);
    const managementSource = this.managementSourceFor(record, caller.teamId);
    return {
      memhubUserId,
      canManage: management.canManage,
      managementSource,
      teamDefaults: this.statusDefaultsStore.get(caller.instanceId, caller.teamId)?.defaults ?? {},
      scope:
        scope
          ? {
              organizationId: scope.organizationId,
              projectId: scope.defaultProjectId ?? (scope.projectIds.length === 1 ? scope.projectIds[0]! : null),
              statusMap: scope.statusMap ?? {},
            }
          : null,
    };
  }

  /**
   * Re-reads the live team and membership so a stale role cannot change a
   * default, and exposes the team's effective project and status mapping.
   */
  async statusDefaultsContext(caller: TeambitionCaller): Promise<TeambitionStatusDefaultsContext> {
    if (!this.resolvedConfig || !this.config.enabled) {
      throw new PanelTeambitionError('TB_OAUTH_DISABLED', 503);
    }
    const memhubUserId = await this.authenticateTeamMember(caller);
    const management = await this.readTeamManagement(caller, memhubUserId);
    const scope = this.teamScope(caller.teamId, memhubUserId, caller.instanceId);
    return {
      memhubUserId,
      canManage: management.canManage,
      scope:
        scope
          ? {
              projectId: scope.defaultProjectId ?? (scope.projectIds.length === 1 ? scope.projectIds[0]! : null),
              statusMap: scope.statusMap ?? {},
            }
          : null,
    };
  }

  async status(caller: TeambitionCaller): Promise<TeambitionConnectionView> {
    const disabledScope = this.teamScope(caller.teamId, '', caller.instanceId);
    const record = this.configurationStore.get(caller.instanceId, caller.teamId);
    if (!disabledScope && !record) {
      return { configured: false, connected: false };
    }
    const memhubUserId = await this.authenticateTeamMember(caller);
    const generationFields = record
      ? {
          configuration_revision: record.revision,
          association_generation: associationGeneration(record),
        }
      : {};
    if (!disabledScope) return { configured: false, connected: false, ...generationFields };
    const scope = this.teamScope(caller.teamId, memhubUserId, caller.instanceId);
    if (!scope) return { configured: false, connected: false, ...generationFields };
    const view = {
      configured: true,
      ...generationFields,
      ...(scope.defaultProjectId ? { default_project_id: scope.defaultProjectId } : {}),
    };
    const loaded = this.readStoredGrant(scope);
    if (!loaded) return { ...view, connected: false };
    const connected = loaded.secret.expiresAt > this.now() || !!loaded.secret.refreshToken;
    return {
      ...view,
      connected,
      ...(!connected || !this.config.writeEnabled || this.grantCanWrite(loaded.secret)
        ? {}
        : { write_reauthorization_required: true as const }),
    };
  }

  /**
   * Best-effort display names for the current project's workflow statuses.
   * Names are read through the caller's own grant and are never used by any
   * write or mapping validation path.
   */
  async statusNames(caller: TeambitionCaller): Promise<TeambitionStatusNamesView> {
    const status = await this.status(caller);
    const projectId = status.default_project_id ?? null;
    if (!status.configured || !projectId || !status.connected) {
      return { project_id: projectId, status_names: {} };
    }
    try {
      const access = await this.authorizedAccess(caller);
      const queryStartedAt = performance.now();
      const page = await withStatusNamesTimeout(
        access.query.listTasks(projectId, { pageSize: 100 }),
        STATUS_NAME_QUERY_TIMEOUT_MS,
      );
      if (Array.isArray(page) || !isStatusNamesRecord(page) || !Array.isArray(page.items)) {
        return { project_id: projectId, status_names: {} };
      }
      const taskRows = page.items
        .filter(isStatusNamesRecord)
        .filter((row) => row.projectId === projectId)
        .map((row) => ({
          id: row.id,
          tfsId: row.tfsId,
        }))
        .filter((row): row is StatusNameTaskRow =>
          typeof row.id === 'string' && !!row.id);
      const configuredStatusIds = Object.keys(access.scope.statusMap ?? {});
      const sampledTaskIds = selectStatusNameTasks(
        taskRows,
        configuredStatusIds,
        STATUS_NAME_TASK_LIMIT,
      );
      const remainingTimeoutMs = STATUS_NAME_QUERY_TIMEOUT_MS - (performance.now() - queryStartedAt);
      if (remainingTimeoutMs <= 0) return { project_id: projectId, status_names: {} };
      const statusNames = await collectStatusNames(
        sampledTaskIds.map((taskId) => access.callReadTool('teambition.task.tfs-query', { taskId })),
        configuredStatusIds,
        remainingTimeoutMs,
      );
      return { project_id: projectId, status_names: statusNames };
    } catch {
      return { project_id: projectId, status_names: {} };
    }
  }

  /**
   * Bound tasks the completion watcher may observe for this caller. A record
   * is included only when it is in the caller's instance, team, organization
   * and project scope, and was bound by the same Memhub user and TB account.
   */
  async statusWatcherTargets(
    caller: TeambitionCaller,
    input: { projectIds?: readonly string[]; taskIds?: readonly string[] },
  ): Promise<TeambitionBindingRecord[]> {
    const access = await this.authorizedAccess(caller);
    const projects = new Set(input.projectIds ?? []);
    const tasks = new Set(input.taskIds ?? []);
    return this.bindingStore.list().filter((record) => {
      if (
        record.instanceId !== caller.instanceId ||
        record.teamId !== caller.teamId ||
        record.organizationId !== access.scope.organizationId ||
        !access.scope.projectIds.includes(record.projectId)
      ) {
        return false;
      }
      if (projects.size > 0 && !projects.has(record.projectId)) return false;
      if (tasks.size > 0 && !tasks.has(record.taskId) && !tasks.has(record.externalId)) {
        return false;
      }
      return record.links.some(
        (link) =>
          link.userId === access.memhubUserId &&
          link.tbUserId === access.authorization.tbUserId,
      );
    });
  }

  /** Server-side task routing view. This is not returned by the status route. */
  async currentTaskSource(caller: TeambitionCaller): Promise<TeambitionTaskSourceSnapshot> {
    const disabledScope = this.teamScope(caller.teamId, '', caller.instanceId);
    const record = this.configurationStore.get(caller.instanceId, caller.teamId);
    const generationFields = record
      ? {
          associationGeneration: associationGeneration(record),
          configurationRevision: record.revision,
        }
      : {};
    if (!disabledScope) {
      return {
        taskSource: 'native',
        projectId: null,
        allowedProjectIds: [],
        ...generationFields,
      };
    }

    const memhubUserId = await this.authenticateTeamMember(caller);
    const scope = this.teamScope(caller.teamId, memhubUserId, caller.instanceId);
    if (!scope) {
      return {
        taskSource: 'native',
        projectId: null,
        allowedProjectIds: [],
        ...generationFields,
      };
    }

    return {
      taskSource: 'teambition',
      projectId: scope.defaultProjectId ?? null,
      allowedProjectIds: [...scope.projectIds],
      ...generationFields,
    };
  }

  /** Team-management view. Candidate verification never changes this connection state. */
  async managementStatus(caller: TeambitionCaller): Promise<TeambitionManagementStatus> {
    if (!this.resolvedConfig || !this.config.enabled) {
      return {
        configured: false,
        connected: false,
        oauth_available: false,
        can_manage: false,
        management_source: 'none',
        default_project_id: null,
        candidate: null,
      };
    }
    const memhubUserId = await this.authenticateTeamMember(caller);
    const management = await this.readTeamManagement(caller, memhubUserId);
    const scope = this.teamScope(caller.teamId, memhubUserId, caller.instanceId);
    const record = this.configurationStore.get(caller.instanceId, caller.teamId);
    const managementSource = this.managementSourceFor(record, caller.teamId);
    const configured = !!scope;
    const candidate = management.canManage
      ? this.currentCandidateRecord(caller, memhubUserId)
      : null;
    return {
      configured,
      connected: scope ? this.memberConnected(scope) : false,
      oauth_available: true,
      can_manage: management.canManage,
      management_source: managementSource,
      default_project_id: scope?.defaultProjectId ?? null,
      ...(managementSource === 'deployment' && scope
        ? { project_ids: [...scope.projectIds] }
        : {}),
      ...(record ? { configuration_revision: record.revision } : {}),
      ...(record?.associationGeneration !== undefined
        ? { association_generation: record.associationGeneration }
        : {}),
      ...(record?.state === 'active'
        ? {
            project: {
              id: record.projectId,
              organization_id: record.organizationId,
              name: record.projectName,
              unique_id_prefix: record.uniqueIdPrefix,
            },
          }
        : {}),
      candidate: candidate ? this.candidateView(candidate) : null,
    };
  }

  /** Read-only migration preview for a deployment-managed team. */
  async managementMigrationPreview(
    caller: TeambitionCaller,
    input: { targetProjectId?: string },
  ): Promise<TeambitionManagementMigrationPreview> {
    if (!this.resolvedConfig || !this.config.enabled) {
      throw new PanelTeambitionError('TB_OAUTH_DISABLED', 503);
    }
    const memhubUserId = await this.requireTeamManager(caller);
    const deployment = this.requireDeploymentScopeForMigration(caller);
    const targetProjectId = input.targetProjectId ??
      (deployment.projectIds.length === 1 ? deployment.projectIds[0] : undefined);
    if (!targetProjectId) {
      throw new PanelTeambitionError('TB_MIGRATION_TARGET_REQUIRED', 409, 'request_failed', {
        allowed_project_ids: [...deployment.projectIds],
      });
    }
    if (!deployment.projectIds.includes(targetProjectId)) {
      throw new PanelTeambitionError('TB_MIGRATION_TARGET_INVALID', 403, 'request_failed', {
        allowed_project_ids: [...deployment.projectIds],
      });
    }
    const target = await this.verifyChangeTarget(caller, memhubUserId, { targetProjectId });
    const removedProjectIds = deployment.projectIds.filter((projectId) => projectId !== targetProjectId);
    const projectChecks = (await this.managementMigrationProjectCheckStates(
      caller,
      removedProjectIds,
    )).map(({ check }) => check);
    const statusMapping = await this.managementMigrationStatusMapping(
      caller,
      deployment,
      targetProjectId,
    );
    return {
      management_source: 'deployment',
      organization_id: deployment.organizationId,
      project_ids: [...deployment.projectIds],
      default_project_id: deployment.defaultProjectId ?? null,
      project: target.project,
      target_project_id: targetProjectId,
      removed_project_ids: removedProjectIds,
      project_checks: projectChecks,
      status_mapping: statusMapping,
    };
  }

  /** Atomically moves one deployment-managed team to page management. */
  async managementMigrationCommit(
    caller: TeambitionCaller,
    input: {
      requestId: string;
      targetProjectId: string;
      expectedOrganizationId: string;
      expectedProjectIds: string[];
      confirmedRemovedProjectIds: string[];
      expectedStatusMappingRevision: number;
      pendingWriteConfirmationIds: string[];
      pendingWriteReason?: string;
    },
  ): Promise<TeambitionManagementMigrationResult> {
    const memhubUserId = await this.authenticateTeamMember(caller);
    const pendingWriteAudit: TeambitionManagementMigrationPendingWriteAudit[] = [];
    try {
      return await this.managementMigrationCommitInternal(
        caller,
        input,
        memhubUserId,
        pendingWriteAudit,
      );
    } catch (err) {
      if (err instanceof PanelTeambitionError) {
        this.appendManagementMigrationFailure(
          caller,
          input,
          memhubUserId,
          err.code,
          pendingWriteAudit,
        );
      }
      throw err;
    }
  }

  private async managementMigrationCommitInternal(
    caller: TeambitionCaller,
    input: {
      requestId: string;
      targetProjectId: string;
      expectedOrganizationId: string;
      expectedProjectIds: string[];
      confirmedRemovedProjectIds: string[];
      expectedStatusMappingRevision: number;
      pendingWriteConfirmationIds: string[];
      pendingWriteReason?: string;
    },
    memhubUserId: string,
    pendingWriteAudit: TeambitionManagementMigrationPendingWriteAudit[],
  ): Promise<TeambitionManagementMigrationResult> {
    await this.requireTeamManager(caller, memhubUserId);
    const replay = await this.managementMigrationReplay(caller, input);
    if (replay) return replay;
    const deployment = this.requireDeploymentScopeForMigration(caller);
    if (
      input.expectedOrganizationId !== deployment.organizationId ||
      !sameStrings(input.expectedProjectIds, deployment.projectIds)
    ) {
      throw new PanelTeambitionError('TB_DEPLOYMENT_SCOPE_CHANGED', 409, 'request_failed', {
        organization_id: deployment.organizationId,
        project_ids: [...deployment.projectIds],
      });
    }
    if (!deployment.projectIds.includes(input.targetProjectId)) {
      throw new PanelTeambitionError('TB_MIGRATION_TARGET_INVALID', 403, 'request_failed', {
        allowed_project_ids: [...deployment.projectIds],
      });
    }
    const removedProjectIds = deployment.projectIds.filter(
      (projectId) => projectId !== input.targetProjectId,
    );
    if (!sameStrings(input.confirmedRemovedProjectIds, removedProjectIds)) {
      throw new PanelTeambitionError('TB_MIGRATION_REMOVED_PROJECTS_UNCONFIRMED', 409, 'request_failed', {
        removed_project_ids: removedProjectIds,
      });
    }

    const initialTarget = await this.verifyChangeTarget(caller, memhubUserId, {
      targetProjectId: input.targetProjectId,
    });
    const initialMapping = await this.statusMappings.validateMigrationCommit({
      instanceId: caller.instanceId,
      teamId: caller.teamId,
      organizationId: deployment.organizationId,
      projectId: input.targetProjectId,
      expectedRevision: input.expectedStatusMappingRevision,
    });
    const projectCheckStates = await this.managementMigrationProjectCheckStates(
      caller,
      removedProjectIds,
    );
    const projectChecks = projectCheckStates.map(({ check }) => check);
    this.setMigrationPendingWriteAudit(pendingWriteAudit, projectCheckStates, input);
    this.assertMigrationProjectChecks(projectChecks);
    this.assertMigrationPendingWriteConfirmations(projectChecks, input);

    let effectiveMapping = initialMapping;
    if (initialMapping.state !== 'published') {
      effectiveMapping = await this.statusMappings.stageMigrationDraft({
        instanceId: caller.instanceId,
        teamId: caller.teamId,
        organizationId: deployment.organizationId,
        projectId: input.targetProjectId,
        deploymentStatusMap: deployment.statusMap ?? {},
        requestId: input.requestId,
        teamDefaults: this.teamStatusDefaults(caller),
      });
    }

    const now = new Date(this.now()).toISOString();
    const record = await this.statusMappings.withMappingCommitLock(() =>
      this.collaboration.withTeamSourceLock(caller, () =>
        this.configurationStore.migrateFromDeployment({
          instanceId: caller.instanceId,
          teamId: caller.teamId,
          expectedOrganizationId: input.expectedOrganizationId,
          expectedProjectIds: input.expectedProjectIds,
          organizationId: deployment.organizationId,
          project: initialTarget.project,
          userId: memhubUserId,
          requestId: input.requestId,
          now,
          pendingWriteConfirmations: pendingWriteAudit,
          pendingWriteReason: input.pendingWriteReason,
          beforeCommit: async () => {
            await this.requireTeamManager(caller, memhubUserId);
            const currentDeployment = this.requireDeploymentScopeForMigration(caller);
            if (
              currentDeployment.organizationId !== input.expectedOrganizationId ||
              !sameStrings(currentDeployment.projectIds, input.expectedProjectIds)
            ) {
              throw new PanelTeambitionError('TB_DEPLOYMENT_SCOPE_CHANGED', 409, 'request_failed');
            }
            const target = await this.verifyChangeTarget(caller, memhubUserId, {
              targetProjectId: input.targetProjectId,
            });
            if (
              target.project.id !== initialTarget.project.id ||
              target.project.organization_id !== initialTarget.project.organization_id ||
              target.project.name !== initialTarget.project.name ||
              target.project.unique_id_prefix !== initialTarget.project.unique_id_prefix
            ) {
              throw new PanelTeambitionError('TB_MIGRATION_TARGET_CHANGED', 409);
            }
            const mapping = await this.statusMappings.validateMigrationCommit({
              instanceId: caller.instanceId,
              teamId: caller.teamId,
              organizationId: currentDeployment.organizationId,
              projectId: input.targetProjectId,
              expectedRevision: input.expectedStatusMappingRevision,
              alreadyLocked: true,
            });
            if (mapping.revision !== initialMapping.revision) {
              throw new PanelTeambitionError('TB_STATUS_MAPPING_CHANGED', 409, 'request_failed');
            }
            const checkStates = await this.managementMigrationProjectCheckStates(
              caller,
              currentDeployment.projectIds.filter((projectId) => projectId !== input.targetProjectId),
            );
            const checks = checkStates.map(({ check }) => check);
            this.setMigrationPendingWriteAudit(pendingWriteAudit, checkStates, input);
            this.assertMigrationProjectChecks(checks);
            this.assertMigrationPendingWriteConfirmations(checks, input);
          },
        }),
      ),
    );

    return {
      management_source: 'page',
      configuration_revision: record.revision,
      previous_revision: record.revision - 1,
      organization_id: record.organizationId,
      project_id: record.projectId,
      project_name: record.projectName,
      default_project_id: record.projectId,
      allowed_project_ids: [record.projectId],
      removed_project_ids: removedProjectIds,
      migration_marker: {
        source: 'deployment',
        from_project_ids: input.expectedProjectIds,
        request_id: input.requestId,
      },
      status_mapping: {
        state: effectiveMapping.state,
        revision: effectiveMapping.revision,
        status_map: effectiveMapping.status_map,
      },
      audit: this.auditView(this.configurationStore.auditsFor(
        caller.instanceId,
        caller.teamId,
        input.requestId,
      )[0]!),
    };
  }

  private async managementMigrationReplay(
    caller: TeambitionCaller,
    input: {
      requestId: string;
      targetProjectId: string;
      expectedOrganizationId: string;
      expectedProjectIds: string[];
    },
  ): Promise<TeambitionManagementMigrationResult | null> {
    const record = this.configurationStore.get(caller.instanceId, caller.teamId);
    const marker = record?.managementMigration;
    if (!record || !marker || marker.requestId !== input.requestId) return null;
    if (
      record.organizationId !== input.expectedOrganizationId ||
      record.projectId !== input.targetProjectId ||
      !sameStrings(marker.fromProjectIds, input.expectedProjectIds)
    ) {
      throw new PanelTeambitionError('TB_REQUEST_CONFLICT', 409, 'request_failed');
    }
    const audit = this.configurationStore.auditsFor(
      caller.instanceId,
      caller.teamId,
      input.requestId,
    ).find((item) => item.action === 'migrate_management' && item.result === 'applied');
    if (!audit) {
      throw new PanelTeambitionError('TB_CONFIGURATION_STORE_INVALID', 503);
    }
    const mapping = await this.statusMappings.viewForMigration({
      instanceId: caller.instanceId,
      teamId: caller.teamId,
      organizationId: record.organizationId,
      projectId: record.projectId,
    });
    return {
      management_source: 'page',
      configuration_revision: record.revision,
      previous_revision: audit.beforeRevision,
      organization_id: record.organizationId,
      project_id: record.projectId,
      project_name: record.projectName,
      default_project_id: record.projectId,
      allowed_project_ids: [record.projectId],
      removed_project_ids: marker.fromProjectIds.filter((projectId) => projectId !== record.projectId),
      migration_marker: {
        source: marker.source,
        from_project_ids: marker.fromProjectIds,
        request_id: marker.requestId,
      },
      status_mapping: {
        state: mapping.state,
        revision: mapping.revision,
        status_map: mapping.status_map,
      },
      audit: this.auditView(audit),
    };
  }

  /** Read-only rollback preview for a page-managed migrated team. */
  async managementRollbackPreview(
    caller: TeambitionCaller,
  ): Promise<TeambitionManagementRollbackPreview> {
    if (!this.resolvedConfig || !this.config.enabled) {
      throw new PanelTeambitionError('TB_OAUTH_DISABLED', 503);
    }
    const memhubUserId = await this.requireTeamManager(caller);
    if (this.configurationStore.isDegraded()) {
      throw new PanelTeambitionError('TB_CONFIGURATION_STORE_INVALID', 503);
    }
    const record = this.configurationStore.get(caller.instanceId, caller.teamId);
    const marker = record?.managementMigration;
    if (
      !record ||
      record.managementSource !== 'page' ||
      record.state === 'deployment_rollback' ||
      !marker
    ) {
      throw new PanelTeambitionError('TB_MIGRATION_MARKER_REQUIRED', 409, 'request_failed');
    }
    const deployment = this.resolvedConfig.teamScopes.get(caller.teamId);
    if (!deployment) {
      throw new PanelTeambitionError('TB_DEPLOYMENT_SCOPE_UNAVAILABLE', 409, 'request_failed');
    }

    const pageProjectId = record.projectId;
    const leavingProjectIds = [pageProjectId];
    const checkedProjectIds = [...new Set([...deployment.projectIds, pageProjectId])];
    const projectCheckStates = await this.collaboration.rollbackImpactCheckStates(
      caller,
      checkedProjectIds,
    );
    const projectChecks = projectCheckStates.map(({ check }) => check);
    const nativeImpact = await this.nativeActivationImpact(caller);
    const defaultStatusChanges = this.rollbackDefaultStatusChanges(
      caller,
      record,
      deployment,
    );
    const defaultProjectId = deployment.defaultProjectId ?? null;
    const statusMapping = defaultProjectId
      ? this.statusMappingStore.get(caller.instanceId, deployment.organizationId, defaultProjectId)
      : null;
    return {
      management_source: 'page',
      page_state: record.state,
      configuration_revision: record.revision,
      association_generation: associationGeneration(record),
      page_project_id: pageProjectId,
      page_project_in_deployment_scope: deployment.projectIds.includes(pageProjectId),
      leaving_project_ids: leavingProjectIds,
      migration_marker: {
        source: marker.source,
        from_project_ids: [...marker.fromProjectIds],
        request_id: marker.requestId,
      },
      deployment: {
        organization_id: deployment.organizationId,
        project_ids: [...deployment.projectIds],
        default_project_id: defaultProjectId,
        status_mapping_revision: statusMapping?.revision ?? 0,
        status_map: { ...(deployment.statusMap ?? {}) },
      },
      project_checks: projectChecks,
      native_task_checks: {
        claimed: nativeImpact.native_tasks.claimed.map((task) => ({
          task_id: task.task_id,
          title: task.title,
          stage: task.stage,
          assignee_agent_id: task.assignee_agent_id!,
        })),
        unclaimed_bound_count: nativeImpact.native_tasks.unclaimed_bound.length,
        session_count: nativeImpact.sessions.total,
      },
      default_status_changes: defaultStatusChanges,
      history: {
        configuration_audit_count: this.configurationStore.auditsFor(
          caller.instanceId,
          caller.teamId,
        ).length,
        old_sessions_preserved: true,
      },
      rollback_available: nativeImpact.native_tasks.claimed.length === 0 &&
        projectChecks.every((check) =>
          check.active_claims.length === 0 && check.pending_writes.length === 0),
      blocking: {
        active_claims: nativeImpact.native_tasks.claimed.length > 0 ||
          projectChecks.some((check) => check.active_claims.length > 0),
        unconfirmed_pending_writes: projectChecks.some(
          (check) => check.pending_writes.length > 0,
        ),
        configuration_changed: false,
        deployment_scope_changed: false,
        status_mapping_changed: defaultStatusChanges.length > 0,
      },
    };
  }

  /** Explicitly returns a migrated team to deployment management. */
  async managementRollbackCommit(
    caller: TeambitionCaller,
    input: {
      requestId: string;
      expectedRevision: number;
      expectedMigrationRequestId: string;
      expectedOrganizationId: string;
      expectedProjectIds: string[];
      expectedDefaultProjectId: string | null;
      expectedStatusMap: Record<string, string>;
      confirmedProjectIds: string[];
      pendingWriteConfirmationIds: string[];
      pendingWriteReason?: string;
    },
  ): Promise<TeambitionManagementRollbackResult> {
    const memhubUserId = await this.authenticateTeamMember(caller);
    const pendingWriteAudit: TeambitionManagementMigrationPendingWriteAudit[] = [];
    try {
      await this.requireTeamManager(caller, memhubUserId);
      const replay = await this.managementRollbackReplay(caller, input);
      if (replay) return replay;
      const deployment = this.requireDeploymentScopeForRollback(caller);
      if (
        input.expectedOrganizationId !== deployment.organizationId ||
        !sameStrings(input.expectedProjectIds, deployment.projectIds) ||
        input.expectedDefaultProjectId !== (deployment.defaultProjectId ?? null)
      ) {
        throw new PanelTeambitionError('TB_DEPLOYMENT_SCOPE_CHANGED', 409, 'request_failed', {
          organization_id: deployment.organizationId,
          project_ids: [...deployment.projectIds],
          default_project_id: deployment.defaultProjectId ?? null,
        });
      }
      if (!sameStatusMaps(input.expectedStatusMap, deployment.statusMap ?? {})) {
        throw new PanelTeambitionError('TB_STATUS_MAPPING_CHANGED', 409, 'request_failed');
      }
      const confirmedProjectIds = [...new Set([
        ...deployment.projectIds,
        this.rollbackPageProjectId(caller),
      ])];
      if (!sameStrings(input.confirmedProjectIds, confirmedProjectIds)) {
        throw new PanelTeambitionError('TB_ROLLBACK_PROJECTS_UNCONFIRMED', 409, 'request_failed', {
          project_ids: confirmedProjectIds,
        });
      }
      const projectCheckStates = await this.collaboration.rollbackImpactCheckStates(
        caller,
        confirmedProjectIds,
      );
      const projectChecks = projectCheckStates.map(({ check }) => check);
      this.setMigrationPendingWriteAudit(pendingWriteAudit, projectCheckStates, input);
      this.assertMigrationProjectChecks(projectChecks);
      this.assertMigrationPendingWriteConfirmations(projectChecks, input);
      const record = await this.collaboration.withTeamSourceLock(caller, () =>
        this.configurationStore.withNativeWriteLock(async () =>
          this.configurationStore.rollbackToDeployment({
            instanceId: caller.instanceId,
            teamId: caller.teamId,
            expectedRevision: input.expectedRevision,
            expectedMigrationRequestId: input.expectedMigrationRequestId,
            organizationId: deployment.organizationId,
            projectId: deployment.defaultProjectId ?? deployment.projectIds[0]!,
            userId: memhubUserId,
            requestId: input.requestId,
            now: new Date(this.now()).toISOString(),
            pendingWriteConfirmations: pendingWriteAudit,
            pendingWriteReason: input.pendingWriteReason,
            beforeCommit: async () => {
              await this.requireTeamManager(caller, memhubUserId);
              const currentDeployment = this.requireDeploymentScopeForRollback(caller);
              if (
                currentDeployment.organizationId !== deployment.organizationId ||
                !sameStrings(currentDeployment.projectIds, deployment.projectIds) ||
                currentDeployment.defaultProjectId !== deployment.defaultProjectId ||
                !sameStatusMaps(input.expectedStatusMap, currentDeployment.statusMap ?? {})
              ) {
                throw new PanelTeambitionError('TB_DEPLOYMENT_SCOPE_CHANGED', 409);
              }
              const checkStates = await this.collaboration.rollbackImpactCheckStates(
                caller,
                confirmedProjectIds,
              );
              const checks = checkStates.map(({ check }) => check);
              this.setMigrationPendingWriteAudit(pendingWriteAudit, checkStates, input);
              this.assertMigrationProjectChecks(checks);
              this.assertMigrationPendingWriteConfirmations(checks, input);
              await this.assertNoNativeClaims(caller);
            },
          }),
        ),
      );
      return {
        management_source: 'deployment',
        task_source: 'teambition',
        configuration_revision: record.revision,
        previous_revision: record.revision - 1,
        association_generation: associationGeneration(record),
        invalidated_association_generation: associationGeneration(record) - 1,
        organization_id: deployment.organizationId,
        project_ids: [...deployment.projectIds],
        default_project_id: deployment.defaultProjectId ?? null,
        grants_removed: 0,
        session_handoff: sessionHandoff('rebind_required'),
        audit: this.auditView(this.configurationStore.auditsFor(
          caller.instanceId,
          caller.teamId,
          input.requestId,
        )[0]!),
      };
    } catch (err) {
      if (err instanceof PanelTeambitionError) {
        this.appendRollbackFailure(
          caller,
          input,
          memhubUserId,
          err.code,
          pendingWriteAudit,
        );
      }
      throw err;
    }
  }

  private async managementRollbackReplay(
    caller: TeambitionCaller,
    input: { requestId: string },
  ): Promise<TeambitionManagementRollbackResult | null> {
    const record = this.configurationStore.get(caller.instanceId, caller.teamId);
    if (!record || record.state !== 'deployment_rollback') return null;
    const audit = this.configurationStore.auditsFor(
      caller.instanceId,
      caller.teamId,
      input.requestId,
    ).find((item) => item.action === 'rollback_management' && item.result === 'applied');
    if (!audit) return null;
    const deployment = this.requireDeploymentScopeForRollback(caller);
    return {
      management_source: 'deployment',
      task_source: 'teambition',
      configuration_revision: record.revision,
      previous_revision: audit.beforeRevision,
      association_generation: associationGeneration(record),
      invalidated_association_generation: associationGeneration(record) - 1,
      organization_id: deployment.organizationId,
      project_ids: [...deployment.projectIds],
      default_project_id: deployment.defaultProjectId ?? null,
      grants_removed: 0,
      session_handoff: sessionHandoff('rebind_required'),
      audit: this.auditView(audit),
    };
  }

  private requireDeploymentScopeForRollback(caller: TeambitionCaller): PanelTeambitionTeamScope {
    if (!this.resolvedConfig || !this.config.enabled) {
      throw new PanelTeambitionError('TB_OAUTH_DISABLED', 503);
    }
    if (this.configurationStore.isDegraded()) {
      throw new PanelTeambitionError('TB_CONFIGURATION_STORE_INVALID', 503);
    }
    const scope = this.resolvedConfig.teamScopes.get(caller.teamId);
    if (!scope) {
      throw new PanelTeambitionError('TB_DEPLOYMENT_SCOPE_UNAVAILABLE', 409, 'request_failed');
    }
    return scope;
  }

  private rollbackPageProjectId(caller: TeambitionCaller): string {
    const record = this.configurationStore.get(caller.instanceId, caller.teamId);
    if (!record) {
      throw new PanelTeambitionError('TB_MIGRATION_MARKER_REQUIRED', 409, 'request_failed');
    }
    return record.projectId;
  }

  private rollbackDefaultStatusChanges(
    caller: TeambitionCaller,
    record: TeambitionTeamConfigurationRecord,
    deployment: PanelTeambitionTeamScope,
  ): TeambitionManagementRollbackDefaultStatusChange[] {
    const previous = this.statusDefaultsStore.get(caller.instanceId, caller.teamId)?.defaults ?? {};
    const nextMap = { ...(deployment.statusMap ?? {}) };
    const stages = new Set([...Object.keys(previous), ...Object.values(nextMap)]);
    const changes: TeambitionManagementRollbackDefaultStatusChange[] = [];
    for (const stage of stages) {
      const previousStatusId = previous[stage as TeambitionIssueStage] ?? null;
      const candidates = Object.entries(nextMap)
        .filter(([, mappedStage]) => mappedStage === stage)
        .map(([statusId]) => statusId);
      const nextStatusId = candidates.length === 1 ? candidates[0]! : null;
      if (previousStatusId === nextStatusId) continue;
      const targetChanged = record.projectId !== (deployment.defaultProjectId ?? deployment.projectIds[0]);
      changes.push({
        stage,
        previous_status_id: previousStatusId,
        next_status_id: nextStatusId,
        reason: targetChanged
          ? 'target_changed'
          : this.statusMappingStore.get(caller.instanceId, deployment.organizationId, record.projectId)
            ? 'shared_mapping_changed'
            : 'deployment_default_changed',
      });
    }
    return changes;
  }

  private appendRollbackFailure(
    caller: TeambitionCaller,
    input: { requestId: string; pendingWriteReason?: string },
    memhubUserId: string,
    errorCode: string,
    pendingWriteAudit: TeambitionManagementMigrationPendingWriteAudit[] = [],
  ): void {
    let organizationId = '';
    let projectId = '';
    try {
      const deployment = this.requireDeploymentScopeForRollback(caller);
      organizationId = deployment.organizationId;
      projectId = deployment.defaultProjectId ?? deployment.projectIds[0]!;
    } catch {
      organizationId = '';
      projectId = '';
    }
    this.configurationStore.appendFailure({
      instanceId: caller.instanceId,
      teamId: caller.teamId,
      memhubUserId,
      organizationId,
      projectId,
      beforeRevision: 0,
      afterRevision: 0,
      errorCode,
      requestId: input.requestId,
      now: new Date(this.now()).toISOString(),
      action: 'rollback_management',
      pendingWriteConfirmations: pendingWriteAudit,
      pendingWriteReason: input.pendingWriteReason,
    });
  }

  private requireDeploymentScopeForMigration(caller: TeambitionCaller): PanelTeambitionTeamScope {
    if (!this.resolvedConfig || !this.config.enabled) {
      throw new PanelTeambitionError('TB_OAUTH_DISABLED', 503);
    }
    if (this.configurationStore.isDegraded()) {
      throw new PanelTeambitionError('TB_CONFIGURATION_STORE_INVALID', 503);
    }
    const record = this.configurationStore.get(caller.instanceId, caller.teamId);
    if (record) {
      throw new PanelTeambitionError(
        record.state === 'active' ? 'TB_ALREADY_ACTIVE' : 'TB_ALREADY_MIGRATED',
        409,
        'request_failed',
        { current_revision: record.revision },
      );
    }
    const scope = this.resolvedConfig.teamScopes.get(caller.teamId);
    if (!scope) {
      throw new PanelTeambitionError('TB_DEPLOYMENT_MANAGED', 409, 'request_failed');
    }
    return scope;
  }

  private async managementMigrationProjectCheckStates(
    caller: TeambitionCaller,
    removedProjectIds: string[],
  ): Promise<ManagementMigrationProjectCheckState[]> {
    const checks: ManagementMigrationProjectCheckState[] = [];
    for (const projectId of removedProjectIds) {
      const preview = await this.collaboration.changeImpactPreview(caller, { projectId });
      checks.push({
        stateDigest: preview.confirmation.state_digest,
        claimDigest: preview.confirmation.claim_digest,
        pendingDigest: preview.confirmation.pending_digest,
        check: {
          project_id: projectId,
          active_claims: preview.claims.items.map((claim) => ({
            task_id: claim.task_id,
            external_id: claim.external_id,
            agent_id: claim.agent_id,
            user_id: claim.user_id,
            state: 'claimed' as const,
            claimed_at: claim.claimed_at,
            updated_at: claim.updated_at,
          })),
          pending_writes: preview.pending_operations.items
            .filter((operation) => operation.state === 'pending' || operation.state === 'indeterminate')
            .map((operation) => ({
              confirmation_id: preview.confirmation.id,
              request_id: operation.request_id,
              operation: operation.operation,
              task_id: operation.task_id,
              agent_id: operation.agent_id,
              user_id: operation.user_id,
              state: operation.state as 'pending' | 'indeterminate',
              updated_at: operation.updated_at,
              reconciliation: { ...operation.reconciliation },
            })),
          old_session_count: preview.tasks.items.reduce(
            (total, task) => total + task.sessions.length,
            0,
          ),
        },
      });
    }
    return checks;
  }

  private async managementMigrationStatusMapping(
    caller: TeambitionCaller,
    deployment: PanelTeambitionTeamScope,
    targetProjectId: string,
  ): Promise<TeambitionManagementMigrationStatusMappingView> {
    const view = await this.statusMappings.viewForMigration({
      instanceId: caller.instanceId,
      teamId: caller.teamId,
      organizationId: deployment.organizationId,
      projectId: targetProjectId,
      deploymentStatusMap: (deployment.statusMap ?? {}) as Record<string, TeambitionIssueStage>,
      teamDefaults: this.teamStatusDefaults(caller),
    });
    const record = this.configurationStore.get(caller.instanceId, caller.teamId);
    if (!record && view.state === 'draft') {
      return {
        ...view,
        state: 'unpublished' as const,
        draft_status_map: null,
      };
    }
    return view;
  }

  private teamStatusDefaults(
    caller: TeambitionCaller,
  ): Partial<Record<TeambitionIssueStage, string>> {
    return this.statusDefaultsStore.get(caller.instanceId, caller.teamId)?.defaults ?? {};
  }

  private assertMigrationProjectChecks(
    checks: TeambitionManagementMigrationProjectCheck[],
  ): void {
    const claims = checks.flatMap((check) => check.active_claims);
    if (claims.length > 0) {
      throw new PanelTeambitionError('TB_MIGRATION_CLAIMS_ACTIVE', 409, 'request_failed', {
        claimed: claims,
      });
    }
  }

  private assertMigrationPendingWriteConfirmations(
    checks: TeambitionManagementMigrationProjectCheck[],
    input: { pendingWriteConfirmationIds: string[]; pendingWriteReason?: string },
  ): void {
    const required = [
      ...new Set(checks.flatMap((check) => check.pending_writes.map((write) => write.confirmation_id))),
    ];
    const supplied = [...new Set(input.pendingWriteConfirmationIds)];
    const missing = required.filter((confirmationId) => !supplied.includes(confirmationId));
    const unexpected = supplied.filter((confirmationId) => !required.includes(confirmationId));
    if (missing.length > 0 || unexpected.length > 0 || supplied.length !== required.length) {
      throw new PanelTeambitionError(
        'TB_MIGRATION_PENDING_WRITE_CONFIRMATION_REQUIRED',
        409,
        'request_failed',
        { required_confirmation_ids: required },
      );
    }
    if (required.length > 0 && !input.pendingWriteReason?.trim()) {
      throw new PanelTeambitionError('TB_MIGRATION_PENDING_WRITE_REASON_REQUIRED', 400);
    }
  }

  private setMigrationPendingWriteAudit(
    target: TeambitionManagementMigrationPendingWriteAudit[],
    states: ManagementMigrationProjectCheckState[],
    input: { requestId: string; pendingWriteReason?: string },
  ): void {
    const reason = input.pendingWriteReason?.trim() || null;
    const confirmedAt = new Date(this.now()).toISOString();
    const audits = states
      .filter(({ check }) => check.pending_writes.length > 0)
      .map(({ check, stateDigest, claimDigest, pendingDigest }) => ({
        project_id: check.project_id,
        confirmation_id: check.pending_writes[0]!.confirmation_id,
        confirmation_request_id: input.requestId,
        reason,
        state_digest: stateDigest,
        claim_digest: claimDigest,
        pending_digest: pendingDigest,
        confirmed_at: confirmedAt,
        pending_writes: check.pending_writes.map((write) => ({
          ...write,
          reconciliation: { ...write.reconciliation },
        })),
      }));
    target.length = 0;
    target.push(...audits);
  }

  private appendManagementMigrationFailure(
    caller: TeambitionCaller,
    input: {
      targetProjectId: string;
      requestId: string;
      pendingWriteReason?: string;
    },
    memhubUserId: string,
    errorCode: string,
    pendingWriteAudit: TeambitionManagementMigrationPendingWriteAudit[],
  ): void {
    let organizationId = '';
    try {
      organizationId = this.requireDeploymentScopeForMigration(caller).organizationId;
    } catch {
      organizationId = '';
    }
    this.configurationStore.appendFailure({
      instanceId: caller.instanceId,
      teamId: caller.teamId,
      memhubUserId,
      organizationId,
      projectId: input.targetProjectId,
      beforeRevision: 0,
      afterRevision: 0,
      errorCode,
      requestId: input.requestId,
      now: new Date(this.now()).toISOString(),
      action: 'migrate_management',
      pendingWriteConfirmations: pendingWriteAudit,
      pendingWriteReason: input.pendingWriteReason,
    });
  }

  /** Shows the immutable impact of the first page-managed activation. */
  async activationPreview(
    caller: TeambitionCaller,
    input: { candidateId: string; version: number },
  ): Promise<TeambitionActivationPreview> {
    const memhubUserId = await this.requireTeamManager(caller);
    const candidate = this.verifiedCandidate(caller, memhubUserId, input);
    this.assertConfigurationAvailableForActivation(caller);
    const record = this.configurationStore.get(caller.instanceId, caller.teamId);
    const impact = await this.nativeActivationImpact(caller);
    return {
      configuration_revision: record?.revision ?? 0,
      management_source: record ? 'page' : 'none',
      project: candidate.project!,
      default_project_id: candidate.projectId,
      status_map: record?.statusMap ?? {},
      ...impact,
      impact: {
        native_task_entry: 'hidden',
        native_task_writes: 'rejected',
        default_project_id: candidate.projectId,
        allowed_project_ids: [candidate.projectId],
        history: 'preserved',
        member_authorization: 'each_member_separately',
      },
    };
  }

  /** Persists the first page-managed association and makes it effective immediately. */
  async activate(
    caller: TeambitionCaller,
    input: {
      candidateId: string;
      version: number;
      expectedRevision: number;
      requestId: string;
    },
  ): Promise<TeambitionActivationResult> {
    const memhubUserId = await this.authenticateTeamMember(caller);
    try {
      return await this.activateInternal(caller, input, memhubUserId);
    } catch (err) {
      if (err instanceof PanelTeambitionError) {
        if (err.details) err.details.request_id = input.requestId;
        this.appendActivationFailure(caller, input, memhubUserId, err.code);
      }
      throw err;
    }
  }

  private async activateInternal(
    caller: TeambitionCaller,
    input: {
      candidateId: string;
      version: number;
      expectedRevision: number;
      requestId: string;
    },
    expectedUserId: string,
  ): Promise<TeambitionActivationResult> {
    const memhubUserId = await this.requireTeamManager(caller, expectedUserId);
    let candidate = this.verifiedCandidate(caller, memhubUserId, input);
    const identity = await this.verifyTeambitionUser(
      candidate.tokenSet!.accessToken,
      candidate.project?.organization_id ?? candidate.requestedOrganizationId ?? undefined,
    );
    if (identity.userId !== candidate.tbUserId) {
      throw new PanelTeambitionError('TB_CANDIDATE_CHANGED', 409, 'authorization_changed');
    }
    const project = await this.readCandidateProject(candidate, identity, candidate.tokenSet!);
    if (
      project.id !== candidate.projectId ||
      project.organization_id !== candidate.project?.organization_id
    ) {
      throw new PanelTeambitionError('TB_CANDIDATE_CHANGED', 409, 'authorization_changed');
    }
    await this.requireTeamManager(caller, memhubUserId);
    candidate = this.verifiedCandidate(caller, memhubUserId, input);
    this.assertConfigurationAvailableForActivation(caller);
    await this.assertNoNativeClaims(caller);

    const record = await this.configurationStore.activate({
      instanceId: caller.instanceId,
      teamId: caller.teamId,
      expectedRevision: input.expectedRevision,
      organizationId: project.organization_id,
      project,
      userId: memhubUserId,
      requestId: input.requestId,
      now: new Date(this.now()).toISOString(),
      beforeCommit: async () => {
        await this.requireTeamManager(caller, memhubUserId);
        this.verifiedCandidate(caller, memhubUserId, input);
        this.assertConfigurationAvailableForActivation(caller);
        await this.assertNoNativeClaims(caller);
      },
    });
    this.removeCandidateForOwner(
      candidateOwnerKey(caller.instanceId, caller.teamId, memhubUserId),
    );
    return {
      configuration_revision: record.revision,
      management_source: 'page',
      previous_revision: record.revision - 1,
      association_generation: associationGeneration(record),
      invalidated_association_generation: associationGeneration(record) - 1,
      project: { id: project.id, organization_id: project.organization_id },
      default_project_id: project.id,
      allowed_project_ids: [project.id],
      audit: this.auditView(this.configurationStore.auditsFor(
        caller.instanceId,
        caller.teamId,
        input.requestId,
      )[0]!),
    };
  }

  /** Audits are administrator-visible and contain no OAuth credentials. */
  async activationAudit(
    caller: TeambitionCaller,
    input: { requestId?: string },
  ): Promise<{ items: TeambitionConfigurationAuditView[] }> {
    await this.requireTeamManager(caller);
    return {
      items: this.configurationStore.auditsFor(
        caller.instanceId,
        caller.teamId,
        input.requestId,
      ).map((audit) => this.auditView(audit)),
    };
  }

  /** Replaces the active page-managed project after T09 impact confirmation. */
  async changeProject(
    caller: TeambitionCaller,
    input: {
      projectId: string;
      targetProjectId: string;
      confirmationId: string;
      expectedRevision: number;
      requestId: string;
      candidateId?: string;
      candidateVersion?: number;
      reason?: string;
    },
  ): Promise<TeambitionChangeProjectResult> {
    const memhubUserId = await this.authenticateTeamMember(caller);
    try {
      return await this.changeProjectInternal(caller, input, memhubUserId);
    } catch (err) {
      if (err instanceof PanelTeambitionError) {
        this.appendAssociationFailure(caller, memhubUserId, 'change_project', err.code, input.requestId);
      }
      throw err;
    }
  }

  /** Read-only target verification for the Web confirmation step. */
  async changeTargetPreview(
    caller: TeambitionCaller,
    input: {
      targetProjectId: string;
      candidateId?: string;
      candidateVersion?: number;
    },
  ): Promise<TeambitionChangeTargetPreview> {
    const memhubUserId = await this.requireTeamManager(caller);
    const current = this.configurationStore.get(caller.instanceId, caller.teamId);
    if (!current || current.managementSource !== 'page' || current.state !== 'active') {
      throw new PanelTeambitionError('TB_NOT_CONFIGURED', 503);
    }
    if (input.targetProjectId === current.projectId) {
      throw new PanelTeambitionError('TB_CHANGE_PROJECT_UNCHANGED', 409);
    }
    const target = await this.verifyChangeTarget(caller, memhubUserId, input);
    return {
      current_project: {
        id: current.projectId,
        organization_id: current.organizationId,
      },
      target_project: target.project,
      authorization_mode: target.authorizationMode,
      target_verified_at: new Date(this.now()).toISOString(),
      task_source_unchanged: true,
    };
  }

  /** Restores native tasks and removes only this instance/team's personal grants. */
  async disconnectAssociation(
    caller: TeambitionCaller,
    input: {
      projectId: string;
      confirmationId: string;
      expectedRevision: number;
      requestId: string;
      reason?: string;
    },
  ): Promise<TeambitionDisconnectResult> {
    const memhubUserId = await this.authenticateTeamMember(caller);
    let removedGrants: TeambitionGrantRecord[] = [];
    try {
      await this.confirmChangeImpactForSubmit(caller, input, memhubUserId);
      const record = await this.collaboration.withTeamSourceLock(caller, () =>
        this.configurationStore.withNativeWriteLock(async () => {
          const committedRecord = await this.configurationStore.disconnect({
            instanceId: caller.instanceId,
            teamId: caller.teamId,
            expectedRevision: input.expectedRevision,
            userId: memhubUserId,
            requestId: input.requestId,
            now: new Date(this.now()).toISOString(),
            beforeCommit: async () => {
              const current = await this.requireTeamManager(caller, memhubUserId);
              void current;
              await this.assertChangeImpactCurrent(caller, input);
            },
          });
          try {
            removedGrants = await this.grantStore.removeForTeam(
              caller.instanceId,
              caller.teamId,
            );
          } catch (err) {
            throw new PanelTeambitionError('TB_GRANT_CLEANUP_FAILED', 500, 'request_failed', {
              reason: err instanceof Error ? err.name : 'cleanup_failed',
            });
          }
          return committedRecord;
        }),
      );
      return {
        configuration_revision: record.revision,
        previous_revision: record.revision - 1,
        management_source: 'page',
        task_source: 'native',
        project: {
          id: record.projectId,
          organization_id: record.organizationId,
        },
        association_generation: associationGeneration(record),
        invalidated_association_generation: associationGeneration(record) - 1,
        grants_removed: removedGrants.length,
        session_handoff: sessionHandoff('rebind_required'),
        audit: this.auditView(this.configurationStore.auditsFor(
          caller.instanceId,
          caller.teamId,
          input.requestId,
        )[0]!),
      };
    } catch (err) {
      if (err instanceof PanelTeambitionError) {
        this.appendAssociationFailure(caller, memhubUserId, 'disconnect', err.code, input.requestId);
      }
      throw err;
    }
  }

  async changeAudit(
    caller: TeambitionCaller,
    input: { requestId?: string },
  ): Promise<{ items: TeambitionConfigurationAuditView[] }> {
    await this.requireTeamManager(caller);
    return {
      items: this.configurationStore.auditsFor(
        caller.instanceId,
        caller.teamId,
        input.requestId,
      ).map((audit) => this.auditView(audit)),
    };
  }

  private auditView(audit: TeambitionConfigurationAuditRecord): TeambitionConfigurationAuditView {
    return {
      request_id: audit.requestId,
      instance_id: audit.instanceId,
      team_id: audit.teamId,
      memhub_user_id: audit.memhubUserId,
      action: audit.action,
      organization_id: audit.organizationId,
      project_id: audit.projectId,
      before_revision: audit.beforeRevision,
      after_revision: audit.afterRevision,
      result: audit.result,
      ...(audit.errorCode ? { error_code: audit.errorCode } : {}),
      ...(audit.pendingWriteConfirmations
        ? { pending_write_confirmations: audit.pendingWriteConfirmations.map((item) => ({ ...item })) }
        : {}),
      ...(audit.pendingWriteReason === undefined
        ? {}
        : { pending_write_reason: audit.pendingWriteReason }),
      created_at: audit.createdAt,
    };
  }

  private appendActivationFailure(
    caller: TeambitionCaller,
    input: { candidateId: string; requestId: string },
    memhubUserId: string,
    errorCode: string,
  ): void {
    const candidate = this.candidates.get(input.candidateId);
    const candidateForThisRequest =
      candidate &&
      candidate.instanceId === caller.instanceId &&
      candidate.teamId === caller.teamId &&
      candidate.memhubUserId === memhubUserId
        ? candidate
        : null;
    let beforeRevision = 0;
    try {
      beforeRevision = this.configurationStore.get(caller.instanceId, caller.teamId)?.revision ?? 0;
    } catch {
      beforeRevision = 0;
    }
    this.configurationStore.appendFailure({
      instanceId: caller.instanceId,
      teamId: caller.teamId,
      memhubUserId,
      organizationId: candidateForThisRequest?.project?.organization_id ??
        candidateForThisRequest?.requestedOrganizationId ??
        '',
      projectId: candidateForThisRequest?.projectId ?? '',
      beforeRevision,
      afterRevision: beforeRevision,
      errorCode,
      requestId: input.requestId,
      now: new Date(this.now()).toISOString(),
    });
  }

  private async changeProjectInternal(
    caller: TeambitionCaller,
    input: {
      projectId: string;
      targetProjectId: string;
      confirmationId: string;
      expectedRevision: number;
      requestId: string;
      candidateId?: string;
      candidateVersion?: number;
      reason?: string;
    },
    expectedUserId: string,
  ): Promise<TeambitionChangeProjectResult> {
    await this.requireTeamManager(caller, expectedUserId);
    const current = this.configurationStore.get(caller.instanceId, caller.teamId);
    if (!current || current.managementSource !== 'page' || current.state !== 'active') {
      throw new PanelTeambitionError('TB_NOT_CONFIGURED', 503);
    }
    if (current.projectId !== input.projectId) {
      throw new PanelTeambitionError('TB_CHANGE_PROJECT_OUT_OF_SCOPE', 403, 'request_failed', {
        allowed_project_ids: [current.projectId],
      });
    }
    if (input.targetProjectId === current.projectId) {
      throw new PanelTeambitionError('TB_CHANGE_PROJECT_UNCHANGED', 409);
    }
    await this.confirmChangeImpactForSubmit(caller, input, expectedUserId);
    const initialTarget = await this.verifyChangeTarget(caller, expectedUserId, input);

    const record = await this.collaboration.withTeamSourceLock(caller, () =>
      this.configurationStore.changeProject({
        instanceId: caller.instanceId,
        teamId: caller.teamId,
        expectedRevision: input.expectedRevision,
        organizationId: initialTarget.project.organization_id,
        project: initialTarget.project,
        userId: expectedUserId,
        requestId: input.requestId,
        now: new Date(this.now()).toISOString(),
        beforeCommit: async () => {
          await this.requireTeamManager(caller, expectedUserId);
          await this.assertChangeImpactCurrent(caller, input);
          const target = await this.verifyChangeTarget(caller, expectedUserId, input);
          if (
            target.project.id !== initialTarget.project.id ||
            target.project.organization_id !== initialTarget.project.organization_id ||
            target.project.name !== initialTarget.project.name ||
            target.project.unique_id_prefix !== initialTarget.project.unique_id_prefix
          ) {
            throw new PanelTeambitionError('TB_CHANGE_PROJECT_CHANGED', 409);
          }
          if (
            initialTarget.authorizationMode === 'reused_personal_grant' &&
            (target.authorization.tbUserId !== initialTarget.authorization.tbUserId ||
              target.authorization.createdAt !== initialTarget.authorization.createdAt)
          ) {
            throw new PanelTeambitionError('TB_CHANGE_AUTHORIZATION_REQUIRED', 403);
          }
        },
      }),
    );
    if (input.candidateId) {
      this.removeCandidateForOwner(
        candidateOwnerKey(caller.instanceId, caller.teamId, expectedUserId),
      );
    }
    return {
      configuration_revision: record.revision,
      previous_revision: record.revision - 1,
      management_source: 'page',
      project: {
        id: record.projectId,
        organization_id: record.organizationId,
        name: record.projectName,
        unique_id_prefix: record.uniqueIdPrefix,
      },
      default_project_id: record.projectId,
      allowed_project_ids: [record.projectId],
      task_source: 'teambition',
      authorization_mode: initialTarget.authorizationMode,
      association_generation: associationGeneration(record),
      invalidated_association_generation: associationGeneration(record) - 1,
      session_handoff: sessionHandoff('current_generation_only'),
      audit: this.auditView(this.configurationStore.auditsFor(
        caller.instanceId,
        caller.teamId,
        input.requestId,
      )[0]!),
    };
  }

  private async confirmChangeImpactForSubmit(
    caller: TeambitionCaller,
    input: {
      projectId: string;
      confirmationId: string;
      requestId: string;
      reason?: string;
    },
    expectedUserId: string,
  ): Promise<void> {
    void expectedUserId;
    await this.collaboration.confirmChangeImpact(caller, {
      projectId: input.projectId,
      confirmationId: input.confirmationId,
      requestId: input.requestId,
      ...(input.reason === undefined ? {} : { reason: input.reason }),
    });
  }

  private async assertChangeImpactCurrent(
    caller: TeambitionCaller,
    input: {
      projectId: string;
      confirmationId: string;
      reason?: string;
    },
  ): Promise<void> {
    const preview = await this.collaboration.changeImpactPreview(caller, {
      projectId: input.projectId,
    });
    if (input.confirmationId !== preview.confirmation.id) {
      throw new PanelTeambitionError('TB_CHANGE_STATE_CHANGED', 409, 'request_failed', {
        current_state_digest: preview.confirmation.state_digest,
      });
    }
    if (preview.claims.blocking) {
      throw new PanelTeambitionError('TB_CHANGE_CLAIMS_ACTIVE', 409, 'request_failed', {
        claimed: preview.claims.items,
      });
    }
    if (preview.pending_operations.total > 0 && !input.reason?.trim()) {
      throw new PanelTeambitionError('TB_CHANGE_REASON_REQUIRED', 400);
    }
  }

  private async verifyChangeTarget(
    caller: TeambitionCaller,
    memhubUserId: string,
    input: { targetProjectId: string; candidateId?: string; candidateVersion?: number },
  ): Promise<{
    project: TeambitionCandidateProject;
    authorizationMode: 'reused_personal_grant' | 'candidate';
    authorization: { tbUserId: string; createdAt: string };
  }> {
    if ((input.candidateId === undefined) !== (input.candidateVersion === undefined)) {
      throw new PanelTeambitionError('TB_CHANGE_CANDIDATE_INVALID', 400);
    }
    if (input.candidateId !== undefined && input.candidateVersion !== undefined) {
      const candidate = this.verifiedCandidate(caller, memhubUserId, {
        candidateId: input.candidateId,
        version: input.candidateVersion,
      });
      if (candidate.projectId !== input.targetProjectId) {
        throw new PanelTeambitionError('TB_CHANGE_PROJECT_CHANGED', 409);
      }
      const identity = await this.verifyTeambitionUser(
        candidate.tokenSet.accessToken,
        candidate.requestedOrganizationId ?? candidate.project.organization_id,
      );
      if (identity.userId !== candidate.tbUserId) {
        throw new PanelTeambitionError('TB_CHANGE_AUTHORIZATION_REQUIRED', 403);
      }
      const project = await this.readCandidateProject(candidate, identity, candidate.tokenSet);
      return {
        project,
        authorizationMode: 'candidate',
        authorization: {
          tbUserId: identity.userId,
          createdAt: candidate.createdAt,
        },
      };
    }

    let loaded;
    try {
      loaded = await this.loadAuthorized(caller);
    } catch (err) {
      if (err instanceof PanelTeambitionError && [
        'TB_NOT_CONFIGURED',
        'TB_NOT_CONNECTED',
        'TB_AUTH_REJECTED',
        'TB_USER_MISMATCH',
      ].includes(err.code)) {
        throw new PanelTeambitionError('TB_CHANGE_AUTHORIZATION_REQUIRED', 403);
      }
      throw err;
    }
    const factory = await this.getQueryFactory();
    const query = await factory(
      { ...loaded.scope, projectIds: [input.targetProjectId] },
      async () => loaded.grant,
    );
    let raw: {
      id: string;
      organizationId: string;
      name: string;
      uniqueIdPrefix: string;
    };
    try {
      raw = await query.getProject(input.targetProjectId) as {
        id: string;
        organizationId: string;
        name: string;
        uniqueIdPrefix: string;
      };
    } catch (err) {
      const normalized = normalizeTeambitionError(err);
      if (
        normalized instanceof PanelTeambitionError &&
        ['TB_NOT_CONNECTED', 'TB_AUTH_REJECTED', 'TB_USER_MISMATCH'].includes(normalized.code)
      ) {
        throw new PanelTeambitionError('TB_CHANGE_AUTHORIZATION_REQUIRED', 403);
      }
      throw normalized;
    }
    this.assertGrantUnchanged(loaded.scope, loaded.authorization);
    return {
      project: {
        id: raw.id,
        organization_id: raw.organizationId,
        name: raw.name,
        unique_id_prefix: raw.uniqueIdPrefix,
      },
      authorizationMode: 'reused_personal_grant',
      authorization: loaded.authorization,
    };
  }

  private appendAssociationFailure(
    caller: TeambitionCaller,
    memhubUserId: string,
    action: 'change_project' | 'disconnect',
    errorCode: string,
    requestId: string,
  ): void {
    let record: TeambitionTeamConfigurationRecord | null = null;
    try {
      record = this.configurationStore.get(caller.instanceId, caller.teamId);
    } catch {
      record = null;
    }
    const beforeRevision = record?.revision ?? 0;
    this.configurationStore.appendFailure({
      instanceId: caller.instanceId,
      teamId: caller.teamId,
      memhubUserId,
      organizationId: record?.organizationId ?? '',
      projectId: record?.projectId ?? '',
      beforeRevision,
      afterRevision: beforeRevision,
      errorCode,
      requestId,
      now: new Date(this.now()).toISOString(),
      action,
    });
  }

  /**
   * Starts a read-only, administrator-only OAuth flow for one candidate
   * project. The grant is held only in the candidate record and is never
   * written to the personal grant store.
   */
  async startCandidate(
    caller: TeambitionCaller,
    input: { project: string; organizationId?: string },
  ): Promise<{
    authorization_url: string;
    browserToken: string;
    candidate_id: string;
    version: number;
    status: 'authorization_pending';
    expires_at: string;
  }> {
    if (!this.resolvedConfig || !this.config.enabled) {
      throw new PanelTeambitionError('TB_OAUTH_DISABLED', 503);
    }
    const memhubUserId = await this.requireTeamManager(caller);
    const target = parseCandidateProject(input.project);
    if (
      input.organizationId !== undefined &&
      !validOpaqueValue(input.organizationId, 200)
    ) {
      throw new PanelTeambitionError('INVALID_ORGANIZATION_ID', 400);
    }
    if (
      target.organizationId &&
      input.organizationId &&
      target.organizationId !== input.organizationId
    ) {
      throw new PanelTeambitionError('ORGANIZATION_MISMATCH', 409);
    }
    const requestedOrganizationId = input.organizationId
      ?? target.organizationId
      ?? null;

    this.pruneCandidateState();
    const ownerKey = candidateOwnerKey(caller.instanceId, caller.teamId, memhubUserId);
    const version = (this.candidateVersions.get(ownerKey) ?? 0) + 1;
    this.candidateVersions.set(ownerKey, version);
    this.removeCandidateForOwner(ownerKey);

    const state = randomBytes(32).toString('base64url');
    const browserToken = randomBytes(32).toString('base64url');
    const codeVerifier = randomBytes(64).toString('base64url');
    const codeChallenge = createHash('sha256')
      .update(codeVerifier)
      .digest('base64url');
    const authorizationUrl = new URL(this.resolvedConfig.authorizationUrl);
    authorizationUrl.search = new URLSearchParams({
      response_type: 'code',
      client_id: this.resolvedConfig.clientId,
      redirect_uri: this.resolvedConfig.callbackUrl,
      scope: TEAMBITION_READ_SCOPES.join(' '),
      state,
      resource: this.resolvedConfig.mcpUrl,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
    }).toString();

    const candidateId = randomUUID();
    const expiresAt = this.now() + this.config.stateTtlSeconds * 1000;
    const pending: PendingCandidateAuthorization = {
      browserHash: hashToken(browserToken),
      candidateId,
      version,
      instanceId: caller.instanceId,
      teamId: caller.teamId,
      memhubUserId,
      userKey: caller.userKey,
      projectId: target.projectId,
      requestedOrganizationId,
      callbackUrl: this.resolvedConfig.callbackUrl,
      codeVerifier,
      expiresAt,
    };
    this.candidatePending.set(hashToken(state), pending);
    this.candidateStateIndex.set(hashToken(state), {
      candidateId,
      expiresAt,
    });
    this.candidateOwners.set(ownerKey, candidateId);
    this.candidates.set(candidateId, {
      candidateId,
      version,
      instanceId: caller.instanceId,
      teamId: caller.teamId,
      memhubUserId,
      projectId: target.projectId,
      requestedOrganizationId,
      status: 'authorization_pending',
      project: null,
      createdAt: new Date(this.now()).toISOString(),
      expiresAt,
      validatedAt: null,
      failure: null,
    });
    this.pruneCandidateState();
    return {
      authorization_url: authorizationUrl.toString(),
      browserToken,
      candidate_id: candidateId,
      version,
      status: 'authorization_pending',
      expires_at: new Date(expiresAt).toISOString(),
    };
  }

  /** Only the administrator who started a candidate can read it. */
  async currentCandidate(caller: TeambitionCaller): Promise<TeambitionCandidateView | null> {
    if (!this.resolvedConfig || !this.config.enabled) {
      throw new PanelTeambitionError('TB_OAUTH_DISABLED', 503);
    }
    const memhubUserId = await this.requireTeamManager(caller);
    const record = this.currentCandidateRecord(caller, memhubUserId);
    return record ? this.candidateView(record) : null;
  }

  /** Revalidates the project and marks a candidate ready for T05 activation. */
  async confirmCandidate(
    caller: TeambitionCaller,
    input: { candidateId: string; version: number },
  ): Promise<TeambitionCandidateView> {
    if (!this.resolvedConfig || !this.config.enabled) {
      throw new PanelTeambitionError('TB_OAUTH_DISABLED', 503);
    }
    const memhubUserId = await this.requireTeamManager(caller);
    const record = this.candidateForCaller(caller, memhubUserId, input.candidateId);
    this.assertCandidateRecordCurrent(record);
    if (record.version !== input.version) {
      throw new PanelTeambitionError('TB_CANDIDATE_CHANGED', 409, 'authorization_changed');
    }
    if (record.expiresAt <= this.now()) {
      const failure = { code: 'AUTHORIZATION_CHANGED', message: '候选已过期，请重新发起验证' };
      this.failCandidateRecord(record, failure);
      throw new PanelTeambitionError(
        'TB_CANDIDATE_VALIDATION_FAILED',
        409,
        'request_failed',
        { ...failure },
      );
    }
    if (record.status === 'confirmed') return this.candidateView(record);
    if (record.status !== 'validated') {
      throw new PanelTeambitionError('TB_CANDIDATE_CHANGED', 409, 'authorization_changed');
    }
    if (!record.tokenSet || !record.tbUserId) {
      const failure = { code: 'AUTHORIZATION_CHANGED', message: '候选凭据已失效，请重新发起验证' };
      this.failCandidateRecord(record, failure);
      throw new PanelTeambitionError(
        'TB_CANDIDATE_VALIDATION_FAILED',
        409,
        'request_failed',
        { ...failure },
      );
    }
    try {
      const identity = await this.verifyTeambitionUser(
        record.tokenSet.accessToken,
        record.project?.organization_id ?? record.requestedOrganizationId ?? undefined,
      );
      if (identity.userId !== record.tbUserId) {
        throw new PanelTeambitionError('TB_USER_MISMATCH', 403);
      }
      const project = await this.readCandidateProject(record, identity, record.tokenSet);
      await this.requireTeamManager(caller, memhubUserId);
      this.assertCandidateRecordCurrent(record);
      if (record.expiresAt <= this.now()) {
        throw new PanelTeambitionError('TB_CANDIDATE_CHANGED', 409, 'authorization_changed');
      }
      record.status = 'confirmed';
      record.project = project;
      record.validatedAt = new Date(this.now()).toISOString();
      record.failure = null;
      return this.candidateView(record);
    } catch (err) {
      const failure = candidateFailureFor(err);
      if (this.isCandidateRecordCurrent(record)) this.failCandidateRecord(record, failure);
      throw new PanelTeambitionError(
        'TB_CANDIDATE_VALIDATION_FAILED',
        409,
        'request_failed',
        { ...failure },
      );
    }
  }

  /** Cancels the caller's current candidate and drops its candidate-only credential. */
  async cancelCandidate(
    caller: TeambitionCaller,
    input: { candidateId: string; version: number },
  ): Promise<TeambitionCandidateView> {
    if (!this.resolvedConfig || !this.config.enabled) {
      throw new PanelTeambitionError('TB_OAUTH_DISABLED', 503);
    }
    const memhubUserId = await this.requireTeamManager(caller);
    const record = this.candidateForCaller(caller, memhubUserId, input.candidateId);
    this.assertCandidateRecordCurrent(record);
    if (record.version !== input.version) {
      throw new PanelTeambitionError('TB_CANDIDATE_CHANGED', 409, 'authorization_changed');
    }
    if (record.status !== 'cancelled') {
      record.status = 'cancelled';
      record.project = null;
      record.failure = null;
      record.tokenSet = undefined;
      record.tbUserId = undefined;
    }
    for (const [stateKey, pending] of this.candidatePending) {
      if (pending.candidateId === record.candidateId) this.candidatePending.delete(stateKey);
    }
    return this.candidateView(record);
  }

  private candidateForCaller(
    caller: TeambitionCaller,
    memhubUserId: string,
    candidateId: string,
  ): CandidateRecord {
    const record = this.candidates.get(candidateId);
    if (!record || record.instanceId !== caller.instanceId) {
      throw new PanelTeambitionError('TB_CANDIDATE_NOT_FOUND', 404);
    }
    if (record.teamId !== caller.teamId || record.memhubUserId !== memhubUserId) {
      throw new PanelTeambitionError('TB_CANDIDATE_FORBIDDEN', 403);
    }
    return record;
  }

  private verifiedCandidate(
    caller: TeambitionCaller,
    memhubUserId: string,
    input: { candidateId: string; version: number },
  ): CandidateRecord & { project: TeambitionCandidateProject; tokenSet: TokenSet; tbUserId: string } {
    this.pruneCandidateState();
    const record = this.candidateForCaller(caller, memhubUserId, input.candidateId);
    this.assertCandidateRecordCurrent(record);
    if (record.version !== input.version || record.status !== 'confirmed') {
      throw new PanelTeambitionError('TB_CANDIDATE_CHANGED', 409, 'authorization_changed');
    }
    if (record.expiresAt <= this.now()) {
      throw new PanelTeambitionError('TB_CANDIDATE_NOT_FOUND', 404);
    }
    if (!record.project || !record.tokenSet || !record.tbUserId) {
      throw new PanelTeambitionError('TB_CANDIDATE_CHANGED', 409, 'authorization_changed');
    }
    return record as CandidateRecord & {
      project: TeambitionCandidateProject;
      tokenSet: TokenSet;
      tbUserId: string;
    };
  }

  private assertConfigurationAvailableForActivation(caller: TeambitionCaller): void {
    if (!this.resolvedConfig || !this.config.enabled) {
      throw new PanelTeambitionError('TB_OAUTH_DISABLED', 503);
    }
    if (this.configurationStore.isDegraded()) {
      throw new PanelTeambitionError('TB_CONFIGURATION_STORE_INVALID', 503);
    }
    if (this.resolvedConfig.teamScopes.has(caller.teamId)) {
      throw new PanelTeambitionError('TB_DEPLOYMENT_MANAGED', 409);
    }
    const record = this.configurationStore.get(caller.instanceId, caller.teamId);
    if (record?.state === 'active') {
      throw new PanelTeambitionError('TB_ALREADY_ACTIVE', 409, 'request_failed', {
        current_revision: record.revision,
      });
    }
  }

  private async nativeActivationImpact(caller: TeambitionCaller): Promise<
    Pick<TeambitionActivationPreview, 'native_tasks' | 'sessions'>
  > {
    const context = this.callContext(caller);
    const issues = await this.listNativeIssues(caller.teamId, context);
    const participations = await this.listNativeParticipations(caller.teamId, context);
    const participationsByTask = new Map<string, typeof participations>();
    for (const participation of participations) {
      const existing = participationsByTask.get(participation.task_id) ?? [];
      existing.push(participation);
      participationsByTask.set(participation.task_id, existing);
    }
    const sessionItems: TeambitionActivationPreview['sessions']['items'] = [];
    let participationAssociations = 0;
    for (const participation of participations) {
      participationAssociations += 1;
      const sessionId = participation.session_id;
      if (sessionId) {
        sessionItems.push({
          task_id: participation.task_id,
          agent_id: participation.agent_id,
          user_id: participation.user_id,
          session_id: sessionId,
        });
      }
    }
    const claimed: TeambitionActivationPreview['native_tasks']['claimed'] = [];
    const unclaimedBound: TeambitionActivationPreview['native_tasks']['unclaimed_bound'] = [];
    for (const issue of issues) {
      const records = participationsByTask.get(issue.task_id) ?? [];
      const sessionIds = [...new Set(records.map((record) => record.session_id).filter(Boolean))] as string[];
      const task = {
        task_id: issue.task_id,
        title: issue.title,
        stage: issue.stage,
        assignee_agent_id: issue.assignee_agent_id,
        session_ids: sessionIds,
      };
      const open = !['done', 'cancelled'].includes(issue.stage);
      if (open && issue.assignee_agent_id) claimed.push(task);
      else if (!issue.assignee_agent_id && records.length > 0) unclaimedBound.push(task);
    }
    return {
      native_tasks: {
        total: issues.length,
        claimed,
        unclaimed_bound: unclaimedBound,
        participation_associations: participationAssociations,
      },
      sessions: {
        total: sessionItems.length,
        items: sessionItems,
      },
    };
  }

  private async assertNoNativeClaims(caller: TeambitionCaller): Promise<void> {
    const impact = await this.nativeActivationImpact(caller);
    if (impact.native_tasks.claimed.length > 0) {
      throw new PanelTeambitionError('TB_NATIVE_CLAIMS_ACTIVE', 409, 'request_failed', {
        claimed: impact.native_tasks.claimed,
      });
    }
  }

  private async listNativeIssues(
    teamId: string,
    context: MetaCallContext,
  ): Promise<Array<Omit<TeambitionActivationPreview['native_tasks']['claimed'][number], 'session_ids'>>> {
    const items: Array<
      Omit<TeambitionActivationPreview['native_tasks']['claimed'][number], 'session_ids'>
    > = [];
    const seenOffsets = new Set<number>();
    let offset = 0;
    let complete = false;
    while (seenOffsets.size < 100 && items.length < 10_000) {
      seenOffsets.add(offset);
      const result = await this.metaKernel.invoke('issue/list', {
        team_id: teamId,
        limit: 100,
        offset,
      }, context);
      if (result.code !== 0 || !result.data || typeof result.data !== 'object') {
        throw new PanelTeambitionError('TB_NATIVE_PREVIEW_UNAVAILABLE', 503);
      }
      const data = result.data as {
        items?: unknown;
        total?: unknown;
        limit?: unknown;
        offset?: unknown;
      };
      if (!Array.isArray(data.items)) {
        throw new PanelTeambitionError('TB_NATIVE_PREVIEW_UNAVAILABLE', 503);
      }
      const page: Array<
        Omit<TeambitionActivationPreview['native_tasks']['claimed'][number], 'session_ids'>
      > = [];
      for (const item of data.items) {
        const parsed = parseNativeIssue(item);
        if (!parsed) {
          throw new PanelTeambitionError('TB_NATIVE_PREVIEW_UNAVAILABLE', 503);
        }
        page.push(parsed);
      }
      items.push(...page);
      const total = typeof data.total === 'number' ? data.total : items.length;
      const nextOffset = typeof data.offset === 'number' ? data.offset + page.length : offset + page.length;
      if (page.length === 0 || (total <= items.length && nextOffset >= total)) {
        complete = total <= items.length;
        break;
      }
      if (seenOffsets.has(nextOffset)) {
        complete = total <= items.length;
        break;
      }
      offset = nextOffset;
    }
    if (!complete) {
      throw new PanelTeambitionError('TB_NATIVE_PREVIEW_UNAVAILABLE', 503);
    }
    return items;
  }

  private async listNativeParticipations(
    teamId: string,
    context: MetaCallContext,
  ): Promise<Array<{
    task_id: string;
    agent_id: string;
    user_id: string;
    session_id?: string;
  }>> {
    const items: Array<{
      task_id: string;
      agent_id: string;
      user_id: string;
      session_id?: string;
    }> = [];
    const seenOffsets = new Set<number>();
    let offset = 0;
    while (seenOffsets.size < 100 && items.length < 10_000) {
      seenOffsets.add(offset);
      const result = await this.metaKernel.invoke('participation-log/list', {
        team_id: teamId,
        limit: 100,
        offset,
      }, context);
      if (result.code !== 0 || !result.data || typeof result.data !== 'object') {
        throw new PanelTeambitionError('TB_NATIVE_PREVIEW_UNAVAILABLE', 503);
      }
      const data = result.data as { items?: unknown; total?: unknown; offset?: unknown };
      if (!Array.isArray(data.items)) {
        throw new PanelTeambitionError('TB_NATIVE_PREVIEW_UNAVAILABLE', 503);
      }
      const page = data.items.map(parseNativeParticipation).filter((item) => item !== null);
      items.push(...page);
      const total = typeof data.total === 'number' ? data.total : items.length;
      const nextOffset = typeof data.offset === 'number' ? data.offset + page.length : offset + page.length;
      if (page.length === 0 || (total <= items.length && nextOffset >= total)) break;
      if (seenOffsets.has(nextOffset)) break;
      offset = nextOffset;
    }
    return items;
  }

  private isCandidateRecordCurrent(record: CandidateRecord): boolean {
    const ownerKey = candidateOwnerKey(record.instanceId, record.teamId, record.memhubUserId);
    return this.candidateOwners.get(ownerKey) === record.candidateId &&
      (this.candidateVersions.get(ownerKey) ?? 0) === record.version;
  }

  private assertCandidateRecordCurrent(record: CandidateRecord): void {
    if (!this.isCandidateRecordCurrent(record)) {
      throw new PanelTeambitionError('TB_CANDIDATE_CHANGED', 409, 'authorization_changed');
    }
  }

  private failCandidateRecord(record: CandidateRecord, failure: TeambitionCandidateFailure): void {
    record.status = 'failed';
    record.project = null;
    record.failure = failure;
    record.tokenSet = undefined;
    record.tbUserId = undefined;
  }

  private currentCandidateRecord(
    caller: TeambitionCaller,
    memhubUserId: string,
  ): CandidateRecord | null {
    this.pruneCandidateState();
    const ownerKey = candidateOwnerKey(caller.instanceId, caller.teamId, memhubUserId);
    const candidateId = this.candidateOwners.get(ownerKey);
    if (!candidateId) return null;
    const record = this.candidates.get(candidateId);
    if (!record || record.instanceId !== caller.instanceId) {
      this.candidateOwners.delete(ownerKey);
      return null;
    }
    return record;
  }

  private candidateView(record: CandidateRecord): TeambitionCandidateView {
    return {
      candidate_id: record.candidateId,
      version: record.version,
      status: record.status,
      project: record.project,
      requested_organization_id: record.requestedOrganizationId,
      created_at: record.createdAt,
      expires_at: new Date(record.expiresAt).toISOString(),
      validated_at: record.validatedAt,
      failure: record.failure,
    };
  }

  private removeCandidateForOwner(ownerKey: string): void {
    const candidateId = this.candidateOwners.get(ownerKey);
    if (!candidateId) return;
    this.candidateOwners.delete(ownerKey);
    this.candidates.delete(candidateId);
    for (const [stateKey, pending] of this.candidatePending) {
      if (pending.candidateId === candidateId) this.candidatePending.delete(stateKey);
    }
  }

  private pruneCandidateState(): void {
    const now = this.now();
    for (const [stateKey, pending] of this.candidatePending) {
      if (pending.expiresAt <= now) this.candidatePending.delete(stateKey);
    }
    for (const [stateKey, state] of this.candidateStateIndex) {
      if (state.expiresAt <= now) this.candidateStateIndex.delete(stateKey);
    }
    for (const [candidateId, record] of this.candidates) {
      if (record.expiresAt <= now) {
        this.candidates.delete(candidateId);
        for (const [ownerKey, ownerId] of this.candidateOwners) {
          if (ownerId === candidateId) this.candidateOwners.delete(ownerKey);
        }
      }
    }
    while (this.candidates.size > MAX_PENDING) {
      const oldest = [...this.candidates.values()]
        .sort((left, right) => left.expiresAt - right.expiresAt)[0];
      if (!oldest) break;
      this.candidates.delete(oldest.candidateId);
      for (const [ownerKey, ownerId] of this.candidateOwners) {
        if (ownerId === oldest.candidateId) this.candidateOwners.delete(ownerKey);
      }
    }
    while (this.candidateStateIndex.size > MAX_PENDING) {
      const oldest = [...this.candidateStateIndex.entries()]
        .sort((left, right) => left[1].expiresAt - right[1].expiresAt)[0];
      if (!oldest) break;
      this.candidateStateIndex.delete(oldest[0]);
    }
    while (this.candidatePending.size > MAX_PENDING) {
      const oldest = [...this.candidatePending.entries()]
        .sort((left, right) => left[1].expiresAt - right[1].expiresAt)[0];
      if (!oldest) break;
      this.candidatePending.delete(oldest[0]);
    }
  }

  private isCandidateCurrent(pending: PendingCandidateAuthorization): boolean {
    const ownerKey = candidateOwnerKey(pending.instanceId, pending.teamId, pending.memhubUserId);
    return this.candidateOwners.get(ownerKey) === pending.candidateId &&
      (this.candidateVersions.get(ownerKey) ?? 0) === pending.version;
  }

  private assertCandidateCurrent(pending: PendingCandidateAuthorization): void {
    if (!this.isCandidateCurrent(pending)) {
      throw new PanelTeambitionError('TB_CANDIDATE_CHANGED', 409, 'authorization_changed');
    }
  }

  private saveCandidateFailure(
    pending: PendingCandidateAuthorization,
    failure: TeambitionCandidateFailure,
  ): void {
    const existing = this.candidates.get(pending.candidateId);
    if (!existing) return;
    this.candidates.set(pending.candidateId, {
      ...existing,
      status: 'failed',
      project: null,
      failure,
      tokenSet: undefined,
      tbUserId: undefined,
    });
  }

  private async readCandidateProject(
    pending: Pick<
      PendingCandidateAuthorization,
      'teamId' | 'memhubUserId' | 'projectId'
    >,
    identity: { userId: string; organizationId: string },
    tokenSet: TokenSet,
  ): Promise<TeambitionCandidateProject> {
    if (!this.resolvedConfig) throw requestError('disabled');
    const transport = new OfficialTeambitionMcpTransport({
      endpoint: this.resolvedConfig.mcpUrl,
      accessToken: tokenSet.accessToken,
      fetch: this.fetchImpl,
      timeoutMs: this.resolvedConfig.timeoutMs,
      onAuthorizationRejected: () => undefined,
    });
    const factory = await this.getQueryFactory();
    const query = await factory(
      {
        teamId: pending.teamId,
        memhubUserId: pending.memhubUserId,
        organizationId: identity.organizationId,
        projectIds: [pending.projectId],
      },
      async () => ({
        tbUserId: identity.userId,
        scopes: [...tokenSet.scopes],
        transport: { call: (tool, args) => transport.call(tool, args) },
      }),
    );
    const raw = await query.getProject(pending.projectId) as {
      id?: unknown;
      organizationId?: unknown;
      name?: unknown;
      uniqueIdPrefix?: unknown;
    } | null;
    if (
      !raw ||
      typeof raw !== 'object' ||
      !validOpaqueValue(raw.id, 200) ||
      !validOpaqueValue(raw.organizationId, 200) ||
      typeof raw.name !== 'string' ||
      !raw.name ||
      raw.name.length > 1000 ||
      typeof raw.uniqueIdPrefix !== 'string'
    ) {
      throw new PanelTeambitionError('TB_MCP_INVALID_RESPONSE', 502);
    }
    return {
      id: raw.id,
      organization_id: raw.organizationId,
      name: raw.name,
      unique_id_prefix: raw.uniqueIdPrefix,
    };
  }

  private memberConnected(scope: PanelTeambitionScope): boolean {
    const loaded = this.readStoredGrant(scope);
    return !!loaded && (loaded.secret.expiresAt > this.now() || !!loaded.secret.refreshToken);
  }

  /**
   * True for a team whose configured default project routes every task
   * command to Teambition. Native issue/task writes for such a team are
   * rejected by the Panel meta proxy; teams without a default keep native tasks.
   */
  isIntegratedTeam(teamId: string, instanceId: string): boolean {
    return !!this.teamScope(teamId, '', instanceId)?.defaultProjectId;
  }

  /**
   * Runs a native task write under the configuration lock. The lock spans the
   * guard, duplicate checks and the kernel write, so a concurrent activation
   * cannot change the effective source between those steps.
   */
  async withNativeWriteLock<T>(update: () => T | Promise<T>): Promise<T> {
    if (!this.resolvedConfig) return update();
    try {
      return await this.configurationStore.withNativeWriteLock(update);
    } catch (error) {
      if (error instanceof TeambitionStoreLockError) {
        throw new PanelTeambitionError('TB_CONFIGURATION_STORE_LOCK_BUSY', 503);
      }
      throw error;
    }
  }

  /** True when at least one configured team is Teambition-integrated. */
  hasIntegratedTeams(): boolean {
    if (!this.resolvedConfig) return false;
    if (this.configurationStore.hasActiveTeams()) return true;
    for (const scope of this.resolvedConfig.teamScopes.values()) {
      if (scope.defaultProjectId) return true;
    }
    return false;
  }

  async start(caller: TeambitionCaller): Promise<
    | TeambitionConnectionView
    | { authorization_url: string; browserToken: string }
  > {
    const memhubUserId = await this.authenticateTeamMember(caller);
    const scope = this.teamScope(caller.teamId, memhubUserId, caller.instanceId);
    if (!scope || !this.resolvedConfig) return { configured: false, connected: false };
    const record = this.configurationStore.get(caller.instanceId, caller.teamId);

    this.prunePending();
    const state = randomBytes(32).toString('base64url');
    const browserToken = randomBytes(32).toString('base64url');
    const codeVerifier = randomBytes(64).toString('base64url');
    const codeChallenge = createHash('sha256')
      .update(codeVerifier)
      .digest('base64url');
    const authorizationUrl = new URL(this.resolvedConfig.authorizationUrl);
    authorizationUrl.search = new URLSearchParams({
      response_type: 'code',
      client_id: this.resolvedConfig.clientId,
      redirect_uri: this.resolvedConfig.callbackUrl,
      scope: this.requestedScopes().join(' '),
      state,
      resource: this.resolvedConfig.mcpUrl,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
    }).toString();

    const key = teambitionGrantKey({
      instanceId: caller.instanceId,
      teamId: caller.teamId,
      memhubUserId,
    });
    const pending: PendingAuthorization = {
      browserHash: hashToken(browserToken),
      instanceId: caller.instanceId,
      teamId: caller.teamId,
      memhubUserId,
      userKey: caller.userKey,
      organizationId: scope.organizationId,
      projectIds: [...scope.projectIds],
      callbackUrl: this.resolvedConfig.callbackUrl,
      codeVerifier,
      expiresAt: this.now() + this.config.stateTtlSeconds * 1000,
      epoch: this.authorizationEpochs.get(key) ?? 0,
      associationGeneration: record ? associationGeneration(record) : null,
    };
    this.pending.set(hashToken(state), pending);
    if (this.pending.size > MAX_PENDING) {
      const oldest = [...this.pending.entries()]
        .sort((left, right) => left[1].expiresAt - right[1].expiresAt)[0];
      if (oldest) this.pending.delete(oldest[0]);
    }
    return { authorization_url: authorizationUrl.toString(), browserToken };
  }

  async callback(input: TeambitionCallbackInput): Promise<{ location: string }> {
    let phase:
      | 'configuration'
      | 'request'
      | 'browser_binding'
      | 'issuer'
      | 'callback_configuration'
      | 'membership'
      | 'team_scope'
      | 'token_exchange'
      | 'identity'
      | 'authorization_epoch'
      | 'grant_persist'
      | 'complete' = 'configuration';
    let tokenScope: TeambitionTokenScopeStatus | undefined;
    try {
      if (!this.resolvedConfig || !this.config.enabled) throw requestError('disabled');
      phase = 'request';
      const stateKey = validOpaqueValue(input.state, 256)
        ? hashToken(input.state)
        : null;
      if (
        stateKey &&
        (this.candidatePending.has(stateKey) || this.candidateStateIndex.has(stateKey))
      ) {
        return this.completeCandidateCallback(input, stateKey);
      }
      if (input.error) throw requestError('authorization_denied');
      if (!validOpaqueValue(input.state, 256) || !validOpaqueValue(input.code, 8192)) {
        throw requestError('invalid_callback');
      }
      phase = 'browser_binding';
      const pending = this.pending.get(stateKey!);
      if (
        !pending ||
        pending.expiresAt <= this.now() ||
        !input.browserToken ||
        !hashesEqual(pending.browserHash, hashToken(input.browserToken))
      ) {
        this.pending.delete(stateKey!);
        throw requestError('browser_binding_required');
      }
      // Consume before any network call. A failed exchange requires a fresh start.
      this.pending.delete(stateKey!);
      phase = 'issuer';
      if (input.iss !== undefined && input.iss !== this.resolvedConfig.issuer) {
        throw requestError('issuer_mismatch');
      }
      phase = 'callback_configuration';
      if (
        pending.callbackUrl !== this.resolvedConfig.callbackUrl ||
        pending.epoch !== (this.authorizationEpochs.get(teambitionGrantKey(pending)) ?? 0)
      ) {
        throw requestError('authorization_changed');
      }
      phase = 'membership';
      await this.authenticateTeamMember({
        instanceId: pending.instanceId,
        userKey: pending.userKey,
        teamId: pending.teamId,
      }, pending.memhubUserId);
      phase = 'team_scope';
      const currentScope = this.teamScope(
        pending.teamId,
        pending.memhubUserId,
        pending.instanceId,
      );
      if (
        !currentScope ||
        currentScope.organizationId !== pending.organizationId ||
        !sameStrings(currentScope.projectIds, pending.projectIds)
      ) {
        throw requestError('scope_changed');
      }

      phase = 'token_exchange';
      const tokenSet = await this.exchangeAuthorizationCode(input.code!, pending);
      tokenScope = tokenSet.scopeStatus;
      phase = 'identity';
      const identity = await this.verifyTeambitionUser(
        tokenSet.accessToken,
        currentScope.organizationId,
      );
      phase = 'authorization_epoch';
      phase = 'grant_persist';
      await this.collaboration.withTeamSourceLock(pending, () =>
        this.withNativeWriteLock(() => {
          const lockedScope = this.teamScope(
            pending.teamId,
            pending.memhubUserId,
            pending.instanceId,
          );
          if (
            !lockedScope ||
            lockedScope.organizationId !== pending.organizationId ||
            !sameStrings(lockedScope.projectIds, pending.projectIds)
          ) {
            throw requestError('scope_changed');
          }
          this.assertPendingAssociationGeneration(pending);
          this.assertPendingEpoch(pending);
          this.saveGrant({
            instanceId: pending.instanceId,
            teamId: pending.teamId,
            memhubUserId: pending.memhubUserId,
            organizationId: lockedScope.organizationId,
            tbUserId: identity.userId,
            tokenSet,
          });
          this.advanceAuthorizationEpoch(pending);
        }),
      );
      phase = 'complete';
      return { location: `${WORKBENCH_PATH}?teambition=connected` };
    } catch (err) {
      const diagnostic = err instanceof PanelTeambitionError ? err.diagnostic : undefined;
      const reason = err instanceof PanelTeambitionError ? err.callbackReason : 'request_failed';
      const scope = tokenScope ?? diagnostic?.tokenScope;
      this.logger.warn('Teambition personal authorization callback failed', {
        phase,
        reason,
        ...(diagnostic ? { stage: diagnostic.stage } : {}),
        ...(diagnostic?.httpStatus !== undefined ? { httpStatus: diagnostic.httpStatus } : {}),
        ...(scope ? { tokenScope: scope } : {}),
      });
      return { location: `${WORKBENCH_PATH}?teambition=error&reason=${reason}` };
    }
  }

  private async completeCandidateCallback(
    input: TeambitionCallbackInput,
    stateKey: string,
  ): Promise<{ location: string }> {
    let phase:
      | 'configuration'
      | 'browser_binding'
      | 'authorization_changed'
      | 'issuer'
      | 'callback_configuration'
      | 'membership'
      | 'token_exchange'
      | 'identity'
      | 'project'
      | 'complete' = 'configuration';
    let pending: PendingCandidateAuthorization | undefined;
    try {
      if (!this.resolvedConfig || !this.config.enabled) throw requestError('disabled');
      phase = 'browser_binding';
      const found = this.candidatePending.get(stateKey);
      if (!found) throw requestError('authorization_changed');
      pending = found;
      if (input.error) {
        this.candidatePending.delete(stateKey);
        throw requestError('authorization_denied');
      }
      if (
        pending.expiresAt <= this.now() ||
        !input.browserToken ||
        !hashesEqual(pending.browserHash, hashToken(input.browserToken))
      ) {
        this.candidatePending.delete(stateKey);
        throw requestError('browser_binding_required');
      }
      // Consume before any network call. A failed exchange requires a fresh start.
      this.candidatePending.delete(stateKey);
      phase = 'authorization_changed';
      this.assertCandidateCurrent(pending);
      phase = 'issuer';
      if (input.iss !== undefined && input.iss !== this.resolvedConfig.issuer) {
        throw requestError('issuer_mismatch');
      }
      phase = 'callback_configuration';
      if (pending.callbackUrl !== this.resolvedConfig.callbackUrl) {
        throw requestError('authorization_changed');
      }
      phase = 'membership';
      const caller = {
        instanceId: pending.instanceId,
        userKey: pending.userKey,
        teamId: pending.teamId,
      };
      await this.requireTeamManager(caller, pending.memhubUserId);
      phase = 'token_exchange';
      const tokenSet = await this.exchangeAuthorizationCode(
        input.code!,
        pending,
        TEAMBITION_READ_SCOPES,
      );
      phase = 'identity';
      const identity = await this.verifyTeambitionUser(
        tokenSet.accessToken,
        pending.requestedOrganizationId ?? undefined,
      );
      phase = 'project';
      const project = await this.readCandidateProject(pending, identity, tokenSet);
      phase = 'authorization_changed';
      this.assertCandidateCurrent(pending);
      await this.requireTeamManager(caller, pending.memhubUserId);
      this.assertCandidateCurrent(pending);
      if (pending.expiresAt <= this.now()) {
        throw requestError('authorization_changed');
      }
      const record = this.candidates.get(pending.candidateId);
      if (!record) throw requestError('authorization_changed');
      const expiresAt = Math.min(this.now() + 3_600_000, tokenSet.expiresAt);
      this.candidates.set(pending.candidateId, {
        ...record,
        status: 'validated',
        project,
        expiresAt,
        validatedAt: new Date(this.now()).toISOString(),
        failure: null,
        tokenSet,
        tbUserId: identity.userId,
      });
      phase = 'complete';
      return {
        location: `${WORKBENCH_PATH}?teambition=candidate&candidate_id=${encodeURIComponent(pending.candidateId)}&outcome=validated`,
      };
    } catch (err) {
      const failure = candidateFailureFor(err);
      const rejected = !pending ||
        (failure.code === 'AUTHORIZATION_CHANGED' && phase !== 'membership');
      if (!rejected && pending && this.isCandidateCurrent(pending)) {
        this.saveCandidateFailure(pending, failure);
      }
      const diagnostic = err instanceof PanelTeambitionError ? err.diagnostic : undefined;
      this.logger.warn('Teambition candidate authorization callback failed', {
        phase,
        reason: failure.code,
        ...(diagnostic ? { stage: diagnostic.stage } : {}),
        ...(diagnostic?.httpStatus !== undefined ? { httpStatus: diagnostic.httpStatus } : {}),
      });
      if (rejected) {
        return {
          location: `${WORKBENCH_PATH}?teambition=candidate&outcome=rejected&reason=authorization_changed`,
        };
      }
      if (!pending) {
        return {
          location: `${WORKBENCH_PATH}?teambition=candidate&outcome=rejected&reason=authorization_changed`,
        };
      }
      return {
        location: `${WORKBENCH_PATH}?teambition=candidate&candidate_id=${encodeURIComponent(pending.candidateId)}&outcome=failed&reason=${failure.code}`,
      };
    }
  }

  async disconnect(caller: TeambitionCaller): Promise<
    TeambitionConnectionView & { remote_revoked: boolean }
  > {
    const memhubUserId = await this.authenticateTeamMember(caller);
    const scope = this.teamScope(caller.teamId, memhubUserId, caller.instanceId);
    if (!scope) return { configured: false, connected: false, remote_revoked: true };
    this.advanceAuthorizationEpoch({
      instanceId: caller.instanceId,
      teamId: caller.teamId,
      memhubUserId,
    });
    const loaded = this.readStoredGrant(scope);
    if (!loaded) return { configured: true, connected: false, remote_revoked: true };

    this.grantStore.delete(loaded.record.key, loaded.record.grantId);
    let remoteRevoked = true;
    try {
      await this.revokeToken(
        loaded.secret.refreshToken ?? loaded.secret.accessToken,
        this.resolvedConfig!,
        loaded.secret.refreshToken ? 'refresh_token' : 'access_token',
      );
    } catch {
      // Local isolation is effective even when the authorization server cannot be reached.
      remoteRevoked = false;
      this.logger.warn('Teambition local grant removed; remote revocation was not confirmed');
    }
    return { configured: true, connected: false, remote_revoked: remoteRevoked };
  }

  async listProjects(caller: TeambitionCaller, projectId?: string): Promise<{ items: unknown[] }> {
    const query = await this.authorizedQuery(caller);
    const projectIds = projectId
      ? [this.authorizedProjectId(query.scope, projectId)]
      : query.scope.defaultProjectId
        ? [query.scope.defaultProjectId]
        : query.scope.projectIds;
    const items: unknown[] = [];
    for (const id of projectIds) {
      items.push(await query.service.getProject(id));
    }
    return { items };
  }

  async listTasks(
    caller: TeambitionCaller,
    input: { projectId: string; pageSize?: number; pageToken?: string },
  ): Promise<unknown> {
    const query = await this.authorizedQuery(caller);
    this.authorizedProjectId(query.scope, input.projectId);
    return query.service.listTasks(input.projectId, {
      ...(input.pageSize === undefined ? {} : { pageSize: input.pageSize }),
      ...(input.pageToken === undefined ? {} : { pageToken: input.pageToken }),
    });
  }

  async getTask(caller: TeambitionCaller, taskId: string, projectId?: string): Promise<unknown> {
    const query = await this.authorizedQuery(caller);
    if (projectId) this.authorizedProjectId(query.scope, projectId);
    const task = await query.service.getTask(taskId) as { projectId?: unknown } | null;
    if (!task || typeof task !== 'object' || typeof task.projectId !== 'string') {
      throw new PanelTeambitionError('TB_MCP_INVALID_RESPONSE', 502);
    }
    if (projectId && task.projectId !== projectId) {
      throw new PanelTeambitionError('TB_TASK_PROJECT_MISMATCH', 409);
    }
    return task;
  }

  /**
   * Bind one Teambition task for the caller's own Agent. The live task must
   * still carry the listed `updated` value; only then is the stable team-level
   * task_id mapped. Repeating the call is idempotent and merges the Agent link.
   */
  async bind(caller: TeambitionCaller, input: TeambitionBindInput): Promise<TeambitionBoundTaskView> {
    this.requireConfiguredScope(caller);
    const memhubUserId = await this.authenticateTeamMember(caller);
    const scope = this.scopeFor(caller, memhubUserId);
    this.authorizedProjectId(scope, input.projectId);
    await this.assertOwnedAgent(caller, memhubUserId, input.agentId);
    const query = await this.authorizedQuery(caller);
    const detail = await this.readTask(query.scope, query.service, input.externalId, {
      taskId: input.externalId,
      projectId: input.projectId,
      updated: input.updated,
    });
    this.assertGrantUnchanged(query.scope, query.authorization);
    const now = new Date(this.now()).toISOString();
    const record = await this.bindingStore.upsert({
      instanceId: caller.instanceId,
      teamId: caller.teamId,
      organizationId: scope.organizationId,
      projectId: input.projectId,
      externalId: input.externalId,
      userId: memhubUserId,
      agentId: input.agentId,
      tbUserId: query.authorization.tbUserId,
      updated: detail.updated ?? input.updated,
      now,
    });
    const link = record.links.find(
      (item) => item.userId === memhubUserId && item.agentId === input.agentId,
    );
    if (!link) throw new PanelTeambitionError('TB_BINDING_STORE_INVALID', 500);
    if (input.sessionId) {
      await this.collaboration.recordSession({
        taskId: record.taskId,
        teamId: record.teamId,
        userId: memhubUserId,
        agentId: input.agentId,
        sessionId: input.sessionId,
      });
    }
    return boundTaskView(record, link, detail, false);
  }

  /**
   * Restore a bound task for a session. Authorization, team membership, Agent
   * ownership and the stored user/Agent link are verified again on every call,
   * the link must belong to the TB account behind the current authorization,
   * and the content comes from the caller's own live read-back.
   */
  async context(caller: TeambitionCaller, input: TeambitionContextInput): Promise<TeambitionBoundTaskView> {
    this.requireConfiguredScope(caller);
    const memhubUserId = await this.authenticateTeamMember(caller);
    const record = this.bindingStore.get(input.taskId);
    if (
      !record ||
      record.instanceId !== caller.instanceId ||
      record.teamId !== caller.teamId
    ) {
      throw new PanelTeambitionError('TB_BINDING_NOT_FOUND', 404);
    }
    const link = record.links.find(
      (item) => item.userId === memhubUserId && item.agentId === input.agentId,
    );
    if (!link) throw new PanelTeambitionError('TB_AGENT_NOT_BOUND', 403);
    await this.assertOwnedAgent(caller, memhubUserId, input.agentId);
    const query = await this.authorizedQuery(caller);
    if (link.tbUserId !== query.authorization.tbUserId) {
      // A different TB account authorized after a disconnect must bind again explicitly.
      throw new PanelTeambitionError('TB_BINDING_IDENTITY_CHANGED', 403);
    }
    const scope = this.scopeFor(caller, memhubUserId);
    this.authorizedProjectId(scope, record.projectId);
    if (record.organizationId !== scope.organizationId) {
      throw new PanelTeambitionError('TB_SCOPE_NOT_AUTHORIZED', 403);
    }
    const detail = await this.readTask(query.scope, query.service, record.externalId);
    if (detail.projectId !== record.projectId) {
      throw new PanelTeambitionError('TB_BINDING_STALE', 409);
    }
    this.assertGrantUnchanged(query.scope, query.authorization);
    if (input.sessionId) {
      await this.collaboration.recordSession({
        taskId: record.taskId,
        teamId: record.teamId,
        userId: memhubUserId,
        agentId: input.agentId,
        sessionId: input.sessionId,
      });
    }
    return boundTaskView(record, link, detail, detail.updated !== link.updated);
  }

  /**
   * Resolve a historical task-* identity through the migration mapping and
   * create the caller's own user/Agent link, so the next `context` call for
   * the returned task-tb- ID succeeds. The order is deliberate: team
   * membership, Agent ownership and personal authorization come first; only
   * then is the mapping consulted, so an unmapped identity is not revealed to
   * a caller who has no access. The Teambition task is read back live and
   * must still be in the mapped project before anything is persisted.
   */
  async resolve(caller: TeambitionCaller, input: TeambitionResolveInput): Promise<TeambitionResolvedTaskView> {
    this.requireConfiguredScope(caller);
    if (!LEGACY_TASK_ID_PATTERN.test(input.taskId)) {
      throw new PanelTeambitionError('TB_LEGACY_TASK_ID_INVALID', 400);
    }
    const memhubUserId = await this.authenticateTeamMember(caller);
    await this.assertOwnedAgent(caller, memhubUserId, input.agentId);
    const query = await this.authorizedQuery(caller);
    let migration: TeambitionMigrationStore | null;
    try {
      migration = this.loadMigrationStore(caller.instanceId);
    } catch (err) {
      if (!(err instanceof TeambitionMigrationError)) throw err;
      throw new PanelTeambitionError('TB_MIGRATION_INVALID', 503, 'request_failed', {
        reason: err.message,
      });
    }
    const link = migration?.get(caller.teamId, input.taskId) ?? null;
    if (!link) throw new PanelTeambitionError('TB_LEGACY_TASK_NOT_MAPPED', 404);
    if (link.organizationId !== query.scope.organizationId) {
      throw new PanelTeambitionError('TB_SCOPE_NOT_AUTHORIZED', 403);
    }
    this.authorizedProjectId(query.scope, link.projectId);
    let detail: TeambitionTaskDetail;
    try {
      detail = await this.readTask(query.scope, query.service, link.tbTaskId, {
        taskId: link.tbTaskId,
        projectId: link.projectId,
      });
    } catch (err) {
      const normalized = normalizeTeambitionError(err);
      // The mapping is only as good as the live task it points to. A missing,
      // archived or moved task is a stale mapping, never a reason to fall back.
      if (
        normalized instanceof PanelTeambitionError &&
        ['TB_TASK_NOT_FOUND', 'TB_TASK_UNAVAILABLE', 'TB_DETAIL_MISMATCH'].includes(normalized.code)
      ) {
        throw new PanelTeambitionError('TB_MIGRATION_TARGET_UNAVAILABLE', 409);
      }
      throw normalized;
    }
    if (detail.projectId !== link.projectId) {
      throw new PanelTeambitionError('TB_MIGRATION_TARGET_UNAVAILABLE', 409);
    }
    this.assertGrantUnchanged(query.scope, query.authorization);
    const now = new Date(this.now()).toISOString();
    const record = await this.bindingStore.upsert({
      instanceId: caller.instanceId,
      teamId: caller.teamId,
      organizationId: query.scope.organizationId,
      projectId: link.projectId,
      externalId: link.tbTaskId,
      userId: memhubUserId,
      agentId: input.agentId,
      tbUserId: query.authorization.tbUserId,
      updated: detail.updated ?? '',
      now,
      legacyTaskId: link.memhubTaskId,
    });
    if (!record.links.some((item) => item.userId === memhubUserId && item.agentId === input.agentId)) {
      throw new PanelTeambitionError('TB_BINDING_STORE_INVALID', 500);
    }
    if (input.sessionId) {
      await this.collaboration.recordSession({
        taskId: record.taskId,
        teamId: record.teamId,
        userId: memhubUserId,
        agentId: input.agentId,
        sessionId: input.sessionId,
      });
    }
    return {
      task_id: record.taskId,
      project_id: record.projectId,
      external_id: record.externalId,
      legacy_task_id: link.memhubTaskId,
    };
  }

  /** Shared contract used by Core. It never searches for another user's or team's grant. */
  async resolveGrant(scope: PanelTeambitionScope): Promise<TeambitionQueryGrant | null> {
    this.assertConfiguredScope(scope);
    const loaded = await this.loadGrant(scope);
    return loaded?.grant ?? null;
  }

  /** Re-authenticates a caller without requiring a Teambition grant. */
  async authenticateMember(caller: TeambitionCaller): Promise<string> {
    return this.authenticateTeamMember(caller);
  }

  /**
   * Personal access for a collaboration request. The write transport exists
   * only when Panel writes are enabled and this personal grant holds
   * `task:write`, so neither a read-only deployment nor a read-only grant can
   * write even if a caller asks for a write operation.
   */
  async authorizedAccess(caller: TeambitionCaller): Promise<TeambitionAuthorizedAccess> {
    const loaded = await this.loadAuthorized(caller);
    const authorization = loaded.authorization;
    const write = this.config.writeEnabled && !!loaded.grant.writeTransport;
    return {
      caller,
      memhubUserId: loaded.memhubUserId,
      scope: loaded.scope,
      query: loaded.service,
      authorization,
      write,
      callTool: async (tool, args) => {
        if (!this.config.writeEnabled) {
          throw new PanelTeambitionError('TB_WRITE_DISABLED', 503);
        }
        if (!loaded.grant.writeTransport) {
          throw new PanelTeambitionError('TB_WRITE_REAUTH_REQUIRED', 403);
        }
        return loaded.grant.writeTransport.call(tool, args);
      },
      callReadTool: (tool, args) => loaded.grant.transport.call(tool, args),
      assertAgentOwned: (agentId) => this.assertOwnedAgent(caller, loaded.memhubUserId, agentId),
      readTask: (taskId, expected) =>
        this.readTask(loaded.scope, loaded.service, taskId, expected),
      binding: (taskId) => this.bindingStore.get(taskId),
      upsertBinding: (input) => this.bindingStore.upsert(input),
      projectAllowed: (projectId) => {
        this.authorizedProjectId(loaded.scope, projectId);
      },
      grantIdentity: () => authorization,
      teamManagement: () => this.readTeamManagement(caller, loaded.memhubUserId),
      assertGrantUnchanged: () => this.assertGrantUnchanged(loaded.scope, authorization),
      assertSourceUnchanged: () => this.assertConfiguredScope(loaded.scope),
    };
  }

  private requireConfiguredScope(caller: TeambitionCaller): void {
    if (!this.teamScope(caller.teamId, '', caller.instanceId)) {
      throw new PanelTeambitionError('TB_NOT_CONFIGURED', 503);
    }
  }

  private scopeFor(caller: TeambitionCaller, memhubUserId: string): PanelTeambitionScope {
    const scope = this.teamScope(caller.teamId, memhubUserId, caller.instanceId);
    if (!scope) throw new PanelTeambitionError('TB_NOT_CONFIGURED', 503);
    return scope;
  }

  /** The Agent must be active, in this team and owned by the authenticated user. */
  private async assertOwnedAgent(
    caller: TeambitionCaller,
    memhubUserId: string,
    agentId: string,
  ): Promise<void> {
    const result = await this.metaKernel.invoke('agent/get', { agent_id: agentId }, this.callContext(caller));
    const agent = result.code === 0 && result.data && typeof result.data === 'object'
      ? result.data as Record<string, unknown>
      : null;
    if (
      !agent ||
      agent.agent_id !== agentId ||
      agent.team_id !== caller.teamId ||
      agent.owner_user_id !== memhubUserId ||
      agent.status !== 'active'
    ) {
      throw new PanelTeambitionError('TB_AGENT_NOT_OWNED', 403);
    }
  }

  private async readTask(
    scope: PanelTeambitionScope,
    service: TeambitionQueryService,
    taskId: string,
    expected?: TeambitionTaskSnapshot,
  ): Promise<TeambitionTaskDetail> {
    let detail: unknown;
    try {
      detail = await service.getTask(taskId, expected);
    } catch (err) {
      const normalized = normalizeTeambitionError(err);
      // A 401 during the read-back removes the grant through the transport
      // callback. Report the lost authorization instead of an upstream failure.
      if (
        normalized instanceof PanelTeambitionError &&
        normalized.code === 'TB_UPSTREAM_ERROR' &&
        !this.grantStore.get(teambitionGrantKey(scope))
      ) {
        throw new PanelTeambitionError('TB_AUTH_REJECTED', 403);
      }
      throw normalized;
    }
    if (!detail || typeof detail !== 'object' || typeof (detail as TeambitionTaskDetail).projectId !== 'string') {
      throw new PanelTeambitionError('TB_MCP_INVALID_RESPONSE', 502);
    }
    return detail as TeambitionTaskDetail;
  }

  /**
   * A local disconnect or re-authorization during the read-back is invisible
   * to the upstream token. The stored authorization must still be the one the
   * read-back used before anything is persisted or returned.
   */
  private assertGrantUnchanged(
    scope: PanelTeambitionScope,
    expected: TeambitionAuthorizationIdentity,
  ): void {
    const loaded = this.readStoredGrant(scope);
    if (!loaded) throw new PanelTeambitionError('TB_NOT_CONNECTED', 403);
    if (
      loaded.secret.tbUserId !== expected.tbUserId ||
      loaded.record.createdAt !== expected.createdAt
    ) {
      throw new PanelTeambitionError('TB_GRANT_CHANGED', 409);
    }
  }

  private async authorizedQuery(caller: TeambitionCaller): Promise<{
    scope: PanelTeambitionScope;
    service: TeambitionQueryService;
    authorization: TeambitionAuthorizationIdentity;
  }> {
    const loaded = await this.loadAuthorized(caller);
    return {
      scope: loaded.scope,
      service: loaded.service,
      authorization: loaded.authorization,
    };
  }

  private async loadAuthorized(caller: TeambitionCaller): Promise<{
    memhubUserId: string;
    scope: PanelTeambitionScope;
    service: TeambitionQueryService;
    authorization: TeambitionAuthorizationIdentity;
    grant: TeambitionQueryGrant;
  }> {
    const memhubUserId = await this.authenticateTeamMember(caller);
    const scope = this.teamScope(caller.teamId, memhubUserId, caller.instanceId);
    if (!scope) throw new PanelTeambitionError('TB_NOT_CONFIGURED', 503);
    const loaded = await this.loadGrant(scope);
    if (!loaded) throw new PanelTeambitionError('TB_NOT_CONNECTED', 403);
    const factory = await this.getQueryFactory();
    const service = await factory(scope, async () => loaded.grant);
    let actualUser;
    try {
      actualUser = await service.whoAmI();
    } catch (err) {
      if (
        err &&
        typeof err === 'object' &&
        'code' in err &&
        (['tb_user_mismatch', 'tb_org_mismatch', 'tb_user_disabled'].includes(String(err.code)) ||
          (String(err.code) === 'tb_upstream_error' && !this.grantStore.get(loaded.record.key)))
      ) {
        this.grantStore.delete(loaded.record.key, loaded.record.grantId);
        throw new PanelTeambitionError('TB_AUTH_REJECTED', 403);
      }
      throw err;
    }
    if (actualUser.userId !== loaded.secret.tbUserId) {
      this.grantStore.delete(loaded.record.key, loaded.record.grantId);
      throw new PanelTeambitionError('TB_USER_MISMATCH', 403);
    }
    return {
      memhubUserId,
      scope,
      service,
      authorization: { tbUserId: loaded.secret.tbUserId, createdAt: loaded.record.createdAt },
      grant: loaded.grant,
    };
  }

  private async loadGrant(scope: PanelTeambitionScope): Promise<LoadedGrant | null> {
    const loaded = this.readStoredGrant(scope);
    if (!loaded) return null;
    if (loaded.secret.expiresAt > this.now() + REFRESH_AHEAD_MS) return loaded;
    if (!loaded.secret.refreshToken) {
      this.grantStore.delete(loaded.record.key, loaded.record.grantId);
      return null;
    }
    if (!this.resolvedConfig) return null;
    let tokenSet: TokenSet;
    try {
      tokenSet = await this.refreshToken(
        loaded.secret.refreshToken,
        this.resolvedConfig,
        loaded.secret.scopes,
      );
    } catch (err) {
      if (err instanceof PanelTeambitionError && err.code === 'TB_NOT_CONNECTED') {
        this.grantStore.delete(loaded.record.key, loaded.record.grantId);
        return null;
      }
      throw err;
    }
    const updatedSecret: TeambitionGrantSecret = {
      ...loaded.secret,
      accessToken: tokenSet.accessToken,
      refreshToken: tokenSet.refreshToken ?? loaded.secret.refreshToken,
      expiresAt: tokenSet.expiresAt,
      scopes: tokenSet.scopes,
    };
    const identity = await this.verifyTeambitionUser(
      updatedSecret.accessToken,
      updatedSecret.organizationId,
    );
    if (identity.userId !== loaded.secret.tbUserId) {
      this.grantStore.delete(loaded.record.key, loaded.record.grantId);
      throw new PanelTeambitionError('TB_USER_MISMATCH', 403);
    }
    const record = this.createGrantRecord(updatedSecret, loaded.record.createdAt);
    try {
      this.grantStore.save(record, loaded.record.grantId);
    } catch {
      throw new PanelTeambitionError('TB_GRANT_CHANGED', 409);
    }
    return {
      record,
      secret: updatedSecret,
      grant: this.queryGrant(record.key, updatedSecret, record.grantId),
    };
  }

  private readStoredGrant(scope: PanelTeambitionScope): LoadedGrant | null {
    const key = teambitionGrantKey(scope);
    const record = this.grantStore.get(key);
    if (!record) return null;
    let secret: TeambitionGrantSecret;
    try {
      secret = JSON.parse(
        decryptSecret(record.encryptedGrant, this.config.secret),
      ) as TeambitionGrantSecret;
      assertGrantSecret(secret, scope, record);
    } catch {
      this.grantStore.delete(key, record.grantId);
      this.logger.warn('Teambition rejected an invalid personal grant');
      return null;
    }
    if (record.organizationId !== scope.organizationId) {
      this.grantStore.delete(key, record.grantId);
      return null;
    }
    return { record, secret, grant: this.queryGrant(key, secret, record.grantId) };
  }

  private queryGrant(
    key: string,
    secret: TeambitionGrantSecret,
    grantId: string,
  ): TeambitionQueryGrant {
    if (!this.resolvedConfig) throw new PanelTeambitionError('TB_NOT_CONFIGURED', 503);
    const transport = new OfficialTeambitionMcpTransport({
      endpoint: this.resolvedConfig.mcpUrl,
      accessToken: secret.accessToken,
      fetch: this.fetchImpl,
      timeoutMs: this.resolvedConfig.timeoutMs,
      onAuthorizationRejected: () => this.grantStore.delete(key, grantId),
    });
    // Both gates are required: the deployment must enable writes and the
    // personal grant must actually hold task:write. An older read-only grant
    // never gains write access from a configuration change or a refresh.
    const writeTransport = this.config.writeEnabled && this.grantCanWrite(secret)
      ? new OfficialTeambitionMcpTransport({
          endpoint: this.resolvedConfig.mcpUrl,
          accessToken: secret.accessToken,
          fetch: this.fetchImpl,
          timeoutMs: this.resolvedConfig.timeoutMs,
          onAuthorizationRejected: () => this.grantStore.delete(key, grantId),
          allowedTools: new Set([
            ...TEAMBITION_READ_ONLY_TOOLS,
            ...TEAMBITION_WRITE_TOOLS,
            // An upload credential is only reachable when attachment writes
            // are enabled for this deployment.
            ...(this.config.attachmentWriteEnabled ? TEAMBITION_ATTACHMENT_WRITE_TOOLS : []),
          ]),
        })
      : undefined;
    return {
      tbUserId: secret.tbUserId,
      scopes: [...secret.scopes],
      transport: { call: (tool, args) => transport.call(tool, args) },
      ...(writeTransport
        ? { writeTransport: { call: (tool, args) => writeTransport.call(tool, args) } }
        : {}),
    };
  }

  private async exchangeAuthorizationCode(
    code: string,
    pending: Pick<PendingAuthorization, 'callbackUrl' | 'codeVerifier'>,
    requestedScopes: readonly string[] = this.requestedScopes(),
  ): Promise<TokenSet> {
    if (!this.resolvedConfig) throw requestError('disabled');
    try {
      const body = new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: pending.callbackUrl,
        client_id: this.resolvedConfig.clientId,
        code_verifier: pending.codeVerifier,
        resource: this.resolvedConfig.mcpUrl,
        scope: requestedScopes.join(' '),
      });
      return await this.requestTokens(
        this.resolvedConfig.tokenUrl,
        body,
        this.resolvedConfig,
        requestedScopes,
      );
    } catch (err) {
      throw requestError(
        'exchange_failed',
        err instanceof PanelTeambitionError ? err.diagnostic : undefined,
      );
    }
  }

  /**
   * A refresh asks only for the scopes the grant already holds, so a renewal
   * can never add `task:write`. The response is validated against the same
   * list; Teambition may narrow it, which then removes the write transport.
   */
  private async refreshToken(
    refreshToken: string,
    config: ResolvedTeambitionConfig,
    grantedScopes: readonly string[],
  ): Promise<TokenSet> {
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: config.clientId,
      scope: grantedScopes.join(' '),
    });
    try {
      return await this.requestTokens(config.tokenUrl, body, config, grantedScopes);
    } catch (err) {
      if (err instanceof PanelTeambitionError && err.code === 'TB_OAUTH_REJECTED') {
        throw new PanelTeambitionError('TB_NOT_CONNECTED', 403);
      }
      throw err;
    }
  }

  private async requestTokens(
    endpoint: string,
    body: URLSearchParams,
    config: ResolvedTeambitionConfig,
    requestedScopes: readonly string[],
  ): Promise<TokenSet> {
    let response: Response;
    try {
      response = await this.fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Accept': 'application/json',
        },
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(config.timeoutMs),
      });
    } catch {
      throw new PanelTeambitionError(
        'TB_UPSTREAM_UNAVAILABLE',
        502,
        'request_failed',
        null,
        { stage: 'token_http', httpStatus: 'no_response' },
      );
    }
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(await readLimitedResponse(response)) as Record<string, unknown>;
    } catch {
      throw new PanelTeambitionError(
        'TB_UPSTREAM_UNAVAILABLE',
        502,
        'request_failed',
        null,
        { stage: 'token_response', httpStatus: response.status },
      );
    }
    if (!response.ok || payload.error) {
      throw new PanelTeambitionError(
        'TB_OAUTH_REJECTED',
        403,
        'request_failed',
        null,
        {
          stage: response.ok ? 'token_response' : 'token_http',
          httpStatus: response.status,
        },
      );
    }
    const tokenType = payload.token_type;
    if (tokenType !== undefined && (typeof tokenType !== 'string' || tokenType.toLowerCase() !== 'bearer')) {
      throw invalidTokenResponse(response.status);
    }
    const accessToken = payload.access_token;
    const expiresIn = payload.expires_in;
    if (
      !validOpaqueValue(accessToken, MAX_TOKEN_LENGTH) ||
      typeof expiresIn !== 'number' ||
      !Number.isFinite(expiresIn) ||
      expiresIn <= 0 ||
      expiresIn > 10 * 365 * 24 * 60 * 60
    ) {
      throw invalidTokenResponse(response.status);
    }
    const refreshToken = payload.refresh_token === undefined
      ? null
      : payload.refresh_token;
    if (refreshToken !== null && !validOpaqueValue(refreshToken, MAX_TOKEN_LENGTH)) {
      throw invalidTokenResponse(response.status);
    }
    const scopeStatus = classifyTeambitionTokenScopes(payload.scope, requestedScopes);
    if (['invalid_shape', 'invalid_grant', 'exceeds_request'].includes(scopeStatus)) {
      throw new PanelTeambitionError(
        'TB_OAUTH_SCOPE_INVALID',
        403,
        'request_failed',
        null,
        { stage: 'token_scope', httpStatus: response.status, tokenScope: scopeStatus },
      );
    }
    const scopes = parseTeambitionTokenScopes(payload.scope, requestedScopes);
    return {
      accessToken: accessToken!,
      refreshToken,
      expiresAt: this.now() + expiresIn * 1000,
      scopes,
      scopeStatus,
    };
  }

  private async verifyTeambitionUser(
    accessToken: string,
    organizationId?: string,
  ): Promise<{ userId: string; organizationId: string }> {
    if (!this.resolvedConfig) throw requestError('disabled');
    const transport = new OfficialTeambitionMcpTransport({
      endpoint: this.resolvedConfig.mcpUrl,
      accessToken,
      fetch: this.fetchImpl,
      timeoutMs: this.resolvedConfig.timeoutMs,
      onAuthorizationRejected: () => undefined,
    });
    try {
      const user = readTeambitionUser(await transport.call('teambition.user.me', {}));
      if (organizationId !== undefined && user.organizationId !== organizationId) {
        throw requestError('organization_mismatch');
      }
      return user;
    } catch (err) {
      const diagnostic = err instanceof PanelTeambitionError ? err.diagnostic : undefined;
      if (err instanceof PanelTeambitionError && err.callbackReason !== 'request_failed') throw err;
      if (err instanceof PanelTeambitionError && err.status === 403) {
        throw requestError('identity_rejected', diagnostic);
      }
      throw requestError('identity_unavailable', diagnostic);
    }
  }

  private async revokeToken(
    token: string,
    config: ResolvedTeambitionConfig,
    tokenTypeHint: string,
  ): Promise<void> {
    let response: Response;
    try {
      response = await this.fetchImpl(config.revocationUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Accept': 'application/json',
        },
        body: new URLSearchParams({
          token,
          token_type_hint: tokenTypeHint,
          client_id: config.clientId,
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(config.timeoutMs),
      });
    } catch {
      throw new PanelTeambitionError('TB_REVOKE_UNAVAILABLE', 502);
    }
    await response.body?.cancel();
    if (!response.ok) throw new PanelTeambitionError('TB_REVOKE_REJECTED', 502);
  }

  private saveGrant(input: {
    instanceId: string;
    teamId: string;
    memhubUserId: string;
    organizationId: string;
    tbUserId: string;
    tokenSet: TokenSet;
  }): void {
    const secret: TeambitionGrantSecret = {
      version: 1,
      instanceId: input.instanceId,
      teamId: input.teamId,
      memhubUserId: input.memhubUserId,
      organizationId: input.organizationId,
      tbUserId: input.tbUserId,
      accessToken: input.tokenSet.accessToken,
      refreshToken: input.tokenSet.refreshToken,
      expiresAt: input.tokenSet.expiresAt,
      scopes: input.tokenSet.scopes,
    };
    this.grantStore.save(this.createGrantRecord(secret, new Date(this.now()).toISOString()));
  }

  private createGrantRecord(secret: TeambitionGrantSecret, createdAt: string): TeambitionGrantRecord {
    if (!this.config.secret) throw new PanelTeambitionError('TB_NOT_CONFIGURED', 503);
    const key = teambitionGrantKey(secret);
    const now = new Date(this.now()).toISOString();
    return {
      key,
      grantId: randomUUID(),
      instanceId: secret.instanceId,
      teamId: secret.teamId,
      memhubUserId: secret.memhubUserId,
      organizationId: secret.organizationId,
      encryptedGrant: encryptSecret(JSON.stringify(secret), this.config.secret),
      createdAt,
      updatedAt: now,
    };
  }

  private async authenticateTeamMember(caller: TeambitionCaller, expectedUserId?: string): Promise<string> {
    return (await this.authenticateTeamMemberRecord(caller, expectedUserId)).userId;
  }

  private async authenticateTeamMemberRecord(
    caller: TeambitionCaller,
    expectedUserId?: string,
  ): Promise<{ userId: string; role: string }> {
    if (!caller.userKey) throw new PanelTeambitionError('INVALID_USER_KEY', 401);
    const entryContext = this.callContext(caller);
    const verified = await this.metaKernel.invoke('auth/verify', { user_key: caller.userKey }, entryContext);
    const data = verified?.data as { valid?: boolean; user?: { user_id?: unknown } } | null;
    const userId = data?.user?.user_id;
    if (verified?.code !== 0 || data?.valid !== true || typeof userId !== 'string' || !userId) {
      throw new PanelTeambitionError('INVALID_USER_KEY', 401);
    }
    if (expectedUserId && userId !== expectedUserId) {
      throw new PanelTeambitionError('TB_PENDING_USER_CHANGED', 403);
    }
    let member: Record<string, unknown> | null = null;
    try {
      const result = await this.metaKernel.invoke(
        'team-member/get',
        { team_id: caller.teamId, user_id: userId },
        entryContext,
      );
      member = result.code === 0 && result.data && typeof result.data === 'object'
        ? result.data as Record<string, unknown>
        : null;
    } catch {
      member = null;
    }
    if (
      !member ||
      member.team_id !== caller.teamId ||
      member.user_id !== userId ||
      member.status !== 'active'
    ) {
      throw new PanelTeambitionError('NOT_TEAM_MEMBER', 403);
    }
    await this.recoverDisconnectedTeamGrants(caller.instanceId);
    return {
      userId,
      role: typeof member.role === 'string' ? member.role : 'member',
    };
  }

  /**
   * A disconnect may commit its configuration before the process dies between
   * the two file writes. Recover that state before any authenticated access so
   * a reconnect cannot revive grants from the previous association.
   */
  private async recoverDisconnectedTeamGrants(instanceId: string): Promise<void> {
    const disconnected = this.configurationStore.list(instanceId).filter(
      (record) => record.managementSource === 'page' && record.state === 'disconnected',
    );
    if (disconnected.length === 0) return;
    await this.configurationStore.withNativeWriteLock(async () => {
      for (const record of disconnected) {
        const current = this.configurationStore.get(instanceId, record.teamId);
        if (current?.managementSource !== 'page' || current.state !== 'disconnected') continue;
        await this.grantStore.removeForTeam(instanceId, record.teamId);
      }
    });
  }

  /** Re-reads the live team and membership so a stale role cannot authorize a candidate. */
  private async readTeamManagement(
    caller: TeambitionCaller,
    memhubUserId: string,
  ): Promise<{ canManage: boolean; role: 'owner' | 'admin' | 'member' }> {
    const entryContext = this.callContext(caller);
    const teamResult = await this.metaKernel.invoke(
      'team/get',
      { team_id: caller.teamId },
      entryContext,
    );
    const team = teamResult.code === 0 && teamResult.data && typeof teamResult.data === 'object'
      ? teamResult.data as Record<string, unknown>
      : null;
    if (
      !team ||
      team.team_id !== caller.teamId ||
      team.status !== 'active' ||
      typeof team.owner_user_id !== 'string'
    ) {
      throw new PanelTeambitionError('TB_MANAGEMENT_FORBIDDEN', 403);
    }
    const membership = await this.authenticateTeamMemberRecord(caller, memhubUserId);
    if (team.owner_user_id === memhubUserId) {
      return { canManage: true, role: 'owner' };
    }
    const canManage = membership.role === 'admin';
    return { canManage, role: canManage ? 'admin' : 'member' };
  }

  private async requireTeamManager(caller: TeambitionCaller, expectedUserId?: string): Promise<string> {
    const memhubUserId = await this.authenticateTeamMember(caller, expectedUserId);
    const management = await this.readTeamManagement(caller, memhubUserId);
    if (!management.canManage) {
      throw new PanelTeambitionError('TB_MANAGEMENT_FORBIDDEN', 403);
    }
    return memhubUserId;
  }

  private callContext(caller: TeambitionCaller): MetaCallContext {
    const entry = this.instanceRegistry.resolve(caller.instanceId);
    return {
      instanceId: entry.instance_id,
      gatewayEndpoint: entry.gateway_endpoint,
      gatewayApiKey: entry.api_key,
      userKey: caller.userKey,
    };
  }

  private teamScope(teamId: string, memhubUserId: string, instanceId: string): PanelTeambitionScope | null {
    const record = this.configurationStore.get(instanceId, teamId);
    if (record) {
      if (record.state === 'disconnected') return null;
      if (record.state === 'deployment_rollback') {
        const configured = this.resolvedConfig?.teamScopes.get(teamId);
        if (!configured) return null;
        return {
          instanceId,
          teamId,
          memhubUserId,
          organizationId: configured.organizationId,
          projectIds: [...configured.projectIds],
          ...(configured.defaultProjectId ? { defaultProjectId: configured.defaultProjectId } : {}),
          ...(configured.statusMap ? { statusMap: { ...configured.statusMap } } : {}),
        };
      }
      const shared = this.statusMappingStore.get(
        instanceId,
        record.organizationId,
        record.projectId,
      );
      return {
        instanceId,
        teamId,
        memhubUserId,
        organizationId: record.organizationId,
        projectIds: [record.projectId],
        defaultProjectId: record.projectId,
        statusMap: { ...(shared?.statusMap ?? record.statusMap) },
      };
    }
    const configured = this.resolvedConfig?.teamScopes.get(teamId);
    if (!configured) return null;
    return {
      instanceId,
      teamId,
      memhubUserId,
      organizationId: configured.organizationId,
      projectIds: configured.projectIds,
      ...(configured.defaultProjectId ? { defaultProjectId: configured.defaultProjectId } : {}),
      ...(configured.statusMap ? { statusMap: { ...configured.statusMap } } : {}),
    };
  }

  private managementSourceFor(
    record: TeambitionTeamConfigurationRecord | null,
    teamId: string,
  ): TeambitionManagementSource {
    if (record?.state === 'deployment_rollback') return 'deployment';
    return record ? 'page' : this.resolvedConfig?.teamScopes.has(teamId) ? 'deployment' : 'none';
  }

  private effectiveTeamScopes(instanceId: string): Map<string, PanelTeambitionTeamScope> {
    const scopes = new Map(this.resolvedConfig?.teamScopes ?? []);
    for (const record of this.configurationStore.list(instanceId)) {
      if (record.state === 'deployment_rollback') {
        continue;
      }
      if (record.state !== 'active') {
        scopes.delete(record.teamId);
        continue;
      }
      scopes.set(record.teamId, {
        teamId: record.teamId,
        organizationId: record.organizationId,
        projectIds: [record.projectId],
        defaultProjectId: record.projectId,
        statusMap: { ...(this.statusMappingStore.get(
          record.instanceId,
          record.organizationId,
          record.projectId,
        )?.statusMap ?? record.statusMap) },
      });
    }
    return scopes;
  }

  private assertConfiguredScope(scope: PanelTeambitionScope): void {
    const configured = this.teamScope(scope.teamId, scope.memhubUserId, scope.instanceId);
    if (
      !configured ||
      configured.organizationId !== scope.organizationId ||
      !sameStrings(configured.projectIds, scope.projectIds)
    ) {
      throw new PanelTeambitionError('TB_SCOPE_NOT_AUTHORIZED', 403);
    }
  }

  private authorizedProjectId(scope: PanelTeambitionScope, projectId: string): string {
    if (!scope.projectIds.includes(projectId)) {
      throw new PanelTeambitionError('TB_PROJECT_NOT_AUTHORIZED', 403);
    }
    if (scope.defaultProjectId && scope.defaultProjectId !== projectId) {
      throw new PanelTeambitionError('TB_CROSS_PROJECT', 403);
    }
    return projectId;
  }

  private async getQueryFactory(): Promise<CreateUserTbQueryService> {
    if (this.loadedQueryFactory) return this.loadedQueryFactory;
    if (this.queryFactory) {
      this.loadedQueryFactory = this.queryFactory;
    } else if (this.queryFactoryLoader) {
      this.loadedQueryFactory = await this.queryFactoryLoader();
    } else {
      try {
        this.loadedQueryFactory = await loadCreateUserTbQueryService();
      } catch {
        throw new PanelTeambitionError('TB_QUERY_UNAVAILABLE', 503);
      }
    }
    return this.loadedQueryFactory!;
  }

  private assertPendingEpoch(pending: PendingAuthorization): void {
    if (pending.epoch !== (this.authorizationEpochs.get(teambitionGrantKey(pending)) ?? 0)) {
      throw new PanelTeambitionError('TB_AUTHORIZATION_CHANGED', 409, 'authorization_changed');
    }
  }

  private assertPendingAssociationGeneration(pending: PendingAuthorization): void {
    const record = this.configurationStore.get(pending.instanceId, pending.teamId);
    const currentGeneration = record ? associationGeneration(record) : null;
    if (pending.associationGeneration !== currentGeneration) {
      throw requestError('authorization_changed');
    }
  }

  /** Scopes a fresh authorization asks for. Task write is opt-in per deployment. */
  private requestedScopes(): readonly string[] {
    return this.config.writeEnabled
      ? [...TEAMBITION_READ_SCOPES, TEAMBITION_TASK_WRITE_SCOPE]
      : [...TEAMBITION_READ_SCOPES];
  }

  private grantCanWrite(secret: TeambitionGrantSecret): boolean {
    return secret.scopes.includes(TEAMBITION_TASK_WRITE_SCOPE);
  }

  private advanceAuthorizationEpoch(scope: {
    instanceId: string;
    teamId: string;
    memhubUserId: string;
  }): void {
    const key = teambitionGrantKey(scope);
    this.authorizationEpochs.set(key, (this.authorizationEpochs.get(key) ?? 0) + 1);
    for (const [stateKey, pending] of this.pending) {
      if (teambitionGrantKey(pending) === key) this.pending.delete(stateKey);
    }
  }

  private prunePending(): void {
    const now = this.now();
    for (const [key, pending] of this.pending) {
      if (pending.expiresAt <= now) this.pending.delete(key);
    }
  }
}

export function teambitionBrowserCookie(token: string, secure: boolean, maxAgeSeconds: number): string {
  return [
    `${BROWSER_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/api/v1/teambition',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
    ...(secure ? ['Secure'] : []),
  ].join('; ');
}

export function teambitionExpiredBrowserCookie(secure: boolean): string {
  return teambitionBrowserCookie('', secure, 0);
}

export function readTeambitionBrowserCookie(header: string | undefined): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0 || part.slice(0, separator).trim() !== BROWSER_COOKIE_NAME) continue;
    const value = part.slice(separator + 1).trim();
    if (!value) return undefined;
    try {
      return decodeURIComponent(value);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function resolveConfig(config: PanelTeambitionConfig): ResolvedTeambitionConfig {
  const required = [
    config.clientId,
    config.issuer,
    config.authorizationUrl,
    config.tokenUrl,
    config.revocationUrl,
    config.mcpUrl,
    config.callbackUrl,
    config.secret,
  ];
  if (required.some((value) => !value || !value.trim())) {
    throw new Error('Teambition configuration is incomplete');
  }
  if (
    config.stateTtlSeconds < 30 ||
    config.stateTtlSeconds > 600 ||
    config.timeoutMs < 100 ||
    config.timeoutMs > 60_000
  ) {
    throw new Error('Teambition timeout configuration is invalid');
  }
  const issuer = validateUrl(config.issuer, false);
  const authorizationUrl = validateUrl(config.authorizationUrl, false);
  const tokenUrl = validateUrl(config.tokenUrl, false);
  const revocationUrl = validateUrl(config.revocationUrl, false);
  const mcpUrl = validateUrl(config.mcpUrl, false);
  const callbackUrl = validateUrl(config.callbackUrl, true);
  const teamScopes = new Map<string, PanelTeambitionTeamScope>();
  for (const scope of config.teamScopes) {
    if (
      !validOpaqueValue(scope.teamId, 200) ||
      !validOpaqueValue(scope.organizationId, 200) ||
      new Set(scope.projectIds).size !== scope.projectIds.length ||
      scope.projectIds.some((projectId) => !validOpaqueValue(projectId, 200)) ||
      (scope.defaultProjectId !== undefined &&
        (!validOpaqueValue(scope.defaultProjectId, 200) ||
          !scope.projectIds.includes(scope.defaultProjectId)))
    ) {
      throw new Error('Teambition team scope is invalid');
    }
    teamScopes.set(scope.teamId, {
      ...scope,
      projectIds: [...scope.projectIds],
    });
  }
  return {
    clientId: config.clientId,
    issuer: normalizeIssuer(config.issuer, issuer),
    authorizationUrl: authorizationUrl.toString(),
    tokenUrl: tokenUrl.toString(),
    revocationUrl: revocationUrl.toString(),
    mcpUrl: mcpUrl.toString(),
    callbackUrl: callbackUrl.toString(),
    teamScopes,
    timeoutMs: config.timeoutMs,
  };
}

function candidateOwnerKey(instanceId: string, teamId: string, memhubUserId: string): string {
  return `${instanceId}\n${teamId}\n${memhubUserId}`;
}

function parseNativeIssue(value: unknown): {
  task_id: string;
  title: string;
  stage: string;
  assignee_agent_id: string | null;
} | null {
  if (!value || typeof value !== 'object') return null;
  const item = value as {
    task_id?: unknown;
    title?: unknown;
    issue?: { stage?: unknown; assignee_agent_id?: unknown } | null;
  };
  if (
    typeof item.task_id !== 'string' ||
    !item.task_id ||
    typeof item.title !== 'string' ||
    !item.issue ||
    typeof item.issue.stage !== 'string' ||
    (item.issue.assignee_agent_id !== null && typeof item.issue.assignee_agent_id !== 'string')
  ) {
    return null;
  }
  return {
    task_id: item.task_id,
    title: item.title,
    stage: item.issue.stage,
    assignee_agent_id: item.issue.assignee_agent_id,
  };
}

function parseNativeParticipation(value: unknown): {
  task_id: string;
  agent_id: string;
  user_id: string;
  session_id?: string;
} | null {
  if (!value || typeof value !== 'object') return null;
  const item = value as {
    task_id?: unknown;
    agent_id?: unknown;
    user_id?: unknown;
    metadata_json?: unknown;
  };
  if (
    typeof item.task_id !== 'string' ||
    !item.task_id ||
    typeof item.agent_id !== 'string' ||
    !item.agent_id ||
    typeof item.user_id !== 'string' ||
    !item.user_id
  ) {
    return null;
  }
  let sessionId: string | undefined;
  if (typeof item.metadata_json === 'string' && item.metadata_json) {
    try {
      const metadata = JSON.parse(item.metadata_json) as { session_id?: unknown };
      if (typeof metadata.session_id === 'string' && metadata.session_id) {
        sessionId = metadata.session_id;
      }
    } catch {
      // Only verifiable session ids are reported. Invalid metadata is ignored.
    }
  }
  return {
    task_id: item.task_id,
    agent_id: item.agent_id,
    user_id: item.user_id,
    ...(sessionId ? { session_id: sessionId } : {}),
  };
}

/**
 * Accept an opaque project id or an HTTPS project link. Names, query strings
 * and task links are deliberately ignored; Teambition's project.query result
 * is the only source of the displayed project identity.
 */
function parseCandidateProject(input: string): {
  projectId: string;
  organizationId?: string;
} {
  if (typeof input !== 'string') {
    throw new PanelTeambitionError('INVALID_PROJECT', 400);
  }
  const value = input.trim();
  if (!value || value.length > 2048 || /[\s\u0000-\u001f\u007f]/.test(value)) {
    throw new PanelTeambitionError('INVALID_PROJECT', 400);
  }
  if (!/^[A-Za-z][A-Za-z\d+.-]*:\/\//.test(value)) {
    if (!isCandidateProjectId(value)) {
      throw new PanelTeambitionError('INVALID_PROJECT', 400);
    }
    return { projectId: value };
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new PanelTeambitionError('INVALID_PROJECT', 400);
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) {
    throw new PanelTeambitionError('INVALID_PROJECT', 400);
  }
  const projectMatch = url.pathname.match(/(?:^|\/)project\/([^/]+)\/?$/);
  if (!projectMatch) {
    throw new PanelTeambitionError('INVALID_PROJECT', 400);
  }
  let projectId: string;
  try {
    projectId = decodeURIComponent(projectMatch[1]!);
  } catch {
    throw new PanelTeambitionError('INVALID_PROJECT', 400);
  }
  if (!isCandidateProjectId(projectId)) {
    throw new PanelTeambitionError('INVALID_PROJECT', 400);
  }
  const organizationMatch = url.pathname.match(/\/(?:organization|org)\/([^/]+)\/project\//);
  let organizationId: string | undefined;
  if (organizationMatch) {
    try {
      organizationId = decodeURIComponent(organizationMatch[1]!);
    } catch {
      throw new PanelTeambitionError('INVALID_PROJECT', 400);
    }
    if (!validOpaqueValue(organizationId, 200)) {
      throw new PanelTeambitionError('INVALID_PROJECT', 400);
    }
  }
  return { projectId, ...(organizationId ? { organizationId } : {}) };
}

function isCandidateProjectId(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/.test(value);
}

function validateUrl(value: string, allowLoopbackHttp: boolean): URL {
  const url = new URL(value);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (
    (url.protocol !== 'https:' && !(allowLoopbackHttp && url.protocol === 'http:' && loopback)) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error('Teambition URL configuration is invalid');
  }
  return url;
}

function normalizeIssuer(raw: string, url: URL): string {
  return url.pathname === '/' ? url.origin : raw;
}

function requestError(reason: string, diagnostic?: TeambitionDiagnostic): PanelTeambitionError {
  return new PanelTeambitionError('TB_OAUTH_FAILED', 400, reason, null, diagnostic);
}

function candidateFailureFor(err: unknown): TeambitionCandidateFailure {
  const normalized = normalizeTeambitionError(err);
  if (normalized instanceof PanelTeambitionError) {
    if (normalized.callbackReason === 'authorization_denied') {
      return { code: 'AUTHORIZATION_DENIED', message: '配置人取消了 Teambition 授权' };
    }
    if (normalized.callbackReason === 'browser_binding_required') {
      return { code: 'AUTHORIZATION_CHANGED', message: '授权页面已过期或与当前浏览器不匹配' };
    }
    if (normalized.callbackReason === 'authorization_changed') {
      return { code: 'AUTHORIZATION_CHANGED', message: '候选项目已变更，请重新发起验证' };
    }
    if (normalized.callbackReason === 'organization_mismatch') {
      return { code: 'ORGANIZATION_MISMATCH', message: 'Teambition 账号或项目组织与预期不一致' };
    }
    if (normalized.callbackReason === 'identity_rejected') {
      return { code: 'ACCOUNT_INVALID', message: 'Teambition 账号无效或无权访问目标组织' };
    }
    if (normalized.callbackReason === 'identity_unavailable') {
      return { code: 'IDENTITY_UNAVAILABLE', message: '暂时无法验证 Teambition 账号或项目' };
    }
    if (
      normalized.callbackReason === 'issuer_mismatch' ||
      normalized.callbackReason === 'scope_changed' ||
      normalized.callbackReason === 'invalid_callback' ||
      normalized.callbackReason === 'disabled'
    ) {
      return { code: 'AUTHORIZATION_CHANGED', message: '授权配置或范围已变化，请重新发起验证' };
    }
    switch (normalized.code) {
      case 'TB_CANDIDATE_CHANGED':
        return { code: 'AUTHORIZATION_CHANGED', message: '候选项目已变更，请重新发起验证' };
      case 'TB_ORG_MISMATCH':
        return { code: 'ORGANIZATION_MISMATCH', message: 'Teambition 账号或项目组织与预期不一致' };
      case 'TB_PROJECT_NOT_FOUND':
        return { code: 'PROJECT_NOT_FOUND', message: '未找到指定的 Teambition 项目' };
      case 'TB_PROJECT_AMBIGUOUS':
        return { code: 'PROJECT_AMBIGUOUS', message: 'Teambition 返回了多个同名项目，无法确认目标' };
      case 'TB_PROJECT_MISMATCH':
        return { code: 'PROJECT_MISMATCH', message: 'Teambition 返回的项目 ID 或组织不匹配' };
      case 'TB_PROJECT_UNAVAILABLE':
        return { code: 'PROJECT_UNAVAILABLE', message: '项目已归档或暂停' };
      case 'TB_PROJECT_NOT_AUTHORIZED':
      case 'TB_AUTH_REQUIRED':
      case 'TB_AUTH_REJECTED':
        return { code: 'PROJECT_ACCESS_DENIED', message: '当前账号无权访问该 Teambition 项目' };
      case 'TB_USER_INVALID':
      case 'TB_USER_DISABLED':
      case 'TB_USER_MISMATCH':
      case 'TB_MANAGEMENT_FORBIDDEN':
      case 'NOT_TEAM_MEMBER':
        return { code: 'ACCOUNT_INVALID', message: '账号无效，或团队管理权限已失效' };
      case 'TB_UPSTREAM_UNAVAILABLE':
        return { code: 'IDENTITY_UNAVAILABLE', message: '暂时无法验证 Teambition 账号或项目' };
      default:
        break;
    }
  }
  return { code: 'REQUEST_FAILED', message: '候选项目验证未完成，请稍后重试' };
}

function invalidTokenResponse(httpStatus: number): PanelTeambitionError {
  return new PanelTeambitionError(
    'TB_OAUTH_RESPONSE_INVALID',
    502,
    'request_failed',
    null,
    { stage: 'token_response', httpStatus },
  );
}

function boundTaskView(
  record: TeambitionBindingRecord,
  link: TeambitionAgentLink,
  detail: TeambitionTaskDetail,
  remoteChanged: boolean,
): TeambitionBoundTaskView {
  return {
    task_id: record.taskId,
    team_id: record.teamId,
    title: typeof detail.content === 'string' ? detail.content : '',
    description: typeof detail.note === 'string' ? detail.note : '',
    source_type: 'external',
    external: {
      provider: 'teambition',
      project_id: record.projectId,
      external_id: record.externalId,
      updated: detail.updated ?? link.updated,
    },
    agent_id: link.agentId,
    bound_at: link.boundAt,
    remote_changed: remoteChanged,
  };
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('base64url');
}

function hashesEqual(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

function validOpaqueValue(value: unknown, maxLength: number): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= maxLength &&
    !/[\s\u0000-\u001f\u007f]/.test(value)
  );
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function sameStatusMaps(
  left: Record<string, string>,
  right: Record<string, string>,
): boolean {
  const leftEntries = Object.entries(left);
  return (
    leftEntries.length === Object.keys(right).length &&
    leftEntries.every(([statusId, stage]) => right[statusId] === stage)
  );
}

function associationGeneration(record: TeambitionTeamConfigurationRecord): number {
  return record.associationGeneration ?? record.revision;
}

function sessionHandoff(
  policy: TeambitionAssociationSessionHandoff['write_binding_policy'],
): TeambitionAssociationSessionHandoff {
  return {
    required: true,
    selection_required: true,
    historical_context_available: true,
    write_binding_policy: policy,
  };
}

function assertGrantSecret(
  secret: TeambitionGrantSecret,
  scope: PanelTeambitionScope,
  record: TeambitionGrantRecord,
): void {
  if (
    !secret ||
    secret.version !== 1 ||
    secret.instanceId !== scope.instanceId ||
    secret.teamId !== scope.teamId ||
    secret.memhubUserId !== scope.memhubUserId ||
    secret.organizationId !== scope.organizationId ||
    secret.organizationId !== record.organizationId ||
    !validOpaqueValue(secret.tbUserId, 200) ||
    !validOpaqueValue(secret.accessToken, MAX_TOKEN_LENGTH) ||
    (secret.refreshToken !== null && !validOpaqueValue(secret.refreshToken, MAX_TOKEN_LENGTH)) ||
    !Number.isFinite(secret.expiresAt) ||
    !isTeambitionGrantScopes(secret.scopes)
  ) {
    throw new Error('invalid Teambition grant');
  }
}

function isStatusNamesRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sampleStatusNameTasks<T>(items: readonly T[], limit: number): T[] {
  if (limit <= 0) return [];
  if (items.length <= limit) return [...items];
  if (limit === 1) return [items[Math.floor((items.length - 1) / 2)]!];
  const step = (items.length - 1) / (limit - 1);
  return Array.from({ length: limit }, (_, index) => items[Math.round(index * step)]!);
}

function selectStatusNameTasks(
  rows: readonly StatusNameTaskRow[],
  configuredStatusIds: readonly string[],
  limit: number,
): string[] {
  if (rows.length === 0 || limit === 0) return [];
  const configured = new Set(configuredStatusIds);
  const selectedRows: StatusNameTaskRow[] = [];
  const representedCurrentStatuses = new Set<string>();

  const addRow = (row: StatusNameTaskRow): void => {
    selectedRows.push(row);
    if (typeof row.tfsId === 'string' && row.tfsId) {
      representedCurrentStatuses.add(row.tfsId);
    }
  };

  for (const row of rows) {
    if (selectedRows.length === limit) break;
    if (
      typeof row.tfsId !== 'string' ||
      !row.tfsId ||
      representedCurrentStatuses.has(row.tfsId)
    ) continue;
    if (!configured.has(row.tfsId)) continue;
    addRow(row);
  }

  for (const row of rows) {
    if (selectedRows.length === limit) break;
    if (
      typeof row.tfsId !== 'string' ||
      !row.tfsId ||
      representedCurrentStatuses.has(row.tfsId)
    ) continue;
    addRow(row);
  }

  if (selectedRows.length < limit) {
    const remainingRows = rows.filter((row) => !selectedRows.includes(row));
    selectedRows.push(...sampleStatusNameTasks(remainingRows, limit - selectedRows.length));
  }
  return selectedRows.map((row) => row.id);
}

async function collectStatusNames(
  queries: ReadonlyArray<Promise<unknown>>,
  configuredStatusIds: readonly string[],
  timeoutMs: number,
): Promise<Record<string, string>> {
  if (queries.length === 0) return {};

  const statusNames: Record<string, string> = {};
  const requiredStatusIds = new Set(configuredStatusIds);
  let pending = queries.length;
  let finished = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  return new Promise((resolve) => {
    const finish = () => {
      if (finished) return;
      finished = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve({ ...statusNames });
    };

    const coversConfiguredStatuses = () =>
      requiredStatusIds.size > 0 &&
      [...requiredStatusIds].every((statusId) => statusNames[statusId] !== undefined);

    const mergeResult = (raw: unknown) => {
      try {
        const payload = unwrapTeambitionToolResult(raw);
        if (payload.code !== 200 || !Array.isArray(payload.result)) return;
        for (const status of payload.result) {
          if (!isStatusNamesRecord(status) || status.isDeleted === true) continue;
          const statusId = status.id;
          const name = status.name;
          if (
            typeof statusId === 'string' &&
            statusId &&
            typeof name === 'string' &&
            name.trim()
          ) {
            statusNames[statusId] ??= name.trim();
          }
        }
      } catch {
        // One malformed sample must not erase the names from other tasks.
      }
    };

    for (const query of queries) {
      void query.then(
        (raw) => {
          mergeResult(raw);
          pending -= 1;
          if (coversConfiguredStatuses() || pending === 0) finish();
        },
        () => {
          pending -= 1;
          if (pending === 0) finish();
        },
      );
    }

    timer = setTimeout(finish, timeoutMs);
  });
}

async function withStatusNamesTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | []> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<[]>((resolve) => {
        timer = setTimeout(() => resolve([]), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function readLimitedResponse(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      const value = chunk.value as Uint8Array;
      size += value.byteLength;
      if (size > MAX_OAUTH_RESPONSE_BYTES) {
        await reader.cancel();
        throw new Error('Teambition OAuth response is too large');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}
