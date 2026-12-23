import { ApiError, request, unwrapEnvelope } from '@/lib/api/base';
import type { MetaEnvelope } from '@/lib/api/types';
import { getPanelSession } from '@/lib/panelSession';

export interface TeambitionStatus {
  configured: boolean;
  connected: boolean;
  default_project_id?: string;
  write_reauthorization_required?: true;
}

export interface TeambitionDisconnectResult extends TeambitionStatus {
  remote_revoked?: boolean;
}

const CANDIDATE_FAILURE_CODES = [
  'ACCOUNT_INVALID',
  'AUTHORIZATION_DENIED',
  'AUTHORIZATION_CHANGED',
  'ORGANIZATION_MISMATCH',
  'PROJECT_NOT_FOUND',
  'PROJECT_AMBIGUOUS',
  'PROJECT_MISMATCH',
  'PROJECT_UNAVAILABLE',
  'PROJECT_ACCESS_DENIED',
  'IDENTITY_UNAVAILABLE',
  'REQUEST_FAILED',
] as const;

export type TeambitionCandidateFailureCode = (typeof CANDIDATE_FAILURE_CODES)[number];
export type TeambitionCandidateStatus =
  | 'authorization_pending'
  | 'validated'
  | 'confirmed'
  | 'failed'
  | 'cancelled';

export interface TeambitionCandidate {
  candidate_id: string;
  version: number;
  status: TeambitionCandidateStatus;
  project: {
    id: string;
    organization_id: string;
    name: string;
    unique_id_prefix: string;
  } | null;
  requested_organization_id: string | null;
  created_at: string;
  expires_at: string;
  validated_at: string | null;
  failure: { code: TeambitionCandidateFailureCode; message: string } | null;
}

export interface TeambitionCandidateProject {
  id: string;
  organization_id: string;
  name: string;
  unique_id_prefix: string;
}

export interface TeambitionManagementStatus {
  configured: boolean;
  connected: boolean;
  oauth_available: boolean;
  can_manage: boolean;
  management_source: 'deployment' | 'page' | 'none';
  default_project_id: string | null;
  candidate: TeambitionCandidate | null;
  configuration_revision?: number;
  association_generation?: number;
  migration_marker?: {
    source: 'deployment';
    from_project_ids: string[];
    request_id: string;
  };
  project?: TeambitionCandidateProject | null;
  project_ids?: string[];
}

export interface TeambitionActivationNativeTask {
  task_id: string;
  title: string;
  stage: TeambitionIssueStage;
  assignee_agent_id: string | null;
  session_ids: string[];
}

export interface TeambitionActivationPreview {
  configuration_revision: number;
  management_source: 'none';
  project: TeambitionCandidateProject;
  default_project_id: string;
  status_map: Record<string, TeambitionIssueStage>;
  native_tasks: {
    total: number;
    claimed: TeambitionActivationNativeTask[];
    unclaimed_bound: TeambitionActivationNativeTask[];
    participation_associations?: number;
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
  project: { id: string; organization_id: string };
  default_project_id: string;
  allowed_project_ids: string[];
  audit: {
    request_id: string;
    action: 'activate';
    result: 'applied';
    before_revision: number;
    after_revision: number;
  };
}

interface TeambitionActivationScope {
  project_id: string;
  organization_id: string;
}

export type TeambitionStatusResolution =
  | 'team_default'
  | 'unique_candidate'
  | 'ambiguous'
  | 'unmapped';

export interface TeambitionStatusDefaultStage {
  stage: TeambitionIssueStage;
  candidates: string[];
  default_status_id: string | null;
  default_effective: boolean;
  resolution: TeambitionStatusResolution;
}

export interface TeambitionStatusDefaultsView {
  configured: boolean;
  can_manage: boolean;
  project_id: string | null;
  stages: TeambitionStatusDefaultStage[];
}

export interface TeambitionCandidateStart {
  candidate_id: string;
  version: number;
  status: 'authorization_pending';
  authorization_url: string;
  expires_at: string;
}

export interface TeambitionProject {
  id: string;
  name: string;
}

export interface TeambitionTask {
  id: string;
  projectId: string;
  content: string;
  updated: string;
  uniqueId?: string;
}

export interface TeambitionTaskPage {
  items: TeambitionTask[];
  nextPageToken: string | null;
}

export interface TeambitionBoundTask {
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
  bound_at?: string;
  remote_changed: boolean;
}

export type TeambitionIssueStage =
  'backlog' | 'todo' | 'in_progress' | 'in_review' | 'done' | 'cancelled';

export interface TeambitionAcceptanceItem {
  text: string;
  done: boolean;
}

export interface TeambitionCommentFile {
  id: string;
  name?: string;
  size?: number;
  mime_type?: string;
  download_url: string;
}

export interface TeambitionIssueComment {
  id: string;
  author_id: string;
  body: string;
  created_at: string;
  kind: 'comment' | 'event';
  files: TeambitionCommentFile[];
}

export interface TeambitionIssueView {
  task_id: string;
  team_id: string;
  title: string;
  description: string;
  status: string;
  source_type: 'external';
  updated_at: string;
  external: {
    provider: 'teambition';
    project_id: string;
    external_id: string;
    updated: string;
    tfs_id?: string | null;
    mapped_stage?: TeambitionIssueStage | null;
    is_done: boolean;
    is_archived: boolean;
    url: string | null;
    link_state: 'verified' | 'unverified';
  };
  work_item: {
    kind: 'spec' | 'enhancement' | 'bug';
    triage: string;
    stage: TeambitionIssueStage;
    acceptance: TeambitionAcceptanceItem[];
    revision: number;
  } | null;
  issue: {
    kind: 'spec' | 'enhancement' | 'bug';
    stage: TeambitionIssueStage;
    triage: string;
    acceptance: TeambitionAcceptanceItem[];
    evidence: string;
    revision: number;
    comments: TeambitionIssueComment[];
  };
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
    submitted_at: string;
    items: TeambitionAcceptanceItem[];
    writeback: {
      state: 'applied' | 'disabled' | 'failed' | 'indeterminate';
      at: string;
      detail?: string;
    };
  } | null;
  trace: {
    bound_at: string[];
    sessions: Array<{ session_id: string; bound_at: string; last_seen_at: string }>;
    claims: Array<{
      agent_id: string;
      state: string;
      at: string;
      release?: {
        user_id: string;
        agent_id: string;
        role: 'claimant' | 'owner' | 'admin';
        reason?: string;
        request_id: string;
      };
    }>;
    acceptances: Array<{
      agent_id: string;
      at: string;
      writeback: string;
      evidence?: string;
      items?: TeambitionAcceptanceItem[];
    }>;
    operations: Array<{ operation: string; state: string; at: string }>;
  };
  attachments: {
    local: Array<{ id: string; name: string; size: number; url: string }>;
    remote: Array<{
      name: string;
      state: 'applied' | 'disabled' | 'indeterminate';
      attachment_id?: string;
      comment_id?: string;
      detail?: string;
      reason?: string;
    }>;
  };
  warnings: string[];
  remote_changed: boolean;
  write: { enabled: boolean; reason?: string };
  trace_source?: 'local';
  teambition_enabled?: boolean;
}

export interface TeambitionBindInput {
  agent_id: string;
  project_id: string;
  external_id: string;
  updated: string;
}

export interface TeambitionIssueSource {
  project_id: string;
  external_id: string;
}

export interface TeambitionIssueUpdateInput {
  task_id: string;
  expected_revision: number;
  updated: string;
  request_id: string;
  issue: {
    stage: TeambitionIssueStage;
    status_id?: string;
  };
}

export interface TeambitionIssueReleaseInput {
  task_id: string;
  expected_revision: number;
  request_id: string;
  reason?: string;
}

interface TeambitionStartResult {
  authorization_url: string;
}

const API_BASE = '/api/v1/teambition';
const AUTHORIZATION_ORIGIN = 'https://account.teambition.com';
const AUTHORIZATION_PATH = '/oauth2/mcp/authorize';
const INTERNAL_TASK_ID = /^task-tb-[0-9a-f]{32}$/;

export function isTeambitionInternalTaskId(value: unknown): value is string {
  return typeof value === 'string' && INTERNAL_TASK_ID.test(value);
}

function panelIdentityHeaders(): Record<string, string> {
  const session = getPanelSession();
  if (!session) throw new ApiError(401, 'Unauthorized', 'no active panel session');
  const headers: Record<string, string> = { 'X-Tdai-Service-Id': session.instanceId };
  if (session.userKey) headers['X-Tdai-User-Key'] = session.userKey;
  return headers;
}

async function post<T>(
  action: string,
  teamId: string,
  body: object,
  signal?: AbortSignal,
): Promise<T> {
  const envelope = await request<MetaEnvelope<T>>(
    'POST',
    `${API_BASE}/${action}`,
    { ...body, team_id: teamId },
    panelIdentityHeaders(),
    { signal },
  );
  return unwrapEnvelope(envelope, 'empty Teambition response');
}

function objectValue(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Invalid Teambition ${label} response`);
  }
  return value as Record<string, unknown>;
}

function stringValue(value: unknown, label: string, allowEmpty = false): string {
  if (typeof value !== 'string' || (!allowEmpty && !value)) {
    throw new Error(`Invalid Teambition response field: ${label}`);
  }
  return value;
}

function booleanValue(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') throw new Error(`Invalid Teambition response field: ${label}`);
  return value;
}

function numberValue(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`Invalid Teambition response field: ${label}`);
  }
  return value;
}

function nonNegativeIntegerValue(value: unknown, label: string): number {
  const number = numberValue(value, label);
  if (!Number.isSafeInteger(number) || number < 0) {
    throw new Error(`Invalid Teambition response field: ${label}`);
  }
  return number;
}

function stringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) throw new Error(`Invalid Teambition response field: ${label}`);
  return value.map((item, index) => stringValue(item, `${label}[${index}]`, true));
}

function objectArray(value: unknown, label: string): Record<string, unknown>[] {
  if (!Array.isArray(value)) throw new Error(`Invalid Teambition response field: ${label}`);
  return value.map((item, index) => objectValue(item, `${label}[${index}]`));
}

function parseAcceptanceItems(value: unknown, label: string): TeambitionAcceptanceItem[] {
  if (!Array.isArray(value)) throw new Error(`Invalid Teambition response field: ${label}`);
  return value.map((item, index) => {
    const acceptance = objectValue(item, `${label}[${index}]`);
    return {
      text: stringValue(acceptance.text, `${label}[${index}].text`, true),
      done: booleanValue(acceptance.done, `${label}[${index}].done`),
    };
  });
}

function parseIssueStage(value: unknown, label: string): TeambitionIssueStage {
  const stage = stringValue(value, label);
  if (!['backlog', 'todo', 'in_progress', 'in_review', 'done', 'cancelled'].includes(stage)) {
    throw new Error(`Invalid Teambition response field: ${label}`);
  }
  return stage as TeambitionIssueStage;
}

function parseIssueKind(value: unknown, label: string): 'spec' | 'enhancement' | 'bug' {
  const kind = stringValue(value, label);
  if (!['spec', 'enhancement', 'bug'].includes(kind)) {
    throw new Error(`Invalid Teambition response field: ${label}`);
  }
  return kind as 'spec' | 'enhancement' | 'bug';
}

export function safeTeambitionTaskUrl(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    return url.href;
  } catch {
    return null;
  }
}

export function safeTeambitionCommentAttachmentUrl(
  value: unknown,
  expected: { taskId: string; commentId: string; fileId: string },
  origin: string,
): string | null {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//')) {
    return null;
  }
  const expectedPath =
    `/api/v1/task/${encodeURIComponent(expected.taskId)}` +
    `/comment-attachments/${encodeURIComponent(expected.commentId)}` +
    `/${encodeURIComponent(expected.fileId)}`;
  try {
    const base = new URL(origin);
    const url = new URL(value, base);
    if (
      url.origin !== base.origin ||
      url.pathname !== expectedPath ||
      url.search ||
      url.hash ||
      url.username ||
      url.password
    ) {
      return null;
    }
    return expectedPath;
  } catch {
    return null;
  }
}

function parseCommentFiles(value: unknown, label: string): TeambitionCommentFile[] {
  if (value === undefined) return [];
  return objectArray(value, label).map((file, index) => {
    const size = file.size;
    if (
      size !== undefined &&
      (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0)
    ) {
      throw new Error(`Invalid Teambition response field: ${label}[${index}].size`);
    }
    return {
      id: stringValue(file.id, `${label}[${index}].id`),
      ...(file.name === undefined
        ? {}
        : { name: stringValue(file.name, `${label}[${index}].name`, true) }),
      ...(size === undefined ? {} : { size }),
      ...(file.mime_type === undefined
        ? {}
        : {
            mime_type: stringValue(file.mime_type, `${label}[${index}].mime_type`, true),
          }),
      download_url: stringValue(file.download_url, `${label}[${index}].download_url`),
    };
  });
}

function parseIssueComments(value: unknown): TeambitionIssueComment[] {
  return objectArray(value, 'issue.comments').map((comment, index) => {
    const kind = stringValue(comment.kind, `issue.comments[${index}].kind`);
    if (kind !== 'comment' && kind !== 'event') {
      throw new Error(`Invalid Teambition response field: issue.comments[${index}].kind`);
    }
    return {
      id: stringValue(comment.id, `issue.comments[${index}].id`),
      author_id: stringValue(comment.author_id, `issue.comments[${index}].author_id`, true),
      body: stringValue(comment.body, `issue.comments[${index}].body`, true),
      created_at: stringValue(comment.created_at, `issue.comments[${index}].created_at`),
      kind,
      files: parseCommentFiles(comment.files, `issue.comments[${index}].files`),
    };
  });
}

function parseIssueView(value: unknown): TeambitionIssueView {
  const task = objectValue(value, 'issue');
  const external = objectValue(task.external, 'issue external');
  const issue = objectValue(task.issue, 'issue fields');
  const readiness = objectValue(task.readiness, 'issue readiness');
  const trace = objectValue(task.trace, 'issue trace');
  const attachments = objectValue(task.attachments, 'issue attachments');
  const progress = objectValue(task.progress, 'issue progress');
  const write = objectValue(task.write, 'issue write');
  const taskId = stringValue(task.task_id, 'task_id');
  if (!INTERNAL_TASK_ID.test(taskId)) throw new Error('Invalid Teambition internal task_id');
  if (task.source_type !== 'external' || external.provider !== 'teambition') {
    throw new Error('Invalid Teambition issue source');
  }
  const workItem = task.work_item === null ? null : objectValue(task.work_item, 'issue work_item');
  const claim = task.claim === null ? null : objectValue(task.claim, 'issue claim');
  const acceptance =
    task.acceptance === null ? null : objectValue(task.acceptance, 'issue acceptance');
  const writeback = acceptance ? objectValue(acceptance.writeback, 'acceptance writeback') : null;
  const linkState = stringValue(external.link_state, 'external.link_state');
  if (linkState !== 'verified' && linkState !== 'unverified') {
    throw new Error('Invalid Teambition response field: external.link_state');
  }
  const basis = stringValue(readiness.basis, 'readiness.basis');
  if (basis !== 'status_map' && basis !== 'basic') {
    throw new Error('Invalid Teambition response field: readiness.basis');
  }
  const writebackState = writeback
    ? stringValue(writeback.state, 'acceptance.writeback.state')
    : null;
  if (
    writebackState !== null &&
    !['applied', 'disabled', 'failed', 'indeterminate'].includes(writebackState)
  ) {
    throw new Error('Invalid Teambition response field: acceptance.writeback.state');
  }
  const externalUrl = external.url;
  const mappedStage =
    external.mapped_stage === undefined || external.mapped_stage === null
      ? external.mapped_stage
      : parseIssueStage(external.mapped_stage, 'external.mapped_stage');
  if (externalUrl !== null && typeof externalUrl !== 'string') {
    throw new Error('Invalid Teambition response field: external.url');
  }
  if (!Array.isArray(trace.bound_at) || !trace.bound_at.every((item) => typeof item === 'string')) {
    throw new Error('Invalid Teambition response field: trace.bound_at');
  }
  const traceSessions = objectArray(trace.sessions, 'trace.sessions');
  const traceClaims = objectArray(trace.claims, 'trace.claims');
  const traceAcceptances = objectArray(trace.acceptances, 'trace.acceptances');
  const traceOperations = objectArray(trace.operations, 'trace.operations');
  const localAttachments = objectArray(attachments.local, 'attachments.local');
  const remoteAttachments = objectArray(attachments.remote, 'attachments.remote');
  const children = objectArray(task.children, 'children');
  const traceSource = task.trace_source;
  if (traceSource !== undefined && traceSource !== 'local') {
    throw new Error('Invalid Teambition response field: trace_source');
  }
  return {
    task_id: taskId,
    team_id: stringValue(task.team_id, 'team_id'),
    title: stringValue(task.title, 'title', true),
    description: stringValue(task.description, 'description', true),
    status: stringValue(task.status, 'status', true),
    source_type: 'external',
    updated_at: stringValue(task.updated_at, 'updated_at'),
    external: {
      provider: 'teambition',
      project_id: stringValue(external.project_id, 'external.project_id'),
      external_id: stringValue(external.external_id, 'external.external_id'),
      updated: stringValue(external.updated, 'external.updated', true),
      ...(external.tfs_id === undefined
        ? {}
        : {
            tfs_id:
              external.tfs_id === null
                ? null
                : stringValue(external.tfs_id, 'external.tfs_id'),
          }),
      ...(mappedStage === undefined ? {} : { mapped_stage: mappedStage }),
      is_done: booleanValue(external.is_done, 'external.is_done'),
      is_archived: booleanValue(external.is_archived, 'external.is_archived'),
      url: externalUrl,
      link_state: linkState,
    },
    work_item: workItem
      ? {
          kind: parseIssueKind(workItem.kind, 'work_item.kind'),
          triage: stringValue(workItem.triage, 'work_item.triage'),
          stage: parseIssueStage(workItem.stage, 'work_item.stage'),
          acceptance: parseAcceptanceItems(workItem.acceptance, 'work_item.acceptance'),
          revision: numberValue(workItem.revision, 'work_item.revision'),
        }
      : null,
    issue: {
      kind: parseIssueKind(issue.kind, 'issue.kind'),
      stage: parseIssueStage(issue.stage, 'issue.stage'),
      triage: stringValue(issue.triage, 'issue.triage'),
      acceptance: parseAcceptanceItems(issue.acceptance, 'issue.acceptance'),
      evidence: stringValue(issue.evidence, 'issue.evidence', true),
      revision: numberValue(issue.revision, 'issue.revision'),
      comments: parseIssueComments(issue.comments),
    },
    children: children.map((child, index) => ({
      task_id: stringValue(child.task_id, `children[${index}].task_id`),
      title: stringValue(child.title, `children[${index}].title`, true),
      stage: parseIssueStage(child.stage, `children[${index}].stage`),
    })),
    progress: {
      done: numberValue(progress.done, 'progress.done'),
      cancelled: numberValue(progress.cancelled, 'progress.cancelled'),
      total: numberValue(progress.total, 'progress.total'),
    },
    ready: booleanValue(task.ready, 'ready'),
    readiness: {
      ready: booleanValue(readiness.ready, 'readiness.ready'),
      reasons: stringArray(readiness.reasons, 'readiness.reasons'),
      basis,
    },
    claim: claim
      ? {
          agent_id: stringValue(claim.agent_id, 'claim.agent_id'),
          state: 'claimed',
          claimed_at: stringValue(claim.claimed_at, 'claim.claimed_at'),
          updated_at: stringValue(claim.updated_at, 'claim.updated_at'),
        }
      : null,
    acceptance:
      acceptance && writeback && writebackState
        ? {
            state: 'accepted',
            submitted_at: stringValue(acceptance.submitted_at, 'acceptance.submitted_at'),
            items: parseAcceptanceItems(acceptance.items, 'acceptance.items'),
            writeback: {
              state: writebackState as 'applied' | 'disabled' | 'failed' | 'indeterminate',
              at: stringValue(writeback.at, 'acceptance.writeback.at'),
              ...(writeback.detail === undefined
                ? {}
                : { detail: stringValue(writeback.detail, 'acceptance.writeback.detail', true) }),
            },
          }
        : null,
    trace: {
      bound_at: trace.bound_at as string[],
      sessions: traceSessions.map((session, index) => {
        return {
          session_id: stringValue(session.session_id, `trace.sessions[${index}].session_id`),
          bound_at: stringValue(session.bound_at, `trace.sessions[${index}].bound_at`),
          last_seen_at: stringValue(session.last_seen_at, `trace.sessions[${index}].last_seen_at`),
        };
      }),
      claims: traceClaims.map((entry, index) => {
        const releaseValue = entry.release;
        const release = releaseValue === undefined
          ? null
          : objectValue(releaseValue, `trace.claims[${index}].release`);
        const role = release ? stringValue(release.role, `trace.claims[${index}].release.role`) : null;
        if (role !== null && !['claimant', 'owner', 'admin'].includes(role)) {
          throw new Error(`Invalid Teambition response field: trace.claims[${index}].release.role`);
        }
        return {
          agent_id: stringValue(entry.agent_id, `trace.claims[${index}].agent_id`),
          state: stringValue(entry.state, `trace.claims[${index}].state`),
          at: stringValue(entry.at, `trace.claims[${index}].at`),
          ...(release
            ? {
                release: {
                  user_id: stringValue(
                    release.user_id,
                    `trace.claims[${index}].release.user_id`,
                  ),
                  agent_id: stringValue(
                    release.agent_id,
                    `trace.claims[${index}].release.agent_id`,
                  ),
                  role: role as 'claimant' | 'owner' | 'admin',
                  ...(release.reason === undefined
                    ? {}
                    : {
                        reason: stringValue(
                          release.reason,
                          `trace.claims[${index}].release.reason`,
                          true,
                        ),
                      }),
                  request_id: stringValue(
                    release.request_id,
                    `trace.claims[${index}].release.request_id`,
                  ),
                },
              }
            : {}),
        };
      }),
      acceptances: traceAcceptances.map((entry, index) => {
        return {
          agent_id: stringValue(entry.agent_id, `trace.acceptances[${index}].agent_id`),
          at: stringValue(entry.at, `trace.acceptances[${index}].at`),
          writeback: stringValue(entry.writeback, `trace.acceptances[${index}].writeback`),
          ...(entry.evidence === undefined
            ? {}
            : {
                evidence: stringValue(entry.evidence, `trace.acceptances[${index}].evidence`, true),
              }),
          ...(entry.items === undefined
            ? {}
            : { items: parseAcceptanceItems(entry.items, `trace.acceptances[${index}].items`) }),
        };
      }),
      operations: traceOperations.map((entry, index) => {
        return {
          operation: stringValue(entry.operation, `trace.operations[${index}].operation`),
          state: stringValue(entry.state, `trace.operations[${index}].state`),
          at: stringValue(entry.at, `trace.operations[${index}].at`),
        };
      }),
    },
    attachments: {
      local: localAttachments.map((attachment, index) => {
        return {
          id: stringValue(attachment.id, `attachments.local[${index}].id`),
          name: stringValue(attachment.name, `attachments.local[${index}].name`, true),
          size: numberValue(attachment.size, `attachments.local[${index}].size`),
          url: stringValue(attachment.url, `attachments.local[${index}].url`),
        };
      }),
      remote: remoteAttachments.map((attachment, index) => {
        const state = stringValue(attachment.state, `attachments.remote[${index}].state`);
        if (!['applied', 'disabled', 'indeterminate'].includes(state)) {
          throw new Error(`Invalid Teambition response field: attachments.remote[${index}].state`);
        }
        return {
          name: stringValue(attachment.name, `attachments.remote[${index}].name`, true),
          state: state as 'applied' | 'disabled' | 'indeterminate',
          ...(attachment.attachment_id === undefined
            ? {}
            : {
                attachment_id: stringValue(
                  attachment.attachment_id,
                  `attachments.remote[${index}].attachment_id`,
                ),
              }),
          ...(attachment.comment_id === undefined
            ? {}
            : {
                comment_id: stringValue(
                  attachment.comment_id,
                  `attachments.remote[${index}].comment_id`,
                ),
              }),
          ...(attachment.detail === undefined
            ? {}
            : {
                detail: stringValue(attachment.detail, `attachments.remote[${index}].detail`, true),
              }),
          ...(attachment.reason === undefined
            ? {}
            : {
                reason: stringValue(attachment.reason, `attachments.remote[${index}].reason`, true),
              }),
        };
      }),
    },
    warnings: stringArray(task.warnings, 'warnings'),
    remote_changed: booleanValue(task.remote_changed, 'remote_changed'),
    write: {
      enabled: booleanValue(write.enabled, 'write.enabled'),
      ...(write.reason === undefined
        ? {}
        : { reason: stringValue(write.reason, 'write.reason', true) }),
    },
    ...(traceSource === undefined ? {} : { trace_source: traceSource }),
    ...(task.teambition_enabled === undefined
      ? {}
      : { teambition_enabled: booleanValue(task.teambition_enabled, 'teambition_enabled') }),
  };
}

function verifyIssueScope(
  issue: TeambitionIssueView,
  expected: { teamId: string; taskId?: string; projectId?: string; externalId?: string },
): TeambitionIssueView {
  if (
    issue.team_id !== expected.teamId ||
    (expected.taskId !== undefined && issue.task_id !== expected.taskId) ||
    (expected.projectId !== undefined && issue.external.project_id !== expected.projectId) ||
    (expected.externalId !== undefined && issue.external.external_id !== expected.externalId)
  ) {
    throw new Error('Teambition issue response does not match the requested scope');
  }
  return issue;
}

function parseStatus(value: unknown): TeambitionStatus {
  const status = value as Partial<TeambitionStatus> | null;
  if (typeof status?.configured !== 'boolean' || typeof status?.connected !== 'boolean') {
    throw new Error('Invalid Teambition status response');
  }
  if (
    status.default_project_id !== undefined &&
    (typeof status.default_project_id !== 'string' || !status.default_project_id.trim())
  ) {
    throw new Error('Invalid Teambition response field: default_project_id');
  }
  if (!status.configured && (status.connected || status.default_project_id !== undefined)) {
    throw new Error('Invalid Teambition status scope');
  }
  if (
    status.write_reauthorization_required !== undefined &&
    status.write_reauthorization_required !== true
  ) {
    throw new Error('Invalid Teambition response field: write_reauthorization_required');
  }
  return {
    configured: status.configured,
    connected: status.connected,
    ...(status.default_project_id === undefined
      ? {}
      : { default_project_id: status.default_project_id }),
    ...(status.write_reauthorization_required === undefined
      ? {}
      : { write_reauthorization_required: status.write_reauthorization_required }),
  };
}

function parseDisconnectResult(value: unknown): TeambitionDisconnectResult {
  const status = parseStatus(value);
  const remoteRevoked = (value as { remote_revoked?: unknown }).remote_revoked;
  if (remoteRevoked !== undefined && typeof remoteRevoked !== 'boolean') {
    throw new Error('Invalid Teambition disconnect response');
  }
  return { ...status, remote_revoked: remoteRevoked };
}

function parseCandidate(value: unknown): TeambitionCandidate {
  const candidate = objectValue(value, 'candidate');
  const status = stringValue(candidate.status, 'candidate.status');
  if (
    !['authorization_pending', 'validated', 'confirmed', 'failed', 'cancelled'].includes(status)
  ) {
    throw new Error('Invalid Teambition response field: candidate.status');
  }
  const version = numberValue(candidate.version, 'candidate.version');
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new Error('Invalid Teambition response field: candidate.version');
  }
  const projectValue = candidate.project;
  const project =
    projectValue === null
      ? null
      : (() => {
          const value = objectValue(projectValue, 'candidate.project');
          return {
            id: stringValue(value.id, 'candidate.project.id'),
            organization_id: stringValue(
              value.organization_id,
              'candidate.project.organization_id',
            ),
            name: stringValue(value.name, 'candidate.project.name', true),
            unique_id_prefix: stringValue(
              value.unique_id_prefix,
              'candidate.project.unique_id_prefix',
              true,
            ),
          };
        })();
  const requestedOrganizationId = candidate.requested_organization_id;
  if (requestedOrganizationId !== null && typeof requestedOrganizationId !== 'string') {
    throw new Error('Invalid Teambition response field: candidate.requested_organization_id');
  }
  const validatedAt = candidate.validated_at;
  if (validatedAt !== null && typeof validatedAt !== 'string') {
    throw new Error('Invalid Teambition response field: candidate.validated_at');
  }
  const failureValue = candidate.failure;
  const failure =
    failureValue === null
      ? null
      : (() => {
          const value = objectValue(failureValue, 'candidate.failure');
          const code = stringValue(value.code, 'candidate.failure.code');
          if (!CANDIDATE_FAILURE_CODES.includes(code as TeambitionCandidateFailureCode)) {
            throw new Error('Invalid Teambition response field: candidate.failure.code');
          }
          return {
            code: code as TeambitionCandidateFailureCode,
            message: stringValue(value.message, 'candidate.failure.message', true),
          };
        })();
  return {
    candidate_id: stringValue(candidate.candidate_id, 'candidate.candidate_id'),
    version,
    status: status as TeambitionCandidateStatus,
    project,
    requested_organization_id: requestedOrganizationId,
    created_at: stringValue(candidate.created_at, 'candidate.created_at'),
    expires_at: stringValue(candidate.expires_at, 'candidate.expires_at'),
    validated_at: validatedAt,
    failure,
  };
}

function parseCandidateProject(value: unknown, label: string): TeambitionCandidateProject {
  const project = objectValue(value, label);
  return {
    id: stringValue(project.id, `${label}.id`),
    organization_id: stringValue(project.organization_id, `${label}.organization_id`),
    name: stringValue(project.name, `${label}.name`, true),
    unique_id_prefix: stringValue(project.unique_id_prefix, `${label}.unique_id_prefix`, true),
  };
}

function parseActivationNativeTask(value: unknown, label: string): TeambitionActivationNativeTask {
  const task = objectValue(value, label);
  const assignee = task.assignee_agent_id;
  if (assignee !== null && (typeof assignee !== 'string' || !assignee)) {
    throw new Error(`Invalid Teambition response field: ${label}.assignee_agent_id`);
  }
  return {
    task_id: stringValue(task.task_id, `${label}.task_id`),
    title: stringValue(task.title, `${label}.title`, true),
    stage: parseIssueStage(task.stage, `${label}.stage`),
    assignee_agent_id: assignee,
    session_ids: stringArray(task.session_ids, `${label}.session_ids`),
  };
}

function assertActivationProject(
  project: { id: string; organization_id: string },
  defaultProjectId: string,
  allowedProjectIds: string[],
  expected: TeambitionActivationScope,
) {
  if (
    project.id !== expected.project_id ||
    project.organization_id !== expected.organization_id ||
    defaultProjectId !== project.id ||
    allowedProjectIds.length !== 1 ||
    allowedProjectIds[0] !== project.id
  ) {
    throw new Error('Teambition activation response does not match the requested project scope');
  }
}

function parseActivationPreview(
  value: unknown,
  expected: TeambitionActivationScope,
): TeambitionActivationPreview {
  const preview = objectValue(value, 'activation preview');
  const project = parseCandidateProject(preview.project, 'project');
  const defaultProjectId = stringValue(preview.default_project_id, 'default_project_id');
  const configurationRevision = nonNegativeIntegerValue(
    preview.configuration_revision,
    'configuration_revision',
  );
  if (preview.management_source !== 'none' || configurationRevision !== 0) {
    throw new Error('Invalid Teambition activation starting configuration');
  }
  const nativeTasks = objectValue(preview.native_tasks, 'native_tasks');
  const sessions = objectValue(preview.sessions, 'sessions');
  const impact = objectValue(preview.impact, 'impact');
  const allowedProjectIds = stringArray(impact.allowed_project_ids, 'impact.allowed_project_ids');
  assertActivationProject(project, defaultProjectId, allowedProjectIds, expected);
  if (
    impact.native_task_entry !== 'hidden' ||
    impact.native_task_writes !== 'rejected' ||
    impact.default_project_id !== defaultProjectId ||
    impact.history !== 'preserved' ||
    impact.member_authorization !== 'each_member_separately'
  ) {
    throw new Error('Invalid Teambition activation impact');
  }
  const statusMap = objectValue(preview.status_map, 'status_map');
  const participationAssociations = nativeTasks.participation_associations;
  return {
    configuration_revision: configurationRevision,
    management_source: 'none',
    project,
    default_project_id: defaultProjectId,
    status_map: Object.fromEntries(
      Object.entries(statusMap).map(([statusId, stage]) => [
        statusId,
        parseIssueStage(stage, `status_map.${statusId}`),
      ]),
    ),
    native_tasks: {
      total: nonNegativeIntegerValue(nativeTasks.total, 'native_tasks.total'),
      claimed: objectArray(nativeTasks.claimed, 'native_tasks.claimed').map((task, index) =>
        parseActivationNativeTask(task, `native_tasks.claimed[${index}]`),
      ),
      unclaimed_bound: objectArray(
        nativeTasks.unclaimed_bound,
        'native_tasks.unclaimed_bound',
      ).map((task, index) =>
        parseActivationNativeTask(task, `native_tasks.unclaimed_bound[${index}]`),
      ),
      ...(participationAssociations === undefined
        ? {}
        : {
            participation_associations: nonNegativeIntegerValue(
              participationAssociations,
              'native_tasks.participation_associations',
            ),
          }),
    },
    sessions: {
      total: nonNegativeIntegerValue(sessions.total, 'sessions.total'),
      items: objectArray(sessions.items, 'sessions.items').map((session, index) => ({
        task_id: stringValue(session.task_id, `sessions.items[${index}].task_id`),
        agent_id: stringValue(session.agent_id, `sessions.items[${index}].agent_id`),
        user_id: stringValue(session.user_id, `sessions.items[${index}].user_id`),
        session_id: stringValue(session.session_id, `sessions.items[${index}].session_id`),
      })),
    },
    impact: {
      native_task_entry: 'hidden',
      native_task_writes: 'rejected',
      default_project_id: defaultProjectId,
      allowed_project_ids: allowedProjectIds,
      history: 'preserved',
      member_authorization: 'each_member_separately',
    },
  };
}

function parseActivationResult(
  value: unknown,
  expectedRevision: number,
  expected: TeambitionActivationScope,
): TeambitionActivationResult {
  const result = objectValue(value, 'activation result');
  const projectValue = objectValue(result.project, 'project');
  const project = {
    id: stringValue(projectValue.id, 'project.id'),
    organization_id: stringValue(projectValue.organization_id, 'project.organization_id'),
  };
  const defaultProjectId = stringValue(result.default_project_id, 'default_project_id');
  const allowedProjectIds = stringArray(result.allowed_project_ids, 'allowed_project_ids');
  assertActivationProject(project, defaultProjectId, allowedProjectIds, expected);
  const previousRevision = nonNegativeIntegerValue(result.previous_revision, 'previous_revision');
  const configurationRevision = nonNegativeIntegerValue(
    result.configuration_revision,
    'configuration_revision',
  );
  const audit = objectValue(result.audit, 'audit');
  const beforeRevision = nonNegativeIntegerValue(audit.before_revision, 'audit.before_revision');
  const afterRevision = nonNegativeIntegerValue(audit.after_revision, 'audit.after_revision');
  if (
    result.management_source !== 'page' ||
    previousRevision !== expectedRevision ||
    configurationRevision !== previousRevision + 1 ||
    audit.action !== 'activate' ||
    audit.result !== 'applied' ||
    beforeRevision !== previousRevision ||
    afterRevision !== configurationRevision
  ) {
    throw new Error('Invalid Teambition activation result');
  }
  return {
    configuration_revision: configurationRevision,
    management_source: 'page',
    previous_revision: previousRevision,
    project,
    default_project_id: defaultProjectId,
    allowed_project_ids: allowedProjectIds,
    audit: {
      request_id: stringValue(audit.request_id, 'audit.request_id'),
      action: 'activate',
      result: 'applied',
      before_revision: beforeRevision,
      after_revision: afterRevision,
    },
  };
}

function parseManagementStatus(value: unknown): TeambitionManagementStatus {
  const status = objectValue(value, 'management status');
  const configured = booleanValue(status.configured, 'configured');
  const connected = booleanValue(status.connected, 'connected');
  const managementSource = stringValue(status.management_source, 'management_source');
  if (!['deployment', 'page', 'none'].includes(managementSource)) {
    throw new Error('Invalid Teambition response field: management_source');
  }
  const configurationRevision = status.configuration_revision === undefined
    ? undefined
    : nonNegativeIntegerValue(status.configuration_revision, 'configuration_revision');
  const project = status.project === undefined || status.project === null
    ? (status.project as undefined | null)
    : parseCandidateProject(status.project, 'project');
  if (managementSource === 'page' && configured && configurationRevision === undefined) {
    throw new Error('Invalid Teambition page configuration revision');
  }
  const defaultProjectId = status.default_project_id;
  const projectIds = status.project_ids === undefined
    ? undefined
    : stringArray(status.project_ids, 'project_ids');
  const migrationMarker = status.migration_marker === undefined
    ? undefined
    : (() => {
        const marker = objectValue(status.migration_marker, 'migration_marker');
        if (marker.source !== 'deployment') {
          throw new Error('Invalid Teambition response field: migration_marker.source');
        }
        return {
          source: 'deployment' as const,
          from_project_ids: stringArray(marker.from_project_ids, 'migration_marker.from_project_ids'),
          request_id: stringValue(marker.request_id, 'migration_marker.request_id'),
        };
      })();
  if (
    defaultProjectId !== null &&
    (typeof defaultProjectId !== 'string' || !defaultProjectId.trim())
  ) {
    throw new Error('Invalid Teambition response field: default_project_id');
  }
  if (!configured && (connected || defaultProjectId !== null)) {
    throw new Error('Invalid Teambition management status scope');
  }
  return {
    configured,
    connected,
    oauth_available: booleanValue(status.oauth_available, 'oauth_available'),
    can_manage: booleanValue(status.can_manage, 'can_manage'),
    management_source: managementSource as TeambitionManagementStatus['management_source'],
    default_project_id: defaultProjectId,
    candidate: status.candidate === null ? null : parseCandidate(status.candidate),
    ...(configurationRevision === undefined ? {} : { configuration_revision: configurationRevision }),
    ...(migrationMarker === undefined ? {} : { migration_marker: migrationMarker }),
    ...(project === undefined ? {} : { project }),
    ...(projectIds === undefined ? {} : { project_ids: projectIds }),
  };
}

const STATUS_DEFAULT_STAGES: TeambitionIssueStage[] = [
  'backlog',
  'todo',
  'in_progress',
  'in_review',
  'done',
  'cancelled',
];

function parseStatusDefaults(value: unknown): TeambitionStatusDefaultsView {
  const view = objectValue(value, 'status defaults');
  const configured = booleanValue(view.configured, 'configured');
  const projectId = view.project_id;
  if (
    projectId !== null &&
    (typeof projectId !== 'string' || !projectId.trim())
  ) {
    throw new Error('Invalid Teambition response field: project_id');
  }
  const stages = objectArray(view.stages, 'stages');
  if (!configured && (projectId !== null || stages.length > 0)) {
    throw new Error('Invalid Teambition status defaults scope');
  }
  if (configured && stages.length !== STATUS_DEFAULT_STAGES.length) {
    throw new Error('Invalid Teambition status defaults stages');
  }
  return {
    configured,
    can_manage: booleanValue(view.can_manage, 'can_manage'),
    project_id: projectId,
    stages: stages.map((value, index) => {
      const expectedStage = STATUS_DEFAULT_STAGES[index]!;
      const stage = parseIssueStage(value.stage, `stages[${index}].stage`);
      if (configured && stage !== expectedStage) {
        throw new Error('Invalid Teambition status defaults stage order');
      }
      const candidates = stringArray(value.candidates, `stages[${index}].candidates`);
      const defaultStatusId = value.default_status_id;
      if (
        defaultStatusId !== null &&
        (typeof defaultStatusId !== 'string' || !defaultStatusId.trim())
      ) {
        throw new Error(`Invalid Teambition response field: stages[${index}].default_status_id`);
      }
      const effective = booleanValue(
        value.default_effective,
        `stages[${index}].default_effective`,
      );
      const resolution = stringValue(value.resolution, `stages[${index}].resolution`);
      if (!['team_default', 'unique_candidate', 'ambiguous', 'unmapped'].includes(resolution)) {
        throw new Error(`Invalid Teambition response field: stages[${index}].resolution`);
      }
      if (
        effective !== (defaultStatusId !== null && candidates.includes(defaultStatusId)) ||
        (resolution === 'team_default') !== effective
      ) {
        throw new Error('Invalid Teambition status defaults resolution');
      }
      return {
        stage,
        candidates,
        default_status_id: defaultStatusId,
        default_effective: effective,
        resolution: resolution as TeambitionStatusResolution,
      };
    }),
  };
}

function parseCandidateStart(value: unknown): TeambitionCandidateStart {
  const result = objectValue(value, 'candidate start');
  if (result.status !== 'authorization_pending') {
    throw new Error('Invalid Teambition response field: candidate.status');
  }
  const version = numberValue(result.version, 'candidate.version');
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new Error('Invalid Teambition response field: candidate.version');
  }
  const authorizationUrl = validatedTeambitionAuthorizationUrl(result.authorization_url);
  if (!authorizationUrl) throw new Error('Invalid Teambition candidate authorization URL');
  return {
    candidate_id: stringValue(result.candidate_id, 'candidate.candidate_id'),
    version,
    status: 'authorization_pending',
    authorization_url: authorizationUrl,
    expires_at: stringValue(result.expires_at, 'candidate.expires_at'),
  };
}

function parseProjects(value: unknown): TeambitionProject[] {
  const result = objectValue(value, 'projects');
  if (!Array.isArray(result.items)) throw new Error('Invalid Teambition projects response');
  return result.items.map((item) => {
    const project = objectValue(item, 'project');
    return {
      id: stringValue(project.id, 'project.id'),
      name: stringValue(project.name, 'project.name', true),
    };
  });
}

function parseTasks(value: unknown, projectId: string): TeambitionTaskPage {
  const result = objectValue(value, 'tasks');
  if (!Array.isArray(result.items)) throw new Error('Invalid Teambition tasks response');
  const items = result.items.map((item) => {
    const task = objectValue(item, 'task');
    const taskProjectId = stringValue(task.projectId, 'task.projectId');
    if (taskProjectId !== projectId) throw new Error('Teambition task page mixes projects');
    const uniqueId = task.uniqueId;
    if (uniqueId !== undefined && typeof uniqueId !== 'string') {
      throw new Error('Invalid Teambition response field: task.uniqueId');
    }
    return {
      id: stringValue(task.id, 'task.id'),
      projectId: taskProjectId,
      content: stringValue(task.content, 'task.content', true),
      updated: stringValue(task.updated, 'task.updated'),
      ...(uniqueId === undefined ? {} : { uniqueId }),
    };
  });
  const token = result.nextPageToken;
  if (token !== undefined && token !== null && typeof token !== 'string') {
    throw new Error('Invalid Teambition response field: nextPageToken');
  }
  return { items, nextPageToken: token || null };
}

function parseBoundTask(value: unknown): TeambitionBoundTask {
  const task = objectValue(value, 'binding');
  const external = objectValue(task.external, 'binding external');
  const taskId = stringValue(task.task_id, 'task_id');
  if (!INTERNAL_TASK_ID.test(taskId)) throw new Error('Invalid Teambition internal task_id');
  if (task.source_type !== 'external' || external.provider !== 'teambition') {
    throw new Error('Invalid Teambition binding source');
  }
  if (typeof task.remote_changed !== 'boolean') {
    throw new Error('Invalid Teambition response field: remote_changed');
  }
  const boundAt = task.bound_at;
  if (boundAt !== undefined && typeof boundAt !== 'string') {
    throw new Error('Invalid Teambition response field: bound_at');
  }
  return {
    task_id: taskId,
    team_id: stringValue(task.team_id, 'team_id'),
    title: stringValue(task.title, 'title', true),
    description: stringValue(task.description, 'description', true),
    source_type: 'external',
    external: {
      provider: 'teambition',
      project_id: stringValue(external.project_id, 'external.project_id'),
      external_id: stringValue(external.external_id, 'external.external_id'),
      updated: stringValue(external.updated, 'external.updated'),
    },
    agent_id: stringValue(task.agent_id, 'agent_id'),
    ...(boundAt === undefined ? {} : { bound_at: boundAt }),
    remote_changed: task.remote_changed,
  };
}

function verifyBindingScope(
  binding: TeambitionBoundTask,
  expected: {
    teamId: string;
    agentId: string;
    projectId: string;
    externalId: string;
    taskId?: string;
    updated?: string;
  },
): TeambitionBoundTask {
  if (
    binding.team_id !== expected.teamId ||
    binding.agent_id !== expected.agentId ||
    binding.external.project_id !== expected.projectId ||
    binding.external.external_id !== expected.externalId ||
    (expected.taskId !== undefined && binding.task_id !== expected.taskId) ||
    (expected.updated !== undefined && binding.external.updated !== expected.updated)
  ) {
    throw new Error('Teambition binding response does not match the requested scope');
  }
  return binding;
}

/** OAuth query parameters are allowed, but the endpoint itself is fixed. */
export function validatedTeambitionAuthorizationUrl(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const url = new URL(value);
    if (
      url.origin !== AUTHORIZATION_ORIGIN ||
      url.pathname !== AUTHORIZATION_PATH ||
      url.username ||
      url.password ||
      url.hash
    ) {
      return null;
    }
    return url.toString();
  } catch {
    return null;
  }
}

export const teambitionAdminApi = {
  status: async (teamId: string, signal?: AbortSignal) =>
    parseManagementStatus(await post<unknown>('admin/status', teamId, {}, signal)),

  start: async (
    teamId: string,
    input: { project: string; organization_id?: string },
    signal?: AbortSignal,
  ) => parseCandidateStart(await post<unknown>('admin/candidates', teamId, input, signal)),

  confirm: async (
    teamId: string,
    input: { candidate_id: string; version: number },
    signal?: AbortSignal,
  ) => parseCandidate(await post<unknown>('admin/candidates/confirm', teamId, input, signal)),

  cancel: async (
    teamId: string,
    input: { candidate_id: string; version: number },
    signal?: AbortSignal,
  ) => parseCandidate(await post<unknown>('admin/candidates/cancel', teamId, input, signal)),
};

export const teambitionActivationApi = {
  preview: async (
    teamId: string,
    input: { candidate_id: string; version: number },
    expected: TeambitionActivationScope,
    signal?: AbortSignal,
  ) =>
    parseActivationPreview(
      await post<unknown>('admin/activation/preview', teamId, input, signal),
      expected,
    ),

  activate: async (
    teamId: string,
    input: { candidate_id: string; version: number; expected_revision: number },
    expected: TeambitionActivationScope,
    signal?: AbortSignal,
  ) =>
    parseActivationResult(
      await post<unknown>('admin/activation/activate', teamId, input, signal),
      input.expected_revision,
      expected,
    ),
};

export const teambitionStatusDefaultsApi = {
  view: async (teamId: string, signal?: AbortSignal) =>
    parseStatusDefaults(await post<unknown>('status-defaults', teamId, {}, signal)),

  set: async (
    teamId: string,
    input: { stage: TeambitionIssueStage; status_id: string },
    signal?: AbortSignal,
  ) => parseStatusDefaults(await post<unknown>('admin/status-defaults', teamId, input, signal)),

  clear: async (
    teamId: string,
    input: { stage: TeambitionIssueStage },
    signal?: AbortSignal,
  ) =>
    parseStatusDefaults(
      await post<unknown>('admin/status-defaults/clear', teamId, input, signal),
    ),
};

/** The browser only receives booleans and a one-time authorization URL, never tokens. */
export const teambitionConnectionApi = {
  status: async (teamId: string, signal?: AbortSignal) =>
    parseStatus(await post<unknown>('status', teamId, {}, signal)),

  start: async (teamId: string, signal?: AbortSignal) => {
    const result = await post<TeambitionStartResult>('start', teamId, {}, signal);
    return validatedTeambitionAuthorizationUrl(result?.authorization_url);
  },

  disconnect: async (teamId: string, signal?: AbortSignal) =>
    parseDisconnectResult(await post<unknown>('disconnect', teamId, {}, signal)),

  projects: async (teamId: string, signal?: AbortSignal) =>
    parseProjects(await post<unknown>('projects', teamId, {}, signal)),

  tasks: async (
    teamId: string,
    input: { project_id: string; page_size?: number; page_token?: string },
    signal?: AbortSignal,
  ) => parseTasks(await post<unknown>('tasks', teamId, input, signal), input.project_id),

  bind: async (teamId: string, input: TeambitionBindInput, signal?: AbortSignal) =>
    verifyBindingScope(parseBoundTask(await post<unknown>('bind', teamId, input, signal)), {
      teamId,
      agentId: input.agent_id,
      projectId: input.project_id,
      externalId: input.external_id,
      updated: input.updated,
    }),

  context: async (
    teamId: string,
    input: { agent_id: string; task_id: string },
    expected: { project_id: string; external_id: string },
    signal?: AbortSignal,
  ) =>
    verifyBindingScope(parseBoundTask(await post<unknown>('context', teamId, input, signal)), {
      teamId,
      agentId: input.agent_id,
      projectId: expected.project_id,
      externalId: expected.external_id,
      taskId: input.task_id,
    }),

  listIssues: async (
    teamId: string,
    agentId: string,
    input: { project_id: string; page_size?: number; page_token?: string },
    signal?: AbortSignal,
  ) => {
    const value = await post<unknown>(
      'issue',
      teamId,
      {
        operation: 'list',
        agent_id: agentId,
        teambition: { project_id: input.project_id },
        ...(input.page_size === undefined ? {} : { page_size: input.page_size }),
        ...(input.page_token ? { page_token: input.page_token } : {}),
      },
      signal,
    );
    const result = objectValue(value, 'issue list');
    if (!Array.isArray(result.items)) throw new Error('Invalid Teambition issue list response');
    const token = result.nextPageToken;
    if (token !== undefined && token !== null && typeof token !== 'string') {
      throw new Error('Invalid Teambition response field: nextPageToken');
    }
    return {
      items: result.items.map((item) =>
        verifyIssueScope(parseIssueView(item), { teamId, projectId: input.project_id }),
      ),
      nextPageToken: token || null,
    };
  },

  getIssue: async (
    teamId: string,
    agentId: string,
    taskId: string,
    signal?: AbortSignal,
    source?: TeambitionIssueSource,
  ) =>
    verifyIssueScope(
      parseIssueView(
        await post<unknown>(
          'issue',
          teamId,
          {
            operation: 'get',
            agent_id: agentId,
            ...(source
              ? { project_id: source.project_id, external_id: source.external_id }
              : { task_id: taskId }),
          },
          signal,
        ),
      ),
      {
        teamId,
        taskId,
        ...(source ? { projectId: source.project_id, externalId: source.external_id } : {}),
      },
    ),

  updateIssue: async (
    teamId: string,
    agentId: string,
    input: TeambitionIssueUpdateInput,
    signal?: AbortSignal,
  ) =>
    verifyIssueScope(
      parseIssueView(
        await post<unknown>(
          'issue',
          teamId,
          {
            operation: 'update',
            agent_id: agentId,
            task_id: input.task_id,
            expected_revision: input.expected_revision,
            teambition: { updated: input.updated },
            request_id: input.request_id,
            issue: input.issue,
          },
          signal,
        ),
      ),
      { teamId, taskId: input.task_id },
    ),

  releaseIssue: async (
    teamId: string,
    agentId: string,
    input: TeambitionIssueReleaseInput,
    signal?: AbortSignal,
  ) =>
    verifyIssueScope(
      parseIssueView(
        await post<unknown>(
          'issue',
          teamId,
          {
            operation: 'release',
            agent_id: agentId,
            task_id: input.task_id,
            expected_revision: input.expected_revision,
            request_id: input.request_id,
            ...(input.reason === undefined ? {} : { reason: input.reason }),
          },
          signal,
        ),
      ),
      { teamId, taskId: input.task_id },
    ),

  trace: async (teamId: string, agentId: string, taskId: string, signal?: AbortSignal) => {
    const issue = verifyIssueScope(
      parseIssueView(
        await post<unknown>('trace', teamId, { agent_id: agentId, task_id: taskId }, signal),
      ),
      { teamId, taskId },
    );
    if (issue.trace_source !== 'local' || typeof issue.teambition_enabled !== 'boolean') {
      throw new Error('Invalid Teambition local trace response');
    }
    return issue;
  },
};
