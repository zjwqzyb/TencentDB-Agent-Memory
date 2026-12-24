import type { TeambitionAuthorizedAccess, TeambitionCaller } from './contracts.js';
import { unwrapTeambitionToolResult } from './official-mcp.js';
import type { TeambitionProjectManagementVerifier } from './status-mapping-service.js';

type TeambitionProjectManagementVerifierInput = Parameters<TeambitionProjectManagementVerifier>[0];

const MAX_ID_LENGTH = 200;
const ID = /^[^\s]{1,200}$/;

export function createTeambitionProjectManagementVerifier(): TeambitionProjectManagementVerifier {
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
      access.assertGrantUnchanged();
      access.assertSourceUnchanged();
      return projectOwnerMatches(raw, input);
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
  input: TeambitionProjectManagementVerifierInput,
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

function projectOwnerMatches(
  raw: unknown,
  input: TeambitionProjectManagementVerifierInput,
): boolean {
  const payload = unwrapTeambitionToolResult(raw);
  if (payload.code !== undefined && payload.code !== 200) return false;
  if (payload.error !== undefined || payload.isError === true || payload.success === false) {
    return false;
  }
  const rows = payload.result;
  if (!Array.isArray(rows) || rows.length !== 1) return false;

  const row = rows[0];
  if (!row || typeof row !== 'object' || Array.isArray(row)) return false;
  const project = row as Record<string, unknown>;
  const projectId = project.id;
  const organizationId = project.organizationId;
  const ownerIds = project.ownerIds;
  if (!isOpaqueId(projectId) || projectId !== input.projectId) return false;
  if (!isOpaqueId(organizationId) || organizationId !== input.organizationId) return false;
  if (!Array.isArray(ownerIds)) return false;
  if (ownerIds.some((ownerId) => !isOpaqueId(ownerId))) return false;
  if (project.isArchived !== false || project.isSuspended !== false) return false;

  return ownerIds.includes(input.tbUserId);
}

function isOpaqueId(value: unknown): value is string {
  return typeof value === 'string' && ID.test(value) && value.length <= MAX_ID_LENGTH;
}
