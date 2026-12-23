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

  it('keeps deployment management and the default project visible for an integrated team', async () => {
    const h = harness({
      scopes: [{
        teamId: 'team-a',
        organizationId: ORG,
        projectIds: [PROJECT],
        defaultProjectId: PROJECT,
      }],
    });

    const result = await h.post('admin/status', 'a', {});

    expect(result.body.data).toEqual({
      configured: true,
      connected: false,
      oauth_available: true,
      can_manage: true,
      management_source: 'deployment',
      default_project_id: PROJECT,
      project_ids: [PROJECT],
      candidate: null,
    });
    expect((await h.post('status', 'a', {})).body.data).toEqual({
      configured: true,
      connected: false,
      default_project_id: PROJECT,
    });
  });

  it('lets an ordinary member read management status without exposing a candidate', async () => {
    const h = harness({ scopes: [] });
    const pending = await h.startCandidate('a', PROJECT, { organizationId: ORG });
    h.memberRoles.set('usr-b', 'member');

    const result = await h.post('admin/status', 'b', {});

    expect(result.response.status).toBe(200);
    expect(result.body.data).toMatchObject({
      configured: false,
      oauth_available: true,
      can_manage: false,
      candidate: null,
    });
    expect(JSON.stringify(result.body.data)).not.toContain(pending.candidateId);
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

  it('confirms and cancels only the current candidate version without changing the task source', async () => {
    const h = harness({ scopes: [] });
    const pending = await h.startCandidate('a', PROJECT, { organizationId: ORG });
    await h.callback(pending);

    const confirmed = await h.post('admin/candidates/confirm', 'a', {
      candidate_id: pending.candidateId,
      version: pending.version,
    });
    expect(confirmed.response.status).toBe(200);
    expect(confirmed.body.data).toMatchObject({
      candidate_id: pending.candidateId,
      version: 1,
      status: 'confirmed',
      project: { id: PROJECT, organization_id: ORG },
    });
    expect((await h.post('status', 'a', {})).body.data).toEqual({
      configured: false,
      connected: false,
    });
    expect((await h.post('tasks', 'a', { project_id: PROJECT })).body.message)
      .toBe('TB_NOT_CONFIGURED');

    const cancelled = await h.post('admin/candidates/cancel', 'a', {
      candidate_id: pending.candidateId,
      version: pending.version,
    });
    expect(cancelled.response.status).toBe(200);
    expect(cancelled.body.data).toMatchObject({
      candidate_id: pending.candidateId,
      status: 'cancelled',
      project: null,
    });
    expect((await h.post('admin/candidates/current', 'a', {})).body.data)
      .toMatchObject({ candidate_id: pending.candidateId, status: 'cancelled' });
    expect((await h.post('status', 'a', {})).body.data).toEqual({
      configured: false,
      connected: false,
    });
  });

  it('rejects an old callback and old submission after the candidate is replaced', async () => {
    const h = harness({ scopes: [] });
    const first = await h.startCandidate('a', PROJECT, { organizationId: ORG });
    const second = await h.startCandidate('a', 'project-b', { organizationId: ORG });
    expect(second.version).toBe(2);

    const oldCallback = await h.callback(first);
    expect(oldCallback.headers.get('location')).toBe(
      '/#/?teambition=candidate&outcome=rejected&reason=authorization_changed',
    );
    expect(h.tokenBodies).toHaveLength(0);

    const oldConfirm = await h.post('admin/candidates/confirm', 'a', {
      candidate_id: first.candidateId,
      version: first.version,
    });
    expect(oldConfirm.response.status).toBe(404);
    expect(oldConfirm.body.message).toBe('TB_CANDIDATE_NOT_FOUND');

    const current = await h.callback(second);
    expect(current.headers.get('location')).toBe(
      `/#/?teambition=candidate&candidate_id=${second.candidateId}&outcome=validated`,
    );
    const confirmed = await h.post('admin/candidates/confirm', 'a', {
      candidate_id: second.candidateId,
      version: second.version,
    });
    expect(confirmed.body.data).toMatchObject({
      candidate_id: second.candidateId,
      version: 2,
      status: 'confirmed',
      project: { id: 'project-b' },
    });
  });

  it('limits candidate reads and changes to the initiating manager', async () => {
    const h = harness({ scopes: [] });
    const pending = await h.startCandidate('a', PROJECT, { organizationId: ORG });
    await h.callback(pending);
    h.memberRoles.set('usr-b', 'member');

    const start = await h.post('admin/candidates', 'b', { project: PROJECT });
    expect(start.response.status).toBe(403);
    expect(start.body.message).toBe('TB_MANAGEMENT_FORBIDDEN');
    const current = await h.post('admin/candidates/current', 'b', {});
    expect(current.response.status).toBe(403);
    expect(current.body.message).toBe('TB_MANAGEMENT_FORBIDDEN');
    const confirm = await h.post('admin/candidates/confirm', 'b', {
      candidate_id: pending.candidateId,
      version: pending.version,
    });
    expect(confirm.response.status).toBe(403);
    expect(confirm.body.message).toBe('TB_MANAGEMENT_FORBIDDEN');
    const cancel = await h.post('admin/candidates/cancel', 'b', {
      candidate_id: pending.candidateId,
      version: pending.version,
    });
    expect(cancel.response.status).toBe(403);
    expect(cancel.body.message).toBe('TB_MANAGEMENT_FORBIDDEN');

    h.members.delete('usr-b');
    const nonMember = await h.post('admin/candidates/current', 'b', {});
    expect(nonMember.response.status).toBe(403);
    expect(nonMember.body.message).toBe('NOT_TEAM_MEMBER');

    h.members.add('usr-b');
    h.memberRoles.set('usr-b', 'admin');
    expect((await h.post('admin/candidates/current', 'b', {})).body.data).toBeNull();
    const otherAdminConfirm = await h.post('admin/candidates/confirm', 'b', {
      candidate_id: pending.candidateId,
      version: pending.version,
    });
    expect(otherAdminConfirm.response.status).toBe(403);
    expect(otherAdminConfirm.body.message).toBe('TB_CANDIDATE_FORBIDDEN');
    const otherAdminCancel = await h.post('admin/candidates/cancel', 'b', {
      candidate_id: pending.candidateId,
      version: pending.version,
    });
    expect(otherAdminCancel.body.message).toBe('TB_CANDIDATE_FORBIDDEN');
    expect((await h.post('admin/candidates/current', 'a', {})).body.data)
      .toMatchObject({ candidate_id: pending.candidateId, status: 'validated' });
  });

  it('rechecks management during callback and confirmation', async () => {
    const h = harness({ scopes: [] });
    const first = await h.startCandidate('a', PROJECT, { organizationId: ORG });
    h.teamOwnerUserId = 'usr-b';
    h.memberRoles.set('usr-a', 'member');

    const callback = await h.callback(first);
    expect(callback.headers.get('location')).toContain('outcome=failed&reason=ACCOUNT_INVALID');
    expect(h.tokenBodies).toHaveLength(0);
    h.teamOwnerUserId = 'usr-a';
    h.memberRoles.set('usr-a', 'admin');
    expect((await h.post('admin/candidates/current', 'a', {})).body.data)
      .toMatchObject({ candidate_id: first.candidateId, status: 'failed' });

    const second = await h.startCandidate('a', PROJECT, { organizationId: ORG });
    await h.callback(second);
    h.teamOwnerUserId = 'usr-b';
    h.memberRoles.set('usr-a', 'member');
    const confirm = await h.post('admin/candidates/confirm', 'a', {
      candidate_id: second.candidateId,
      version: second.version,
    });
    expect(confirm.response.status).toBe(403);
    expect(confirm.body.message).toBe('TB_MANAGEMENT_FORBIDDEN');
  });

  it('binds candidate reads and submissions to the originating instance and an active team', async () => {
    const h = harness({ scopes: [] });
    const pending = await h.startCandidate('a', PROJECT, { organizationId: ORG });
    await h.callback(pending);

    expect((await h.post('admin/candidates/current', 'a', {}, 'instance-b')).body.data).toBeNull();
    const otherInstance = await h.post('admin/candidates/confirm', 'a', {
      candidate_id: pending.candidateId,
      version: pending.version,
    }, 'instance-b');
    expect(otherInstance.response.status).toBe(404);
    expect(otherInstance.body.message).toBe('TB_CANDIDATE_NOT_FOUND');

    h.teamStatus = 'inactive';
    const inactive = await h.post('admin/candidates/current', 'a', {});
    expect(inactive.response.status).toBe(403);
    expect(inactive.body.message).toBe('TB_MANAGEMENT_FORBIDDEN');
  });

  it('rejects confirm and cancel that do not match the current candidate version', async () => {
    const h = harness({ scopes: [] });
    const pending = await h.startCandidate('a', PROJECT, { organizationId: ORG });
    await h.callback(pending);

    const confirm = await h.post('admin/candidates/confirm', 'a', {
      candidate_id: pending.candidateId,
      version: pending.version + 1,
    });
    expect(confirm.response.status).toBe(409);
    expect(confirm.body.message).toBe('TB_CANDIDATE_CHANGED');
    const cancel = await h.post('admin/candidates/cancel', 'a', {
      candidate_id: pending.candidateId,
      version: pending.version + 1,
    });
    expect(cancel.response.status).toBe(409);
    expect(cancel.body.message).toBe('TB_CANDIDATE_CHANGED');
    expect((await h.post('admin/candidates/current', 'a', {})).body.data)
      .toMatchObject({ candidate_id: pending.candidateId, status: 'validated' });
  });

  it.each([
    ['empty result', 'empty', undefined, undefined, 'PROJECT_NOT_FOUND'],
    ['multiple results', 'multiple', undefined, undefined, 'PROJECT_AMBIGUOUS'],
    ['wrong organization', 'wrong-organization', undefined, undefined, 'PROJECT_MISMATCH'],
    ['wrong project id', 'wrong-id', undefined, undefined, 'PROJECT_MISMATCH'],
    ['archived project', 'normal', { isArchived: true, isSuspended: false }, undefined, 'PROJECT_UNAVAILABLE'],
    ['suspended project', 'normal', { isArchived: false, isSuspended: true }, undefined, 'PROJECT_UNAVAILABLE'],
    ['inaccessible project', 'normal', { isArchived: false, isSuspended: false, accessibleTo: ['tb-b'] }, undefined, 'PROJECT_NOT_FOUND'],
    ['wrong requested organization', 'normal', undefined, 'org-other', 'ORGANIZATION_MISMATCH'],
  ] as const)('rejects a candidate with %s', async (_label, mode, project, organizationId, reason) => {
    const h = harness({ scopes: [] });
    h.projectQueryMode = mode;
    h.projects.set(PROJECT, {
      name: '候选项目',
      isArchived: false,
      isSuspended: false,
      ...project,
    });
    const pending = await h.startCandidate(
      'a',
      PROJECT,
      organizationId === undefined ? { organizationId: ORG } : { organizationId },
    );

    const callback = await h.callback(pending);

    expect(callback.headers.get('location')).toContain(`outcome=failed&reason=${reason}`);
    expect((await h.post('admin/candidates/current', 'a', {})).body.data)
      .toMatchObject({ candidate_id: pending.candidateId, status: 'failed' });
    expect((await h.post('status', 'a', {})).body.data).toEqual({
      configured: false,
      connected: false,
    });
    expect((await h.post('tasks', 'a', { project_id: PROJECT })).body.message)
      .toBe('TB_NOT_CONFIGURED');
  });

  it('rejects a disabled Teambition account before project lookup', async () => {
    const h = harness({ scopes: [] });
    h.disabledTbUsers.add('tb-a');
    const pending = await h.startCandidate('a', PROJECT, { organizationId: ORG });

    const callback = await h.callback(pending);

    expect(callback.headers.get('location')).toContain('outcome=failed&reason=ACCOUNT_INVALID');
    expect(h.mcpCalls.some((call) => call.tool === 'teambition.project.query')).toBe(false);
    expect((await h.post('admin/candidates/current', 'a', {})).body.data)
      .toMatchObject({ candidate_id: pending.candidateId, status: 'failed' });
  });

  it('rejects an expired candidate callback without exchanging a code', async () => {
    const h = harness({ scopes: [] });
    const pending = await h.startCandidate('a', PROJECT, { organizationId: ORG });
    h.advance(301_000);

    const callback = await h.callback(pending);

    expect(callback.headers.get('location')).toContain('outcome=rejected&reason=authorization_changed');
    expect(h.tokenBodies).toHaveLength(0);
    expect((await h.post('admin/candidates/current', 'a', {})).body.data).toBeNull();
  });

  it('rejects a candidate that expires while project verification is in flight', async () => {
    const h = harness({ scopes: [] });
    const pending = await h.startCandidate('a', PROJECT, { organizationId: ORG });
    h.beforeTool.set('teambition.project.query', () => h.advance(301_000));

    const callback = await h.callback(pending);

    expect(callback.headers.get('location')).toContain('outcome=rejected&reason=authorization_changed');
    expect(h.tokenBodies).toHaveLength(1);
    expect((await h.post('admin/candidates/current', 'a', {})).body.data).toBeNull();
  });

  it('records an OAuth denial for a candidate callback that has no authorization code', async () => {
    const h = harness({ scopes: [] });
    const pending = await h.startCandidate('a', PROJECT, { organizationId: ORG });

    const callback = await h.callback(pending, { error: 'access_denied' });

    expect(callback.headers.get('location')).toContain('outcome=failed&reason=AUTHORIZATION_DENIED');
    expect(h.tokenBodies).toHaveLength(0);
    expect((await h.post('admin/candidates/current', 'a', {})).body.data)
      .toMatchObject({ candidate_id: pending.candidateId, status: 'failed' });
  });

  it('uses the exact project id when two projects have the same name', async () => {
    const h = harness({ scopes: [] });
    h.projects.set(PROJECT, { name: '同名项目', isArchived: false, isSuspended: false });
    h.projects.set('project-b', { name: '同名项目', isArchived: false, isSuspended: false });
    const pending = await h.startCandidate('a', 'project-b', { organizationId: ORG });
    await h.callback(pending);

    expect((await h.post('admin/candidates/current', 'a', {})).body.data).toMatchObject({
      status: 'validated',
      project: { id: 'project-b', name: '同名项目' },
    });
  });

  it('rejects project names and links without a project id', async () => {
    const h = harness({ scopes: [] });
    const byName = await h.post('admin/candidates', 'a', { project: '业务设计工作台' });
    expect(byName.response.status).toBe(400);
    expect(byName.body.message).toBe('INVALID_PROJECT');
    const taskLink = await h.post('admin/candidates', 'a', {
      project: `https://www.teambition.com/project/${PROJECT}/task/1`,
    });
    expect(taskLink.response.status).toBe(400);
    expect(taskLink.body.message).toBe('INVALID_PROJECT');
  });
});
