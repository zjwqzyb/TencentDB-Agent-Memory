import { ApiError, request, unwrapEnvelope } from '@/lib/api/base';
import type { MetaEnvelope } from '@/lib/api/types';
import { getPanelSession } from '@/lib/panelSession';
import type { TeambitionIssueStage } from '@/pages/WorkbenchPage/components/teambition-connection-api';
import type {
  TeambitionMigrationPendingWrite,
  TeambitionMigrationProjectCheck,
} from './teambition-management-migration-api';
import { STATUS_MAPPING_STAGES, type TeambitionStatusMap } from './teambition-status-mapping-api';

export interface TeambitionRollbackProjectCheck extends Omit<TeambitionMigrationProjectCheck, 'active_claims'> {
  active_claims: Array<{
    task_id: string;
    external_id: string;
    agent_id: string;
    user_id: string;
    state: 'claimed';
    claimed_at: string;
    updated_at: string;
  }>;
}

export interface TeambitionManagementRollbackPreview {
  management_source: 'page';
  page_state: 'active' | 'disconnected';
  configuration_revision: number;
  association_generation: number;
  migration_marker: {
    source: 'deployment';
    from_project_ids: string[];
    request_id: string;
  };
  page_project_id: string;
  page_project_in_deployment_scope: boolean;
  leaving_project_ids: string[];
  deployment: {
    organization_id: string;
    project_ids: string[];
    default_project_id: string | null;
    status_mapping_revision: number;
    status_map: TeambitionStatusMap;
  };
  project_checks: TeambitionRollbackProjectCheck[];
  native_task_checks: {
    claimed: Array<{
      task_id: string;
      title: string;
      stage: TeambitionIssueStage;
      assignee_agent_id: string | null;
    }>;
    unclaimed_bound_count: number;
    session_count: number;
  };
  default_status_changes: Array<{
    stage: TeambitionIssueStage;
    previous_status_id: string | null;
    next_status_id: string | null;
    reason: 'deployment_default_changed' | 'shared_mapping_changed' | 'target_changed';
  }>;
  rollback_available: boolean;
  blocking: {
    active_claims: boolean;
    unconfirmed_pending_writes: boolean;
    configuration_changed: boolean;
    deployment_scope_changed: boolean;
    status_mapping_changed: boolean;
  };
  history: {
    configuration_audit_count: number;
    old_sessions_preserved: boolean;
  };
}

export interface TeambitionManagementRollbackResult {
  management_source: 'deployment';
  task_source: 'teambition';
  configuration_revision: number;
  previous_revision: number;
  association_generation: number;
  invalidated_association_generation: number;
  organization_id: string;
  project_ids: string[];
  default_project_id: string | null;
  grants_removed: number;
  session_handoff: {
    required: boolean;
    selection_required: boolean;
    historical_context_available: boolean;
    write_binding_policy: 'rebind_required';
  };
  audit: {
    request_id: string;
    action: 'rollback_management';
    result: 'applied';
    before_revision: number;
    after_revision: number;
  };
}

export interface TeambitionManagementRollbackCommitInput {
  request_id: string;
  expected_revision: number;
  expected_migration_request_id: string;
  expected_organization_id: string;
  expected_project_ids: string[];
  expected_default_project_id: string | null;
  expected_status_map: TeambitionStatusMap;
  confirmed_project_ids: string[];
  pending_write_confirmation_ids: string[];
  pending_write_reason?: string;
}

const API_BASE = '/api/v1/teambition/admin/management-rollback';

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
  return unwrapEnvelope(response, 'empty Teambition management rollback response');
}

function objectValue(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Invalid Teambition rollback response field: ${label}`);
  }
  return value as Record<string, unknown>;
}

function objectArray(value: unknown, label: string): Record<string, unknown>[] {
  if (!Array.isArray(value)) throw new Error(`Invalid Teambition rollback response field: ${label}`);
  return value.map((item, index) => objectValue(item, `${label}[${index}]`));
}

function stringValue(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`Invalid Teambition rollback response field: ${label}`);
  }
  return value;
}

function nullableStringValue(value: unknown, label: string): string | null {
  return value === null ? null : stringValue(value, label);
}

function numberValue(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Invalid Teambition rollback response field: ${label}`);
  }
  return value;
}

function booleanValue(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') throw new Error(`Invalid Teambition rollback response field: ${label}`);
  return value;
}

function stringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) throw new Error(`Invalid Teambition rollback response field: ${label}`);
  return value.map((item, index) => stringValue(item, `${label}[${index}]`));
}

function stageValue(value: unknown, label: string): TeambitionIssueStage {
  if (typeof value !== 'string' || !STATUS_MAPPING_STAGES.includes(value as TeambitionIssueStage)) {
    throw new Error(`Invalid Teambition rollback response field: ${label}`);
  }
  return value as TeambitionIssueStage;
}

function statusMapValue(value: unknown, label: string): TeambitionStatusMap {
  return Object.fromEntries(
    Object.entries(objectValue(value, label)).map(([statusId, stage]) => [
      stringValue(statusId, `${label} status ID`),
      stageValue(stage, `${label}.${statusId}`),
    ]),
  );
}

function sameIds(left: string[], right: string[]): boolean {
  return left.length === right.length && new Set(left).size === left.length &&
    new Set(right).size === right.length && left.every((item) => right.includes(item));
}

function parseProjectChecks(value: unknown): TeambitionRollbackProjectCheck[] {
  return objectArray(value, 'project_checks').map((item, index) => {
    const label = `project_checks[${index}]`;
    return {
      project_id: stringValue(item.project_id, `${label}.project_id`),
      active_claims: objectArray(item.active_claims, `${label}.active_claims`).map((claim, claimIndex) => {
        const claimLabel = `${label}.active_claims[${claimIndex}]`;
        if (claim.state !== 'claimed') throw new Error(`Invalid Teambition rollback response field: ${claimLabel}.state`);
        return {
          task_id: stringValue(claim.task_id, `${claimLabel}.task_id`),
          external_id: stringValue(claim.external_id, `${claimLabel}.external_id`),
          agent_id: stringValue(claim.agent_id, `${claimLabel}.agent_id`),
          user_id: stringValue(claim.user_id, `${claimLabel}.user_id`),
          state: 'claimed' as const,
          claimed_at: stringValue(claim.claimed_at, `${claimLabel}.claimed_at`),
          updated_at: stringValue(claim.updated_at, `${claimLabel}.updated_at`),
        };
      }),
      pending_writes: objectArray(item.pending_writes, `${label}.pending_writes`).map<TeambitionMigrationPendingWrite>(
        (write, writeIndex) => {
          const writeLabel = `${label}.pending_writes[${writeIndex}]`;
          if (write.state !== 'pending' && write.state !== 'indeterminate') {
            throw new Error(`Invalid Teambition rollback pending write state: ${writeIndex}`);
          }
          const reconciliation = objectValue(write.reconciliation, `${writeLabel}.reconciliation`);
          if (!['verified', 'unknown', 'not_attempted'].includes(String(reconciliation.state))) {
            throw new Error(`Invalid Teambition rollback response field: ${writeLabel}.reconciliation.state`);
          }
          return {
            confirmation_id: stringValue(write.confirmation_id, `${writeLabel}.confirmation_id`),
            request_id: stringValue(write.request_id, `${writeLabel}.request_id`),
            operation: stringValue(write.operation, `${writeLabel}.operation`),
            task_id: nullableStringValue(write.task_id, `${writeLabel}.task_id`),
            agent_id: stringValue(write.agent_id, `${writeLabel}.agent_id`),
            user_id: stringValue(write.user_id, `${writeLabel}.user_id`),
            state: write.state,
            updated_at: stringValue(write.updated_at, `${writeLabel}.updated_at`),
            reconciliation: {
              state: reconciliation.state as TeambitionMigrationPendingWrite['reconciliation']['state'],
              ...(reconciliation.reason === undefined
                ? {}
                : { reason: stringValue(reconciliation.reason, `${writeLabel}.reconciliation.reason`) }),
            },
          };
        },
      ),
      old_session_count: numberValue(item.old_session_count, `${label}.old_session_count`),
    };
  });
}

function parsePreview(value: unknown): TeambitionManagementRollbackPreview {
  const preview = objectValue(value, 'preview');
  if (preview.management_source !== 'page' || !['active', 'disconnected'].includes(String(preview.page_state))) {
    throw new Error('Invalid Teambition rollback page state');
  }
  const marker = objectValue(preview.migration_marker, 'migration_marker');
  if (marker.source !== 'deployment') throw new Error('Invalid Teambition rollback migration marker source');
  const deployment = objectValue(preview.deployment, 'deployment');
  const nativeChecks = objectValue(preview.native_task_checks, 'native_task_checks');
  const history = objectValue(preview.history, 'history');
  const blocking = objectValue(preview.blocking, 'blocking');
  const projectChecks = parseProjectChecks(preview.project_checks);
  const deploymentProjectIds = stringArray(deployment.project_ids, 'deployment.project_ids');
  const leavingProjectIds = stringArray(preview.leaving_project_ids, 'leaving_project_ids');
  if (!sameIds(projectChecks.map((check) => check.project_id), [...new Set([...leavingProjectIds, ...deploymentProjectIds])])) {
    throw new Error('Teambition rollback preview is missing a project impact check');
  }
  return {
    management_source: 'page',
    page_state: preview.page_state as TeambitionManagementRollbackPreview['page_state'],
    configuration_revision: numberValue(preview.configuration_revision, 'configuration_revision'),
    association_generation: numberValue(preview.association_generation, 'association_generation'),
    migration_marker: {
      source: 'deployment',
      from_project_ids: stringArray(marker.from_project_ids, 'migration_marker.from_project_ids'),
      request_id: stringValue(marker.request_id, 'migration_marker.request_id'),
    },
    page_project_id: stringValue(preview.page_project_id, 'page_project_id'),
    page_project_in_deployment_scope: booleanValue(
      preview.page_project_in_deployment_scope,
      'page_project_in_deployment_scope',
    ),
    leaving_project_ids: leavingProjectIds,
    deployment: {
      organization_id: stringValue(deployment.organization_id, 'deployment.organization_id'),
      project_ids: deploymentProjectIds,
      default_project_id: nullableStringValue(deployment.default_project_id, 'deployment.default_project_id'),
      status_mapping_revision: numberValue(deployment.status_mapping_revision, 'deployment.status_mapping_revision'),
      status_map: statusMapValue(deployment.status_map, 'deployment.status_map'),
    },
    project_checks: projectChecks,
    native_task_checks: {
      claimed: objectArray(nativeChecks.claimed, 'native_task_checks.claimed').map((claim, index) => ({
        task_id: stringValue(claim.task_id, `native_task_checks.claimed[${index}].task_id`),
        title: stringValue(claim.title, `native_task_checks.claimed[${index}].title`),
        stage: stageValue(claim.stage, `native_task_checks.claimed[${index}].stage`),
        assignee_agent_id: stringValue(claim.assignee_agent_id, `native_task_checks.claimed[${index}].assignee_agent_id`),
      })),
      unclaimed_bound_count: numberValue(nativeChecks.unclaimed_bound_count, 'native_task_checks.unclaimed_bound_count'),
      session_count: numberValue(nativeChecks.session_count, 'native_task_checks.session_count'),
    },
    default_status_changes: objectArray(preview.default_status_changes, 'default_status_changes').map((item, index) => {
      const label = `default_status_changes[${index}]`;
      if (!['deployment_default_changed', 'shared_mapping_changed', 'target_changed'].includes(String(item.reason))) {
        throw new Error(`Invalid Teambition rollback response field: ${label}.reason`);
      }
      return {
        stage: stageValue(item.stage, `${label}.stage`),
        previous_status_id: nullableStringValue(item.previous_status_id, `${label}.previous_status_id`),
        next_status_id: nullableStringValue(item.next_status_id, `${label}.next_status_id`),
        reason: item.reason as TeambitionManagementRollbackPreview['default_status_changes'][number]['reason'],
      };
    }),
    rollback_available: booleanValue(preview.rollback_available, 'rollback_available'),
    blocking: {
      active_claims: booleanValue(blocking.active_claims, 'blocking.active_claims'),
      unconfirmed_pending_writes: booleanValue(blocking.unconfirmed_pending_writes, 'blocking.unconfirmed_pending_writes'),
      configuration_changed: booleanValue(blocking.configuration_changed, 'blocking.configuration_changed'),
      deployment_scope_changed: booleanValue(blocking.deployment_scope_changed, 'blocking.deployment_scope_changed'),
      status_mapping_changed: booleanValue(blocking.status_mapping_changed, 'blocking.status_mapping_changed'),
    },
    history: {
      configuration_audit_count: numberValue(history.configuration_audit_count, 'history.configuration_audit_count'),
      old_sessions_preserved: booleanValue(history.old_sessions_preserved, 'history.old_sessions_preserved'),
    },
  };
}

export const teambitionManagementRollbackApi = {
  preview: async (teamId: string, signal?: AbortSignal) =>
    parsePreview(await post<unknown>('/preview', teamId, {}, signal)),

  commit: async (
    teamId: string,
    input: TeambitionManagementRollbackCommitInput,
    preview: TeambitionManagementRollbackPreview,
    signal?: AbortSignal,
  ): Promise<TeambitionManagementRollbackResult> => {
    const result = objectValue(
      await post<unknown>('', teamId, input, signal, input.request_id),
      'commit',
    );
    const audit = objectValue(result.audit, 'audit');
    const handoff = objectValue(result.session_handoff, 'session_handoff');
    const projectIds = stringArray(result.project_ids, 'project_ids');
    if (
      result.management_source !== 'deployment' ||
      result.task_source !== 'teambition' ||
      result.previous_revision !== preview.configuration_revision ||
      result.invalidated_association_generation !== preview.association_generation ||
      result.organization_id !== input.expected_organization_id ||
      result.default_project_id !== input.expected_default_project_id ||
      !sameIds(projectIds, input.expected_project_ids) ||
      audit.request_id !== input.request_id ||
      audit.action !== 'rollback_management' ||
      audit.result !== 'applied' ||
      handoff.write_binding_policy !== 'rebind_required'
    ) {
      throw new Error('Teambition rollback result does not match the confirmed request');
    }
    return {
      management_source: 'deployment',
      task_source: 'teambition',
      configuration_revision: numberValue(result.configuration_revision, 'configuration_revision'),
      previous_revision: numberValue(result.previous_revision, 'previous_revision'),
      association_generation: numberValue(result.association_generation, 'association_generation'),
      invalidated_association_generation: numberValue(
        result.invalidated_association_generation,
        'invalidated_association_generation',
      ),
      organization_id: input.expected_organization_id,
      project_ids: projectIds,
      default_project_id: nullableStringValue(result.default_project_id, 'default_project_id'),
      grants_removed: numberValue(result.grants_removed, 'grants_removed'),
      session_handoff: {
        required: booleanValue(handoff.required, 'session_handoff.required'),
        selection_required: booleanValue(handoff.selection_required, 'session_handoff.selection_required'),
        historical_context_available: booleanValue(
          handoff.historical_context_available,
          'session_handoff.historical_context_available',
        ),
        write_binding_policy: 'rebind_required',
      },
      audit: {
        request_id: input.request_id,
        action: 'rollback_management',
        result: 'applied',
        before_revision: numberValue(audit.before_revision, 'audit.before_revision'),
        after_revision: numberValue(audit.after_revision, 'audit.after_revision'),
      },
    };
  },
};
