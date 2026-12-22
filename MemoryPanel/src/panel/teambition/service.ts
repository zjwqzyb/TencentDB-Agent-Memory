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
  type TeambitionContextInput,
  type TeambitionConnectionView,
  type TeambitionDiagnostic,
  type TeambitionManagementStatus,
  type TeambitionQueryGrant,
  type TeambitionQueryScope,
  type TeambitionQueryService,
  type TeambitionResolveInput,
  type TeambitionResolvedTaskView,
  type TeambitionTaskDetail,
  type TeambitionTaskSnapshot,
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
} from './official-mcp.js';
import { loadCreateUserTbQueryService } from './query-loader.js';
import { PanelTeambitionCollaborationService } from './collaboration-service.js';

const BROWSER_COOKIE_NAME = 'tdai_tb_oauth';
const WORKBENCH_PATH = '/#/';
const MAX_PENDING = 1000;
const MAX_TOKEN_LENGTH = 16_384;
const MAX_OAUTH_RESPONSE_BYTES = 64 * 1024;
const REFRESH_AHEAD_MS = 30_000;
const LEGACY_TASK_ID_PATTERN = /^task-(?!tb-)[A-Za-z0-9_-]{1,100}$/;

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

type PanelTeambitionScope = TeambitionQueryScope & {
  instanceId: string;
  /** Set for an integrated team; every task operation stays inside this project. */
  defaultProjectId?: string;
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
  private collaborationInstance?: PanelTeambitionCollaborationService;
  private grantStoreInstance: TeambitionGrantStore | undefined;
  private bindingStoreInstance: TeambitionBindingStore | undefined;
  private migrationStoreInstance: TeambitionMigrationStore | undefined;
  private readonly resolvedConfig: ResolvedTeambitionConfig | null;
  private readonly pending = new Map<string, PendingAuthorization>();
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
    try {
      this.resolvedConfig = this.config.enabled ? resolveConfig(this.config) : null;
    } catch {
      // Configuration can contain internal endpoints. Do not log raw values or startup payloads.
      this.logger.warn('Teambition personal authorization is closed because configuration is invalid');
      this.resolvedConfig = null;
    }
    // Enabled: load both stores now so a damaged file fails closed at startup and
    // is never overwritten. Disabled: the files are not read at all, so an old
    // damaged mapping cannot stop the rest of Panel from starting.
    if (this.config.enabled) {
      void this.grantStore;
      void this.bindingStore;
      try {
        this.loadMigrationStore();
      } catch (err) {
        // A bad mapping closes historical resolution only; the reason is safe
        // to log because it names an entry and a rule, never a tenant id.
        if (!(err instanceof TeambitionMigrationError)) throw err;
        this.logger.warn(
          'Teambition migration mapping is invalid; historical task resolution is closed',
          { reason: err.message },
        );
      }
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

  /**
   * The migration mapping is optional. When a path is configured the file is
   * read once and validated against the team scopes; an invalid file closes
   * historical resolution instead of serving a partial or contradictory map.
   */
  private loadMigrationStore(): TeambitionMigrationStore | null {
    if (!this.config.migrationPath || !this.resolvedConfig) return null;
    if (this.migrationStoreInstance) return this.migrationStoreInstance;
    this.migrationStoreInstance = loadTeambitionMigrationStore(
      this.config.migrationPath,
      this.resolvedConfig.teamScopes,
    );
    this.logger.info(
      'Teambition migration mapping loaded',
      { links: this.migrationStoreInstance.size },
    );
    return this.migrationStoreInstance;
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
      logger: this.logger,
      attachmentRoot: this.attachmentRoot,
      fetch: this.fetchImpl,
      writeFactory: this.writeFactory,
      now: this.now,
    });
    return this.collaborationInstance;
  }

  async status(caller: TeambitionCaller): Promise<TeambitionConnectionView> {
    const disabledScope = this.teamScope(caller.teamId, '', caller.instanceId);
    if (!disabledScope) return { configured: false, connected: false };
    const memhubUserId = await this.authenticateTeamMember(caller);
    const scope = this.teamScope(caller.teamId, memhubUserId, caller.instanceId);
    if (!scope) return { configured: false, connected: false };
    const view = {
      configured: true,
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
    const configured = !!scope;
    return {
      configured,
      connected: configured ? this.memberConnected(scope!) : false,
      oauth_available: true,
      can_manage: management.canManage,
      management_source: configured ? 'deployment' : 'none',
      default_project_id: scope?.defaultProjectId ?? null,
      candidate: null,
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
  isIntegratedTeam(teamId: string): boolean {
    return !!this.resolvedConfig?.teamScopes.get(teamId)?.defaultProjectId;
  }

  /** True when at least one configured team is Teambition-integrated. */
  hasIntegratedTeams(): boolean {
    if (!this.resolvedConfig) return false;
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
    };
    this.pending.set(hashToken(state), pending);
    if (this.pending.size > MAX_PENDING) {
      const oldest = [...this.pending.entries()]
        .sort((left, right) => left[1].expiresAt - right[1].expiresAt)[0];
      if (oldest) this.pending.delete(oldest[0]);
    }
    return { authorization_url: authorizationUrl.toString(), browserToken };
  }

  async callback(input: {
    state?: string;
    code?: string;
    iss?: string;
    error?: string;
    browserToken?: string;
  }): Promise<{ location: string }> {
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
      if (input.error) throw requestError('authorization_denied');
      if (!validOpaqueValue(input.state, 256) || !validOpaqueValue(input.code, 8192)) {
        throw requestError('invalid_callback');
      }
      phase = 'browser_binding';
      const stateKey = hashToken(input.state!);
      const pending = this.pending.get(stateKey);
      if (
        !pending ||
        pending.expiresAt <= this.now() ||
        !input.browserToken ||
        !hashesEqual(pending.browserHash, hashToken(input.browserToken))
      ) {
        this.pending.delete(stateKey);
        throw requestError('browser_binding_required');
      }
      // Consume before any network call. A failed exchange requires a fresh start.
      this.pending.delete(stateKey);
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
      this.assertPendingEpoch(pending);
      phase = 'grant_persist';
      this.saveGrant({
        instanceId: pending.instanceId,
        teamId: pending.teamId,
        memhubUserId: pending.memhubUserId,
        organizationId: currentScope.organizationId,
        tbUserId: identity.userId,
        tokenSet,
      });
      this.advanceAuthorizationEpoch(pending);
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
    const record = this.bindingStore.upsert({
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
      this.collaboration.recordSession({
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
      this.collaboration.recordSession({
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
      migration = this.loadMigrationStore();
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
    const record = this.bindingStore.upsert({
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
      this.collaboration.recordSession({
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
      assertGrantUnchanged: () => this.assertGrantUnchanged(loaded.scope, authorization),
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
    pending: PendingAuthorization,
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
      });
      return await this.requestTokens(
        this.resolvedConfig.tokenUrl,
        body,
        this.resolvedConfig,
        this.requestedScopes(),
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
    organizationId: string,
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
      if (user.organizationId !== organizationId) throw requestError('organization_mismatch');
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
    return {
      userId,
      role: typeof member.role === 'string' ? member.role : 'member',
    };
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
    const configured = this.resolvedConfig?.teamScopes.get(teamId);
    if (!configured) return null;
    return {
      instanceId,
      teamId,
      memhubUserId,
      organizationId: configured.organizationId,
      projectIds: configured.projectIds,
      ...(configured.defaultProjectId ? { defaultProjectId: configured.defaultProjectId } : {}),
    };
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
