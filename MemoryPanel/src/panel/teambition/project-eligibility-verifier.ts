import type { TeambitionAuthorizedAccess, TeambitionCaller } from './contracts.js';
import { unwrapTeambitionToolResult } from './official-mcp.js';
import type { TeambitionProjectEligibilityVerifier } from './status-mapping-service.js';

type TeambitionProjectEligibilityVerifierInput = Parameters<TeambitionProjectEligibilityVerifier>[0];

const MAX_ID_LENGTH = 200;
const ID = /^[^\s]{1,200}$/;

export function createTeambitionProjectEligibilityVerifier(): TeambitionProjectEligibilityVerifier {
  return async (input) => {
    const access = input.access;
    if (!sameCaller(access.caller, input.caller)) return false;
    if (!matchesAuthorizedIdentity(access, input)) return false;

    try {
      access.projectAllowed(input.projectId);
      access.assertGrantUnchanged();
      access.assertSourceUnchanged();
      const raw = await access.callReadTool('teambition.project.query', {
        projectId: input.projectId,
      });
      parseProjectQueryResult(raw, input);
      access.assertGrantUnchanged();
      access.assertSourceUnchanged();

      return true;
    } catch {
      return false;
    }
  };
}

function sameCaller(left: TeambitionCaller, right: TeambitionCaller): boolean {
  return isOpaqueId(left.instanceId)
    && isOpaqueId(left.userKey)
    && isOpaqueId(left.teamId)
    && isOpaqueId(right.instanceId)
    && isOpaqueId(right.userKey)
    && isOpaqueId(right.teamId)
    && left.instanceId === right.instanceId
    && left.userKey === right.userKey
    && left.teamId === right.teamId;
}

function matchesAuthorizedIdentity(
  access: TeambitionAuthorizedAccess,
  input: TeambitionProjectEligibilityVerifierInput,
): boolean {
  return isOpaqueId(input.tbUserId)
    && isOpaqueId(input.organizationId)
    && isOpaqueId(input.projectId)
    && access.authorization.tbUserId === input.tbUserId
    && access.scope.instanceId === input.caller.instanceId
    && access.scope.teamId === input.caller.teamId
    && access.scope.memhubUserId === access.memhubUserId
    && isOpaqueId(access.memhubUserId)
    && isOpaqueId(access.authorization.tbUserId)
    && isOpaqueId(access.scope.instanceId)
    && isOpaqueId(access.scope.teamId)
    && isOpaqueId(access.scope.organizationId)
    && access.scope.organizationId === input.organizationId
    && access.scope.projectIds.includes(input.projectId);
}

function parseProjectQueryResult(
  raw: unknown,
  input: TeambitionProjectEligibilityVerifierInput,
): void {
  const project = parseSingleToolResultRow(raw, input);
  const projectId = project.id;
  const organizationId = project.organizationId;
  if (!isOpaqueId(projectId) || projectId !== input.projectId) throw new Error('project mismatch');
  if (!isOpaqueId(organizationId) || organizationId !== input.organizationId) {
    throw new Error('organization mismatch');
  }
  if (project.isArchived !== false || project.isSuspended !== false) {
    throw new Error('project unavailable');
  }
}

function parseSingleToolResultRow(
  raw: unknown,
  input: TeambitionProjectEligibilityVerifierInput,
): Record<string, unknown> {
  const payload = unwrapTeambitionToolResult(raw);
  if (payload.code !== undefined && payload.code !== 200) {
    throw new Error('invalid tool code');
  }
  if (payload.error !== undefined) throw new Error('tool error');
  if (payload.errorCode !== undefined && payload.errorCode !== '') {
    throw new Error('tool error code');
  }
  if (payload.errorMessage !== undefined && payload.errorMessage !== '') {
    throw new Error('tool error message');
  }
  if (payload.isError === true || payload.success === false) {
    throw new Error('tool failure');
  }
  if (
    payload.nextPageToken !== undefined
    && payload.nextPageToken !== null
    && payload.nextPageToken !== ''
  ) {
    throw new Error('unexpected pagination');
  }

  const rows = payload.result;
  if (!Array.isArray(rows) || rows.length !== 1) throw new Error('invalid result count');
  const row = rows[0];
  if (!row || typeof row !== 'object' || Array.isArray(row)) {
    throw new Error('invalid result row');
  }
  const record = row as Record<string, unknown>;
  if ('projectId' in record && record.projectId !== input.projectId) {
    throw new Error('project mismatch');
  }
  if ('organizationId' in record && record.organizationId !== input.organizationId) {
    throw new Error('organization mismatch');
  }
  return record;
}


function isOpaqueId(value: unknown): value is string {
  return typeof value === 'string' && ID.test(value) && value.length <= MAX_ID_LENGTH;
}
