import { ApiError, request, unwrapEnvelope } from '@/lib/api/base';
import type { MetaEnvelope } from '@/lib/api/types';
import { getPanelSession } from '@/lib/panelSession';

export type TeambitionChangeOperationState = 'pending' | 'indeterminate' | 'applied' | 'failed';
export type TeambitionChangeReconciliationState = 'verified' | 'unknown' | 'not_attempted';

export interface TeambitionChangeOperation {
  request_id: string;
  operation: string;
  task_id: string | null;
  agent_id: string;
  user_id: string;
  state: TeambitionChangeOperationState;
  updated_at: string;
  reconciliation: {
    state: TeambitionChangeReconciliationState;
    reason?: string;
  };
}

export interface TeambitionChangeClaim {
  task_id: string;
  external_id: string;
  agent_id: string;
  user_id: string;
  state: 'claimed';
  claimed_at: string;
  updated_at: string;
}

export interface TeambitionChangeTask {
  task_id: string;
  external_id: string;
  project_id: string;
  legacy_task_ids: string[];
  links: Array<{ user_id: string; agent_id: string; bound_at: string }>;
  sessions: Array<{
    user_id: string;
    agent_id: string;
    session_id: string;
    bound_at: string;
    last_seen_at: string;
  }>;
  claims: TeambitionChangeClaim[];
  other_team_active_claims: number;
  pending_operations: TeambitionChangeOperation[];
}

export interface TeambitionChangePreview {
  project: { id: string; organization_id: string };
  allowed_project_ids: string[];
  tasks: { total: number; items: TeambitionChangeTask[] };
  claims: {
    blocking: boolean;
    items: TeambitionChangeClaim[];
    other_team_active_count: number;
  };
  pending_operations: { total: number; items: TeambitionChangeOperation[] };
  reconciled_operations: { total: number; items: TeambitionChangeOperation[] };
  confirmation: {
    id: string;
    project_id: string;
    required: boolean;
    allowed: boolean;
    reason_required: boolean;
    state_digest: string;
    claim_digest: string;
    pending_digest: string;
    issued_at: string;
  };
  untrusted_content: true;
}

export interface TeambitionChangeConfirmation {
  confirmation_id: string;
  request_id: string;
  instance_id: string;
  team_id: string;
  user_id: string;
  project_id: string;
  reason: string | null;
  state_digest: string;
  claim_digest: string;
  pending_digest: string;
  pending_operations: Array<{
    request_id: string;
    operation: string;
    task_id: string | null;
    state: 'pending' | 'indeterminate';
  }>;
  task_source_unchanged: true;
  confirmed_at: string;
}

export interface TeambitionChangeSessionHandoff {
  required: true;
  selection_required: true;
  historical_context_available: true;
  write_binding_policy: 'current_generation_only' | 'rebind_required';
}

export interface TeambitionDisconnectResult {
  configuration_revision: number;
  previous_revision: number;
  management_source: 'page';
  task_source: 'native';
  project: { id: string; organization_id: string };
  association_generation: number;
  invalidated_association_generation: number;
  grants_removed: number;
  session_handoff: TeambitionChangeSessionHandoff;
  audit: { request_id: string; result: 'applied' };
}

export interface TeambitionChangeTargetPreview {
  current_project: { id: string; organization_id: string };
  target_project: {
    id: string;
    organization_id: string;
    name: string;
    unique_id_prefix: string;
  };
  authorization_mode: 'reused_personal_grant' | 'candidate';
  target_verified_at: string;
  task_source_unchanged: true;
}

export interface TeambitionChangeProjectResult {
  configuration_revision: number;
  previous_revision: number;
  management_source: 'page';
  project: TeambitionChangeTargetPreview['target_project'];
  default_project_id: string;
  allowed_project_ids: string[];
  task_source: 'teambition';
  authorization_mode: TeambitionChangeTargetPreview['authorization_mode'];
  association_generation: number;
  invalidated_association_generation: number;
  session_handoff: TeambitionChangeSessionHandoff;
  audit: { request_id: string; result: 'applied' };
}

const API_BASE = '/api/v1/teambition/admin/change';
const HEX_DIGEST = /^[0-9a-f]{64}$/;

function identityHeaders(requestId?: string): Record<string, string> {
  const session = getPanelSession();
  if (!session) throw new ApiError(401, 'Unauthorized', 'no active panel session');
  const headers: Record<string, string> = { 'X-Tdai-Service-Id': session.instanceId };
  if (session.userKey) headers['X-Tdai-User-Key'] = session.userKey;
  if (requestId) headers['X-Request-Id'] = requestId;
  return headers;
}

async function post<T>(
  action: 'preview' | 'confirm' | 'target' | 'apply' | 'disconnect',
  teamId: string,
  body: Record<string, unknown>,
  signal?: AbortSignal,
  requestId?: string,
): Promise<T> {
  const envelope = await request<MetaEnvelope<T>>(
    'POST',
    `${API_BASE}/${action}`,
    { ...body, team_id: teamId },
    identityHeaders(requestId),
    { signal },
  );
  return unwrapEnvelope(envelope, 'empty Teambition change impact response');
}

function objectValue(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Invalid Teambition change response field: ${label}`);
  }
  return value as Record<string, unknown>;
}

function stringValue(value: unknown, label: string, allowEmpty = false): string {
  if (typeof value !== 'string' || (!allowEmpty && !value)) {
    throw new Error(`Invalid Teambition change response field: ${label}`);
  }
  return value;
}

function booleanValue(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') {
    throw new Error(`Invalid Teambition change response field: ${label}`);
  }
  return value;
}

function countValue(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Invalid Teambition change response field: ${label}`);
  }
  return value;
}

function generationValue(value: unknown, label: string): number {
  const generation = countValue(value, label);
  if (generation < 1) throw new Error(`Invalid Teambition change response field: ${label}`);
  return generation;
}

function objectArray(value: unknown, label: string): Record<string, unknown>[] {
  if (!Array.isArray(value)) throw new Error(`Invalid Teambition change response field: ${label}`);
  return value.map((item, index) => objectValue(item, `${label}[${index}]`));
}

function parseProject(value: unknown, label: string) {
  const project = objectValue(value, label);
  return {
    id: stringValue(project.id, `${label}.id`),
    organization_id: stringValue(project.organization_id, `${label}.organization_id`),
    name: stringValue(project.name, `${label}.name`),
    unique_id_prefix: stringValue(project.unique_id_prefix, `${label}.unique_id_prefix`, true),
  };
}

function parseClaim(value: unknown, label: string): TeambitionChangeClaim {
  const claim = objectValue(value, label);
  if (claim.state !== 'claimed') throw new Error(`Invalid Teambition change claim state: ${label}`);
  return {
    task_id: stringValue(claim.task_id, `${label}.task_id`),
    external_id: stringValue(claim.external_id, `${label}.external_id`),
    agent_id: stringValue(claim.agent_id, `${label}.agent_id`),
    user_id: stringValue(claim.user_id, `${label}.user_id`),
    state: 'claimed',
    claimed_at: stringValue(claim.claimed_at, `${label}.claimed_at`),
    updated_at: stringValue(claim.updated_at, `${label}.updated_at`),
  };
}

function parseOperation(value: unknown, label: string): TeambitionChangeOperation {
  const operation = objectValue(value, label);
  const state = stringValue(operation.state, `${label}.state`);
  if (!['pending', 'indeterminate', 'applied', 'failed'].includes(state)) {
    throw new Error(`Invalid Teambition change operation state: ${label}`);
  }
  const reconciliation = objectValue(operation.reconciliation, `${label}.reconciliation`);
  const reconciliationState = stringValue(reconciliation.state, `${label}.reconciliation.state`);
  if (!['verified', 'unknown', 'not_attempted'].includes(reconciliationState)) {
    throw new Error(`Invalid Teambition reconciliation state: ${label}`);
  }
  return {
    request_id: stringValue(operation.request_id, `${label}.request_id`),
    operation: stringValue(operation.operation, `${label}.operation`),
    task_id: operation.task_id === null ? null : stringValue(operation.task_id, `${label}.task_id`),
    agent_id: stringValue(operation.agent_id, `${label}.agent_id`),
    user_id: stringValue(operation.user_id, `${label}.user_id`),
    state: state as TeambitionChangeOperationState,
    updated_at: stringValue(operation.updated_at, `${label}.updated_at`),
    reconciliation: {
      state: reconciliationState as TeambitionChangeReconciliationState,
      ...(reconciliation.reason === undefined
        ? {}
        : { reason: stringValue(reconciliation.reason, `${label}.reconciliation.reason`) }),
    },
  };
}

function parseOperations(
  value: unknown,
  label: string,
  states: TeambitionChangeOperationState[],
): { total: number; items: TeambitionChangeOperation[] } {
  const group = objectValue(value, label);
  const items = objectArray(group.items, `${label}.items`).map((item, index) =>
    parseOperation(item, `${label}.items[${index}]`),
  );
  const total = countValue(group.total, `${label}.total`);
  if (total !== items.length || items.some((item) => !states.includes(item.state))) {
    throw new Error(`Invalid Teambition change operation group: ${label}`);
  }
  return { total, items };
}

function parseTask(value: unknown, label: string, projectId: string): TeambitionChangeTask {
  const task = objectValue(value, label);
  const taskProjectId = stringValue(task.project_id, `${label}.project_id`);
  if (taskProjectId !== projectId)
    throw new Error('Teambition change preview contains another project');
  const legacyTaskIds = task.legacy_task_ids;
  if (
    !Array.isArray(legacyTaskIds) ||
    legacyTaskIds.some((item) => typeof item !== 'string' || !item)
  ) {
    throw new Error(`Invalid Teambition change response field: ${label}.legacy_task_ids`);
  }
  return {
    task_id: stringValue(task.task_id, `${label}.task_id`),
    external_id: stringValue(task.external_id, `${label}.external_id`),
    project_id: taskProjectId,
    legacy_task_ids: legacyTaskIds,
    links: objectArray(task.links, `${label}.links`).map((link, index) => ({
      user_id: stringValue(link.user_id, `${label}.links[${index}].user_id`),
      agent_id: stringValue(link.agent_id, `${label}.links[${index}].agent_id`),
      bound_at: stringValue(link.bound_at, `${label}.links[${index}].bound_at`),
    })),
    sessions: objectArray(task.sessions, `${label}.sessions`).map((session, index) => ({
      user_id: stringValue(session.user_id, `${label}.sessions[${index}].user_id`),
      agent_id: stringValue(session.agent_id, `${label}.sessions[${index}].agent_id`),
      session_id: stringValue(session.session_id, `${label}.sessions[${index}].session_id`),
      bound_at: stringValue(session.bound_at, `${label}.sessions[${index}].bound_at`),
      last_seen_at: stringValue(session.last_seen_at, `${label}.sessions[${index}].last_seen_at`),
    })),
    claims: objectArray(task.claims, `${label}.claims`).map((claim, index) =>
      parseClaim(claim, `${label}.claims[${index}]`),
    ),
    other_team_active_claims: countValue(
      task.other_team_active_claims,
      `${label}.other_team_active_claims`,
    ),
    pending_operations: objectArray(task.pending_operations, `${label}.pending_operations`).map(
      (operation, index) => parseOperation(operation, `${label}.pending_operations[${index}]`),
    ),
  };
}

function parsePreview(value: unknown, expectedProjectId?: string): TeambitionChangePreview {
  const preview = objectValue(value, 'preview');
  const project = objectValue(preview.project, 'project');
  const projectId = stringValue(project.id, 'project.id');
  if (expectedProjectId && projectId !== expectedProjectId) {
    throw new Error('Teambition change preview does not match the selected project');
  }
  const allowedProjectIds = preview.allowed_project_ids;
  if (
    !Array.isArray(allowedProjectIds) ||
    allowedProjectIds.some((item) => typeof item !== 'string' || !item) ||
    !allowedProjectIds.includes(projectId)
  ) {
    throw new Error('Invalid Teambition change response field: allowed_project_ids');
  }
  const tasksValue = objectValue(preview.tasks, 'tasks');
  const tasks = objectArray(tasksValue.items, 'tasks.items').map((task, index) =>
    parseTask(task, `tasks.items[${index}]`, projectId),
  );
  if (countValue(tasksValue.total, 'tasks.total') !== tasks.length) {
    throw new Error('Invalid Teambition change response field: tasks.total');
  }
  const claimsValue = objectValue(preview.claims, 'claims');
  const claims = objectArray(claimsValue.items, 'claims.items').map((claim, index) =>
    parseClaim(claim, `claims.items[${index}]`),
  );
  const blocking = booleanValue(claimsValue.blocking, 'claims.blocking');
  const pending = parseOperations(preview.pending_operations, 'pending_operations', [
    'pending',
    'indeterminate',
  ]);
  const reconciled = parseOperations(preview.reconciled_operations, 'reconciled_operations', [
    'applied',
    'failed',
  ]);
  const confirmationValue = objectValue(preview.confirmation, 'confirmation');
  const confirmation = {
    id: stringValue(confirmationValue.id, 'confirmation.id'),
    project_id: stringValue(confirmationValue.project_id, 'confirmation.project_id'),
    required: booleanValue(confirmationValue.required, 'confirmation.required'),
    allowed: booleanValue(confirmationValue.allowed, 'confirmation.allowed'),
    reason_required: booleanValue(
      confirmationValue.reason_required,
      'confirmation.reason_required',
    ),
    state_digest: stringValue(confirmationValue.state_digest, 'confirmation.state_digest'),
    claim_digest: stringValue(confirmationValue.claim_digest, 'confirmation.claim_digest'),
    pending_digest: stringValue(confirmationValue.pending_digest, 'confirmation.pending_digest'),
    issued_at: stringValue(confirmationValue.issued_at, 'confirmation.issued_at'),
  };
  if (
    confirmation.project_id !== projectId ||
    !HEX_DIGEST.test(confirmation.id) ||
    !HEX_DIGEST.test(confirmation.state_digest) ||
    !HEX_DIGEST.test(confirmation.claim_digest) ||
    !HEX_DIGEST.test(confirmation.pending_digest) ||
    blocking !== claims.length > 0 ||
    confirmation.allowed !== !blocking ||
    confirmation.required !== confirmation.reason_required ||
    confirmation.reason_required !== pending.total > 0 ||
    preview.untrusted_content !== true
  ) {
    throw new Error('Invalid Teambition change confirmation scope');
  }
  return {
    project: {
      id: projectId,
      organization_id: stringValue(project.organization_id, 'project.organization_id'),
    },
    allowed_project_ids: allowedProjectIds,
    tasks: { total: tasks.length, items: tasks },
    claims: {
      blocking,
      items: claims,
      other_team_active_count: countValue(
        claimsValue.other_team_active_count,
        'claims.other_team_active_count',
      ),
    },
    pending_operations: pending,
    reconciled_operations: reconciled,
    confirmation,
    untrusted_content: true,
  };
}

function parseConfirmation(
  value: unknown,
  expected: { teamId: string; projectId: string; confirmationId: string },
): TeambitionChangeConfirmation {
  const confirmation = objectValue(value, 'confirmation');
  const pendingOperations = objectArray(
    confirmation.pending_operations,
    'confirmation.pending_operations',
  ).map((operation, index) => {
    const state = stringValue(operation.state, `confirmation.pending_operations[${index}].state`);
    if (state !== 'pending' && state !== 'indeterminate') {
      throw new Error('Invalid Teambition confirmed operation state');
    }
    return {
      request_id: stringValue(
        operation.request_id,
        `confirmation.pending_operations[${index}].request_id`,
      ),
      operation: stringValue(
        operation.operation,
        `confirmation.pending_operations[${index}].operation`,
      ),
      task_id:
        operation.task_id === null
          ? null
          : stringValue(operation.task_id, `confirmation.pending_operations[${index}].task_id`),
      state: state as 'pending' | 'indeterminate',
    };
  });
  if (
    stringValue(confirmation.team_id, 'confirmation.team_id') !== expected.teamId ||
    stringValue(confirmation.project_id, 'confirmation.project_id') !== expected.projectId ||
    stringValue(confirmation.confirmation_id, 'confirmation.confirmation_id') !==
      expected.confirmationId ||
    confirmation.task_source_unchanged !== true
  ) {
    throw new Error('Teambition change confirmation does not match the requested scope');
  }
  return {
    confirmation_id: expected.confirmationId,
    request_id: stringValue(confirmation.request_id, 'confirmation.request_id'),
    instance_id: stringValue(confirmation.instance_id, 'confirmation.instance_id'),
    team_id: expected.teamId,
    user_id: stringValue(confirmation.user_id, 'confirmation.user_id'),
    project_id: expected.projectId,
    reason:
      confirmation.reason === null ? null : stringValue(confirmation.reason, 'confirmation.reason'),
    state_digest: stringValue(confirmation.state_digest, 'confirmation.state_digest'),
    claim_digest: stringValue(confirmation.claim_digest, 'confirmation.claim_digest'),
    pending_digest: stringValue(confirmation.pending_digest, 'confirmation.pending_digest'),
    pending_operations: pendingOperations,
    task_source_unchanged: true,
    confirmed_at: stringValue(confirmation.confirmed_at, 'confirmation.confirmed_at'),
  };
}

export function ambiguousProjectIds(error: unknown): string[] | null {
  if (!(error instanceof ApiError) || error.rawMessage !== 'TB_CHANGE_PROJECT_AMBIGUOUS') {
    return null;
  }
  const data = error.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const ids = (data as Record<string, unknown>).allowed_project_ids;
  if (!Array.isArray(ids) || ids.length < 2 || ids.some((id) => typeof id !== 'string' || !id)) {
    return null;
  }
  return [...new Set(ids)];
}

export const teambitionChangeImpactApi = {
  preview: async (teamId: string, projectId?: string, signal?: AbortSignal) =>
    parsePreview(
      await post<unknown>('preview', teamId, projectId ? { project_id: projectId } : {}, signal),
      projectId,
    ),

  confirm: async (
    teamId: string,
    input: {
      projectId: string;
      confirmationId: string;
      reason?: string;
      requestId: string;
    },
    signal?: AbortSignal,
  ) =>
    parseConfirmation(
      await post<unknown>(
        'confirm',
        teamId,
        {
          project_id: input.projectId,
          confirmation_id: input.confirmationId,
          ...(input.reason === undefined ? {} : { reason: input.reason }),
        },
        signal,
        input.requestId,
      ),
      {
        teamId,
        projectId: input.projectId,
        confirmationId: input.confirmationId,
      },
    ),

  disconnect: async (
    teamId: string,
    input: {
      projectId: string;
      confirmationId: string;
      expectedRevision: number;
      reason?: string;
      requestId: string;
    },
    signal?: AbortSignal,
  ): Promise<TeambitionDisconnectResult> => {
    const result = objectValue(
      await post<unknown>(
        'disconnect',
        teamId,
        {
          project_id: input.projectId,
          confirmation_id: input.confirmationId,
          expected_revision: input.expectedRevision,
          ...(input.reason === undefined ? {} : { reason: input.reason }),
        },
        signal,
        input.requestId,
      ),
      'disconnect',
    );
    const project = objectValue(result.project, 'disconnect.project');
    const handoff = objectValue(result.session_handoff, 'disconnect.session_handoff');
    const audit = objectValue(result.audit, 'disconnect.audit');
    if (
      stringValue(project.id, 'disconnect.project.id') !== input.projectId ||
      result.management_source !== 'page' ||
      result.task_source !== 'native' ||
      handoff.required !== true ||
      handoff.selection_required !== true ||
      handoff.historical_context_available !== true ||
      handoff.write_binding_policy !== 'rebind_required' ||
      stringValue(audit.result, 'disconnect.audit.result') !== 'applied'
    ) {
      throw new Error('Invalid Teambition disconnect result');
    }
    const configurationRevision = countValue(
      result.configuration_revision,
      'disconnect.configuration_revision',
    );
    const previousRevision = countValue(
      result.previous_revision,
      'disconnect.previous_revision',
    );
    if (previousRevision !== input.expectedRevision || configurationRevision <= previousRevision) {
      throw new Error('Teambition disconnect revision does not match the confirmed source');
    }
    return {
      configuration_revision: configurationRevision,
      previous_revision: previousRevision,
      management_source: 'page',
      task_source: 'native',
      project: {
        id: input.projectId,
        organization_id: stringValue(
          project.organization_id,
          'disconnect.project.organization_id',
        ),
      },
      association_generation: generationValue(
        result.association_generation,
        'disconnect.association_generation',
      ),
      invalidated_association_generation: generationValue(
        result.invalidated_association_generation,
        'disconnect.invalidated_association_generation',
      ),
      grants_removed: countValue(result.grants_removed, 'disconnect.grants_removed'),
      session_handoff: {
        required: true,
        selection_required: true,
        historical_context_available: true,
        write_binding_policy: 'rebind_required',
      },
      audit: {
        request_id: stringValue(audit.request_id, 'disconnect.audit.request_id'),
        result: 'applied',
      },
    };
  },

  target: async (
    teamId: string,
    input: {
      targetProjectId: string;
      candidateId?: string;
      candidateVersion?: number;
    },
    signal?: AbortSignal,
  ): Promise<TeambitionChangeTargetPreview> => {
    const result = objectValue(
      await post<unknown>(
        'target',
        teamId,
        {
          target_project_id: input.targetProjectId,
          ...(input.candidateId === undefined ? {} : { candidate_id: input.candidateId }),
          ...(input.candidateVersion === undefined
            ? {}
            : { candidate_version: input.candidateVersion }),
        },
        signal,
      ),
      'target',
    );
    const currentProject = objectValue(result.current_project, 'target.current_project');
    const targetProject = parseProject(result.target_project, 'target.target_project');
    if (
      targetProject.id !== input.targetProjectId ||
      currentProject.id === targetProject.id ||
      result.task_source_unchanged !== true ||
      !['reused_personal_grant', 'candidate'].includes(String(result.authorization_mode))
    ) {
      throw new Error('Invalid Teambition change target preview');
    }
    return {
      current_project: {
        id: stringValue(currentProject.id, 'target.current_project.id'),
        organization_id: stringValue(
          currentProject.organization_id,
          'target.current_project.organization_id',
        ),
      },
      target_project: targetProject,
      authorization_mode: result.authorization_mode as TeambitionChangeTargetPreview['authorization_mode'],
      target_verified_at: stringValue(result.target_verified_at, 'target.target_verified_at'),
      task_source_unchanged: true,
    };
  },

  apply: async (
    teamId: string,
    input: {
      projectId: string;
      target: TeambitionChangeTargetPreview;
      confirmationId: string;
      expectedRevision: number;
      candidateId?: string;
      candidateVersion?: number;
      reason?: string;
      requestId: string;
    },
    signal?: AbortSignal,
  ): Promise<TeambitionChangeProjectResult> => {
    const targetId = input.target.target_project.id;
    const result = objectValue(
      await post<unknown>(
        'apply',
        teamId,
        {
          project_id: input.projectId,
          target_project_id: targetId,
          confirmation_id: input.confirmationId,
          expected_revision: input.expectedRevision,
          ...(input.candidateId === undefined ? {} : { candidate_id: input.candidateId }),
          ...(input.candidateVersion === undefined
            ? {}
            : { candidate_version: input.candidateVersion }),
          ...(input.reason === undefined ? {} : { reason: input.reason }),
        },
        signal,
        input.requestId,
      ),
      'apply',
    );
    const project = parseProject(result.project, 'apply.project');
    const handoff = objectValue(result.session_handoff, 'apply.session_handoff');
    const audit = objectValue(result.audit, 'apply.audit');
    const configurationRevision = countValue(
      result.configuration_revision,
      'apply.configuration_revision',
    );
    const previousRevision = countValue(result.previous_revision, 'apply.previous_revision');
    const allowedProjectIds = result.allowed_project_ids;
    if (
      project.id !== targetId ||
      project.organization_id !== input.target.target_project.organization_id ||
      project.name !== input.target.target_project.name ||
      result.default_project_id !== targetId ||
      !Array.isArray(allowedProjectIds) ||
      allowedProjectIds.length !== 1 ||
      allowedProjectIds[0] !== targetId ||
      result.management_source !== 'page' ||
      result.task_source !== 'teambition' ||
      result.authorization_mode !== input.target.authorization_mode ||
      previousRevision !== input.expectedRevision ||
      configurationRevision <= previousRevision ||
      handoff.required !== true ||
      handoff.selection_required !== true ||
      handoff.historical_context_available !== true ||
      handoff.write_binding_policy !== 'current_generation_only' ||
      stringValue(audit.result, 'apply.audit.result') !== 'applied'
    ) {
      throw new Error('Invalid Teambition change project result');
    }
    return {
      configuration_revision: configurationRevision,
      previous_revision: previousRevision,
      management_source: 'page',
      project,
      default_project_id: targetId,
      allowed_project_ids: [targetId],
      task_source: 'teambition',
      authorization_mode: input.target.authorization_mode,
      association_generation: generationValue(
        result.association_generation,
        'apply.association_generation',
      ),
      invalidated_association_generation: generationValue(
        result.invalidated_association_generation,
        'apply.invalidated_association_generation',
      ),
      session_handoff: {
        required: true,
        selection_required: true,
        historical_context_available: true,
        write_binding_policy: 'current_generation_only',
      },
      audit: {
        request_id: stringValue(audit.request_id, 'apply.audit.request_id'),
        result: 'applied',
      },
    };
  },
};
