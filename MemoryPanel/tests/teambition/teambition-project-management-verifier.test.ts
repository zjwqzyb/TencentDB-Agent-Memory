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

interface AccessOptions {
  result?: unknown;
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
    callReadTool: options.callReadTool ?? vi.fn(async () => options.result ?? projectResult()),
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

function projectResult(overrides: Record<string, unknown> = {}) {
  return {
    structuredContent: {
      result: [{
        id: PROJECT,
        organizationId: ORGANIZATION,
        creatorId: 'tb-creator',
        ownerIds: [TB_USER],
        name: 'Project A',
        uniqueIdPrefix: 'PA',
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
    const callReadTool = vi.fn(async () => projectResult());
    const access = createAccess({ callReadTool });

    await expect(verify(access)).resolves.toBe(true);
    expect(callReadTool).toHaveBeenCalledTimes(1);
    expect(callReadTool).toHaveBeenCalledWith('teambition.project.query', {
      projectId: PROJECT,
    });
  });

  it('never treats the project creator as project management evidence', async () => {
    const access = createAccess({
      result: projectResult({ creatorId: TB_USER, ownerIds: ['tb-other'] }),
    });

    await expect(verify(access)).resolves.toBe(false);
  });

  it.each([
    ['empty', { result: { structuredContent: { result: [] } } }],
    ['ambiguous', { result: projectResult(), duplicateProject: true }],
    ['wrong project', { result: projectResult({ id: 'project-other' }) }],
    ['wrong organization', { result: projectResult({ organizationId: 'org-other' }) }],
    ['archived', { result: projectResult({ isArchived: true }) }],
    ['suspended', { result: projectResult({ isSuspended: true }) }],
    ['missing owners', { result: projectResult({ ownerIds: undefined }) }],
    ['malformed owners', { result: projectResult({ ownerIds: [TB_USER, ''] }) }],
  ])('rejects a %s project response', async (_name, options) => {
    const result = options.result as unknown;
    const duplicate = 'duplicateProject' in options;
    const access = createAccess({
      result: duplicate
        ? {
          structuredContent: {
            result: [
              projectResult().structuredContent.result[0],
              projectResult().structuredContent.result[0],
            ],
          },
        }
        : result,
    });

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
      const callReadTool = vi.fn(async () => projectResult());
      const access = createAccess({ ...options, callReadTool });
      await expect(verify(access)).resolves.toBe(false);
      expect(callReadTool).not.toHaveBeenCalled();
      expect(name).toBeTruthy();
    }
  });

  it('rejects whitespace-only IDs in the request or owner list', async () => {
    const access = createAccess({ result: projectResult({ ownerIds: [' '] }) });
    await expect(verify(access)).resolves.toBe(false);

    const validAccess = createAccess();
    await expect(verify(validAccess, { tbUserId: ' ' })).resolves.toBe(false);
    await expect(verify(validAccess, { organizationId: ' ' })).resolves.toBe(false);
    await expect(verify(validAccess, { projectId: ' ' })).resolves.toBe(false);
  });

  it('rejects non-200 and error project query payloads', async () => {
    const row = projectResult().structuredContent.result[0];
    const non200 = createAccess({
      result: { structuredContent: { code: 500, result: [row] } },
    });
    await expect(verify(non200)).resolves.toBe(false);

    const error = createAccess({
      result: { structuredContent: { error: 'not_found' } },
    });
    await expect(verify(error)).resolves.toBe(false);

    const explicitSuccess = createAccess({
      result: { structuredContent: { code: 200, result: [row] } },
    });
    await expect(verify(explicitSuccess)).resolves.toBe(true);
  });

  it('rejects upstream errors, invalid envelopes, and changes after the read', async () => {
    const cases: AccessOptions[] = [
      { callReadTool: async () => { throw new Error('upstream failure'); } },
      { result: { structuredContent: { isError: true } } },
      { result: { structuredContent: { result: 'not-an-array' } } },
      { result: { structuredContent: {} } },
    ];

    for (const options of cases) {
      await expect(verify(createAccess(options))).resolves.toBe(false);
    }

    let calls = 0;
    await expect(verify(createAccess({
      result: projectResult(),
      assertGrantUnchanged: () => {
        calls += 1;
        if (calls === 2) throw new Error('grant changed');
      },
    }))).resolves.toBe(false);

    calls = 0;
    await expect(verify(createAccess({
      result: projectResult(),
      assertSourceUnchanged: () => {
        calls += 1;
        if (calls === 2) throw new Error('source changed');
      },
    }))).resolves.toBe(false);
  });
});
