import { describe, expect, it, vi } from 'vitest';
import type { TeambitionAuthorizedAccess, TeambitionCaller } from '../../src/panel/teambition/contracts.js';
import { createTeambitionProjectManagementVerifier } from '../../src/panel/teambition/project-management-verifier.js';

const CALLER: TeambitionCaller = {
  instanceId: 'instance-a',
  userKey: 'key-a',
  teamId: 'team-a',
};

const TB_USER = 'tb-a';
const ORGANIZATION = 'org-a';
const PROJECT = 'project-a';
const OWNER_ROLE = 'role-owner';
const ADMIN_ROLE = 'role-admin';

interface ToolResponses {
  project?: unknown;
  member?: unknown;
  roles?: Record<string, unknown>;
}

interface AccessOptions {
  responses?: ToolResponses;
  callReadTool?: (tool: string, args: Record<string, unknown>) => Promise<unknown>;
  assertGrantUnchanged?: () => void;
  assertSourceUnchanged?: () => void;
  projectAllowed?: (projectId: string) => void;
  accessCaller?: TeambitionCaller;
  authorizationTbUserId?: string;
  scopeOrganizationId?: string;
  scopeProjectIds?: string[];
}

function createAccess(options: AccessOptions = {}): TeambitionAuthorizedAccess {
  return {
    caller: options.accessCaller ?? CALLER,
    memhubUserId: 'usr-a',
    scope: {
      instanceId: CALLER.instanceId,
      teamId: CALLER.teamId,
      memhubUserId: 'usr-a',
      organizationId: options.scopeOrganizationId ?? ORGANIZATION,
      projectIds: options.scopeProjectIds ?? [PROJECT],
      statusMap: {},
    },
    query: {},
    authorization: {
      tbUserId: options.authorizationTbUserId ?? TB_USER,
      createdAt: '2026-12-24T01:00:00.000Z',
    },
    write: true,
    callTool: async () => ({}),
    callReadTool: options.callReadTool ?? vi.fn(async (tool, args) => (
      toolResponse(tool, args, options.responses)
    )),
    assertAgentOwned: async () => undefined,
    readTask: async () => ({}),
    binding: () => null,
    upsertBinding: async () => ({}),
    projectAllowed: options.projectAllowed ?? vi.fn(),
    grantIdentity: () => ({
      tbUserId: TB_USER,
      createdAt: '2026-12-24T01:00:00.000Z',
    }),
    teamManagement: async () => ({}),
    assertGrantUnchanged: options.assertGrantUnchanged ?? vi.fn(),
    assertSourceUnchanged: options.assertSourceUnchanged ?? vi.fn(),
  } as unknown as TeambitionAuthorizedAccess;
}

function toolResponse(
  tool: string,
  args: Record<string, unknown>,
  responses: ToolResponses = {},
): unknown {
  if (tool === 'teambition.project.query') {
    return responses.project ?? projectResponse();
  }
  if (tool === 'teambition.project.member-query') {
    return responses.member ?? memberResponse();
  }
  if (tool === 'teambition.project.role-query') {
    const roleId = args.roleId;
    if (typeof roleId !== 'string') return { structuredContent: {} };
    return responses.roles?.[roleId] ?? roleResponse({ id: roleId });
  }
  return { structuredContent: {} };
}

function projectResponse(overrides: Record<string, unknown> = {}) {
  return {
    structuredContent: {
      result: [{
        id: PROJECT,
        organizationId: ORGANIZATION,
        creatorId: 'tb-creator',
        name: 'Project A',
        isArchived: false,
        isSuspended: false,
        ...overrides,
      }],
    },
  };
}

function memberResponse(overrides: Record<string, unknown> = {}) {
  return {
    structuredContent: {
      code: 200,
      errorCode: '',
      errorMessage: '',
      nextPageToken: '',
      result: [{
        id: 'member-a',
        userId: TB_USER,
        role: 2,
        roleIds: [OWNER_ROLE],
        ...overrides,
      }],
    },
  };
}

function roleResponse(overrides: Record<string, unknown> = {}) {
  return {
    structuredContent: {
      result: [{
        id: OWNER_ROLE,
        level: 2,
        isDefaultRole: false,
        name: 'Owner',
        originalId: 'owner',
        permissions: [],
        ...overrides,
      }],
    },
  };
}

function verify(
  access: TeambitionAuthorizedAccess,
  inputOverrides: Partial<{
    caller: TeambitionCaller;
    tbUserId: string;
    organizationId: string;
    projectId: string;
  }> = {},
) {
  return createTeambitionProjectManagementVerifier()({
    caller: CALLER,
    tbUserId: TB_USER,
    organizationId: ORGANIZATION,
    projectId: PROJECT,
    access,
    ...inputOverrides,
  });
}

describe('Teambition project management verifier', () => {
  it('accepts the current authorized user as a project owner', async () => {
    const callReadTool = vi.fn(async (tool, args) => toolResponse(tool, args));
    const access = createAccess({ callReadTool });

    await expect(verify(access)).resolves.toBe(true);
    expect(callReadTool).toHaveBeenCalledTimes(3);
    expect(callReadTool).toHaveBeenNthCalledWith(1, 'teambition.project.query', {
      projectId: PROJECT,
    });
    expect(callReadTool).toHaveBeenNthCalledWith(2, 'teambition.project.member-query', {
      projectId: PROJECT,
      userId: TB_USER,
    });
    expect(callReadTool).toHaveBeenNthCalledWith(3, 'teambition.project.role-query', {
      projectId: PROJECT,
      roleId: OWNER_ROLE,
    });
  });

  it('accepts an administrator role at level 1', async () => {
    const access = createAccess({
      responses: {
        member: memberResponse({ role: 1, roleIds: [ADMIN_ROLE] }),
        roles: {
          [ADMIN_ROLE]: roleResponse({
            id: ADMIN_ROLE,
            level: 1,
            isDefaultRole: true,
            name: 'Administrator',
          }),
        },
      },
    });

    await expect(verify(access)).resolves.toBe(true);
  });

  it('never treats the project creator as project management evidence', async () => {
    const access = createAccess({
      responses: {
        project: projectResponse({ creatorId: TB_USER }),
        member: memberResponse({ userId: 'tb-other' }),
      },
    });

    await expect(verify(access)).resolves.toBe(false);
  });

  it.each([
    ['empty', { project: { structuredContent: { result: [] } } }],
    ['ambiguous', {
      project: {
        structuredContent: {
          result: [
            projectResponse().structuredContent.result[0],
            projectResponse().structuredContent.result[0],
          ],
        },
      },
    }],
    ['cross-project', { project: projectResponse({ id: 'project-other' }) }],
    ['wrong organization', { project: projectResponse({ organizationId: 'org-other' }) }],
    ['archived', { project: projectResponse({ isArchived: true }) }],
    ['suspended', { project: projectResponse({ isSuspended: true }) }],
    ['non-200 code', {
      project: {
        structuredContent: {
          code: 500,
          result: [projectResponse().structuredContent.result[0]],
        },
      },
    }],
    ['error payload', { project: { structuredContent: { error: 'not_found' } } }],
  ])('rejects a %s project response', async (_name, options) => {
    const access = createAccess({
      responses: options,
    });

    await expect(verify(access)).resolves.toBe(false);
  });

  it('requires member-query to return an explicit 200 success envelope', async () => {
    const successfulPayload = memberResponse().structuredContent;
    const cases: ToolResponses[] = [
      { member: { structuredContent: { ...successfulPayload, code: undefined } } },
      { member: { structuredContent: { ...successfulPayload, code: 201 } } },
      { member: { structuredContent: { ...successfulPayload, errorCode: 'invalid' } } },
      { member: { structuredContent: { ...successfulPayload, errorMessage: 'invalid' } } },
      { member: { structuredContent: { ...successfulPayload, nextPageToken: 'next' } } },
    ];

    for (const responses of cases) {
      await expect(verify(createAccess({ responses }))).resolves.toBe(false);
    }
  });

  it('rejects ambiguous, forged, or non-member member-query results', async () => {
    const cases: ToolResponses[] = [
      { member: { structuredContent: { code: 200, result: [] } } },
      { member: { structuredContent: { code: 200, result: [
        memberResponse().structuredContent.result[0],
        memberResponse().structuredContent.result[0],
      ] } } },
      { member: memberResponse({ userId: 'tb-other' }) },
      { member: memberResponse({ role: '2' }) },
      { member: memberResponse({ roleIds: [] }) },
      { member: memberResponse({ roleIds: [' '] }) },
    ];

    for (const responses of cases) {
      await expect(verify(createAccess({ responses }))).resolves.toBe(false);
    }
  });

  it('rejects ordinary members, external roles, and role level mismatches', async () => {
    const cases: ToolResponses[] = [
      {
        member: memberResponse({ role: 0, roleIds: [OWNER_ROLE] }),
        roles: { [OWNER_ROLE]: roleResponse({ level: 0, name: 'Member' }) },
      },
      {
        member: memberResponse({ role: -1, roleIds: [OWNER_ROLE] }),
        roles: { [OWNER_ROLE]: roleResponse({ level: -1, name: 'External' }) },
      },
      {
        member: memberResponse({ role: 2, roleIds: [OWNER_ROLE] }),
        roles: { [OWNER_ROLE]: roleResponse({ level: 1 }) },
      },
    ];

    for (const responses of cases) {
      await expect(verify(createAccess({ responses }))).resolves.toBe(false);
    }
  });

  it('rejects forged, failed, ambiguous, or incomplete role-query results', async () => {
    const cases: ToolResponses[] = [
      { roles: { [OWNER_ROLE]: roleResponse({ id: 'role-other' }) } },
      { roles: { [OWNER_ROLE]: { structuredContent: { code: 500, result: [] } } } },
      { roles: { [OWNER_ROLE]: { structuredContent: { error: 'not_found' } } } },
      { roles: { [OWNER_ROLE]: { structuredContent: { result: [] } } } },
      { roles: { [OWNER_ROLE]: { structuredContent: { result: [
        roleResponse().structuredContent.result[0],
        roleResponse().structuredContent.result[0],
      ] } } } },
      { roles: { [OWNER_ROLE]: { structuredContent: {
        result: [roleResponse().structuredContent.result[0]],
        nextPageToken: 'next',
      } } } },
      { roles: { [OWNER_ROLE]: roleResponse({ level: '2' }) } },
    ];

    for (const responses of cases) {
      await expect(verify(createAccess({ responses }))).resolves.toBe(false);
    }
  });

  it('rejects identity, organization, or project scope mismatches before calling Teambition', async () => {
    const mismatches: Array<[string, AccessOptions]> = [
      ['TB user', { authorizationTbUserId: 'tb-other' }],
      ['organization', { scopeOrganizationId: 'org-other' }],
      ['project scope', { scopeProjectIds: ['project-other'] }],
      ['caller', {
        accessCaller: {
          instanceId: 'instance-other',
          userKey: 'key-other',
          teamId: 'team-other',
        },
      }],
    ];

    for (const [name, options] of mismatches) {
      const callReadTool = vi.fn(async (tool, args) => toolResponse(tool, args));
      const access = createAccess({ ...options, callReadTool });
      await expect(verify(access)).resolves.toBe(false);
      expect(callReadTool).not.toHaveBeenCalled();
      expect(name).toBeTruthy();
    }
  });

  it('rejects whitespace-only IDs in the request or member role list', async () => {
    const access = createAccess({ responses: { member: memberResponse({ roleIds: [' '] }) } });
    await expect(verify(access)).resolves.toBe(false);

    const validAccess = createAccess();
    await expect(verify(validAccess, { tbUserId: ' ' })).resolves.toBe(false);
    await expect(verify(validAccess, { organizationId: ' ' })).resolves.toBe(false);
    await expect(verify(validAccess, { projectId: ' ' })).resolves.toBe(false);
  });

  it('rejects upstream errors, invalid envelopes, and changes after the read', async () => {
    const cases: AccessOptions[] = [
      { callReadTool: async () => { throw new Error('upstream failure'); } },
      { responses: { project: { structuredContent: { isError: true } } } },
      { responses: { project: { structuredContent: { result: 'not-an-array' } } } },
      { responses: { project: { structuredContent: {} } } },
      { responses: { member: { structuredContent: { result: 'not-an-array' } } } },
      { responses: { roles: { [OWNER_ROLE]: { structuredContent: {} } } } },
    ];

    for (const options of cases) {
      await expect(verify(createAccess(options))).resolves.toBe(false);
    }

    let calls = 0;
    await expect(verify(createAccess({
      responses: {},
      assertGrantUnchanged: () => {
        calls += 1;
        if (calls === 2 || calls === 3 || calls === 4) throw new Error('grant changed');
      },
    }))).resolves.toBe(false);

    calls = 0;
    await expect(verify(createAccess({
      responses: {},
      assertSourceUnchanged: () => {
        calls += 1;
        if (calls === 2 || calls === 3 || calls === 4) throw new Error('source changed');
      },
    }))).resolves.toBe(false);
  });
});
