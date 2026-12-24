import { ApiError, request, unwrapEnvelope } from '@/lib/api/base';
import type { MetaEnvelope } from '@/lib/api/types';
import { getPanelSession } from '@/lib/panelSession';
import type { TeambitionIssueStage } from '@/pages/WorkbenchPage/components/teambition-connection-api';

export const STATUS_MAPPING_STAGES = [
  'backlog',
  'todo',
  'in_progress',
  'in_review',
  'done',
  'cancelled',
] as const satisfies readonly TeambitionIssueStage[];

export type TeambitionStatusMap = Record<string, TeambitionIssueStage>;

export interface TeambitionStatusMappingView {
  configured: boolean;
  can_manage: boolean;
  management_source: 'deployment' | 'page' | 'none';
  project_id: string | null;
  published: boolean;
  revision: number;
  status_map: TeambitionStatusMap;
  draft_status_map?: TeambitionStatusMap | null;
}

export interface TeambitionStatusMappingPublishResult extends TeambitionStatusMappingView {
  previous_revision: number;
}

export interface TeambitionStatusNamesView {
  project_id: string | null;
  status_names: Record<string, string>;
}

const API_BASE = '/api/v1/teambition';
const STATUS_ID = /^[^\s]{1,200}$/;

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
  const response = await request<MetaEnvelope<T>>(
    'POST',
    `${API_BASE}/${action}`,
    { ...body, team_id: teamId },
    panelIdentityHeaders(),
    { signal },
  );
  return unwrapEnvelope(response, 'empty Teambition response');
}

function objectValue(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Invalid Teambition ${label} response`);
  }
  return value as Record<string, unknown>;
}

function booleanValue(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') {
    throw new Error(`Invalid Teambition response field: ${label}`);
  }
  return value;
}

function revisionValue(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Invalid Teambition response field: ${label}`);
  }
  return value;
}

function stageValue(value: unknown, label: string): TeambitionIssueStage {
  if (
    typeof value !== 'string' ||
    !STATUS_MAPPING_STAGES.includes(value as TeambitionIssueStage)
  ) {
    throw new Error(`Invalid Teambition response field: ${label}`);
  }
  return value as TeambitionIssueStage;
}

function parseStatusMap(value: unknown): TeambitionStatusMap {
  const statusMap = objectValue(value, 'status mapping');
  return Object.fromEntries(
    Object.entries(statusMap).map(([statusId, stage]) => {
      if (!STATUS_ID.test(statusId)) {
        throw new Error('Invalid Teambition response field: status_map status ID');
      }
      return [statusId, stageValue(stage, `status_map.${statusId}`)];
    }),
  );
}

function parseStatusMapping(value: unknown): TeambitionStatusMappingView {
  const view = objectValue(value, 'status mapping');
  const configured = booleanValue(view.configured, 'configured');
  const projectId = view.project_id;
  if (
    projectId !== null &&
    (typeof projectId !== 'string' || !STATUS_ID.test(projectId))
  ) {
    throw new Error('Invalid Teambition response field: project_id');
  }
  const managementSource = view.management_source;
  if (!['deployment', 'page', 'none'].includes(String(managementSource))) {
    throw new Error('Invalid Teambition response field: management_source');
  }
  const published = booleanValue(view.published, 'published');
  const revision = revisionValue(view.revision, 'revision');
  const draftStatusMap = view.draft_status_map === undefined || view.draft_status_map === null
    ? view.draft_status_map as undefined | null
    : parseStatusMap(view.draft_status_map);
  if (
    (!configured && (projectId !== null || published || revision !== 0)) ||
    (!published && revision !== 0) ||
    (published &&
      (!configured || managementSource !== 'page' || projectId === null || revision < 1))
  ) {
    throw new Error('Invalid Teambition status mapping scope');
  }
  return {
    configured,
    can_manage: booleanValue(view.can_manage, 'can_manage'),
    management_source: managementSource as TeambitionStatusMappingView['management_source'],
    project_id: projectId,
    published,
    revision,
    status_map: parseStatusMap(view.status_map),
    ...(draftStatusMap === undefined ? {} : { draft_status_map: draftStatusMap }),
  };
}

function parseStatusNames(value: unknown): TeambitionStatusNamesView {
  const view = objectValue(value, 'status names');
  const projectId = view.project_id;
  if (
    projectId !== null &&
    (typeof projectId !== 'string' || !STATUS_ID.test(projectId))
  ) {
    throw new Error('Invalid Teambition response field: project_id');
  }
  const statusNames = objectValue(view.status_names, 'status names');
  return {
    project_id: projectId,
    status_names: Object.fromEntries(
      Object.entries(statusNames).map(([statusId, name]) => {
        if (!STATUS_ID.test(statusId) || typeof name !== 'string') {
          throw new Error('Invalid Teambition response field: status_names');
        }
        return [statusId, name.trim()];
      }),
    ),
  };
}

export const teambitionStatusNamesApi = {
  view: async (teamId: string, signal?: AbortSignal) =>
    parseStatusNames(await post<unknown>('status-names', teamId, {}, signal)),
};

export const teambitionStatusMappingApi = {
  view: async (teamId: string, signal?: AbortSignal) =>
    parseStatusMapping(await post<unknown>('status-mapping', teamId, {}, signal)),

  publish: async (
    teamId: string,
    input: {
      expected_revision: number;
      request_id: string;
      status_map: TeambitionStatusMap;
    },
    expected: { projectId: string; previousRevision: number },
    signal?: AbortSignal,
  ): Promise<TeambitionStatusMappingPublishResult> => {
    const statusMap = parseStatusMap(input.status_map);
    const value = objectValue(
      await post<unknown>('admin/status-mapping/publish', teamId, {
        expected_revision: input.expected_revision,
        request_id: input.request_id,
        status_map: statusMap,
      }, signal),
      'status mapping publication',
    );
    const result = {
      ...parseStatusMapping(value),
      previous_revision: revisionValue(value.previous_revision, 'previous_revision'),
    };
    if (
      result.project_id !== expected.projectId ||
      result.previous_revision !== expected.previousRevision ||
      result.revision !== expected.previousRevision + 1 ||
      !result.published ||
      Object.keys(result.status_map).length !== Object.keys(statusMap).length ||
      Object.entries(statusMap).some(([statusId, stage]) => result.status_map[statusId] !== stage)
    ) {
      throw new Error('Teambition status mapping publication does not match the reviewed request');
    }
    return result;
  },
};
