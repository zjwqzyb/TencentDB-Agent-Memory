/**
 * Reusable Teambition harness.
 *
 * It runs the real Panel routes and the real Core query module against a
 * simulated Teambition (official MCP, OAuth token and revocation endpoints)
 * and a simulated Meta kernel. Nothing leaves the process except optional
 * loopback HTTP for the Python MCP adapter.
 *
 * - In-process: `harness.app.request('/api/v1/teambition/...')`
 * - Real HTTP: `await harness.startServer({ connectionFile })`, then let the
 *   Python adapter read the connection file (see README.md).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Context } from 'hono';
import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { createUserTbQueryService } from '../../../MemoryCore/src/task-source/teambition/query-service.js';
import { InstanceRegistry } from '../../src/panel/config/instance-registry.js';
import { FileMemorySessionBindingStore } from '../../src/panel/teambition/memory-session-binding-store.js';
import { FetchSkillKernelAdapter } from '../../src/panel/kernel/adapters/fetch-skill-kernel-adapter.js';
import type { KernelHttpPort } from '../../src/panel/kernel/ports/kernel-http-port.js';
import { PanelUserIdResolver } from '../../src/panel/infra/user-id-resolver.js';
import type { PanelTeambitionConfig, PanelTeambitionTeamScope } from '../../src/panel/config/panel-config.js';
import { respondEnvelope } from '../../src/panel/http/envelope.js';
import { registerChatMemoryRoutes } from '../../src/panel/http/routes/chat-memory.js';
import { registerSkillProxyRoutes } from '../../src/panel/http/routes/skill/proxy.js';
import { registerTaskRoutes } from '../../src/panel/http/routes/task.js';
import { registerTaskAttachmentRoutes } from '../../src/panel/http/routes/task-attachments.js';
import { registerMetaProxyRoutes } from '../../src/panel/http/routes/meta/proxy.js';
import { registerTeambitionRoutes } from '../../src/panel/http/routes/teambition.js';
import { validatePanelMetaHeaders } from '../../src/panel/http/middleware/validate-panel-headers.js';
import type { PanelDeps } from '../../src/panel/panel-deps.js';
import { PanelTeambitionService } from '../../src/panel/teambition/service.js';
import type { TeambitionWriteServiceFactory } from '../../src/panel/teambition/contracts.js';

export const API_PREFIX = '/api/v1';
export const INSTANCE = 'instance-a';
export const TEAM = 'team-a';
export const PROJECT = 'project-a';
export const ORG = 'org-a';
export const CALLBACK = 'https://panel.example/api/v1/teambition/callback';
export const MCP = 'https://open.teambition.com/api/mcp/v2';
export const TOKEN = 'https://account.teambition.com/oauth2/mcp/token';
export const AUTHORIZE = 'https://account.teambition.com/oauth2/mcp/authorize';
export const REVOKE = 'https://account.teambition.com/oauth2/mcp/revoke';
export const SCOPES = 'user:read project:read task:read';
export const WRITE_SCOPES = `${SCOPES} task:write`;
export const DEFAULT_UPDATED = '2026-12-17T00:00:00.000Z';
/** The only host the official upload grant may point to; the harness serves it in-process. */
export const UPLOAD_ORIGIN = 'https://teambition-file.oss-cn-zhangjiakou.aliyuncs.com';

export const PYTHON_ADAPTER_SERVER_DIR = fileURLToPath(
  new URL('../../../agents/codex/mcp-hooks/server', import.meta.url),
);

export type HarnessUser = 'a' | 'b';

export interface TbTaskFixture {
  id: string;
  projectId: string;
  content: string;
  note: string | null;
  startDate: string | null;
  dueDate: string | null;
  /**
   * Teambition system completion time. The live API returns "" until the
   * task is accomplished. Panel only reads it; no write may carry it.
   */
  accomplishTime?: string | null;
  updated: string;
  executorId: string | null;
  isArchived: boolean;
  isDone: boolean;
  tfsId: string | null;
  uniqueId: string;
  ancestorIds: string[];
  parentTaskId: string | null;
}

export interface TbProjectFixture {
  name: string;
  isArchived: boolean;
  isSuspended: boolean;
  organizationId?: string;
  /** Teambition user ids that can see this project. Undefined means everyone. */
  accessibleTo?: string[];
  /** Project members returned by `teambition.project.member-query`. */
  members?: TbProjectMemberFixture[];
  /** Project roles returned by `teambition.project.role-query`. */
  roles?: TbProjectRoleFixture[];
}

export interface TbProjectMemberFixture {
  id: string;
  userId: string;
  role: number;
  roleIds: string[];
}

export interface TbProjectRoleFixture {
  id: string;
  level: number;
  isDefaultRole: boolean;
  name: string;
  originalId: string;
  permissions: Record<string, unknown>;
}

export interface TbTaskflowStatusFixture {
  id: string;
  taskflowId?: string;
  isDeleted?: boolean;
  kind: 'start' | 'normal' | 'end';
  name: string;
}

export interface TbAgentFixture {
  agent_id: string;
  team_id: string;
  owner_user_id: string;
  status: string;
  name: string;
}

export interface NativeIssueFixture {
  task_id: string;
  team_id: string;
  title: string;
  status: string;
  updated_at: string;
  issue: {
    stage: string;
    assignee_agent_id: string | null;
  };
}

export interface ParticipationFixture {
  id: string;
  team_id: string;
  task_id: string;
  agent_id: string;
  user_id: string;
  source: string;
  metadata_json: string;
  created_at: string;
  updated_at: string;
}

export interface TbCommentFixture {
  id: string;
  taskId: string;
  authorId: string;
  content: string;
  createdAt: string;
  /** Official file ids the comment carries on Teambition. */
  files: string[];
}

/** One upload credential the simulated Teambition issued, and what reached its object store. */
export interface TbUploadFixture {
  token: string;
  taskId: string;
  fileName: string;
  fileType: string;
  declaredSize: number;
  fileId: string;
  stored?: { size: number; sha256: string; contentType: string | null; data: Uint8Array };
  attachedTo?: string;
}

export interface TbActivityFixture {
  id: string;
  action: string;
  boundToObjectId: string;
  boundToObjectType: string;
  content: string;
  message: string;
  creatorId: string;
  createTime: string;
  updateTime: string;
}

export interface HarnessUserProfile {
  user_id: string;
  user_key: string;
  tb_user_id: string;
  agent_id: string;
  project_key: string;
}

export interface MetaCall {
  action: string;
  body: Record<string, unknown>;
  userKey: string;
}

export interface McpCall {
  token: string;
  tool: string;
  args: Record<string, unknown>;
}

export interface HarnessLog {
  level: string;
  message: string;
  fields?: Record<string, unknown>;
}

export interface KernelCall {
  path: string;
  body: Record<string, unknown>;
}

export interface HarnessServer {
  baseUrl: string;
  port: number;
  close(): Promise<void>;
}

export interface HarnessOptions {
  enabled?: boolean;
  /** Service instance used by this harness. Defaults to instance-a. */
  instanceId?: string;
  /** Memhub team used by this harness. Defaults to team-a. */
  teamId?: string;
  scopes?: PanelTeambitionTeamScope[];
  /**
   * Share only the Teambition binding and collaboration stores. Grants,
   * attachments and other Panel state stay in the harness's own directory.
   */
  sharedStoreDirectory?: string;
  /** Share the page-managed team configuration store across Panel processes. */
  configurationStorePath?: string;
  /** Share the personal grant store across Panel processes. */
  grantStorePath?: string;
  /** Tasks visible to both simulated TB accounts, e.g. one task bound by two members. */
  sharedTasks?: TbTaskFixture[];
  /** Enable the simulated write path. Production defaults to false. */
  writeEnabled?: boolean;
  dependencyWriteEnabled?: boolean;
  attachmentWriteEnabled?: boolean;
  taskUrlTemplate?: string;
  publicBaseUrl?: string;
  /** Legacy task-* -> Teambition mapping produced by the migration tool. */
  migrationPath?: string;
  /** Replaces the official write adapter around the same simulated MCP. */
  writeFactory?: TeambitionWriteServiceFactory;
  /**
   * Simulated TB project-management role data. The verifier is server-side
   * and keyed by the authenticated TB user id; callers never self-report it.
   */
  projectManagers?: Record<string, string[]>;
}

export function taskFixture(overrides: Partial<TbTaskFixture> = {}): TbTaskFixture {
  return {
    id: 'task-1',
    projectId: PROJECT,
    content: 'Task content',
    note: null,
    startDate: null,
    dueDate: null,
    accomplishTime: '',
    updated: DEFAULT_UPDATED,
    executorId: null,
    isArchived: false,
    isDone: false,
    tfsId: null,
    uniqueId: '1',
    ancestorIds: [],
    parentTaskId: null,
    ...overrides,
  };
}

export function teambitionConfig(
  directory: string,
  enabled: boolean,
  scopes: PanelTeambitionTeamScope[] = [{ teamId: TEAM, organizationId: ORG, projectIds: [PROJECT] }],
  overrides: Partial<PanelTeambitionConfig> = {},
): PanelTeambitionConfig {
  return {
    enabled,
    clientId: 'pre-registered-client',
    issuer: 'https://account.teambition.com',
    authorizationUrl: AUTHORIZE,
    tokenUrl: TOKEN,
    revocationUrl: REVOKE,
    mcpUrl: MCP,
    callbackUrl: CALLBACK,
    teamScopes: scopes,
    grantStorePath: join(directory, 'grants.json'),
    bindingStorePath: join(directory, 'bindings.json'),
    collaborationStorePath: join(directory, 'collaboration.json'),
    statusDefaultsStorePath: join(directory, 'status-defaults.json'),
    statusMappingStorePath: join(directory, 'status-mapping.json'),
    configurationStorePath: join(directory, 'team-configuration.json'),
    secret: 'test-only-teambition-secret',
    stateTtlSeconds: 300,
    timeoutMs: 1000,
    writeEnabled: false,
    dependencyWriteEnabled: false,
    attachmentWriteEnabled: false,
    taskUrlTemplate: '',
    publicBaseUrl: '',
    migrationPath: '',
    ...overrides,
  };
}

const logs: HarnessLog[] = [];
const logger = {
  debug: (message: string, fields?: Record<string, unknown>) => logs.push({ level: 'debug', message, fields }),
  info: (message: string, fields?: Record<string, unknown>) => logs.push({ level: 'info', message, fields }),
  warn: (message: string, fields?: Record<string, unknown>) => logs.push({ level: 'warn', message, fields }),
  error: (message: string, fields?: Record<string, unknown>) => logs.push({ level: 'error', message, fields }),
  child: () => logger,
};

interface Rpc {
  id?: number;
  method?: string;
  params?: { name?: string; arguments?: Record<string, unknown> };
}

export interface PendingAuthorization {
  url: URL;
  cookie: string;
  setCookie: string;
  state: string;
  code: string;
  teamId: string;
}

export interface PendingCandidateAuthorization extends PendingAuthorization {
  candidateId: string;
  version: number;
}

export interface TeambitionHarness {
  readonly app: Hono;
  readonly service: PanelTeambitionService;
  /** The simulated outbound fetch (OAuth endpoints and official MCP). */
  readonly fetchMock: (input: string | URL, init?: RequestInit) => Promise<Response>;
  readonly directory: string;
  readonly grantPath: string;
  readonly bindingPath: string;
  readonly config: PanelTeambitionConfig;
  readonly instanceRegistry: InstanceRegistry;
  readonly profiles: Record<HarnessUser, HarnessUserProfile>;
  readonly metaCalls: MetaCall[];
  readonly tokenBodies: URLSearchParams[];
  readonly revokedBodies: URLSearchParams[];
  readonly mcpCalls: McpCall[];
  readonly kernelCalls: KernelCall[];
  readonly logs: HarnessLog[];
  readonly members: Set<string>;
  readonly memberStatus: Map<string, string>;
  readonly memberRoles: Map<string, string>;
  teamOwnerUserId: string;
  teamStatus: string;
  /** Access token -> Teambition user that the simulated MCP reports for it. */
  readonly tokenUsers: Map<string, string>;
  /** Access token -> organization reported by user.me. Unset uses ORG. */
  readonly tokenOrganizations: Map<string, string>;
  readonly unauthorizedTokens: Set<string>;
  readonly disabledTbUsers: Set<string>;
  /** Tool names whose next call answers 401 and revokes that token, e.g. during a bind read-back. */
  readonly revokeBeforeTool: Set<string>;
  /** Async hooks run once before a tool is answered, e.g. a local disconnect during a read-back. */
  readonly beforeTool: Map<string, () => void | Promise<void>>;
  /** Teambition user -> tasks visible to that account. */
  readonly tasks: Map<string, TbTaskFixture[]>;
  readonly projects: Map<string, TbProjectFixture>;
  readonly agents: Map<string, TbAgentFixture>;
  readonly localTasks: Record<string, unknown>[];
  readonly localIssues: NativeIssueFixture[];
  readonly participationLogs: ParticipationFixture[];
  readonly comments: Map<string, TbCommentFixture[]>;
  /** Official task.activity rows, including non-comment activities. */
  readonly activities: Map<string, TbActivityFixture[]>;
  readonly dependencies: Map<string, Set<string>>;
  /** Tool name -> next-call failure mode. `lost` applies the write, then drops the response. */
  readonly failNext: Map<string, 'timeout' | 'lost' | 'error'>;
  /**
   * Upload credentials issued by the simulated `upload-token-create`, in
   * order. `stored` is set once the PUT reached the simulated object store.
   * `failNext` keys this step as `teambition.task.upload-token-create` and
   * the PUT as `attachment-upload`.
   */
  readonly uploads: TbUploadFixture[];
  /** Every PUT the simulated object store received, in order. */
  readonly putCalls: Array<{
    token: string;
    size: number;
    sha256: string;
    contentType: string | null;
    /** Every header name the PUT carried. The official adapter sends none. */
    headerNames: string[];
  }>;
  /** Every GET of a signed comment-file URL, with headers but without its signature. */
  readonly getCalls: Array<{ fileId: string; headerNames: string[] }>;
  readonly capabilities: {
    commentQuery: boolean;
    dependencyQuery: boolean;
    attachmentUpload: boolean;
    /** `teambition.task.tfs-available`, which lists statuses the task may enter. */
    statusQuery: boolean;
    /** `teambition.task.file-query`, which resolves comment file metadata. */
    fileQuery: boolean;
  };
  /** Simulates incomplete project paging for graph-completeness tests. */
  taskQueryMode: 'normal' | 'repeat-token' | 'empty-with-token';
  /** Controls the simulated project.query result for candidate verification tests. */
  projectQueryMode: 'normal' | 'empty' | 'multiple' | 'wrong-organization' | 'wrong-id';
  /** Simulates official activity/dependency paging and malformed rows. */
  activityQueryMode: 'normal' | 'repeat-token' | 'empty-with-token';
  dependencyQueryMode: 'normal' | 'repeat-token' | 'empty-with-token' | 'malformed';
  /** Force the simulated activity feed to ignore actions='comment'. */
  activityFilterBroken: boolean;
  activityPageSize: number;
  dependencyPageSize: number;
  upsertTask(task: TbTaskFixture): void;
  removeTask(taskId: string): void;
  setTaskStatus(taskId: string, status: {
    tfsId?: string | null;
    isDone?: boolean;
    isArchived?: boolean;
    accomplishTime?: string | null;
  }): void;
  /**
   * Statuses `teambition.task.tfs-available` offers the operator for one task.
   * Plain ids are accepted for status-target tests; rich fixtures are accepted
   * for completion-transition tests. `null` answers with a shape the Panel
   * cannot recognise.
   */
  setAvailableStatuses(
    taskId: string,
    statuses: ReadonlyArray<TbTaskflowStatusFixture | string | Record<string, unknown>> | null,
  ): void;
  /** Per-task rich fixtures for the statuses returned by `tfs-available`. */
  readonly availableTaskStatuses: Map<
    string,
    Array<TbTaskflowStatusFixture | Record<string, unknown>>
  >;
  /**
   * Full workflow statuses returned by `teambition.task.tfs-query`. The map is
   * separate from `availableTaskStatuses` because one task's complete workflow
   * is not the same as the statuses it may currently enter.
   */
  setWorkflowStatuses(
    taskId: string,
    statuses: ReadonlyArray<TbTaskflowStatusFixture | string | Record<string, unknown>>,
  ): void;
  /** Forces `teambition.task.tfs-query` to answer with a non-200 code. */
  setWorkflowStatusResponseCode(taskId: string, code: number): void;
  /** OAuth code -> Teambition user. Change it to simulate another TB account. */
  oauthAccount(code: HarnessUser, tbUserId: string): void;
  advance(milliseconds: number): void;
  setTokenLifetime(seconds: number, refresh: boolean): void;
  rejectRefresh(token: string): void;
  /**
   * Scope list the simulated authorization server returns. `undefined` grants
   * what Memhub asked for; `null` omits the `scope` field entirely.
   */
  setTokenScopes(scopes: readonly string[] | null | undefined): void;
  setTokenResponseStatus(status: number): void;
  setRevocationStatus(status: number): void;
  restart(options?: HarnessOptions): void;
  start(user: HarnessUser, teamId?: string): Promise<PendingAuthorization>;
  startCandidate(
    user: HarnessUser,
    project: string,
    options?: { teamId?: string; organizationId?: string },
  ): Promise<PendingCandidateAuthorization>;
  callback(pending: PendingAuthorization, overrides?: {
    cookie?: string;
    state?: string;
    returnTo?: string;
    error?: string;
  }): Promise<Response>;
  post(
    path: string,
    user: HarnessUser,
    body?: Record<string, unknown>,
    instanceId?: string,
  ): Promise<{
    response: Response;
    body: {
      data?: Record<string, unknown>;
      code?: number;
      message?: string;
      request_id?: string;
    };
  }>;
  startServer(options?: { connectionFile?: string; authorize?: HarnessUser[] }): Promise<HarnessServer>;
  closeServer(): Promise<void>;
  dispose(): void;
}

export function createTeambitionHarness(options: HarnessOptions = {}): TeambitionHarness {
  const directory = mkdtempSync(join(tmpdir(), 'panel-teambition-'));
  const instanceId = options.instanceId ?? INSTANCE;
  const teamId = options.teamId ?? TEAM;
  const clock = { now: 1_700_000_000_000 };
  const tokenState = {
    expiresIn: 3600,
    includeRefresh: true,
    rejectedRefresh: '',
    revocationStatus: 200,
    scopeOverride: undefined as readonly string[] | null | undefined,
    responseStatus: 200,
  };
  const oauthAccounts = new Map<string, string>([['a', 'tb-a'], ['b', 'tb-b']]);
  const refreshUsers = new Map<string, string>();
  let refreshCounter = 0;
  const profiles: Record<HarnessUser, HarnessUserProfile> = {
    a: { user_id: 'usr-a', user_key: 'key-a', tb_user_id: 'tb-a', agent_id: 'agent-a', project_key: 'harness-a' },
    b: { user_id: 'usr-b', user_key: 'key-b', tb_user_id: 'tb-b', agent_id: 'agent-b', project_key: 'harness-b' },
  };
  const users = new Map<string, string>([['key-a', 'usr-a'], ['key-b', 'usr-b']]);
  const members = new Set(['usr-a', 'usr-b']);
  const memberStatus = new Map<string, string>([['usr-a', 'active'], ['usr-b', 'active']]);
  const memberRoles = new Map<string, string>([['usr-a', 'admin'], ['usr-b', 'admin']]);
  const unrecognisedAvailableStatuses = new Set<string>();
  let teamOwnerUserId = 'usr-a';
  let teamStatus = 'active';
  const tokenUsers = new Map<string, string>();
  const tokenOrganizations = new Map<string, string>();
  const unauthorizedTokens = new Set<string>();
  const disabledTbUsers = new Set<string>();
  const revokeBeforeTool = new Set<string>();
  const beforeTool = new Map<string, () => void | Promise<void>>();
  const tasks = new Map<string, TbTaskFixture[]>([
    ['tb-a', [taskFixture({ id: 'task-tb-a', content: 'Task for tb-a' })]],
    ['tb-b', [taskFixture({ id: 'task-tb-b', content: 'Task for tb-b' })]],
  ]);
  for (const shared of options.sharedTasks ?? []) {
    tasks.get('tb-a')!.push(shared);
    tasks.get('tb-b')!.push(shared);
  }
  const projects = new Map<string, TbProjectFixture>();
  const agents = new Map<string, TbAgentFixture>([
    ['agent-a', { agent_id: 'agent-a', team_id: teamId, owner_user_id: 'usr-a', status: 'active', name: 'Agent A' }],
    ['agent-b', { agent_id: 'agent-b', team_id: teamId, owner_user_id: 'usr-b', status: 'active', name: 'Agent B' }],
  ]);
  const localTasks: Record<string, unknown>[] = [];
  const localIssues: NativeIssueFixture[] = [];
  const participationLogs: ParticipationFixture[] = [];
  const metaCalls: MetaCall[] = [];
  const tokenBodies: URLSearchParams[] = [];
  const revokedBodies: URLSearchParams[] = [];
  const mcpCalls: McpCall[] = [];
  const comments = new Map<string, TbCommentFixture[]>();
  const activities = new Map<string, TbActivityFixture[]>();
  const dependencies = new Map<string, Set<string>>();
  const availableTaskStatuses = new Map<
    string,
    Array<TbTaskflowStatusFixture | Record<string, unknown>>
  >();
  const workflowTaskStatuses = new Map<
    string,
    Array<TbTaskflowStatusFixture | Record<string, unknown>>
  >();
  const workflowStatusResponseCodes = new Map<string, number>();
  const failNext = new Map<string, 'timeout' | 'lost' | 'error'>();
  const capabilities = {
    commentQuery: true,
    dependencyQuery: true,
    attachmentUpload: true,
    statusQuery: true,
    fileQuery: true,
  };
  const taskQuery = { mode: 'normal' as 'normal' | 'repeat-token' | 'empty-with-token' };
  let projectQueryMode: 'normal' | 'empty' | 'multiple' | 'wrong-organization' | 'wrong-id' =
    'normal';
  const activityQuery = {
    mode: 'normal' as 'normal' | 'repeat-token' | 'empty-with-token',
    filterBroken: false,
    pageSize: 100,
  };
  const dependencyQuery = {
    mode: 'normal' as 'normal' | 'repeat-token' | 'empty-with-token' | 'malformed',
    pageSize: 100,
  };
  let pageRequestCount = 0;
  let activityRequestCount = 0;
  let dependencyRequestCount = 0;
  let writeVersion = 0;
  let nextTaskNumber = 1;
  let nextNativeIssueNumber = 1;
  let nextCommentNumber = 1;
  let nextActivityNumber = 1;
  let nextUploadNumber = 1;
  const uploads: TbUploadFixture[] = [];
  const putCalls: Array<{
    token: string;
    size: number;
    sha256: string;
    contentType: string | null;
    headerNames: string[];
  }> = [];
  const getCalls: Array<{ fileId: string; headerNames: string[] }> = [];

  function nextVersion(): string {
    writeVersion += 1;
    return new Date(clock.now + writeVersion).toISOString();
  }

  function findTask(taskId: string): TbTaskFixture | undefined {
    for (const list of tasks.values()) {
      const found = list.find((task) => task.id === taskId);
      if (found) return found;
    }
    return undefined;
  }

  function statusMapFor(task: TbTaskFixture): Record<string, string> {
    const scope = config.teamScopes.find(
      (item) => item.organizationId === ORG && item.projectIds.includes(task.projectId),
    );
    return scope?.statusMap ?? {};
  }

  function defaultTaskStatuses(task: TbTaskFixture): TbTaskflowStatusFixture[] {
    return Object.entries(statusMapFor(task)).map(([id, stage]) => ({
      id,
      taskflowId: `workflow-${task.projectId}`,
      isDeleted: false,
      kind: stage === 'todo' ? 'start' : stage === 'done' || stage === 'cancelled' ? 'end' : 'normal',
      name: id,
    }));
  }

  function withWorkflowFixtureDefaults(
    status: string | TbTaskflowStatusFixture | Record<string, unknown>,
    taskId: string,
  ): TbTaskflowStatusFixture | Record<string, unknown> {
    if (typeof status === 'string') {
      return {
        id: status,
        taskflowId: `workflow-${taskId}`,
        isDeleted: false,
        kind: 'normal' as const,
        name: status,
      };
    }
    const record = status as Record<string, unknown>;
    return {
      ...record,
      taskflowId: typeof record.taskflowId === 'string' && record.taskflowId
        ? record.taskflowId
        : `workflow-${taskId}`,
      isDeleted: record.isDeleted === undefined ? false : record.isDeleted,
    };
  }

  function upsertTask(task: TbTaskFixture): void {
    let found = false;
    for (const list of tasks.values()) {
      const index = list.findIndex((item) => item.id === task.id);
      if (index >= 0) {
        list[index] = task;
        found = true;
      }
    }
    if (!found) {
      for (const list of tasks.values()) list.push(task);
    }
  }

  function removeTask(taskId: string): void {
    for (const list of tasks.values()) {
      const index = list.findIndex((item) => item.id === taskId);
      if (index >= 0) list.splice(index, 1);
    }
  }

  function addActivity(
    taskId: string,
    input: Omit<TbActivityFixture, 'id' | 'boundToObjectId' | 'boundToObjectType' | 'creatorId' | 'createTime' | 'updateTime'>,
  ): TbActivityFixture {
    const now = new Date(clock.now).toISOString();
    const activity: TbActivityFixture = {
      id: `activity-${nextActivityNumber}`,
      boundToObjectId: taskId,
      boundToObjectType: 'task',
      creatorId: 'tb-a',
      createTime: now,
      updateTime: now,
      ...input,
    };
    nextActivityNumber += 1;
    const list = activities.get(taskId) ?? [];
    list.push(activity);
    activities.set(taskId, list);
    return activity;
  }

  const instanceRegistry = new InstanceRegistry([{
    instance_id: instanceId,
    name: 'Test',
    gateway_endpoint: 'https://kernel.example',
    api_key: 'test-kernel-key',
  }, {
    instance_id: 'instance-b',
    name: 'Test B',
    gateway_endpoint: 'https://kernel.example',
    api_key: 'test-kernel-key',
  }]);

  const metaKernel = {
    invoke: async (
      action: string,
      body: Record<string, unknown>,
      ctx: Record<string, unknown>,
    ) => {
      const userKey = String(ctx.userKey ?? '');
      metaCalls.push({ action, body, userKey });
      if (ctx.gatewayEndpoint !== 'https://kernel.example' || ctx.gatewayApiKey !== 'test-kernel-key') {
        throw new Error('unexpected kernel context');
      }
      const userId = users.get(userKey);
      if (!userId) throw new Error('unexpected caller');
      const ok = (data: unknown) => ({ code: 0, message: 'ok', request_id: 'test', data });
      const missing = (message: string) => ({ code: 404, message, request_id: 'test', data: null });
      if (action === 'auth/verify') {
        return ok({ valid: true, user: { user_id: userId, status: 'active' } });
      }
      if (action === 'team/get') {
        return ok({
          team_id: body.team_id,
          name: 'Team A',
          owner_user_id: teamOwnerUserId,
          status: teamStatus,
        });
      }
      if (action === 'team-member/get') {
        const memberId = String(body.user_id);
        if (!members.has(memberId)) return missing('member_not_found');
        return ok({
          team_id: body.team_id,
          user_id: memberId,
          role: memberRoles.get(memberId) ?? 'member',
          status: memberStatus.get(memberId),
        });
      }
      if (action === 'agent/get') {
        const agent = agents.get(String(body.agent_id));
        return agent ? ok({ ...agent }) : missing('agent_not_found');
      }
      if (action === 'agent/list') {
        const items = [...agents.values()].filter(
          (agent) =>
            agent.team_id === body.team_id &&
            (body.owner_user_id === undefined || agent.owner_user_id === body.owner_user_id) &&
            (body.status === undefined || agent.status === body.status),
        );
        return ok({ items, total: items.length });
      }
      if (action === 'task/list') {
        return ok({ items: localTasks, total: localTasks.length, limit: body.limit ?? 20, offset: body.offset ?? 0 });
      }
      if (action === 'issue/create') {
        const issueInput = body.issue && typeof body.issue === 'object'
          ? body.issue as { stage?: unknown; assignee_agent_id?: unknown }
          : {};
        const stage = typeof issueInput.stage === 'string' ? issueInput.stage : 'todo';
        const assigneeAgentId = issueInput.assignee_agent_id;
        const nativeIssue: NativeIssueFixture = {
          task_id: `task-native-created-${nextNativeIssueNumber}`,
          team_id: String(body.team_id),
          title: typeof body.title === 'string' ? body.title : '',
          status: ['done', 'cancelled'].includes(stage) ? 'completed' : 'running',
          updated_at: new Date(clock.now).toISOString(),
          issue: {
            stage,
            assignee_agent_id: typeof assigneeAgentId === 'string' ? assigneeAgentId : null,
          },
        };
        nextNativeIssueNumber += 1;
        localIssues.push(nativeIssue);
        return ok({ task_id: nativeIssue.task_id, team_id: nativeIssue.team_id });
      }
      if (action === 'task-agent/list') return ok({ items: [] });
      if (action === 'issue/list') {
        const offset = Number(body.offset ?? 0);
        const limit = Number(body.limit ?? 20);
        const items = localIssues
          .filter((issue) => issue.team_id === body.team_id)
          .slice(offset, offset + limit);
        return ok({ items, total: localIssues.length, limit, offset });
      }
      if (action === 'participation-log/list') {
        const offset = Number(body.offset ?? 0);
        const limit = Number(body.limit ?? 20);
        const filtered = participationLogs.filter((log) => (
          log.team_id === body.team_id &&
          (body.task_id === undefined || log.task_id === body.task_id) &&
          (body.agent_id === undefined || log.agent_id === body.agent_id) &&
          (body.user_id === undefined || log.user_id === body.user_id)
        ));
        return ok({
          items: filtered.slice(offset, offset + limit),
          total: filtered.length,
          limit,
          offset,
        });
      }
      if (action === 'task/get' || action === 'issue/get') {
        return ok({ items: [], total: 0 });
      }
      throw new Error(`unexpected kernel action: ${action}`);
    },
  };

  const fetchMock = async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const body = new URLSearchParams(String(init?.body ?? ''));
    if (url === TOKEN) {
      tokenBodies.push(body);
      if (tokenState.responseStatus !== 200) {
        return Response.json(
          { error: 'invalid_grant' },
          { status: tokenState.responseStatus },
        );
      }
      const grantedScopes = tokenState.scopeOverride === undefined
        ? (body.get('scope') ?? (config.writeEnabled ? WRITE_SCOPES : SCOPES)).split(/\s+/).filter(Boolean)
        : tokenState.scopeOverride;
      if (body.get('grant_type') === 'refresh_token') {
        if (tokenState.rejectedRefresh && body.get('refresh_token') === tokenState.rejectedRefresh) {
          return Response.json({ error: 'invalid_grant' }, { status: 400 });
        }
        const tbUserId = refreshUsers.get(body.get('refresh_token') ?? '') ?? 'unknown';
        refreshCounter += 1;
        return tokenResponse(
          tbUserId,
          `refreshed-${tbUserId}-${refreshCounter}`,
          `refresh-${tbUserId}-${refreshCounter}`,
          grantedScopes,
        );
      }
      const code = body.get('code') ?? 'unknown';
      return tokenResponse(oauthAccounts.get(code) ?? 'unknown', `access-${code}`, `refresh-${code}`, grantedScopes);
    }
    if (url === REVOKE) {
      revokedBodies.push(body);
      return new Response(null, { status: tokenState.revocationStatus });
    }
    if (url.startsWith(`${UPLOAD_ORIGIN}/`) && init?.method === 'GET') {
      return getUpload(url, init);
    }
    if (url.startsWith(`${UPLOAD_ORIGIN}/`)) {
      return putUpload(url, init);
    }
    if (url === MCP) {
      const token = String(init?.headers?.['Authorization'] ?? '').replace(/^Bearer /, '');
      if (unauthorizedTokens.has(token)) return new Response(null, { status: 401 });
      const message = JSON.parse(String(init?.body ?? '{}')) as Rpc;
      if (message.method === 'initialize') {
        return Response.json({
          jsonrpc: '2.0',
          id: message.id,
          result: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            serverInfo: { name: 'official-teambition', version: 'test' },
          },
        });
      }
      if (message.method === 'notifications/initialized') return new Response(null, { status: 202 });
      if (message.method === 'tools/call' && message.params) {
        const tool = message.params.name ?? '';
        const args = message.params.arguments ?? {};
        mcpCalls.push({ token, tool, args });
        const hook = beforeTool.get(tool);
        if (hook) {
          beforeTool.delete(tool);
          await hook();
        }
        if (revokeBeforeTool.delete(tool)) {
          unauthorizedTokens.add(token);
          return new Response(null, { status: 401 });
        }
        const tbUserId = tokenUsers.get(token) ?? 'unknown';
        const visible = tasks.get(tbUserId) ?? [];
        const failure = failNext.get(tool);
        if (failure) failNext.delete(tool);
        if (failure === 'timeout') throw new Error(`simulated timeout: ${tool}`);
        if (failure === 'error') {
          return Response.json({
            jsonrpc: '2.0',
            id: message.id,
            result: { content: [], structuredContent: { error: 'upstream_error' } },
          });
        }
        let structuredContent: Record<string, unknown>;
        if (tool === 'teambition.user.me') {
          structuredContent = {
            orgId: tokenOrganizations.get(token) ?? ORG,
            userId: tbUserId,
            name: 'Test User',
            email: '',
            phone: '',
            employeeNumber: '',
            role: 0,
            roleId: tbUserId,
            isDisabled: disabledTbUsers.has(tbUserId),
            dingtalk: {},
          };
        } else if (tool === 'teambition.project.query') {
          const project = projects.get(String(args.projectId));
          if (projectQueryMode === 'empty') {
            structuredContent = { code: 200, result: [] };
          } else if (projectQueryMode === 'multiple') {
            structuredContent = {
              code: 200,
              result: [
                {
                  id: args.projectId,
                  organizationId: project?.organizationId ?? ORG,
                  name: project?.name ?? `Project ${args.projectId}`,
                  uniqueIdPrefix: 'P',
                  isArchived: project?.isArchived ?? false,
                  isSuspended: project?.isSuspended ?? false,
                },
                {
                  id: args.projectId,
                  organizationId: project?.organizationId ?? ORG,
                  name: project?.name ?? `Project ${args.projectId}`,
                  uniqueIdPrefix: 'P',
                  isArchived: project?.isArchived ?? false,
                  isSuspended: project?.isSuspended ?? false,
                },
              ],
            };
          } else if (
            project?.accessibleTo &&
            !project.accessibleTo.includes(tbUserId)
          ) {
            structuredContent = { code: 200, result: [] };
          } else {
            structuredContent = {
              result: [{
                id: projectQueryMode === 'wrong-id' ? `${args.projectId}-other` : args.projectId,
                organizationId: projectQueryMode === 'wrong-organization'
                  ? 'org-other'
                  : project?.organizationId ?? ORG,
                name: project?.name ?? `Project ${args.projectId}`,
                uniqueIdPrefix: 'P',
                isArchived: project?.isArchived ?? false,
                isSuspended: project?.isSuspended ?? false,
              }],
            };
          }
        } else if (tool === 'teambition.project.member-query') {
          const project = projects.get(String(args.projectId));
          const member = project?.members?.find((item) => item.userId === args.userId);
          structuredContent = {
            code: 200,
            errorCode: '',
            errorMessage: '',
            nextPageToken: '',
            result: member ? [{ ...member }] : [],
          };
        } else if (tool === 'teambition.project.role-query') {
          const project = projects.get(String(args.projectId));
          const role = project?.roles?.find((item) => item.id === args.roleId);
          structuredContent = {
            result: role ? [{ ...role }] : [],
          };
        } else if (tool === 'teambition.project.task-query') {
          const pageSize = Number(args.pageSize);
          if (!Number.isInteger(pageSize) || pageSize < 1) {
            throw new Error('project.task-query requires a positive integer pageSize');
          }
          const projectTasks = visible.filter((task) => task.projectId === args.projectId);
          const offset = args.pageToken === undefined ? 0 : parsePageToken(String(args.pageToken));
          pageRequestCount += 1;
          let nextPageToken =
            offset + pageSize < projectTasks.length ? String(offset + pageSize) : null;
          if (
            taskQuery.mode === 'repeat-token' ||
            taskQuery.mode === 'empty-with-token'
          ) {
            nextPageToken = String(offset);
          }
          structuredContent = {
            result:
              taskQuery.mode === 'empty-with-token' && pageRequestCount > 1
                ? []
                : projectTasks.slice(offset, offset + pageSize),
            nextPageToken,
          };
        } else if (tool === 'teambition.task.query') {
          structuredContent = {
            result: visible
              .filter((task) => task.id === args.taskId)
              .map((task) => ({ ...task, taskId: task.id })),
          };
        } else if (tool === 'teambition.task.create') {
          assertNoScheduleWrite(tool, args);
          assertOfficialWriteArgs(tool, args);
          const task: TbTaskFixture = {
            id: `task-created-${nextTaskNumber}`,
            projectId: String(args.projectId),
            content: String(args.content ?? ''),
            note: typeof args.note === 'string' ? args.note : null,
            startDate: null,
            dueDate: null,
            accomplishTime: '',
            updated: nextVersion(),
            executorId: null,
            isArchived: false,
            isDone: false,
            tfsId: null,
            uniqueId: String(nextTaskNumber),
            ancestorIds: [],
            parentTaskId: typeof args.parentTaskId === 'string' ? args.parentTaskId : null,
          };
          nextTaskNumber += 1;
          upsertTask(task);
          addActivity(task.id, {
            action: 'create',
            content: '',
            message: 'created the task',
          });
          structuredContent = {
            taskId: task.id,
            content: task.content,
            projectId: task.projectId,
            executorId: '',
            involveMembers: [],
            priority: 0,
          };
        } else if (tool === 'teambition.task.update') {
          assertNoProtectedScheduleWrite(tool, args);
          assertOfficialWriteArgs(tool, args);
          const task = findTask(String(args.taskId));
          if (!task) structuredContent = { error: 'not_found' };
          else {
            if (args.content !== undefined) task.content = String(args.content);
            if (args.note !== undefined) {
              task.note = typeof args.note === 'string' ? args.note : null;
            }
            if (args.executorId !== undefined) {
              task.executorId = String(args.executorId);
            }
            if (args.startDate !== undefined) task.startDate = String(args.startDate);
            if (args.dueDate !== undefined) task.dueDate = String(args.dueDate);
            task.updated = nextVersion();
            structuredContent = {
              taskId: task.id,
              phases: [{ name: 'fields', result: { updated: task.updated } }],
            };
          }
        } else if (tool === 'teambition.task.update-parent') {
          assertOfficialWriteArgs(tool, args);
          const task = findTask(String(args.taskId));
          const parent = findTask(String(args.targetId));
          if (!task || !parent || parent.projectId !== task.projectId) {
            structuredContent = { error: 'not_found' };
          } else {
            task.parentTaskId = parent.id;
            task.ancestorIds = [...parent.ancestorIds, parent.id];
            task.updated = nextVersion();
            structuredContent = { taskId: task.id, parentTaskId: parent.id };
          }
        } else if (tool === 'teambition.task.tfs-available') {
          assertOfficialWriteArgs(tool, args);
          const task = visible.find((item) => item.id === args.taskId);
          if (!capabilities.statusQuery) structuredContent = { error: 'unsupported' };
          else if (!task) structuredContent = { error: 'not_found' };
          else if (unrecognisedAvailableStatuses.has(task.id)) {
            structuredContent = { result: { currentStatus: task.tfsId } };
          }
          else {
            const result = availableTaskStatuses.get(task.id) ?? defaultTaskStatuses(task);
            const current = result.find((status) => status.id === task.tfsId);
            structuredContent = {
              currentStatus: current ?? { id: task.tfsId, kind: 'normal', name: task.tfsId ?? '' },
              result,
            };
          }
        } else if (tool === 'teambition.task.tfs-query') {
          assertOfficialWriteArgs(tool, args);
          const task = visible.find((item) => item.id === args.taskId);
          if (!task) structuredContent = { error: 'not_found' };
          else {
            const responseCode = workflowStatusResponseCodes.get(task.id) ?? 200;
            // Test-only compatibility: an available-status fixture is also a
            // complete workflow when no explicit workflow fixture was set.
            const result = workflowTaskStatuses.get(task.id)
              ?? availableTaskStatuses.get(task.id)
              ?? defaultTaskStatuses(task);
            structuredContent = {
              code: responseCode,
              result: responseCode === 200 ? result : [],
            };
          }
        } else if (tool === 'teambition.task.update-status') {
          assertOfficialWriteArgs(tool, args);
          const task = findTask(String(args.taskId));
          if (!task) structuredContent = { error: 'not_found' };
          else {
            task.tfsId = String(args.taskflowstatusId);
            task.updated = nextVersion();
            const accomplished = statusMapFor(task)[task.tfsId] === 'done';
            task.isDone = accomplished;
            task.accomplishTime = accomplished ? new Date(clock.now).toISOString() : '';
            structuredContent = {
              taskId: task.id,
              updatedFields: ['status'],
              acknowledged: true,
              providerResult: {
                taskflowstatusId: task.tfsId,
                updated: task.updated,
              },
            };
          }
        } else if (tool === 'teambition.task.upload-token-create') {
          assertOfficialWriteArgs(tool, args);
          if (!capabilities.attachmentUpload) structuredContent = { error: 'unsupported' };
          else if (!findTask(String(args.taskId))) structuredContent = { error: 'not_found' };
          else {
            const token = `file-token-${nextUploadNumber}`;
            const upload: TbUploadFixture = {
              token,
              taskId: String(args.taskId),
              fileName: String(args.fileName),
              fileType: String(args.fileType),
              declaredSize: Number(args.fileSize),
              // Official file ids are 24 lowercase hex characters.
              fileId: `a${String(nextUploadNumber).padStart(23, '0')}`,
            };
            nextUploadNumber += 1;
            uploads.push(upload);
            structuredContent = {
              code: 200,
              result: {
                token,
                uploadUrl: `${UPLOAD_ORIGIN}/harness-bucket/${encodeURIComponent(token)}?signature=test`,
                upload: { ContentType: upload.fileType },
              },
            };
          }
        } else if (tool === 'teambition.task.comment') {
          assertOfficialWriteArgs(tool, args);
          const task = findTask(String(args.taskId));
          if (!task) structuredContent = { error: 'not_found' };
          else {
            // Tokens are single-use and bound to the task they were issued for.
            const files = ((args.fileTokens as string[] | undefined) ?? []).map((token) => {
              const upload = uploads.find((item) => item.token === token);
              if (!upload?.stored) {
                throw new Error(`task.comment received an unknown or unstored file token: ${token}`);
              }
              if (upload.attachedTo) {
                throw new Error(`task.comment received a file token twice: ${token}`);
              }
              if (upload.taskId !== task.id) {
                throw new Error('task.comment received a file token issued for another task');
              }
              upload.attachedTo = task.id;
              return upload.fileId;
            });
            const comment: TbCommentFixture = {
              id: `comment-${nextCommentNumber}`,
              taskId: task.id,
              authorId: tbUserId,
              content: String(args.content ?? ''),
              createdAt: new Date(clock.now).toISOString(),
              files,
            };
            nextCommentNumber += 1;
            const list = comments.get(task.id) ?? [];
            list.push(comment);
            comments.set(task.id, list);
            addActivity(task.id, {
              action: 'comment',
              // The official activity feed returns a comment as this envelope.
              // Comment files are listed as bare ids; their metadata comes
              // from task.file-query for this activity.
              content: JSON.stringify({
                attachments: [],
                comment: comment.content,
                isOnlyNotifyMentions: false,
                files,
              }),
              message: '',
            });
            // An acceptance summary advances the task's remote version. The
            // later status transition must read that value for itself.
            if (String(args.content ?? '').startsWith('Memhub Agent 验收通过')) {
              task.updated = nextVersion();
            }
            structuredContent = {
              id: comment.id,
              creatorId: comment.authorId,
              boundToObjectId: task.id,
              boundToObjectType: 'task',
              createTime: comment.createdAt,
              content: { title: '', comment: comment.content },
            };
          }
        } else if (tool === 'teambition.task.activity') {
          if (!capabilities.commentQuery) structuredContent = { error: 'unsupported' };
          else {
            const taskId = String(args.taskId);
            const requestedActions =
              typeof args.actions === 'string'
                ? args.actions.split(',').filter(Boolean)
                : [];
            const rows = (activities.get(taskId) ?? [])
              .filter(
                (activity) =>
                  activityQuery.filterBroken ||
                  requestedActions.length === 0 ||
                  requestedActions.includes(activity.action),
              )
              .sort((left, right) => left.createTime.localeCompare(right.createTime));
            const offset =
              args.pageToken === undefined ? 0 : parsePageToken(String(args.pageToken));
            activityRequestCount += 1;
            let nextPageToken =
              offset + activityQuery.pageSize < rows.length
                ? String(offset + activityQuery.pageSize)
                : null;
            if (
              activityQuery.mode === 'repeat-token' ||
              activityQuery.mode === 'empty-with-token'
            ) {
              nextPageToken = String(offset);
            }
            structuredContent = {
              code: 200,
              errorCode: '',
              errorMessage: '',
              result:
                activityQuery.mode === 'empty-with-token' && activityRequestCount > 1
                  ? []
                  : rows.slice(offset, offset + activityQuery.pageSize),
              nextPageToken,
            };
          }
        } else if (tool === 'teambition.task.file-query') {
          const keys = Object.keys(args).sort().join(',');
          if (keys !== 'activityId,fileIds,needSign,taskId') {
            throw new Error(`${tool} received unexpected arguments: ${keys}`);
          }
          if (typeof args.needSign !== 'boolean') throw new Error(`${tool} requires boolean needSign`);
          if (!capabilities.fileQuery) structuredContent = { error: 'unsupported' };
          else {
            const taskId = String(args.taskId);
            const row = (activities.get(taskId) ?? []).find(
              (item) => item.id === args.activityId && item.action === 'comment',
            );
            const attached = row ? (JSON.parse(row.content) as { files: string[] }).files : [];
            const result = String(args.fileIds)
              .split(',')
              .filter((id) => attached.includes(id))
              .flatMap((id) => {
                const upload = uploads.find(
                  (item) => item.fileId === id && item.attachedTo === taskId && item.stored,
                );
                if (!upload) return [];
                return [{
                  id,
                  fileName: upload.fileName,
                  fileSize: upload.stored!.size,
                  mimeType: upload.fileType,
                  created: new Date(clock.now).toISOString(),
                  // Present in the real payload shape. It must never be persisted.
                  downloadUrl: args.needSign
                    ? `${UPLOAD_ORIGIN}/download/${id}?sig=SECRET-SIGNATURE`
                    : `https://files.teambition.example/${id}?sig=SECRET-SIGNATURE`,
                }];
              });
            structuredContent = { result };
          }
        } else if (tool === 'teambition.task.dependency-create') {
          assertOfficialWriteArgs(tool, args);
          const fromTask = findTask(String(args.fromTaskId));
          const toTask = findTask(String(args.toTaskId));
          if (!fromTask || !toTask) structuredContent = { error: 'not_found' };
          else {
            const edges = dependencies.get(toTask.id) ?? new Set<string>();
            edges.add(fromTask.id);
            dependencies.set(toTask.id, edges);
            const created = new Date(clock.now).toISOString();
            structuredContent = {
              code: 200,
              errorCode: '',
              errorMessage: '',
              result: dependencyEdge(fromTask.id, toTask.id, String(args.kind), created),
            };
          }
        } else if (tool === 'teambition.task.dependency-query') {
          if (!capabilities.dependencyQuery) structuredContent = { error: 'unsupported' };
          else {
            const requestedIds = String(args.taskId)
              .split(',')
              .map((value) => value.trim())
              .filter(Boolean);
            const offset =
              args.pageToken === undefined ? 0 : parsePageToken(String(args.pageToken));
            dependencyRequestCount += 1;
            const rows =
              dependencyQuery.mode === 'malformed'
                ? [
                    {
                      id: 'malformed-dependency',
                      fromId: requestedIds[0] ?? '',
                      toId: requestedIds[0] ?? '',
                      kind: 'unknown',
                    },
                  ]
                : dependencyRows(requestedIds);
            let nextPageToken =
              offset + dependencyQuery.pageSize < rows.length
                ? String(offset + dependencyQuery.pageSize)
                : null;
            if (
              dependencyQuery.mode === 'repeat-token' ||
              dependencyQuery.mode === 'empty-with-token'
            ) {
              nextPageToken = String(offset);
            }
            structuredContent = {
              code: 200,
              errorCode: '',
              errorMessage: '',
              result:
                dependencyQuery.mode === 'empty-with-token' && dependencyRequestCount > 1
                  ? []
                  : rows.slice(offset, offset + dependencyQuery.pageSize),
              nextPageToken,
            };
          }
        } else {
          throw new Error(`unexpected MCP tool: ${tool}`);
        }
        if (failure === 'lost') throw new Error(`simulated lost response: ${tool}`);
        return Response.json({
          jsonrpc: '2.0',
          id: message.id,
          result: { content: [], structuredContent },
        });
      }
    }
    throw new Error(`unexpected outbound request: ${url}`);
  };

  /** Task creation must not carry a schedule field. */
  function assertNoScheduleWrite(tool: string, args: Record<string, unknown>): void {
    for (const key of [
      'startDate',
      'dueDate',
      'start_date',
      'due_date',
      'accomplishTime',
      'accomplish_time',
    ]) {
      if (args[key] !== undefined) throw new Error(`${tool} must not write the schedule: ${key}`);
    }
  }

  /**
   * Panel may set startDate on the controlled claim path and dueDate on the
   * controlled completion path. Teambition's system completion time stays
   * read-only.
   */
  function assertNoProtectedScheduleWrite(tool: string, args: Record<string, unknown>): void {
    for (const key of [
      'start_date',
      'due_date',
      'accomplishTime',
      'accomplish_time',
    ]) {
      if (args[key] !== undefined) {
        throw new Error(`${tool} must not write the protected schedule field: ${key}`);
      }
    }
  }

  /** The official MCP schemas reject unknown arguments and require these fields. */
  function assertOfficialWriteArgs(tool: string, args: Record<string, unknown>): void {
    const forbidden = ['expectedUpdated', 'dependsOnTaskId', 'taskIdAndDependsOnTaskId'];
    for (const key of forbidden) {
      if (key in args) throw new Error(`${tool} received non-official argument: ${key}`);
    }
    if (tool === 'teambition.task.create') {
      for (const key of ['content', 'projectId']) {
        if (typeof args[key] !== 'string' || !args[key]) {
          throw new Error(`${tool} requires string ${key}`);
        }
      }
      return;
    }
    if (tool === 'teambition.task.upload-token-create') {
      const keys = Object.keys(args).sort().join(',');
      if (keys !== 'fileName,fileSize,fileType,taskId') {
        throw new Error(`${tool} received non-official arguments: ${keys}`);
      }
      for (const key of ['fileName', 'fileType', 'taskId']) {
        if (typeof args[key] !== 'string' || !args[key]) {
          throw new Error(`${tool} requires string ${key}`);
        }
      }
      if (!Number.isInteger(args.fileSize) || Number(args.fileSize) < 0) {
        throw new Error(`${tool} requires a non-negative integer fileSize`);
      }
      return;
    }
    if (tool === 'teambition.task.update-parent') {
      for (const key of ['taskId', 'targetId']) {
        if (typeof args[key] !== 'string' || !args[key]) {
          throw new Error(`${tool} requires string ${key}`);
        }
      }
      for (const key of Object.keys(args)) {
        if (!['taskId', 'targetId'].includes(key)) {
          throw new Error(`${tool} received non-official argument: ${key}`);
        }
      }
      return;
    }
    if (tool === 'teambition.task.update' && 'parentTaskId' in args) {
      throw new Error(`${tool} received non-official argument: parentTaskId`);
    }
    if (tool === 'teambition.task.update' && args.startDate !== undefined) {
      const keys = Object.keys(args);
      if (keys.some((key) => key !== 'taskId' && key !== 'startDate')) {
        throw new Error(`${tool} startDate write must be standalone: ${keys.join(',')}`);
      }
      const startDate = args.startDate;
      const isUtcIso =
        typeof startDate === 'string' &&
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(startDate);
      if (!isUtcIso) {
        throw new Error(`${tool} requires a UTC ISO timestamp for startDate`);
      }
    }
    if (tool === 'teambition.task.update' && args.dueDate !== undefined) {
      const keys = Object.keys(args);
      if (keys.some((key) => key !== 'taskId' && key !== 'dueDate')) {
        throw new Error(`${tool} dueDate write must be standalone: ${keys.join(',')}`);
      }
      const dueDate = args.dueDate;
      const isUtcIso =
        typeof dueDate === 'string' &&
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(dueDate);
      if (!isUtcIso) {
        throw new Error(`${tool} requires a UTC ISO timestamp for dueDate`);
      }
    }
    if (tool === 'teambition.task.update' && args.executorId !== undefined) {
      if (typeof args.executorId !== 'string' || !args.executorId) {
        throw new Error(`${tool} requires a non-empty executorId to assign an executor`);
      }
    }
    if (tool === 'teambition.task.dependency-create') {
      for (const key of ['fromTaskId', 'kind', 'toTaskId']) {
        if (typeof args[key] !== 'string' || !args[key]) {
          throw new Error(`${tool} requires string ${key}`);
        }
      }
      if (!['F->S', 'F->F', 'S->S', 'S->F'].includes(String(args.kind))) {
        throw new Error(`${tool} received invalid kind`);
      }
      return;
    }
    if (typeof args.taskId !== 'string' || !args.taskId) {
      throw new Error(`${tool} requires string taskId`);
    }
    if (tool === 'teambition.task.comment' && (typeof args.content !== 'string' || !args.content)) {
      throw new Error(`${tool} requires non-empty content`);
    }
    if (
      tool === 'teambition.task.comment' &&
      args.fileTokens !== undefined &&
      (!Array.isArray(args.fileTokens) ||
        args.fileTokens.length < 1 ||
        args.fileTokens.length > 30 ||
        args.fileTokens.some((token) => typeof token !== 'string' || !token))
    ) {
      throw new Error(`${tool} requires 1 to 30 non-empty fileTokens`);
    }
    if (
      tool === 'teambition.task.comment' &&
      Object.keys(args).some((key) => !['taskId', 'content', 'fileTokens', 'mention', 'renderMode'].includes(key))
    ) {
      throw new Error(`${tool} received non-official arguments`);
    }
    if (
      tool === 'teambition.task.update-status' &&
      (typeof args.taskflowstatusId !== 'string' ||
        Object.keys(args).some(
          (key) => !['taskId', 'taskflowstatusId', 'tfsName', 'tfsUpdateNote'].includes(key),
        ))
    ) {
      throw new Error(`${tool} accepts only the official status arguments`);
    }
  }

  /**
   * The simulated object store behind the official upload host. Every PUT
   * the Panel issues lands here and is recorded; nothing is forwarded.
   */
  async function putUpload(url: string, init?: RequestInit): Promise<Response> {
    if (init?.method !== 'PUT') throw new Error(`unexpected upload method: ${init?.method}`);
    if (init.redirect !== 'error' || init.credentials !== 'omit') {
      throw new Error('attachment PUT must refuse redirects and omit credentials');
    }
    const hook = beforeTool.get('attachment-upload');
    if (hook) {
      beforeTool.delete('attachment-upload');
      await hook();
    }
    const token = decodeURIComponent(new URL(url).pathname.split('/').pop() ?? '');
    const upload = uploads.find((item) => item.token === token);
    if (!upload) throw new Error(`PUT for an unknown upload token: ${token}`);
    const bytes = await readBodyBytes(init.body);
    const headers = new Headers(init.headers);
    const contentType = headers.get('content-type');
    const headerNames = [...headers.keys()];
    const failure = failNext.get('attachment-upload');
    if (failure) failNext.delete('attachment-upload');
    if (failure === 'timeout') {
      throw Object.assign(new Error('simulated upload timeout'), { name: 'AbortError' });
    }
    if (failure === 'error') return new Response(null, { status: 403 });
    upload.stored = {
      size: bytes.byteLength,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      contentType,
      data: bytes,
    };
    putCalls.push({ token, ...upload.stored, headerNames });
    if (failure === 'lost') throw new Error('simulated lost upload response');
    return new Response(null, { status: 200 });
  }

  async function getUpload(url: string, init?: RequestInit): Promise<Response> {
    if (init?.redirect !== 'error' || init?.credentials !== 'omit') {
      throw new Error('attachment GET must refuse redirects and omit credentials');
    }
    const fileId = new URL(url).pathname.split('/').pop() ?? '';
    const upload = uploads.find((item) => item.fileId === fileId && item.stored);
    const headers = new Headers(init.headers);
    getCalls.push({ fileId, headerNames: [...headers.keys()] });
    if (!upload?.stored) return new Response(null, { status: 404 });
    if ([...headers.keys()].some((name) => ['authorization', 'cookie'].includes(name.toLowerCase()))) {
      throw new Error('attachment GET must not carry credentials');
    }
    const failure = failNext.get('attachment-download');
    if (failure) failNext.delete('attachment-download');
    if (failure === 'timeout') {
      throw Object.assign(new Error('simulated download timeout'), { name: 'AbortError' });
    }
    if (failure === 'error') return new Response(null, { status: 403 });
    return new Response(upload.stored.data, {
      status: 200,
      headers: { 'Content-Type': upload.fileType },
    });
  }

  async function readBodyBytes(body: RequestInit['body']): Promise<Buffer> {
    if (body === undefined || body === null) return Buffer.alloc(0);
    if (typeof body === 'string') return Buffer.from(body);
    if (body instanceof Uint8Array) return Buffer.from(body);
    if (body instanceof ArrayBuffer) return Buffer.from(new Uint8Array(body));
    if (ArrayBuffer.isView(body)) {
      return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
    }
    if (body instanceof Blob) return Buffer.from(await body.arrayBuffer());
    if (typeof body === 'object' && Symbol.asyncIterator in body) {
      const chunks: Buffer[] = [];
      for await (const chunk of body) chunks.push(Buffer.from(chunk as Uint8Array));
      return Buffer.concat(chunks);
    }
    throw new Error('unexpected upload body');
  }

  function dependencyEdge(fromId: string, toId: string, kind: string, created: string) {
    return {
      created,
      creatorId: 'tb-a',
      fromId,
      id: `dep-${fromId}-${toId}-${kind}`,
      kind,
      lagTime: 0,
      scopes: [`project:${PROJECT}`],
      toId,
      updated: created,
    };
  }

  function dependencyRows(requestedIds: string[]) {
    const rows: Array<ReturnType<typeof dependencyEdge>> = [];
    for (const [toId, predecessors] of dependencies) {
      if (!requestedIds.includes(toId)) continue;
      for (const fromId of predecessors) {
        if (!requestedIds.includes(fromId) && !requestedIds.includes(toId)) continue;
        rows.push(dependencyEdge(fromId, toId, 'F->S', new Date(clock.now).toISOString()));
      }
    }
    return rows.sort((left, right) => left.id.localeCompare(right.id));
  }

  function tokenResponse(
    tbUserId: string,
    accessToken: string,
    refreshToken: string | null,
    grantedScopes: readonly string[] | null,
  ): Response {
    tokenUsers.set(accessToken, tbUserId);
    const issuedRefreshToken = tokenState.includeRefresh ? refreshToken : null;
    if (issuedRefreshToken) refreshUsers.set(issuedRefreshToken, tbUserId);
    return Response.json({
      access_token: accessToken,
      ...(issuedRefreshToken ? { refresh_token: issuedRefreshToken } : {}),
      expires_in: tokenState.expiresIn,
      token_type: 'Bearer',
      ...(grantedScopes === null ? {} : { scope: grantedScopes.join(' ') }),
    });
  }

  function parsePageToken(token: string): number {
    if (!/^\d{1,9}$/.test(token)) throw new Error(`invalid page token: ${token}`);
    return Number(token);
  }

  const configOverrides: Partial<PanelTeambitionConfig> = {
    writeEnabled: options.writeEnabled ?? false,
    dependencyWriteEnabled: options.dependencyWriteEnabled ?? false,
    attachmentWriteEnabled: options.attachmentWriteEnabled ?? false,
    taskUrlTemplate: options.taskUrlTemplate ?? '',
    publicBaseUrl: options.publicBaseUrl ?? '',
    migrationPath: options.migrationPath ?? '',
    ...(options.configurationStorePath
      ? { configurationStorePath: options.configurationStorePath }
      : {}),
    ...(options.grantStorePath ? { grantStorePath: options.grantStorePath } : {}),
    ...(options.sharedStoreDirectory
      ? {
          bindingStorePath: join(options.sharedStoreDirectory, 'bindings.json'),
          collaborationStorePath: join(options.sharedStoreDirectory, 'collaboration.json'),
          statusDefaultsStorePath: join(options.sharedStoreDirectory, 'status-defaults.json'),
          statusMappingStorePath: join(options.sharedStoreDirectory, 'status-mapping.json'),
        }
      : {}),
  };
  let config = teambitionConfig(
    directory,
    options.enabled ?? true,
    options.scopes,
    configOverrides,
  );
  let teambition = new PanelTeambitionService({
    config,
    instanceRegistry,
    metaKernel,
    logger,
    fetch: fetchMock as typeof fetch,
    queryFactory: createUserTbQueryService,
    now: () => clock.now,
    attachmentRoot: join(directory, 'attachments'),
    writeFactory: options.writeFactory,
    projectManagementVerifier: options.projectManagers === undefined
      ? undefined
      : async ({ tbUserId, projectId }) =>
          options.projectManagers?.[tbUserId]?.includes(projectId) ?? false,
  });
  let server: HarnessServer | undefined;
  let httpServer: ReturnType<typeof serve> | undefined;
  const memorySessionBindings = new FileMemorySessionBindingStore(
    join(directory, 'memory-session-bindings.json'),
  );
  const kernelCalls: KernelCall[] = [];
  const kernelApp = new Hono();
  kernelApp.post('/v3/conversation/add', async (c) => {
    const body = await c.req.json() as Record<string, unknown>;
    kernelCalls.push({ path: '/v3/conversation/add', body });
    const messages = Array.isArray(body.messages) ? body.messages : [];
    return c.json({
      code: 0,
      message: 'ok',
      request_id: c.req.header('x-request-id') ?? '',
      data: { accepted_ids: messages.map((_, index) => `memory-${index + 1}`) },
    });
  });
  kernelApp.post('/v3/skill/conversation/add', async (c) => {
    const body = await c.req.json() as Record<string, unknown>;
    kernelCalls.push({ path: '/v3/skill/conversation/add', body });
    return c.json({
      code: 0,
      message: 'ok',
      request_id: c.req.header('x-request-id') ?? '',
      data: { accepted: true },
    });
  });
  const kernelHttp = {
    postEnvelope: async (path: string, body: unknown) => {
      const response = await kernelApp.request(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      return response.json();
    },
  } as unknown as KernelHttpPort;
  const skillKernel = new FetchSkillKernelAdapter(kernelHttp, 15_000);
  const userIdResolver = new PanelUserIdResolver(metaKernel, logger);
  let app = buildApp();

  function deps(): PanelDeps {
    return {
      config: {
        auth: { sessionSecure: true },
        teambition: config,
        taskAttachmentDir: join(directory, 'attachments'),
      },
      instanceRegistry,
      metaKernel,
      memorySessionBindings,
      kernelHttp,
      skillKernel,
      userIdResolver,
      teambition,
      logger,
    } as unknown as PanelDeps;
  }

  function buildApp(): Hono {
    const root = new Hono();
    root.get('/health', (c) => c.json({ status: 'ok' }));
    const api = new Hono();
    const panelDeps = deps();
    registerMetaProxyRoutes(api, panelDeps);
    registerTaskRoutes(api, panelDeps);
    registerTaskAttachmentRoutes(api, panelDeps);
    registerTeambitionRoutes(api, panelDeps);
    // Session context loads these three asset listings after a successful
    // binding. The harness owns no assets, so it answers with empty pages.
    const emptyAssetPage = (c: Context) =>
      c.json({ code: 0, message: 'ok', request_id: c.get('reqId') ?? '', data: { items: [], total: 0 } });
    for (const path of ['/knowledge/agent-fixed', '/chat-memory/agent-fixed', '/skill/list']) {
      api.post(path, validatePanelMetaHeaders(panelDeps), emptyAssetPage);
    }
    registerSkillProxyRoutes(api, panelDeps);
    registerChatMemoryRoutes(api, panelDeps);
    root.route(API_PREFIX, api);
    root.onError((err, c) =>
      c.json({ code: 500, message: 'INTERNAL', request_id: c.get('reqId') ?? '', data: null }, 500));
    return root;
  }

  function headers(user: HarnessUser) {
    return {
      'Content-Type': 'application/json',
      'X-Tdai-Service-Id': instanceId,
      'X-Tdai-User-Key': profiles[user].user_key,
    };
  }

  const harness: TeambitionHarness = {
    get app() { return app; },
    get service() { return teambition; },
    fetchMock,
    directory,
    get grantPath() { return config.grantStorePath; },
    get bindingPath() { return config.bindingStorePath; },
    get config() { return config; },
    instanceRegistry,
    profiles,
    metaCalls,
    tokenBodies,
    revokedBodies,
    mcpCalls,
    kernelCalls,
    logs,
    members,
    memberStatus,
    memberRoles,
    get teamOwnerUserId() {
      return teamOwnerUserId;
    },
    set teamOwnerUserId(value: string) {
      teamOwnerUserId = value;
    },
    get teamStatus() {
      return teamStatus;
    },
    set teamStatus(value: string) {
      teamStatus = value;
    },
    tokenUsers,
    tokenOrganizations,
    unauthorizedTokens,
    disabledTbUsers,
    revokeBeforeTool,
    beforeTool,
    tasks,
    projects,
    agents,
    localTasks,
    localIssues,
    participationLogs,
    comments,
    activities,
    dependencies,
    availableTaskStatuses,
    failNext,
    uploads,
    putCalls,
    getCalls,
    capabilities,
    get taskQueryMode() {
      return taskQuery.mode;
    },
    get projectQueryMode() {
      return projectQueryMode;
    },
    set projectQueryMode(
      value: 'normal' | 'empty' | 'multiple' | 'wrong-organization' | 'wrong-id',
    ) {
      projectQueryMode = value;
    },
    set taskQueryMode(value: 'normal' | 'repeat-token' | 'empty-with-token') {
      taskQuery.mode = value;
      pageRequestCount = 0;
    },
    get activityQueryMode() {
      return activityQuery.mode;
    },
    set activityQueryMode(value: 'normal' | 'repeat-token' | 'empty-with-token') {
      activityQuery.mode = value;
      activityRequestCount = 0;
    },
    get dependencyQueryMode() {
      return dependencyQuery.mode;
    },
    set dependencyQueryMode(
      value: 'normal' | 'repeat-token' | 'empty-with-token' | 'malformed',
    ) {
      dependencyQuery.mode = value;
      dependencyRequestCount = 0;
    },
    get activityFilterBroken() {
      return activityQuery.filterBroken;
    },
    set activityFilterBroken(value: boolean) {
      activityQuery.filterBroken = value;
    },
    get activityPageSize() {
      return activityQuery.pageSize;
    },
    set activityPageSize(value: number) {
      activityQuery.pageSize = value;
    },
    get dependencyPageSize() {
      return dependencyQuery.pageSize;
    },
    set dependencyPageSize(value: number) {
      dependencyQuery.pageSize = value;
    },
    upsertTask,
    removeTask,
    setTaskStatus(taskId, status) {
      const task = findTask(taskId);
      if (!task) return;
      if (status.tfsId !== undefined) task.tfsId = status.tfsId;
      if (status.isDone !== undefined) task.isDone = status.isDone;
      if (status.isArchived !== undefined) task.isArchived = status.isArchived;
      if (status.accomplishTime !== undefined) task.accomplishTime = status.accomplishTime;
    },
    setAvailableStatuses(taskId, statuses) {
      unrecognisedAvailableStatuses.delete(taskId);
      if (statuses === null) {
        unrecognisedAvailableStatuses.add(taskId);
        availableTaskStatuses.delete(taskId);
        return;
      }
      availableTaskStatuses.set(
        taskId,
        statuses.map((status) => withWorkflowFixtureDefaults(status, taskId)),
      );
    },
    setWorkflowStatuses(taskId, statuses) {
      workflowTaskStatuses.set(
        taskId,
        statuses.map((status) => withWorkflowFixtureDefaults(status, taskId)),
      );
    },
    setWorkflowStatusResponseCode(taskId, code) {
      workflowStatusResponseCodes.set(taskId, code);
    },
    oauthAccount(code, tbUserId) { oauthAccounts.set(code, tbUserId); },
    advance(milliseconds) { clock.now += milliseconds; },
    setTokenLifetime(seconds, refresh) { tokenState.expiresIn = seconds; tokenState.includeRefresh = refresh; },
    rejectRefresh(token) { tokenState.rejectedRefresh = token; },
    setTokenScopes(scopes) { tokenState.scopeOverride = scopes; },
    setTokenResponseStatus(status) { tokenState.responseStatus = status; },
    setRevocationStatus(status) { tokenState.revocationStatus = status; },
    restart(restartOptions = {}) {
      // Simulates a deployment change such as enabling task writes while the
      // stored personal grants stay on disk.
      const nextOverrides = {
        ...configOverrides,
        ...(restartOptions.writeEnabled === undefined ? {} : { writeEnabled: restartOptions.writeEnabled }),
        ...(restartOptions.attachmentWriteEnabled === undefined
          ? {}
          : { attachmentWriteEnabled: restartOptions.attachmentWriteEnabled }),
      };
      const nextConfig = teambitionConfig(
        directory,
        restartOptions.enabled ?? config.enabled,
        restartOptions.scopes ?? config.teamScopes,
        nextOverrides,
      );
      // Build first so a store that fails closed leaves the running harness untouched.
      const nextService = new PanelTeambitionService({
        config: nextConfig,
        instanceRegistry,
        metaKernel,
        logger,
        fetch: fetchMock as typeof fetch,
        queryFactory: createUserTbQueryService,
        now: () => clock.now,
        attachmentRoot: join(directory, 'attachments'),
        writeFactory: options.writeFactory,
        projectManagementVerifier: options.projectManagers === undefined
          ? undefined
          : async ({ tbUserId, projectId }) =>
              options.projectManagers?.[tbUserId]?.includes(projectId) ?? false,
      });
      config = nextConfig;
      teambition = nextService;
      if (server) void closeServer();
      app = buildApp();
    },
    async start(user, teamId = options.teamId ?? TEAM) {
      const response = await app.request(`${API_PREFIX}/teambition/start`, {
        method: 'POST',
        headers: headers(user),
        body: JSON.stringify({ team_id: teamId }),
      });
      if (response.status !== 200) throw new Error(`start failed with ${response.status}`);
      const data = (await response.json()).data as { authorization_url?: string };
      if (!data.authorization_url) throw new Error('start returned no authorization_url');
      const setCookie = response.headers.get('set-cookie') ?? '';
      const url = new URL(data.authorization_url);
      return {
        url,
        cookie: setCookie.split(';')[0] ?? '',
        setCookie,
        state: url.searchParams.get('state') ?? '',
        code: user,
        teamId,
      };
    },
    async startCandidate(user, project, options = {}) {
      const teamId = options.teamId ?? TEAM;
      const response = await app.request(`${API_PREFIX}/teambition/admin/candidates`, {
        method: 'POST',
        headers: headers(user),
        body: JSON.stringify({
          team_id: teamId,
          project,
          ...(options.organizationId === undefined ? {} : { organization_id: options.organizationId }),
        }),
      });
      if (response.status !== 200) throw new Error(`candidate start failed with ${response.status}`);
      const data = (await response.json()).data as {
        authorization_url?: string;
        candidate_id?: string;
        version?: number;
      };
      if (!data.authorization_url || !data.candidate_id || data.version === undefined) {
        throw new Error('candidate start returned an incomplete response');
      }
      const setCookie = response.headers.get('set-cookie') ?? '';
    const candidateCode = `candidate-${user}`;
    oauthAccounts.set(candidateCode, profiles[user].tb_user_id);
      return {
        url: new URL(data.authorization_url),
        cookie: setCookie.split(';')[0] ?? '',
        setCookie,
        state: new URL(data.authorization_url).searchParams.get('state') ?? '',
      code: candidateCode,
        teamId,
        candidateId: data.candidate_id,
        version: data.version,
      };
    },
    async callback(pending, overrides = {}) {
      const query = new URLSearchParams({ code: pending.code, state: overrides.state ?? pending.state });
      if (overrides.error) query.set('error', overrides.error);
      if (overrides.returnTo) query.set('return_to', overrides.returnTo);
      const cookie = overrides.cookie === '' ? undefined : (overrides.cookie ?? pending.cookie);
      return app.request(`${API_PREFIX}/teambition/callback?${query}`, {
        headers: cookie ? { cookie } : {},
      });
    },
    async post(path, user, body = {}, requestInstanceId = instanceId) {
      const response = await app.request(`${API_PREFIX}/teambition/${path}`, {
        method: 'POST',
        body: JSON.stringify({ team_id: teamId, ...body }),
        headers: { ...headers(user), 'X-Tdai-Service-Id': requestInstanceId },
      });
      return {
        response,
        body: await response.json() as {
          data?: Record<string, unknown>;
          code?: number;
          message?: string;
          request_id?: string;
        },
      };
    },
    async startServer(serverOptions = {}) {
      if (server) throw new Error('harness server already running');
      const servedApp = app;
      const started = serve({
        fetch: (request) => servedApp.fetch(request),
        hostname: '127.0.0.1',
        port: 0,
      });
      await new Promise<void>((resolve, reject) => {
        started.once('listening', () => resolve());
        started.once('error', reject);
      });
      const { port } = started.address() as AddressInfo;
      httpServer = started;
      server = {
        baseUrl: `http://127.0.0.1:${port}`,
        port,
        close: () => closeServer(),
      };
      for (const user of serverOptions.authorize ?? []) {
        await harness.callback(await harness.start(user));
      }
      if (serverOptions.connectionFile) writeConnectionFile(serverOptions.connectionFile);
      return server;
    },
    closeServer,
    dispose() {
      if (server) void closeServer();
      rmSync(directory, { recursive: true, force: true });
    },
  };

  async function closeServer(): Promise<void> {
    const current = httpServer;
    httpServer = undefined;
    server = undefined;
    if (!current) return;
    (current as unknown as import('node:http').Server).closeAllConnections?.();
    await new Promise<void>((resolve) => current.close(() => resolve()));
  }

  function writeConnectionFile(path: string): void {
    const configDir = join(directory, 'config');
    mkdirSync(configDir, { recursive: true });
    for (const user of ['a', 'b'] as HarnessUser[]) {
      const profile = profiles[user];
      writeFileSync(join(configDir, `${profile.project_key}.json`), JSON.stringify({
        name: 'Teambition harness',
        team_name: 'Team A',
        base_url: server!.baseUrl,
        service_id: instanceId,
        user_id: profile.user_id,
        user_key: profile.user_key,
        team_id: teamId,
        agent_id: profile.agent_id,
      }, null, 2));
    }
    const connection = {
      version: 1,
      base_url: server!.baseUrl,
      config_dir: configDir,
      instance_id: instanceId,
      team_id: teamId,
      organization_id: ORG,
      project_id: PROJECT,
      api_prefix: API_PREFIX,
      headers: { service_id: 'X-Tdai-Service-Id', user_key: 'X-Tdai-User-Key' },
      paths: {
        status: `${API_PREFIX}/teambition/status`,
        start: `${API_PREFIX}/teambition/start`,
        disconnect: `${API_PREFIX}/teambition/disconnect`,
        projects: `${API_PREFIX}/teambition/projects`,
        tasks: `${API_PREFIX}/teambition/tasks`,
        task: `${API_PREFIX}/teambition/task`,
        bind: `${API_PREFIX}/teambition/bind`,
        context: `${API_PREFIX}/teambition/context`,
        callback: `${API_PREFIX}/teambition/callback`,
      },
      users: Object.fromEntries(
        (['a', 'b'] as HarnessUser[]).map((user) => [user, {
          ...profiles[user],
          config_path: join(configDir, `${profiles[user].project_key}.json`),
        }]),
      ),
      tasks: Object.fromEntries([...tasks.entries()]),
      simulated: {
        token_endpoint: TOKEN,
        authorization_endpoint: AUTHORIZE,
        revocation_endpoint: REVOKE,
        mcp_endpoint: MCP,
        scopes: SCOPES,
        oauth_code: { a: 'a', b: 'b' },
        oauth_accounts: Object.fromEntries(oauthAccounts),
      },
      python_adapter: { server_dir: PYTHON_ADAPTER_SERVER_DIR },
      state_dir: join(directory, 'state'),
    };
    writeFileSync(path, JSON.stringify(connection, null, 2));
  }

  return harness;
}
