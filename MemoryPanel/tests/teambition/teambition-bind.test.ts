import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import {
  API_PREFIX,
  DEFAULT_UPDATED,
  INSTANCE,
  ORG,
  PROJECT,
  TEAM,
  createTeambitionHarness,
  taskFixture,
  type HarnessUser,
  type TeambitionHarness,
  type TbTaskFixture,
} from './harness.js';
import { FileTeambitionBindingStore, teambitionTaskId } from '../../src/panel/teambition/binding-store.js';
import { statusForTeambitionCode } from '../../src/panel/teambition/contracts.js';

const harnesses: TeambitionHarness[] = [];
const TASK_ID = /^task-tb-[0-9a-f]{32}$/;
const SHARED = { content: 'Shared task title', note: 'Shared task body' };

function harness(sharedTasks: TbTaskFixture[] = []): TeambitionHarness {
  const created = createTeambitionHarness({ sharedTasks });
  harnesses.push(created);
  return created;
}

async function connected(sharedTasks: TbTaskFixture[] = []): Promise<TeambitionHarness> {
  const created = harness(sharedTasks);
  for (const user of ['a', 'b'] as HarnessUser[]) {
    const response = await created.callback(await created.start(user));
    expect(response.headers.get('location')).toBe('/#/?teambition=connected');
  }
  return created;
}

function selection(overrides: Record<string, string | undefined> = {}) {
  return {
    agent_id: 'agent-a',
    project_id: PROJECT,
    external_id: 'task-tb-a',
    updated: DEFAULT_UPDATED,
    ...overrides,
  };
}

function bindingFile(h: TeambitionHarness) {
  return JSON.parse(readFileSync(h.bindingPath, 'utf8')) as {
    version: number;
    bindings: Array<{
      taskId: string;
      links: Array<{ userId: string; agentId: string; tbUserId: string; updated: string; boundAt: string }>;
    }>;
  };
}

async function rawPost(h: TeambitionHarness, path: string, userKey: string, body: Record<string, unknown>) {
  const response = await h.app.request(`${API_PREFIX}/teambition/${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Tdai-Service-Id': INSTANCE,
      'X-Tdai-User-Key': userKey,
    },
    body: JSON.stringify(body),
  });
  return { response, body: await response.json() as { data?: Record<string, unknown>; code?: number; message?: string } };
}

afterEach(() => {
  for (const created of harnesses.splice(0)) created.dispose();
});

describe('Teambition bind and context', () => {
  it('maps one TB task to a stable team-level task_id, keeps content out of storage and team lists, and survives restart', async () => {
    const h = await connected();
    h.tasks.set('tb-a', [taskFixture({ id: 'task-tb-a', content: 'SECRET TITLE', note: 'SECRET BODY' })]);

    const bound = await h.post('bind', 'a', selection());
    expect(bound.response.status).toBe(200);
    expect(bound.body.data).toEqual({
      task_id: expect.stringMatching(TASK_ID),
      team_id: TEAM,
      title: 'SECRET TITLE',
      description: 'SECRET BODY',
      source_type: 'external',
      external: { provider: 'teambition', project_id: PROJECT, external_id: 'task-tb-a', updated: DEFAULT_UPDATED },
      agent_id: 'agent-a',
      bound_at: expect.any(String),
      remote_changed: false,
    });
    const taskId = bound.body.data!.task_id as string;

    const context = await h.post('context', 'a', { agent_id: 'agent-a', task_id: taskId });
    expect(context.response.status).toBe(200);
    expect(context.body.data).toMatchObject({ task_id: taskId, title: 'SECRET TITLE', description: 'SECRET BODY', remote_changed: false });

    const stored = readFileSync(h.bindingPath, 'utf8');
    expect(stored).toContain(taskId);
    expect(stored).toContain('"externalId": "task-tb-a"');
    expect(stored).not.toContain('SECRET TITLE');
    expect(stored).not.toContain('SECRET BODY');
    expect(readFileSync(h.grantPath, 'utf8')).not.toContain('SECRET');
    expect(Object.keys(bindingFile(h).bindings[0]!).sort()).toEqual([
      'createdAt', 'externalId', 'instanceId', 'links', 'organizationId', 'parentExternalId', 'projectId',
      'provider', 'taskId', 'teamId', 'updatedAt', 'version',
    ]);

    const teamList = await h.app.request(`${API_PREFIX}/task/list-with-agents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Tdai-Service-Id': INSTANCE, 'X-Tdai-User-Key': 'key-a' },
      body: JSON.stringify({ team_id: TEAM }),
    });
    const listed = (await teamList.json()).data as { items: unknown[] };
    expect(listed.items).toEqual([]);

    h.restart();
    const afterRestart = await h.post('context', 'a', { agent_id: 'agent-a', task_id: taskId });
    expect(afterRestart.response.status).toBe(200);
    expect(afterRestart.body.data).toMatchObject({ task_id: taskId, title: 'SECRET TITLE', remote_changed: false });

    const readsBefore = h.mcpCalls.length;
    h.tasks.set('tb-a', [taskFixture({ id: 'task-tb-a', content: 'CHANGED TITLE', note: 'CHANGED BODY', updated: '2026-12-18T00:00:00.000Z' })]);
    const changed = await h.post('context', 'a', { agent_id: 'agent-a', task_id: taskId });
    expect(changed.body.data).toMatchObject({
      title: 'CHANGED TITLE',
      description: 'CHANGED BODY',
      remote_changed: true,
      external: { updated: '2026-12-18T00:00:00.000Z' },
    });
    expect(h.mcpCalls.slice(readsBefore).some((call) => call.tool === 'teambition.task.query')).toBe(true);
    expect(readFileSync(h.bindingPath, 'utf8')).not.toContain('CHANGED');
  });

  it('reads the task back and rejects stale, missing, archived or out-of-scope targets without writing a mapping', async () => {
    const h = await connected();
    const stale = await h.post('bind', 'a', selection({ updated: '2020-01-01T00:00:00.000Z' }));
    expect(stale.response.status).toBe(409);
    expect(stale.body.message).toBe('TB_DETAIL_CHANGED');

    const missing = await h.post('bind', 'a', selection({ external_id: 'task-missing' }));
    expect(missing.response.status).toBe(404);
    expect(missing.body.message).toBe('TB_TASK_NOT_FOUND');

    h.tasks.set('tb-a', [taskFixture({ id: 'task-archived', isArchived: true })]);
    const archived = await h.post('bind', 'a', selection({ external_id: 'task-archived' }));
    expect(archived.response.status).toBe(409);
    expect(archived.body.message).toBe('TB_TASK_UNAVAILABLE');

    h.tasks.set('tb-a', [taskFixture({ id: 'task-tb-a' })]);
    h.projects.set(PROJECT, { name: 'Project A', isArchived: true, isSuspended: false });
    const archivedProject = await h.post('bind', 'a', selection());
    expect(archivedProject.response.status).toBe(409);
    expect(archivedProject.body.message).toBe('TB_PROJECT_UNAVAILABLE');
    h.projects.clear();

    const outOfScope = await h.post('bind', 'a', selection({ project_id: 'project-b' }));
    expect(outOfScope.response.status).toBe(403);
    expect(outOfScope.body.message).toBe('TB_PROJECT_NOT_AUTHORIZED');
    expect(existsSync(h.bindingPath)).toBe(false);

    // Two rows for one id from task.query must be refused, never resolved by order.
    h.tasks.set('tb-a', [taskFixture({ id: 'task-tb-a' }), taskFixture({ id: 'task-tb-a', content: 'Duplicate row' })]);
    const ambiguous = await h.post('bind', 'a', selection());
    expect(ambiguous.response.status).toBe(502);
    expect(ambiguous.body.message).toBe('TB_TASK_AMBIGUOUS');
    expect(existsSync(h.bindingPath)).toBe(false);
    h.tasks.set('tb-a', [taskFixture({ id: 'task-tb-a' })]);

    const invalid = await h.post('bind', 'a', selection({ updated: undefined }));
    expect(invalid.response.status).toBe(400);
    expect(invalid.body.message).toBe('MISSING_UPDATED');
  });

  it('requires an active Agent owned by the caller for bind and on every context call', async () => {
    const h = await connected();
    const foreignAgent = await h.post('bind', 'a', selection({ agent_id: 'agent-b' }));
    expect(foreignAgent.response.status).toBe(403);
    expect(foreignAgent.body.message).toBe('TB_AGENT_NOT_OWNED');

    const bound = await h.post('bind', 'a', selection());
    const taskId = bound.body.data!.task_id as string;
    const foreignContext = await h.post('context', 'a', { agent_id: 'agent-b', task_id: taskId });
    expect(foreignContext.body.message).toBe('TB_AGENT_NOT_BOUND');
    const otherUser = await h.post('context', 'b', { agent_id: 'agent-b', task_id: taskId });
    expect(otherUser.response.status).toBe(403);
    expect(otherUser.body.message).toBe('TB_AGENT_NOT_BOUND');
    expect(h.mcpCalls.filter((call) => call.token === 'access-b' && call.tool === 'teambition.task.query')).toHaveLength(0);

    h.agents.set('agent-a', { ...h.agents.get('agent-a')!, status: 'inactive' });
    const inactive = await h.post('context', 'a', { agent_id: 'agent-a', task_id: taskId });
    expect(inactive.body.message).toBe('TB_AGENT_NOT_OWNED');
    h.agents.set('agent-a', { ...h.agents.get('agent-a')!, status: 'active', owner_user_id: 'usr-b' });
    const transferred = await h.post('context', 'a', { agent_id: 'agent-a', task_id: taskId });
    expect(transferred.body.message).toBe('TB_AGENT_NOT_OWNED');
  });

  it('keeps two users isolated while both bind the same TB task to one team-level task_id', async () => {
    const h = await connected([taskFixture({ id: 'task-shared', ...SHARED })]);
    const a = await h.post('bind', 'a', selection({ external_id: 'task-shared' }));
    const taskId = a.body.data!.task_id as string;
    const callsAfterBind = h.mcpCalls.length;

    const bNotBound = await h.post('context', 'b', { agent_id: 'agent-b', task_id: taskId });
    expect(bNotBound.body.message).toBe('TB_AGENT_NOT_BOUND');
    expect(h.mcpCalls.slice(callsAfterBind).filter((call) => call.token === 'access-b')).toHaveLength(0);

    const b = await h.post('bind', 'b', selection({ external_id: 'task-shared', agent_id: 'agent-b' }));
    expect(b.response.status).toBe(200);
    expect(b.body.data!.task_id).toBe(taskId);
    expect((await h.post('context', 'b', { agent_id: 'agent-b', task_id: taskId })).response.status).toBe(200);

    const invisible = await h.post('bind', 'b', selection({ external_id: 'task-tb-a', agent_id: 'agent-b' }));
    expect(invisible.response.status).toBe(404);
    expect(invisible.body.message).toBe('TB_TASK_NOT_FOUND');
    expect(readFileSync(h.bindingPath, 'utf8')).not.toContain('task-tb-a');

    expect((await h.post('disconnect', 'a', {})).body.data).toMatchObject({ connected: false });
    const aContext = await h.post('context', 'a', { agent_id: 'agent-a', task_id: taskId });
    expect(aContext.response.status).toBe(403);
    expect(aContext.body.message).toBe('TB_NOT_CONNECTED');
    expect((await h.post('context', 'b', { agent_id: 'agent-b', task_id: taskId })).response.status).toBe(200);
    expect(bindingFile(h).bindings[0]!.links.map((link) => link.userId).sort()).toEqual(['usr-a', 'usr-b']);
  });

  it('keeps the remote_changed baseline on each user + Agent link instead of a shared record value', async () => {
    const h = await connected([taskFixture({ id: 'task-shared', ...SHARED, updated: 'U1' })]);
    const a = await h.post('bind', 'a', selection({ external_id: 'task-shared', updated: 'U1' }));
    const taskId = a.body.data!.task_id as string;
    expect(a.body.data!.remote_changed).toBe(false);

    for (const user of ['tb-a', 'tb-b']) {
      h.tasks.set(user, h.tasks.get(user)!.map((task) => task.id === 'task-shared' ? { ...task, updated: 'U2' } : task));
    }
    const b = await h.post('bind', 'b', selection({ external_id: 'task-shared', agent_id: 'agent-b', updated: 'U2' }));
    expect(b.body.data!.remote_changed).toBe(false);

    expect((await h.post('context', 'a', { agent_id: 'agent-a', task_id: taskId })).body.data!.remote_changed).toBe(true);
    expect((await h.post('context', 'b', { agent_id: 'agent-b', task_id: taskId })).body.data!.remote_changed).toBe(false);

    const rebound = await h.post('bind', 'a', selection({ external_id: 'task-shared', updated: 'U2' }));
    expect(rebound.body.data!.remote_changed).toBe(false);
    expect(rebound.body.data!.task_id).toBe(taskId);
    expect((await h.post('context', 'a', { agent_id: 'agent-a', task_id: taskId })).body.data!.remote_changed).toBe(false);
    expect((await h.post('context', 'b', { agent_id: 'agent-b', task_id: taskId })).body.data!.remote_changed).toBe(false);
    expect(bindingFile(h).bindings).toHaveLength(1);
    expect(bindingFile(h).bindings[0]!.links.map((link) => [link.userId, link.agentId, link.updated]).sort()).toEqual([
      ['usr-a', 'agent-a', 'U2'],
      ['usr-b', 'agent-b', 'U2'],
    ]);
  });

  it('does not let a different TB account authorized after a disconnect inherit the old link', async () => {
    const h = await connected();
    const bound = await h.post('bind', 'a', selection());
    const taskId = bound.body.data!.task_id as string;

    await h.post('disconnect', 'a', {});
    h.oauthAccount('a', 'tb-c');
    h.tasks.set('tb-c', [taskFixture({ id: 'task-tb-a', content: 'Visible to the other TB account' })]);
    await h.callback(await h.start('a'));
    expect((await h.post('status', 'a', {})).body.data).toEqual({ configured: true, connected: true });

    const readsBefore = h.mcpCalls.length;
    const inherited = await h.post('context', 'a', { agent_id: 'agent-a', task_id: taskId });
    expect(inherited.response.status).toBe(403);
    expect(inherited.body.message).toBe('TB_BINDING_IDENTITY_CHANGED');
    expect(h.mcpCalls.slice(readsBefore).filter((call) => call.tool === 'teambition.task.query')).toHaveLength(0);

    const rebound = await h.post('bind', 'a', selection());
    expect(rebound.response.status).toBe(200);
    expect(rebound.body.data!.task_id).toBe(taskId);
    expect(rebound.body.data!.title).toBe('Visible to the other TB account');
    expect((await h.post('context', 'a', { agent_id: 'agent-a', task_id: taskId })).response.status).toBe(200);
    expect(bindingFile(h).bindings[0]!.links).toHaveLength(1);
    expect(bindingFile(h).bindings[0]!.links[0]!.tbUserId).toBe('tb-c');
    expect((await h.post('status', 'b', {})).body.data).toEqual({ configured: true, connected: true });
  });

  it('is idempotent and race-free for repeated and concurrent binds', async () => {
    const h = await connected([taskFixture({ id: 'task-shared', ...SHARED })]);
    const attempts = await Promise.all([
      ...Array.from({ length: 5 }, () => h.post('bind', 'a', selection({ external_id: 'task-shared' }))),
      ...Array.from({ length: 5 }, (_, index) => h.post('bind', index % 2 ? 'b' : 'a', selection({ external_id: 'task-shared', agent_id: index % 2 ? 'agent-b' : 'agent-a' }))),
    ]);
    expect(attempts.every((attempt) => attempt.response.status === 200)).toBe(true);
    const ids = new Set(attempts.map((attempt) => attempt.body.data!.task_id));
    expect(ids.size).toBe(1);
    expect([...ids][0]).toMatch(TASK_ID);
    const stored = bindingFile(h);
    expect(stored.bindings).toHaveLength(1);
    expect(stored.bindings[0]!.links).toHaveLength(2);
  });

  it('isolates mappings by instance, team, organization, project and external id', async () => {
    const identity = { instanceId: INSTANCE, teamId: TEAM, organizationId: ORG, projectId: PROJECT, externalId: 'task-tb-a' };
    const base = teambitionTaskId(identity);
    expect(base).toMatch(TASK_ID);
    expect(teambitionTaskId({ ...identity })).toBe(base);
    for (const key of ['instanceId', 'teamId', 'organizationId', 'projectId', 'externalId'] as const) {
      expect(teambitionTaskId({ ...identity, [key]: `${identity[key]}-other` }), key).not.toBe(base);
    }

    const h = await connected();
    h.restart({ scopes: [
      { teamId: TEAM, organizationId: ORG, projectIds: [PROJECT, 'project-b'] },
      { teamId: 'team-b', organizationId: ORG, projectIds: [PROJECT] },
    ] });
    h.agents.set('agent-a2', { agent_id: 'agent-a2', team_id: 'team-b', owner_user_id: 'usr-a', status: 'active', name: 'Agent A2' });
    h.tasks.set('tb-a', [
      ...h.tasks.get('tb-a')!,
      taskFixture({ id: 'task-project-b', projectId: 'project-b', content: 'Task in another project' }),
    ]);
    // Grants are per team: the second team needs its own authorization.
    expect((await h.post('status', 'a', {})).body.data).toEqual({ configured: true, connected: true });
    await h.callback(await h.start('a', 'team-b'));

    const teamA = await h.post('bind', 'a', selection());
    const teamB = await rawPost(h, 'bind', 'key-a', {
      team_id: 'team-b', agent_id: 'agent-a2', project_id: PROJECT, external_id: 'task-tb-a', updated: DEFAULT_UPDATED,
    });
    const otherProject = await h.post('bind', 'a', selection({ project_id: 'project-b', external_id: 'task-project-b' }));
    expect(teamA.response.status).toBe(200);
    expect(teamB.response.status).toBe(200);
    expect(otherProject.response.status).toBe(200);
    const ids = [teamA.body.data!.task_id, teamB.body.data!.task_id, otherProject.body.data!.task_id];
    expect(new Set(ids).size).toBe(3);

    const crossTeam = await rawPost(h, 'context', 'key-a', {
      team_id: 'team-b', agent_id: 'agent-a2', task_id: ids[0],
    });
    expect(crossTeam.response.status).toBe(404);
    expect(crossTeam.body.message).toBe('TB_BINDING_NOT_FOUND');
    expect((await h.post('context', 'a', { agent_id: 'agent-a', task_id: ids[0] as string })).response.status).toBe(200);
    const stored = bindingFile(h).bindings;
    expect(stored).toHaveLength(3);
    expect(stored.find((item) => item.taskId === ids[0])!.links).toHaveLength(1);
    expect(stored.find((item) => item.taskId === ids[1])!.links[0]!.agentId).toBe('agent-a2');
  });

  it('refreshes expired grants when possible and rejects them otherwise for bind and context', async () => {
    const refreshable = harness();
    refreshable.setTokenLifetime(1, true);
    await refreshable.callback(await refreshable.start('a'));
    refreshable.advance(2_000);
    const refreshed = await refreshable.post('bind', 'a', selection());
    expect(refreshed.response.status).toBe(200);
    const taskId = refreshed.body.data!.task_id as string;
    expect(taskId).toMatch(TASK_ID);
    expect(refreshable.mcpCalls.some((call) => call.token.startsWith('refreshed-tb-a-') && call.tool === 'teambition.task.query')).toBe(true);
    expect((await refreshable.post('context', 'a', { agent_id: 'agent-a', task_id: taskId })).response.status).toBe(200);

    const expiring = harness();
    expiring.setTokenLifetime(1, false);
    await expiring.callback(await expiring.start('a'));
    expiring.advance(2_000);
    const rejected = await expiring.post('bind', 'a', selection());
    expect(rejected.response.status).toBe(403);
    expect(rejected.body.message).toBe('TB_NOT_CONNECTED');
    expect(existsSync(expiring.bindingPath)).toBe(false);
  });

  it('does not write a mapping when the grant is revoked during the bind read-back', async () => {
    const h = await connected();
    h.revokeBeforeTool.add('teambition.task.query');
    const revoked = await h.post('bind', 'a', selection());
    expect(revoked.response.status).toBe(403);
    expect(revoked.body.message).toBe('TB_AUTH_REJECTED');
    expect(existsSync(h.bindingPath)).toBe(false);
    expect((await h.post('status', 'a', {})).body.data).toEqual({ configured: true, connected: false });
    expect((await h.post('status', 'b', {})).body.data).toEqual({ configured: true, connected: true });
    const afterwards = await h.post('context', 'a', { agent_id: 'agent-a', task_id: `task-tb-${'0'.repeat(32)}` });
    expect(afterwards.response.status).toBe(404);
    expect(afterwards.body.message).toBe('TB_BINDING_NOT_FOUND');
  });

  it('refuses to persist when the caller disconnects or re-authorizes locally during the bind read-back', async () => {
    const h = await connected();
    h.beforeTool.set('teambition.task.query', async () => {
      h.advance(1_000);
      expect((await h.post('disconnect', 'a', {})).body.data).toMatchObject({ connected: false });
      h.oauthAccount('a', 'tb-c');
      h.tasks.set('tb-c', [taskFixture({ id: 'task-tb-a', content: 'Other account view' })]);
      await h.callback(await h.start('a'));
    });
    const changed = await h.post('bind', 'a', selection());
    expect(changed.response.status).toBe(409);
    expect(changed.body.message).toBe('TB_GRANT_CHANGED');
    expect(changed.body.data).toBeNull();
    expect(existsSync(h.bindingPath)).toBe(false);

    const inherited = await h.post('context', 'a', { agent_id: 'agent-a', task_id: `task-tb-${'0'.repeat(32)}` });
    expect(inherited.response.status).toBe(404);
    const explicit = await h.post('bind', 'a', selection());
    expect(explicit.response.status).toBe(200);
    expect(explicit.body.data!.title).toBe('Other account view');
  });

  it('refuses to persist when the caller only disconnects during the bind read-back', async () => {
    const h = await connected();
    h.beforeTool.set('teambition.task.query', async () => {
      await h.post('disconnect', 'a', {});
    });
    const disconnected = await h.post('bind', 'a', selection());
    expect(disconnected.response.status).toBe(403);
    expect(disconnected.body.message).toBe('TB_NOT_CONNECTED');
    expect(existsSync(h.bindingPath)).toBe(false);
  });

  it('does not return context content when the grant is replaced during the context read-back', async () => {
    const h = await connected();
    const taskId = (await h.post('bind', 'a', selection())).body.data!.task_id as string;
    h.beforeTool.set('teambition.task.query', async () => {
      h.advance(1_000);
      await h.post('disconnect', 'a', {});
      h.oauthAccount('a', 'tb-c');
      h.tasks.set('tb-c', [taskFixture({ id: 'task-tb-a', content: 'Other account view' })]);
      await h.callback(await h.start('a'));
    });
    const replaced = await h.post('context', 'a', { agent_id: 'agent-a', task_id: taskId });
    expect(replaced.response.status).toBe(409);
    expect(replaced.body.message).toBe('TB_GRANT_CHANGED');
    expect(replaced.body.data).toBeNull();
    const inherited = await h.post('context', 'a', { agent_id: 'agent-a', task_id: taskId });
    expect(inherited.body.message).toBe('TB_BINDING_IDENTITY_CHANGED');
  });

  it('denies context after remote revocation, membership loss or scope removal, and stays off when unconfigured', async () => {
    const h = await connected();
    const taskId = (await h.post('bind', 'a', selection())).body.data!.task_id as string;

    h.unauthorizedTokens.add('access-a');
    const revoked = await h.post('context', 'a', { agent_id: 'agent-a', task_id: taskId });
    expect(revoked.response.status).toBe(403);
    expect(revoked.body.message).toBe('TB_AUTH_REJECTED');
    expect((await h.post('status', 'a', {})).body.data).toEqual({ configured: true, connected: false });
    expect((await h.post('context', 'b', { agent_id: 'agent-b', task_id: taskId })).body.message).toBe('TB_AGENT_NOT_BOUND');
    h.unauthorizedTokens.clear();
    await h.callback(await h.start('a'));

    h.members.delete('usr-a');
    expect((await h.post('context', 'a', { agent_id: 'agent-a', task_id: taskId })).body.message).toBe('NOT_TEAM_MEMBER');
    expect((await h.post('bind', 'a', selection())).body.message).toBe('NOT_TEAM_MEMBER');
    h.members.add('usr-a');

    h.restart({ scopes: [{ teamId: TEAM, organizationId: ORG, projectIds: ['project-b'] }] });
    const deScoped = await h.post('context', 'a', { agent_id: 'agent-a', task_id: taskId });
    expect(deScoped.response.status).toBe(403);
    expect(deScoped.body.message).toBe('TB_PROJECT_NOT_AUTHORIZED');
    expect((await h.post('bind', 'a', selection())).body.message).toBe('TB_PROJECT_NOT_AUTHORIZED');

    const disabled = createTeambitionHarness({ enabled: false });
    harnesses.push(disabled);
    const off = await disabled.post('bind', 'a', selection());
    expect(off.response.status).toBe(503);
    expect(off.body.message).toBe('TB_NOT_CONFIGURED');
    expect((await disabled.post('context', 'a', { agent_id: 'agent-a', task_id: taskId })).response.status).toBe(503);
    expect(disabled.metaCalls).toHaveLength(0);
    expect(existsSync(disabled.bindingPath)).toBe(false);
  });

  it('maps Core conflict codes to actionable HTTP statuses', () => {
    expect(statusForTeambitionCode('tb_detail_changed')).toBe(409);
    expect(statusForTeambitionCode('tb_detail_mismatch')).toBe(409);
    expect(statusForTeambitionCode('tb_task_unavailable')).toBe(409);
    expect(statusForTeambitionCode('tb_project_unavailable')).toBe(409);
    expect(statusForTeambitionCode('tb_task_not_found')).toBe(404);
    expect(statusForTeambitionCode('tb_task_mismatch')).toBe(403);
    expect(statusForTeambitionCode('tb_upstream_error')).toBe(502);
    expect(statusForTeambitionCode('TB_BINDING_IDENTITY_CHANGED')).toBe(403);
  });

  it('fails closed on a corrupt or tampered mapping store, never evicts links, and validates before persisting', async () => {
    const h = harness();
    writeFileSync(h.bindingPath, '{not json');
    expect(() => h.restart()).toThrow(/invalid Teambition binding store/);

    const tampered = harness();
    writeFileSync(tampered.bindingPath, JSON.stringify({
      version: 1,
      bindings: [{
        version: 1, provider: 'teambition', taskId: `task-tb-${'0'.repeat(32)}`,
        instanceId: INSTANCE, teamId: TEAM, organizationId: ORG, projectId: PROJECT, externalId: 'task-1',
        links: [{ userId: 'usr-a', agentId: 'agent-a', tbUserId: 'tb-a', updated: DEFAULT_UPDATED, boundAt: DEFAULT_UPDATED }],
        createdAt: DEFAULT_UPDATED, updatedAt: DEFAULT_UPDATED,
      }],
    }));
    expect(() => tampered.restart()).toThrow(/invalid Teambition binding store/);

    const clean = harness();
    const store = new FileTeambitionBindingStore(clean.bindingPath);
    const identity = { instanceId: INSTANCE, teamId: TEAM, organizationId: ORG, projectId: PROJECT, externalId: 'task-1' };
    const first = await store.upsert({ ...identity, userId: 'usr-a', agentId: 'agent-a', tbUserId: 'tb-a', updated: 'U1', now: DEFAULT_UPDATED });
    const second = await store.upsert({ ...identity, userId: 'usr-a', agentId: 'agent-a', tbUserId: 'tb-a', updated: 'U2', now: '2026-12-18T00:00:00.000Z' });
    const third = await store.upsert({ ...identity, userId: 'usr-b', agentId: 'agent-b', tbUserId: 'tb-b', updated: 'U2', now: '2026-12-18T00:00:01.000Z' });
    expect(first.taskId).toBe(teambitionTaskId(identity));
    expect(second.links).toHaveLength(1);
    expect(second.links[0]).toMatchObject({ updated: 'U2', boundAt: '2026-12-18T00:00:00.000Z' });
    expect(third.links.map((link) => link.userId)).toEqual(['usr-a', 'usr-b']);

    // More than the former 1000-link cap: every link must survive the upsert and a reload.
    let latest = third;
    for (let index = 0; index < 1002; index += 1) {
      latest = await store.upsert({
        ...identity,
        userId: `usr-${index}`,
        agentId: `agent-${index}`,
        tbUserId: `tb-${index}`,
        updated: 'U2',
        now: '2026-12-19T00:00:00.000Z',
      });
    }
    expect(latest.links).toHaveLength(1004);
    expect(latest.links[0]).toMatchObject({ userId: 'usr-a', agentId: 'agent-a' });
    expect(new FileTeambitionBindingStore(clean.bindingPath).get(first.taskId)!.links).toHaveLength(1004);

    const before = readFileSync(clean.bindingPath, 'utf8');
    await expect(store.upsert({ ...identity, userId: 'usr-x', agentId: 'agent-x', tbUserId: 'tb-x', updated: 'has whitespace', now: DEFAULT_UPDATED })).rejects.toThrow();
    expect(readFileSync(clean.bindingPath, 'utf8')).toBe(before);
  });

  it('starts with damaged stores while disabled without touching them, and still fails closed once enabled', async () => {
    const disabled = createTeambitionHarness({ enabled: false });
    harnesses.push(disabled);
    writeFileSync(disabled.bindingPath, '{damaged mapping');
    writeFileSync(disabled.grantPath, '{damaged grant');

    expect(() => disabled.restart()).not.toThrow();
    expect((await disabled.post('status', 'a', {})).body.data).toEqual({ configured: false, connected: false });
    expect((await disabled.post('bind', 'a', selection())).response.status).toBe(503);
    expect((await disabled.post('context', 'a', { agent_id: 'agent-a', task_id: `task-tb-${'0'.repeat(32)}` })).response.status).toBe(503);
    expect(disabled.metaCalls).toHaveLength(0);
    expect(readFileSync(disabled.bindingPath, 'utf8')).toBe('{damaged mapping');
    expect(readFileSync(disabled.grantPath, 'utf8')).toBe('{damaged grant');

    expect(() => disabled.restart({ enabled: true })).toThrow(/invalid Teambition (grant|binding) store/);
    expect(readFileSync(disabled.bindingPath, 'utf8')).toBe('{damaged mapping');
    expect(readFileSync(disabled.grantPath, 'utf8')).toBe('{damaged grant');
    expect((await disabled.post('status', 'a', {})).body.data).toEqual({ configured: false, connected: false });
  });
});
