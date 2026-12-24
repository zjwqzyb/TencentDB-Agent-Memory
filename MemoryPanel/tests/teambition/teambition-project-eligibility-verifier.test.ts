import { describe, expect, it, vi } from 'vitest';
import type { TeambitionAuthorizedAccess, TeambitionCaller } from '../../src/panel/teambition/contracts.js';
import { createTeambitionProjectEligibilityVerifier } from '../../src/panel/teambition/project-eligibility-verifier.js';

const CALLER: TeambitionCaller = {
  instanceId: 'instance-a',
  userKey: 'key-a',
  teamId: 'team-a',
};

const TB_USER = 'tb-a';
const ORGANIZATION = 'org-a';
const PROJECT = 'project-a';

interface ToolResponses {
  project?: unknown;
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

function verify(
  access: TeambitionAuthorizedAccess,
  inputOverrides: Partial<{
    caller: TeambitionCaller;
    tbUserId: string;
    organizationId: string;
    projectId: string;
  }> = {},
) {
  return createTeambitionProjectEligibilityVerifier()({
    caller: CALLER,
    tbUserId: TB_USER,
    organizationId: ORGANIZATION,
    projectId: PROJECT,
    access,
    ...inputOverrides,
  });
}

describe('Teambition project eligibility verifier', () => {
  it('accepts an authorized project without querying membership or roles', async () => {
    const callReadTool = vi.fn(async (tool: string, args: Record<string, unknown>) => (
      toolResponse(tool, args)
    ));
    const access = createAccess({ callReadTool });

    await expect(verify(access)).resolves.toBe(true);
    expect(callReadTool).toHaveBeenCalledTimes(1);
    expect(callReadTool).toHaveBeenCalledWith('teambition.project.query', {
      projectId: PROJECT,
    });
    expect(callReadTool.mock.calls.map(([tool]) => tool)).toEqual([
      'teambition.project.query',
    ]);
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
    ['row project mismatch', { project: projectResponse({ projectId: 'project-other' }) }],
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
    ['error code', {
      project: {
        structuredContent: {
          errorCode: 'invalid',
          result: [projectResponse().structuredContent.result[0]],
        },
      },
    }],
    ['error message', {
      project: {
        structuredContent: {
          errorMessage: 'invalid',
          result: [projectResponse().structuredContent.result[0]],
        },
      },
    }],
    ['pagination', {
      project: {
        structuredContent: {
          result: [projectResponse().structuredContent.result[0]],
          nextPageToken: 'next',
        },
      },
    }],
  ])('rejects a %s project response', async (_name, options) => {
    const access = createAccess({ responses: options });

    await expect(verify(access)).resolves.toBe(false);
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

  it('rejects projects that are not managed by the current page', async () => {
    const access = createAccess({
      projectAllowed: () => {
        throw new Error('project is not managed');
      },
    });

    await expect(verify(access)).resolves.toBe(false);
  });

  it('rejects whitespace-only IDs in the request', async () => {
    const access = createAccess();
    await expect(verify(access, { tbUserId: ' ' })).resolves.toBe(false);
    await expect(verify(access, { organizationId: ' ' })).resolves.toBe(false);
    await expect(verify(access, { projectId: ' ' })).resolves.toBe(false);
    await expect(verify(access, {
      caller: {
        instanceId: ' ',
        userKey: 'key-a',
        teamId: 'team-a',
      },
    })).resolves.toBe(false);
  });

  it('rejects upstream errors, invalid envelopes, and changes after the read', async () => {
    const cases: AccessOptions[] = [
      { callReadTool: async () => { throw new Error('upstream failure'); } },
      { responses: { project: { structuredContent: { isError: true } } } },
      { responses: { project: { structuredContent: { success: false } } } },
      { responses: { project: { structuredContent: { result: 'not-an-array' } } } },
      { responses: { project: { structuredContent: {} } } },
    ];

    for (const options of cases) {
      await expect(verify(createAccess(options))).resolves.toBe(false);
    }

    let calls = 0;
    await expect(verify(createAccess({
      assertGrantUnchanged: () => {
        calls += 1;
        if (calls === 2) throw new Error('grant changed');
      },
    }))).resolves.toBe(false);

    calls = 0;
    await expect(verify(createAccess({
      assertSourceUnchanged: () => {
        calls += 1;
        if (calls === 2) throw new Error('source changed');
      },
    }))).resolves.toBe(false);
  });
});
