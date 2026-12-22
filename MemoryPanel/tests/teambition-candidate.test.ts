import { afterEach, describe, expect, it } from 'vitest';
import {
  ORG,
  PROJECT,
  SCOPES,
  createTeambitionHarness,
  type TeambitionHarness,
} from './teambition/harness.js';

const harnesses: TeambitionHarness[] = [];

function harness(options: Parameters<typeof createTeambitionHarness>[0] = {}) {
  const created = createTeambitionHarness(options);
  harnesses.push(created);
  return created;
}

afterEach(() => {
  for (const created of harnesses.splice(0)) created.dispose();
});

describe('Teambition candidate project verification', () => {
  it('exposes global OAuth without pretending that an unconfigured team is connected', async () => {
    const h = harness({ scopes: [] });

    const result = await h.post('admin/status', 'a', {});

    expect(result.response.status).toBe(200);
    expect(result.body.data).toEqual({
      configured: false,
      connected: false,
      oauth_available: true,
      can_manage: true,
      management_source: 'none',
      default_project_id: null,
      candidate: null,
    });
    expect((await h.post('status', 'a', {})).body.data).toEqual({
      configured: false,
      connected: false,
    });
    expect(h.metaCalls).toContainEqual(
      expect.objectContaining({ action: 'team/get', userKey: 'key-a' }),
    );
    expect(ORG).toBe('org-a');
  });

  it('starts candidate OAuth without a preset team and keeps candidate access out of task routes', async () => {
    const h = harness({ scopes: [], writeEnabled: true });

    const pending = await h.startCandidate(
      'a',
      `https://www.teambition.com/project/${PROJECT}`,
      { organizationId: ORG },
    );

    expect(pending.version).toBe(1);
    expect(pending.url.searchParams.get('scope')).toBe(SCOPES);
    expect(pending.url.searchParams.get('scope')).not.toContain('task:write');
    expect(pending.setCookie).toContain('HttpOnly');
    expect(pending.setCookie).toContain('SameSite=Lax');
    expect(h.tokenBodies).toHaveLength(0);

    const current = await h.post('admin/candidates/current', 'a', {});
    expect(current.response.status).toBe(200);
    expect(current.body.data).toMatchObject({
      candidate_id: pending.candidateId,
      version: 1,
      status: 'authorization_pending',
      project: null,
      requested_organization_id: ORG,
      failure: null,
    });

    const status = await h.post('admin/status', 'a', {});
    expect(status.body.data).toMatchObject({
      configured: false,
      oauth_available: true,
      can_manage: true,
      candidate: { candidate_id: pending.candidateId, status: 'authorization_pending' },
    });
    expect((await h.post('status', 'a', {})).body.data).toEqual({
      configured: false,
      connected: false,
    });
    expect((await h.post('tasks', 'a', { project_id: PROJECT })).body.message)
      .toBe('TB_NOT_CONFIGURED');
  });

  it('validates the real project after the candidate callback and keeps confirmation separate from activation', async () => {
    const h = harness({ scopes: [], writeEnabled: true });
    h.projects.set(PROJECT, {
      name: '业务设计工作台',
      isArchived: false,
      isSuspended: false,
    });
    const pending = await h.startCandidate('a', PROJECT, { organizationId: ORG });

    const callback = await h.callback(pending);

    expect(callback.headers.get('location')).toBe(
      `/#/?teambition=candidate&candidate_id=${pending.candidateId}&outcome=validated`,
    );
    expect(h.tokenBodies).toHaveLength(1);
    expect(h.mcpCalls.map((call) => call.tool)).toEqual(
      expect.arrayContaining(['teambition.user.me', 'teambition.project.query']),
    );
    expect(h.mcpCalls.some((call) => call.tool.includes('task.create'))).toBe(false);

    const current = await h.post('admin/candidates/current', 'a', {});
    expect(current.body.data).toMatchObject({
      candidate_id: pending.candidateId,
      version: 1,
      status: 'validated',
      project: {
        id: PROJECT,
        organization_id: ORG,
        name: '业务设计工作台',
        unique_id_prefix: 'P',
      },
      requested_organization_id: ORG,
      failure: null,
    });
    expect(current.body.data?.validated_at).toEqual(expect.any(String));
    expect((await h.post('status', 'a', {})).body.data).toEqual({
      configured: false,
      connected: false,
    });
    expect((await h.post('tasks', 'a', { project_id: PROJECT })).body.message)
      .toBe('TB_NOT_CONFIGURED');
    expect((await h.post('admin/status', 'a', {})).body.data).toMatchObject({
      configured: false,
      candidate: { candidate_id: pending.candidateId, status: 'validated' },
    });
  });
});
