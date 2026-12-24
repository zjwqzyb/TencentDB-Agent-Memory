import { config as loadDotenv } from 'dotenv';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { LogLevel } from '../infra/logger.js';

loadDotenv();

function env(key: string, fallback: string): string {
  // 空串视为未设置：.env 里常被写成 `PANEL_AUTH_WOA_LOGIN_URL=`（占位/留空），
  // 若按 ?? 语义会把空串当成有效值，导致 URL 变空、WOA 跳转静默失效。
  // 统一按"留空即用默认值"处理，让 .env.example 里的空占位项可安全保留。
  const raw = process.env[key];
  if (raw === undefined || raw.trim() === '') return fallback;
  return raw;
}

function envInt(key: string, fallback: number): number {
  const raw = process.env[key];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

/** 可选 ClickHouse API 调用审计配置。enabled=false 或 url 为空时全静默跳过。 */
export interface PanelClickHouseConfig {
  enabled: boolean;
  url: string;
  database: string;
  table: string;
  user: string;
  password: string;
  flushIntervalMs: number;
  flushThreshold: number;
  ttlDays: number;
  requestTimeoutMs: number;
}

function envBool(key: string, fallback: boolean): boolean {
  const raw = process.env[key];
  if (raw === undefined || raw === '') return fallback;
  return raw === 'true' || raw === '1';
}

function envFirst(keys: string[], fallback: string): string {
  for (const key of keys) {
    const value = process.env[key];
    if (value !== undefined && value !== '') return value;
  }
  return fallback;
}

function envBoolFirst(keys: string[], fallback: boolean): boolean {
  const raw = envFirst(keys, '');
  return raw === '' ? fallback : raw === 'true' || raw === '1';
}

function envList(key: string): string[] {
  const raw = env(key, '');
  if (!raw) return [];
  return raw.split(',')
    .map((value) => value.trim())
    .filter(Boolean);
}

/**
 * 解析 Panel Session/加密密钥（**内部生成，不接受外部配置**）：
 * 1. 优先从持久文件读取（与 identity 绑定同目录，生命周期一致）；
 * 2. 文件不存在则自动生成随机强密钥并写入（权限 0600），后续重启复用。
 *
 * 不提供 PANEL_AUTH_SESSION_SECRET 之类的环境变量入口：密钥一旦可被外部指定，
 * 就可能被写进 .env 并提交进仓库。内部生成能保证它只以 0600 文件形式存在。
 * 重启/多次启动保持稳定（换密钥会导致已存 identity 绑定无法解密）。
 */
function resolveSessionSecret(identityStorePath: string): string {
  return resolvePersistedSecret(
    env('PANEL_AUTH_SESSION_SECRET_FILE', join(dirname(identityStorePath), 'panel-session-secret')),
  );
}

function resolveTeambitionSecret(identityStorePath: string): string {
  return resolvePersistedSecret(
    env('PANEL_TEAMBITION_SECRET_FILE', join(dirname(identityStorePath), 'panel-teambition-secret')),
  );
}

function resolvePersistedSecret(secretPath: string): string {
  try {
    if (existsSync(secretPath)) {
      const existing = readFileSync(secretPath, 'utf8').trim();
      if (existing) return existing;
    }
  } catch (err) {
    throw new Error(`failed to read session secret file at ${secretPath}: ${(err as Error).message}`);
  }

  const generated = randomBytes(32).toString('hex');
  try {
    mkdirSync(dirname(secretPath), { recursive: true });
    writeFileSync(secretPath, `${generated}\n`, { encoding: 'utf8', mode: 0o600 });
  } catch (err) {
    throw new Error(`failed to persist auto-generated session secret at ${secretPath}: ${(err as Error).message}`);
  }
  return generated;
}

export interface PanelTeambitionTeamScope {
  teamId: string;
  organizationId: string;
  projectIds: string[];
  /**
     * The one project a Teambition-integrated team works in. Historical
     * task-* identities are resolved inside it and other projects are
     * rejected. unset keeps the scope's project list as-is.
     */
  defaultProjectId?: string;
  /**
   * Optional mapping from a verified Teambition taskflow status id to an
   * internal issue stage. Deployments add it only after a read-only pilot
   * confirms the semantics; an empty mapping keeps readiness conservative.
   */
  statusMap?: Record<string, string>;
}

/** Teambition personal OAuth. Every deployment value is explicit; the feature is off by default. */
export interface PanelTeambitionConfig {
  enabled: boolean;
  clientId: string;
  issuer: string;
  authorizationUrl: string;
  tokenUrl: string;
  revocationUrl: string;
  mcpUrl: string;
  callbackUrl: string;
  teamScopes: PanelTeambitionTeamScope[];
  grantStorePath: string;
  /** Team-level TB task identity mapping. Stores identifiers only, never task content. */
  bindingStorePath: string;
  /** Claims, acceptances, write receipts and Memhub-side descriptions. */
  collaborationStorePath: string;
  /** Per-team default writeback statuses. Defaults to the binding store's directory. */
  statusDefaultsStorePath?: string;
  /** Shared status mappings for page-managed teams, keyed by instance, organization and project. */
  statusMappingStorePath?: string;
  /** Page-managed team project associations and activation audit. */
  configurationStorePath?: string;
  /**
    * Legacy task-* -> Teambition task mapping produced by the migration
    * tool. Empty keeps historical resolution closed; the file is read once
    * and validated against the team scopes before any lookup is served.
    */
  migrationPath: string;
  secret: string;
  stateTtlSeconds: number;
  timeoutMs: number;
  /**
    * Writes stay closed until a real Teambition write pilot confirms the
    * tool arguments and failure semantics. The local harness turns this on
    * only against its simulated upstream.
    */
  writeEnabled: boolean;
  /** Dependency writes need their own pilot because the read shape is unknown. */
  dependencyWriteEnabled: boolean;
  /** Remote image upload/read-back is a separate unverified capability. */
  attachmentWriteEnabled: boolean;
  /** Optional original-task link, e.g. https://example/project/{project_id}/task/{external_id}. */
  taskUrlTemplate: string;
  /** Optional public Memhub base URL used in safe acceptance summaries. */
  publicBaseUrl: string;
  /** Background completion watcher for changes made directly in Teambition. */
  statusWatcher?: PanelTeambitionStatusWatcherConfig;
}

export interface PanelTeambitionStatusWatcherConfig {
  enabled: boolean;
  instanceId: string;
  teamId: string;
  /** Supplied by deployment secret storage; never written to logs. */
  userKey: string;
  projectIds: string[];
  taskIds: string[];
  intervalMs: number;
  stateStorePath: string;
}

export interface PanelConfig {
  server: { host: string; port: number };
  metadataInstancesConfig: string;
  metadataRemoteTimeoutMs: number;
  ui: { distDir: string; prototypeEditorDistDir?: string };
  log: { level: LogLevel; format: 'json' | 'pretty' };
  /** Knowledge Service (KS :8421) 连接配置。serviceId 按请求 instanceId 注入。 */
  knowledge: { baseUrl: string; authToken: string; timeoutMs: number };
  /**
   * 启动时为每个实例确保 knowledge-service LLM 绑定（走 proxy 记账）。
   * sync=false 时完全跳过（不改变现有部署行为）。
   */
  knowledgeLlmBinding: {
    sync: boolean;
    proxyBaseUrl: string;
  };
  /** 默认 Agent 模板文件的本地存储目录根（存 Panel 本地，按 {dir}/{instanceId}/{team_id}/template.json）。 */
  agentTemplateDir: string;
  taskAttachmentDir: string;
  /**
   * 「可观测」功能开关（env PANEL_FEATURE_ANALYTICS_ENABLED）。
   *
   * 可观测页（线上调用情况）依赖内核侧 ClickHouse 埋点。未配置 CH 的部署打开
   * 该页只会得到"未配置/不可达"提示，故默认关闭隐藏入口；仅当确实接入了
   * analytics ClickHouse 时由部署方显式开启。该值经 GET /meta/instances 的
   * capabilities 下发给前端用于菜单/路由可见性控制。
   */
  featureAnalyticsEnabled: boolean;
  /** 可选 ClickHouse API 调用审计。不配则全静默不上报。 */
  clickhouse: PanelClickHouseConfig;
  /**
   * 未保存模型配置的连通性测试（Panel 服务端发起 Chat Completions 探针）。
   *
   * `allowLoopback` 默认 false：生产只允许 https 公网端点，避免管理员把实例
   * 当成内网探测跳板；仅在本地跑确定性 fixture 时显式打开。
   */
  modelTest: {
    timeoutMs: number;
    allowLoopback: boolean;
  };
  auth: PanelAuthConfig;
  teambition: PanelTeambitionConfig;
}

export interface PanelAuthConfig {
  userKeyEnabled: boolean;
  idpEnabled: boolean;
  sessionTtlSeconds: number;
  sessionCookieName: string;
  sessionSecure: boolean;
  sessionSecret: string;
  identityStorePath: string;
  woa: {
    enabled: boolean;
    appToken: string;
    safeMode: boolean;
    requireSignature: boolean;
    appUrl: string;
    loginUrl: string;
    logoutUrl: string;
    paasId: string;
    defaultTeamId: string;
    defaultRole: string;
    /**
     * 写入 core `meta_users.auth_provider` 的外部域标识。
     *
     * 写入（建号/绑定）与读取（find-by-external）都用同一值，保证落在同一个域；
     * 两侧若不一致会出现"写进 A 域、按 B 域查"的静默失效。
     * 默认 'local' 与 Core 的 DEFAULT_AUTH_PROVIDER 对齐（零配置即一致）。
     */
    authProvider: string;
  };
  /**
   * 任务看板「导入 Task」的第三方来源。
   *
   * 所有地址与客户端标识**全部来自配置、无内置默认值**：它们属内网基础设施信息，
   * 硬编码进源码既是信息暴露，也会让漏配退化成「跳到错误地址且无报错」的静默错误。
   * 缺失时由使用点显式抛错（fail-fast）。
   */
  taskSource: {
    /** 启用的来源 id（逗号分隔）。空 → 面板不显示「导入 Task」入口。 */
    enabled: string[];
    tapd: {
      /** MCP 资源地址（Core 侧端点）。 */
      mcpUrl: string;
      /** 站点根：详情页 URL 构造（task 接口不返回 detail_link）。 */
      siteBaseUrl: string;
    };
  };
}

function buildAuthConfig(): PanelAuthConfig {
  const modeRaw = env('PANEL_AUTH_MODE', '').trim();
  const legacyUserKey = envBoolFirst(['PANEL_AUTH_USER_KEY_ENABLED'], true);
  const legacyIdp = envBoolFirst(['PANEL_AUTH_IDP_ENABLED'], false);
  const legacyWoa = envBoolFirst(['PANEL_AUTH_IDP_WOA_ENABLED'], false);
  const modes = new Set(
    (modeRaw || (legacyIdp || legacyWoa ? 'user_key,woa' : legacyUserKey ? 'user_key' : ''))
      .split(',')
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean),
  );
  let userKeyEnabled = modes.has('user_key');
  const woaEnabled = modes.has('woa');
  const idpEnabled = woaEnabled || modes.has('idp');
  // 配置健壮性：user_key 是零配置默认登录方式。
  // 若解析后既没有 user_key 也没有任何 IdP（例如 PANEL_AUTH_MODE 填了未识别值、
  // 或未来 legacy 变量被移除后漏配），退化为"启用 user_key"，
  // 而不是让服务启动失败。这样"没开 WOA 时和 WOA 开发前一样能用"成为强不变量。
  if (!userKeyEnabled && !idpEnabled) {
    userKeyEnabled = true;
  }
  const appUrl = envFirst(['PANEL_AUTH_WOA_APP_URL', 'PANEL_AUTH_IDP_WOA_APP_URL'], '');
  const identityStorePath = env('PANEL_AUTH_IDENTITY_STORE_PATH', './data/panel-auth-identities.json');

  return {
    userKeyEnabled,
    idpEnabled,
    sessionTtlSeconds: envInt('PANEL_AUTH_SESSION_TTL_SECONDS', 28_800),
    sessionCookieName: env('PANEL_AUTH_SESSION_COOKIE_NAME', 'tdai_idp_session'),
    sessionSecure: envBoolFirst(['PANEL_AUTH_SESSION_SECURE'], appUrl.startsWith('https://')),
    // 仅在启用 IdP 时才需要密钥；未启用时留空，避免非 WOA 部署也生成密钥文件。
    sessionSecret: idpEnabled ? resolveSessionSecret(identityStorePath) : '',
    identityStorePath,
    woa: {
      enabled: woaEnabled,
      appToken: envFirst(['PANEL_AUTH_WOA_APP_TOKEN', 'PANEL_AUTH_IDP_WOA_APP_TOKEN'], ''),
      safeMode: envBoolFirst(['PANEL_AUTH_WOA_SAFE_MODE', 'PANEL_AUTH_IDP_WOA_SAFE_MODE'], true),
      requireSignature: envBoolFirst(['PANEL_AUTH_WOA_REQUIRE_SIGNATURE', 'PANEL_AUTH_IDP_WOA_REQUIRE_SIGNATURE'], true),
      appUrl,
      // 无内置默认值，必须显式配置：这两个地址属内网基础设施信息，硬编码进源码既是
      // 信息暴露，也会让漏配退化成静默错误（跳到错误地址且无报错）。
      // 缺失时由 WoaProvider.requiredUrl 在使用点显式抛错。
      loginUrl: env('PANEL_AUTH_WOA_LOGIN_URL', ''),
      logoutUrl: env('PANEL_AUTH_WOA_LOGOUT_URL', ''),
      paasId: envFirst(['PANEL_AUTH_WOA_PAAS_ID', 'PANEL_AUTH_IDP_WOA_PAAS_ID'], ''),
      defaultTeamId: envFirst(['PANEL_AUTH_WOA_DEFAULT_TEAM_ID', 'PANEL_AUTH_IDP_WOA_DEFAULT_TEAM_ID'], ''),
      defaultRole: env('PANEL_AUTH_WOA_DEFAULT_ROLE', 'member'),
      // 与 Core 的 METADATA_EXTERNAL_AUTH_PROVIDER 同名同义：部署时两侧配成同一个
      // 值即可（Core 侧未设置时回落 'local'，与本默认值一致，零配置即对齐）。
      authProvider: envFirst(
        ['METADATA_EXTERNAL_AUTH_PROVIDER', 'PANEL_AUTH_WOA_AUTH_PROVIDER'],
        'local',
      ),
    },
    taskSource: {
      enabled: env('TASK_SOURCE_ENABLED', '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
      tapd: {
        mcpUrl: env('TASK_SOURCE_TAPD_MCP_URL', ''),
        siteBaseUrl: env('TASK_SOURCE_TAPD_SITE_BASE_URL', ''),
      },
    },
  };
}

function buildTeambitionConfig(): PanelTeambitionConfig {
  const enabled = envBool('PANEL_TEAMBITION_ENABLED', false);
  const rawScopes = env('PANEL_TEAMBITION_TEAM_SCOPES', '[]');
  let parsedScopes: unknown;
  try {
    parsedScopes = JSON.parse(rawScopes);
  } catch {
    throw new Error('PANEL_TEAMBITION_TEAM_SCOPES must be a JSON array');
  }
  if (!Array.isArray(parsedScopes)) {
    throw new Error('PANEL_TEAMBITION_TEAM_SCOPES must be a JSON array');
  }
  const teamScopes: PanelTeambitionTeamScope[] = [];
  const seenTeamIds = new Set<string>();
  for (const item of parsedScopes) {
    if (!item || typeof item !== 'object') {
      throw new Error('PANEL_TEAMBITION_TEAM_SCOPES contains an invalid team scope');
    }
    const scope = item as Partial<PanelTeambitionTeamScope>;
    if (
      typeof scope.teamId !== 'string' ||
      typeof scope.organizationId !== 'string' ||
      !Array.isArray(scope.projectIds) ||
      scope.projectIds.some((projectId) => typeof projectId !== 'string')
    ) {
      throw new Error('PANEL_TEAMBITION_TEAM_SCOPES contains an invalid team scope');
    }
    const statusMap = parseTeambitionStatusMap(scope.statusMap);
    if (
      scope.defaultProjectId !== undefined &&
      (typeof scope.defaultProjectId !== 'string' ||
        !scope.defaultProjectId ||
        !(scope.projectIds as string[]).includes(scope.defaultProjectId))
    ) {
      throw new Error(
        'PANEL_TEAMBITION_TEAM_SCOPES contains an invalid team scope: defaultProjectId must be one of projectIds',
      );
    }
    if (seenTeamIds.has(scope.teamId)) {
      throw new Error('PANEL_TEAMBITION_TEAM_SCOPES contains a duplicate team_id');
    }
    seenTeamIds.add(scope.teamId);
    teamScopes.push({
      teamId: scope.teamId,
      organizationId: scope.organizationId,
      projectIds: scope.projectIds as string[],
      ...(scope.defaultProjectId === undefined ? {} : { defaultProjectId: scope.defaultProjectId }),
      statusMap,
    });
  }
  const taskUrlTemplate = env('PANEL_TEAMBITION_TASK_URL_TEMPLATE', '');
  if (taskUrlTemplate) {
    let parsed: URL;
    try {
      parsed = new URL(taskUrlTemplate);
    } catch {
      throw new Error('PANEL_TEAMBITION_TASK_URL_TEMPLATE must be an absolute URL');
    }
    if (
      parsed.protocol !== 'https:' ||
      parsed.username ||
      parsed.password ||
      !taskUrlTemplate.includes('{external_id}')
    ) {
      throw new Error('PANEL_TEAMBITION_TASK_URL_TEMPLATE is invalid');
    }
  }
  const publicBaseUrl = env('PANEL_TEAMBITION_PUBLIC_BASE_URL', '').replace(/\/+$/, '');
  if (publicBaseUrl) {
    let parsed: URL;
    try {
      parsed = new URL(publicBaseUrl);
    } catch {
      throw new Error('PANEL_TEAMBITION_PUBLIC_BASE_URL must be an absolute URL');
    }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
      throw new Error('PANEL_TEAMBITION_PUBLIC_BASE_URL is invalid');
    }
  }
  const statusWatcherEnabled = envBool('PANEL_TEAMBITION_STATUS_WATCHER_ENABLED', false);
  const statusWatcherInstance = env('PANEL_TEAMBITION_STATUS_WATCHER_INSTANCE_ID', '');
  const statusWatcherTeam = env('PANEL_TEAMBITION_STATUS_WATCHER_TEAM_ID', '');
  const statusWatcherUserKey = env('PANEL_TEAMBITION_STATUS_WATCHER_USER_KEY', '');
  const statusWatcherProjectIds = envList('PANEL_TEAMBITION_STATUS_WATCHER_PROJECT_IDS');
  const statusWatcherTaskIds = envList('PANEL_TEAMBITION_STATUS_WATCHER_TASK_IDS');
  const statusWatcherIntervalMs = envInt(
    'PANEL_TEAMBITION_STATUS_WATCHER_INTERVAL_MS',
    60_000,
  );
  if (statusWatcherEnabled) {
    if (!enabled || !envBool('PANEL_TEAMBITION_WRITE_ENABLED', false)) {
      throw new Error('PANEL_TEAMBITION_STATUS_WATCHER_ENABLED requires Teambition writes');
    }
    if (!statusWatcherInstance || !statusWatcherTeam || !statusWatcherUserKey) {
      throw new Error('PANEL_TEAMBITION_STATUS_WATCHER instance, team and user key are required');
    }
    if (!Number.isInteger(statusWatcherIntervalMs) || statusWatcherIntervalMs < 1 || statusWatcherIntervalMs > 2_147_483_647) {
      throw new Error('PANEL_TEAMBITION_STATUS_WATCHER_INTERVAL_MS must be a valid positive timer interval');
    }
  }
  const identityStorePath = env('PANEL_AUTH_IDENTITY_STORE_PATH', './data/panel-auth-identities.json');
  return {
    enabled,
    clientId: env('PANEL_TEAMBITION_CLIENT_ID', ''),
    issuer: env('PANEL_TEAMBITION_ISSUER', 'https://account.teambition.com'),
    authorizationUrl: env(
      'PANEL_TEAMBITION_AUTHORIZATION_URL',
      'https://account.teambition.com/oauth2/mcp/authorize',
    ),
    tokenUrl: env('PANEL_TEAMBITION_TOKEN_URL', 'https://account.teambition.com/oauth2/mcp/token'),
    revocationUrl: env(
      'PANEL_TEAMBITION_REVOCATION_URL',
      'https://account.teambition.com/oauth2/mcp/revoke',
    ),
    mcpUrl: env('PANEL_TEAMBITION_MCP_URL', 'https://open.teambition.com/api/mcp/v2'),
    callbackUrl: env('PANEL_TEAMBITION_CALLBACK_URL', ''),
    teamScopes,
    grantStorePath: env(
      'PANEL_TEAMBITION_GRANT_STORE_PATH',
      join(env('KNOWLEDGE_DATA_DIR', './data'), 'teambition-grants.json'),
    ),
    bindingStorePath: env(
      'PANEL_TEAMBITION_BINDING_STORE_PATH',
      join(env('KNOWLEDGE_DATA_DIR', './data'), 'teambition-bindings.json'),
    ),
    collaborationStorePath: env(
      'PANEL_TEAMBITION_COLLABORATION_STORE_PATH',
      join(env('KNOWLEDGE_DATA_DIR', './data'), 'teambition-collaboration.json'),
    ),
    statusDefaultsStorePath: env(
      'PANEL_TEAMBITION_STATUS_DEFAULTS_STORE_PATH',
      join(env('KNOWLEDGE_DATA_DIR', './data'), 'teambition-status-defaults.json'),
    ),
    statusMappingStorePath: env(
      'PANEL_TEAMBITION_STATUS_MAPPING_STORE_PATH',
      join(env('KNOWLEDGE_DATA_DIR', './data'), 'teambition-status-mapping.json'),
    ),
    configurationStorePath: env(
      'PANEL_TEAMBITION_CONFIGURATION_STORE_PATH',
      join(env('KNOWLEDGE_DATA_DIR', './data'), 'teambition-team-configuration.json'),
    ),
    migrationPath: env('PANEL_TEAMBITION_MIGRATION_PATH', ''),
    secret: enabled ? resolveTeambitionSecret(identityStorePath) : '',
    stateTtlSeconds: envInt('PANEL_TEAMBITION_STATE_TTL_SECONDS', 300),
    timeoutMs: envInt('PANEL_TEAMBITION_TIMEOUT_MS', 10_000),
    writeEnabled: envBool('PANEL_TEAMBITION_WRITE_ENABLED', false),
    dependencyWriteEnabled: envBool('PANEL_TEAMBITION_DEPENDENCY_WRITE_ENABLED', false),
    attachmentWriteEnabled: envBool('PANEL_TEAMBITION_ATTACHMENT_WRITE_ENABLED', false),
    taskUrlTemplate,
    publicBaseUrl,
    statusWatcher: {
      enabled: statusWatcherEnabled,
      instanceId: statusWatcherInstance,
      teamId: statusWatcherTeam,
      userKey: statusWatcherUserKey,
      projectIds: statusWatcherProjectIds,
      taskIds: statusWatcherTaskIds,
      intervalMs: statusWatcherIntervalMs,
      stateStorePath: env(
        'PANEL_TEAMBITION_STATUS_WATCHER_STATE_PATH',
        join(env('KNOWLEDGE_DATA_DIR', './data'), 'teambition-status-watcher.json'),
      ),
    },
  };
}

function parseTeambitionStatusMap(value: unknown): Record<string, string> {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('PANEL_TEAMBITION_TEAM_SCOPES contains an invalid statusMap');
  }
  const allowed = new Set(['backlog', 'todo', 'in_progress', 'in_review', 'done', 'cancelled']);
  const statusMap: Record<string, string> = {};
  for (const [statusId, stage] of Object.entries(value as Record<string, unknown>)) {
    if (!statusId || typeof stage !== 'string' || !allowed.has(stage)) {
      throw new Error('PANEL_TEAMBITION_TEAM_SCOPES contains an invalid statusMap');
    }
    statusMap[statusId] = stage;
  }
  return statusMap;
}

export function loadPanelConfig(): PanelConfig {
  const level = env('LOG_LEVEL', 'info') as LogLevel;
  const format = env('LOG_FORMAT', 'json') as 'json' | 'pretty';
  return {
    server: {
      host: env('HOST', '0.0.0.0'),
      port: envInt('PORT', 8123),
    },
    metadataInstancesConfig: env('METADATA_INSTANCES_CONFIG', './config/metadata-instances.json'),
    metadataRemoteTimeoutMs: envInt('METADATA_REMOTE_TIMEOUT_MS', 15_000),
    ui: {
      distDir: env('UI_DIST_DIR', './web/dist'),
      prototypeEditorDistDir: process.env.PROTOTYPE_EDITOR_DIST_DIR?.trim() || undefined,
    },
    log: {
      level: ['debug', 'info', 'warn', 'error'].includes(level) ? level : 'info',
      format: format === 'pretty' ? 'pretty' : 'json',
    },
    knowledge: {
      baseUrl: env('KNOWLEDGE_SERVICE_URL', 'http://127.0.0.1:8421'),
      authToken: env('KNOWLEDGE_AUTH_TOKEN', ''),
      timeoutMs: envInt('KNOWLEDGE_TIMEOUT_MS', 15_000),
    },
    knowledgeLlmBinding: {
      sync: envBool('KNOWLEDGE_LLM_BINDING_SYNC', true),
      proxyBaseUrl: env('KNOWLEDGE_LLM_PROXY_BASE_URL', 'http://127.0.0.1:8096'),
    },
    taskAttachmentDir: env('PANEL_TASK_ATTACHMENT_DIR', join(env('KNOWLEDGE_DATA_DIR', './data'), 'task-attachments')),
    agentTemplateDir: env('TDAI_AGENT_TEMPLATE_DIR', './data/agent-templates'),
    // 默认关闭（保守）：可观测页依赖内核 ClickHouse 埋点，未接入的部署不展示入口。
    featureAnalyticsEnabled: envBool('PANEL_FEATURE_ANALYTICS_ENABLED', false),
    clickhouse: {
      enabled: envBool('PANEL_CLICKHOUSE_ENABLED', false),
      url: env('PANEL_CLICKHOUSE_URL', ''),
      database: env('PANEL_CLICKHOUSE_DATABASE', 'default'),
      table: env('PANEL_CLICKHOUSE_TABLE', 'panel_api_call_logs'),
      user: env('PANEL_CLICKHOUSE_USER', 'default'),
      password: env('PANEL_CLICKHOUSE_PASSWORD', ''),
      flushIntervalMs: envInt('PANEL_CLICKHOUSE_FLUSH_INTERVAL_MS', 5000),
      flushThreshold: envInt('PANEL_CLICKHOUSE_FLUSH_THRESHOLD', 50),
      ttlDays: envInt('PANEL_CLICKHOUSE_TTL_DAYS', 90),
      requestTimeoutMs: envInt('PANEL_CLICKHOUSE_REQUEST_TIMEOUT_MS', 5000),
    },
    modelTest: {
      timeoutMs: envInt('PANEL_MODEL_TEST_TIMEOUT_MS', 20_000),
      // 默认关闭：生产不允许 http/loopback，防止实例被当成内网探测跳板。
      allowLoopback: envBool('PANEL_MODEL_TEST_ALLOW_LOOPBACK', false),
    },
    auth: buildAuthConfig(),
    teambition: buildTeambitionConfig(),
  };
}
