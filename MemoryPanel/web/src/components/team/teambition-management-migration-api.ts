import { ApiError, request, unwrapEnvelope } from '@/lib/api/base';
import type { MetaEnvelope } from '@/lib/api/types';
import { getPanelSession } from '@/lib/panelSession';
import type { TeambitionIssueStage } from '@/pages/WorkbenchPage/components/teambition-connection-api';
import type { TeambitionChangeOperation } from './teambition-change-impact-api';
import { STATUS_MAPPING_STAGES, type TeambitionStatusMap } from './teambition-status-mapping-api';

export interface TeambitionMigrationClaim {
  task_id: string;
  agent_id: string | null;
}

export interface TeambitionMigrationPendingWrite extends TeambitionChangeOperation {
  confirmation_id: string;
  state: 'pending' | 'indeterminate';
}

export interface TeambitionMigrationProjectCheck {
  project_id: string;
  active_claims: TeambitionMigrationClaim[];
  pending_writes: TeambitionMigrationPendingWrite[];
  old_session_count: number;
}

export interface TeambitionMigrationMappingDifference {
  status_id: string;
  deployment_stage: TeambitionIssueStage | null;
  shared_stage: TeambitionIssueStage | null;
}

export interface TeambitionMigrationInvalidDefault {
  stage: TeambitionIssueStage;
  status_id: string;
  reason: string;
}

export interface TeambitionMigrationMapping {
  state: 'published' | 'draft' | 'unpublished';
  revision: number;
  status_map: TeambitionStatusMap;
  deployment_status_map: TeambitionStatusMap;
  differences: TeambitionMigrationMappingDifference[];
  invalid_defaults: TeambitionMigrationInvalidDefault[];
}

export interface TeambitionManagementMigrationPreview {
  management_source: 'deployment';
  organization_id: string;
  project_ids: string[];
  default_project_id: string;
  project: {
    id: string;
    organization_id: string;
    name: string;
    unique_id_prefix: string;
  };
  target_project_id: string;
  removed_project_ids: string[];
  project_checks: TeambitionMigrationProjectCheck[];
  status_mapping: TeambitionMigrationMapping;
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
  migration_marker: {
    source: 'deployment';
    from_project_ids: string[];
    request_id: string;
  };
  status_mapping: {
    state: 'published' | 'draft' | 'unpublished';
    revision: number;
    status_map: TeambitionStatusMap;
  };
  audit: {
    request_id: string;
    action: 'migrate_management';
    result: 'applied';
  };
}

export interface TeambitionManagementMigrationCommitInput {
  request_id: string;
  target_project_id: string;
  expected_organization_id: string;
  expected_project_ids: string[];
  confirmed_removed_project_ids: string[];
  expected_status_mapping_revision: number;
  pending_write_confirmation_ids: string[];
  pending_write_reason?: string;
}

const API_BASE = '/api/v1/teambition/admin/management-migration';

function identityHeaders(requestId?: string): Record<string, string> {
  const session = getPanelSession();
  if (!session) throw new ApiError(401, 'Unauthorized', 'no active panel session');
  const headers: Record<string, string> = { 'X-Tdai-Service-Id': session.instanceId };
  if (session.userKey) headers['X-Tdai-User-Key'] = session.userKey;
  if (requestId) headers['X-Request-Id'] = requestId;
  return headers;
}

async function post<T>(
  path: string,
  teamId: string,
  body: object,
  signal?: AbortSignal,
  requestId?: string,
): Promise<T> {
  const response = await request<MetaEnvelope<T>>(
    'POST',
    `${API_BASE}${path}`,
    { ...body, team_id: teamId },
    identityHeaders(requestId),
    { signal },
  );
  return unwrapEnvelope(response, 'empty Teambition management migration response');
}

function objectValue(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Invalid Teambition migration response field: ${label}`);
  }
  return value as Record<string, unknown>;
}

function stringValue(value: unknown, label: string, allowEmpty = false): string {
  if (typeof value !== 'string' || (!allowEmpty && !value.trim())) {
    throw new Error(`Invalid Teambition migration response field: ${label}`);
  }
  return value;
}

function revisionValue(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Invalid Teambition migration response field: ${label}`);
  }
  return value;
}

function stringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) throw new Error(`Invalid Teambition migration response field: ${label}`);
  return value.map((item, index) => stringValue(item, `${label}[${index}]`));
}

function nullableStringValue(value: unknown, label: string): string | null {
  return value === null ? null : stringValue(value, label);
}

function objectArray(value: unknown, label: string): Record<string, unknown>[] {
  if (!Array.isArray(value)) throw new Error(`Invalid Teambition migration response field: ${label}`);
  return value.map((item, index) => objectValue(item, `${label}[${index}]`));
}

function stageValue(value: unknown, label: string): TeambitionIssueStage {
  if (typeof value !== 'string' || !STATUS_MAPPING_STAGES.includes(value as TeambitionIssueStage)) {
    throw new Error(`Invalid Teambition migration response field: ${label}`);
  }
  return value as TeambitionIssueStage;
}

function nullableStageValue(value: unknown, label: string): TeambitionIssueStage | null {
  return value === null ? null : stageValue(value, label);
}

function statusMapValue(value: unknown, label: string): TeambitionStatusMap {
  return Object.fromEntries(
    Object.entries(objectValue(value, label)).map(([statusId, stage]) => [
      stringValue(statusId, `${label} status ID`),
      stageValue(stage, `${label}.${statusId}`),
    ]),
  );
}

function mappingStateValue(value: unknown): TeambitionMigrationMapping['state'] {
  if (value !== 'published' && value !== 'draft' && value !== 'unpublished') {
    throw new Error('Invalid Teambition migration response field: status_mapping.state');
  }
  return value;
}

function parseMapping(value: unknown): TeambitionMigrationMapping {
  const mapping = objectValue(value, 'status_mapping');
  return {
    state: mappingStateValue(mapping.state),
    revision: revisionValue(mapping.revision, 'status_mapping.revision'),
    status_map: statusMapValue(mapping.status_map, 'status_mapping.status_map'),
    deployment_status_map: statusMapValue(
      mapping.deployment_status_map,
      'status_mapping.deployment_status_map',
    ),
    differences: objectArray(mapping.differences, 'status_mapping.differences').map((item, index) => ({
      status_id: stringValue(item.status_id, `status_mapping.differences[${index}].status_id`),
      deployment_stage: nullableStageValue(
        item.deployment_stage,
        `status_mapping.differences[${index}].deployment_stage`,
      ),
      shared_stage: nullableStageValue(
        item.shared_stage,
        `status_mapping.differences[${index}].shared_stage`,
      ),
    })),
    invalid_defaults: objectArray(mapping.invalid_defaults, 'status_mapping.invalid_defaults').map(
      (item, index) => ({
        stage: stageValue(item.stage, `status_mapping.invalid_defaults[${index}].stage`),
        status_id: stringValue(item.status_id, `status_mapping.invalid_defaults[${index}].status_id`),
        reason: stringValue(item.reason, `status_mapping.invalid_defaults[${index}].reason`),
      }),
    ),
  };
}

function sameIds(left: string[], right: string[]): boolean {
  return left.length === right.length && new Set(left).size === left.length &&
    left.every((item) => right.includes(item));
}

function parsePreview(value: unknown, expectedProjectIds: string[]): TeambitionManagementMigrationPreview {
  const preview = objectValue(value, 'preview');
  if (preview.management_source !== 'deployment') {
    throw new Error('Teambition migration preview is no longer deployment managed');
  }
  const projectIds = stringArray(preview.project_ids, 'project_ids');
  const targetProjectId = stringValue(preview.target_project_id, 'target_project_id');
  const removedProjectIds = stringArray(preview.removed_project_ids, 'removed_project_ids');
  const defaultProjectId = stringValue(preview.default_project_id, 'default_project_id');
  const project = objectValue(preview.project, 'project');
  const projectView = {
    id: stringValue(project.id, 'project.id'),
    organization_id: stringValue(project.organization_id, 'project.organization_id'),
    name: stringValue(project.name, 'project.name'),
    unique_id_prefix: stringValue(project.unique_id_prefix, 'project.unique_id_prefix', true),
  };
  const organizationId = stringValue(preview.organization_id, 'organization_id');
  if (
    !sameIds(projectIds, expectedProjectIds) ||
    !projectIds.includes(defaultProjectId) ||
    !projectIds.includes(targetProjectId) ||
    projectView.id !== targetProjectId ||
    projectView.organization_id !== organizationId ||
    !sameIds(removedProjectIds, projectIds.filter((projectId) => projectId !== targetProjectId))
  ) {
    throw new Error('Teambition migration preview does not match the reviewed deployment scope');
  }
  const checks = objectArray(preview.project_checks, 'project_checks').map((item, index) => {
    const projectId = stringValue(item.project_id, `project_checks[${index}].project_id`);
    return {
      project_id: projectId,
      active_claims: objectArray(item.active_claims, `project_checks[${index}].active_claims`).map(
        (claim, claimIndex) => ({
          task_id: stringValue(claim.task_id, `project_checks[${index}].active_claims[${claimIndex}].task_id`),
          agent_id: claim.agent_id === null || claim.agent_id === undefined
            ? null
            : stringValue(claim.agent_id, `project_checks[${index}].active_claims[${claimIndex}].agent_id`),
        }),
      ),
      pending_writes: objectArray(item.pending_writes, `project_checks[${index}].pending_writes`).map<TeambitionMigrationPendingWrite>(
        (write, writeIndex) => {
          if (write.state !== 'pending' && write.state !== 'indeterminate') {
            throw new Error(`Invalid Teambition migration pending write state: ${writeIndex}`);
          }
          return {
            confirmation_id: stringValue(
              write.confirmation_id,
              `project_checks[${index}].pending_writes[${writeIndex}].confirmation_id`,
            ),
            request_id: stringValue(
              write.request_id,
              `project_checks[${index}].pending_writes[${writeIndex}].request_id`,
            ),
            operation: stringValue(
              write.operation,
              `project_checks[${index}].pending_writes[${writeIndex}].operation`,
            ),
            task_id: nullableStringValue(
              write.task_id,
              `project_checks[${index}].pending_writes[${writeIndex}].task_id`,
            ),
            agent_id: stringValue(
              write.agent_id,
              `project_checks[${index}].pending_writes[${writeIndex}].agent_id`,
            ),
            user_id: stringValue(
              write.user_id,
              `project_checks[${index}].pending_writes[${writeIndex}].user_id`,
            ),
            state: write.state,
            updated_at: stringValue(
              write.updated_at,
              `project_checks[${index}].pending_writes[${writeIndex}].updated_at`,
            ),
            reconciliation: (() => {
              const label = `project_checks[${index}].pending_writes[${writeIndex}].reconciliation`;
              const reconciliation = objectValue(write.reconciliation, label);
              if (!['verified', 'unknown', 'not_attempted'].includes(String(reconciliation.state))) {
                throw new Error(`Invalid Teambition migration response field: ${label}.state`);
              }
              return {
                state: reconciliation.state as TeambitionChangeOperation['reconciliation']['state'],
                ...(reconciliation.reason === undefined
                  ? {}
                  : { reason: stringValue(reconciliation.reason, `${label}.reason`) }),
              };
            })(),
          };
        },
      ),
      old_session_count: revisionValue(
        item.old_session_count,
        `project_checks[${index}].old_session_count`,
      ),
    };
  });
  if (!sameIds(checks.map((check) => check.project_id), removedProjectIds)) {
    throw new Error('Teambition migration preview is missing a removed project check');
  }
  return {
    management_source: 'deployment',
    organization_id: organizationId,
    project_ids: projectIds,
    default_project_id: defaultProjectId,
    project: projectView,
    target_project_id: targetProjectId,
    removed_project_ids: removedProjectIds,
    project_checks: checks,
    status_mapping: parseMapping(preview.status_mapping),
  };
}

export const teambitionManagementMigrationApi = {
  preview: async (
    teamId: string,
    targetProjectId: string,
    expectedProjectIds: string[],
    signal?: AbortSignal,
  ) => parsePreview(
    await post<unknown>('/preview', teamId, { target_project_id: targetProjectId }, signal),
    expectedProjectIds,
  ),

  commit: async (
    teamId: string,
    input: TeambitionManagementMigrationCommitInput,
    expectedRemovedProjectIds: string[],
    signal?: AbortSignal,
  ): Promise<TeambitionManagementMigrationResult> => {
    const result = objectValue(
      await post<unknown>('', teamId, input, signal, input.request_id),
      'commit',
    );
    const marker = objectValue(result.migration_marker, 'migration_marker');
    const audit = objectValue(result.audit, 'audit');
    const allowedProjectIds = stringArray(result.allowed_project_ids, 'allowed_project_ids');
    const removedProjectIds = stringArray(result.removed_project_ids, 'removed_project_ids');
    const mapping = objectValue(result.status_mapping, 'status_mapping');
    const projectId = stringValue(result.project_id, 'project_id');
    if (
      result.management_source !== 'page' ||
      projectId !== input.target_project_id ||
      result.default_project_id !== projectId ||
      result.organization_id !== input.expected_organization_id ||
      !sameIds(allowedProjectIds, [projectId]) ||
      !sameIds(removedProjectIds, expectedRemovedProjectIds) ||
      marker.source !== 'deployment' ||
      !sameIds(stringArray(marker.from_project_ids, 'migration_marker.from_project_ids'), input.expected_project_ids) ||
      marker.request_id !== input.request_id ||
      audit.request_id !== input.request_id ||
      audit.action !== 'migrate_management' ||
      audit.result !== 'applied'
    ) {
      throw new Error('Teambition migration result does not match the confirmed request');
    }
    return {
      management_source: 'page',
      configuration_revision: revisionValue(result.configuration_revision, 'configuration_revision'),
      previous_revision: revisionValue(result.previous_revision, 'previous_revision'),
      organization_id: input.expected_organization_id,
      project_id: projectId,
      project_name: stringValue(result.project_name, 'project_name'),
      default_project_id: projectId,
      allowed_project_ids: allowedProjectIds,
      removed_project_ids: removedProjectIds,
      migration_marker: {
        source: 'deployment',
        from_project_ids: input.expected_project_ids,
        request_id: input.request_id,
      },
      status_mapping: {
        state: mappingStateValue(mapping.state),
        revision: revisionValue(mapping.revision, 'status_mapping.revision'),
        status_map: statusMapValue(mapping.status_map, 'status_mapping.status_map'),
      },
      audit: { request_id: input.request_id, action: 'migrate_management', result: 'applied' },
    };
  },
};
