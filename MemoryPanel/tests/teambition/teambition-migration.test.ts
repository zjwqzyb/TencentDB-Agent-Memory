import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { PanelTeambitionTeamScope } from '../../src/panel/config/panel-config.js';
import { FileTeambitionBindingStore, teambitionTaskId } from '../../src/panel/teambition/binding-store.js';
import {
  loadTeambitionMigrationStore,
  TeambitionMigrationError,
  type TeambitionMigrationLink,
} from '../../src/panel/teambition/migration-store.js';
import {
  DEFAULT_UPDATED,
  INSTANCE,
  ORG,
  PROJECT,
  TEAM,
  createTeambitionHarness,
  taskFixture,
  type HarnessUser,
  type TeambitionHarness,
} from './harness.js';

const TASK_ID = /^task-tb-[0-9a-f]{32}$/;
const OTHER_PROJECT = 'project-b';
const scopes: PanelTeambitionTeamScope[] = [{
  teamId: TEAM,
  organizationId: ORG,
  projectIds: [PROJECT, OTHER_PROJECT],
  defaultProjectId: PROJECT,
}];

const directories: string[] = [];
const harnesses: TeambitionHarness[] = [];

function migrationFile(links: TeambitionMigrationLink[]): string {
  const directory = mkdtempSync(join(tmpdir(), 'panel-teambition-migration-'));
  directories.push(directory);
  const path = join(directory, 'migration-links.json');
  writeFileSync(path, JSON.stringify(links), 'utf8');
  return path;
}

function link(overrides: Partial<TeambitionMigrationLink> = {}): TeambitionMigrationLink {
  return {
    teamId: TEAM,
    organizationId: ORG,
    projectId: PROJECT,
    memhubTaskId: 'task-legacy0001',
    tbTaskId: 'task-shared',
    ...overrides,
  };
}

async function connected(
  links: TeambitionMigrationLink[],
  options: { migration?: boolean; scopes?: PanelTeambitionTeamScope[]; taskProjectId?: string } = {},
): Promise<TeambitionHarness> {
  const created = createTeambitionHarness({
    scopes: options.scopes ?? scopes,
    sharedTasks: [taskFixture({
      id: 'task-shared',
      projectId: options.taskProjectId ?? PROJECT,
      content: 'Migrated task title',
      note: 'Migrated task body',
    })],
    ...(options.migration === false ? {} : { migrationPath: migrationFile(links) }),
  });
  harnesses.push(created);
  for (const user of ['a', 'b'] as HarnessUser[]) {
    const response = await created.callback(await created.start(user));
    expect(response.headers.get('location')).toBe('/#/?teambition=connected');
  }
  return created;
}

function bindings(h: TeambitionHarness) {
  return JSON.parse(readFileSync(h.bindingPath, 'utf8')) as {
    bindings: Array<{ taskId: string; externalId: string; legacyTaskIds?: string[]; links: Array<{ userId: string; agentId: string }> }>;
  };
}

afterEach(() => {
  for (const created of harnesses.splice(0)) created.dispose();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe('Teambition migration mapping import', () => {
 const scopeMap = () => new Map(scopes.map((scope) => [scope.teamId, scope]));

  it('indexes unique rows, drops exact duplicates and rejects contradictory mappings', () => {
    const store = loadTeambitionMigrationStore(migrationFile([
      link(),
      link(),
      link({ memhubTaskId: 'task-legacy0002', tbTaskId: 'task-other' }),
    ]), scopeMap());
    expect(store.size).toBe(2);
    expect(store.get(TEAM, 'task-legacy0001')).toEqual(link());
    expect(store.get(TEAM, 'task-legacy9999')).toBeNull();
    expect(store.get('team-other', 'task-legacy0001')).toBeNull();

    const rejected = (rows: TeambitionMigrationLink[], reason: string) => {
      expect(() => loadTeambitionMigrationStore(migrationFile(rows), scopeMap()))
        .toThrow(TeambitionMigrationError);
      try {
        loadTeambitionMigrationStore(migrationFile(rows), scopeMap());
      } catch (err) {
        expect((err as Error).message).toContain(reason);
        return;
      }
      throw new Error('expected the mapping to be rejected');
    };
    rejected([link(), link({ tbTaskId: 'task-second' })], 'conflicts with an earlier mapping for the same historical task_id');
    rejected([link(), link({ memhubTaskId: 'task-legacy0002' })], 'maps a Teambition task that an earlier entry maps to another historical task_id');
    rejected([link({ teamId: 'team-unknown' })], 'names a team that is not configured for Teambition');
    rejected([link({ organizationId: 'org-other' })], 'does not match the organization configured for its team');
    rejected([link({ projectId: 'project-outside' })], 'names a project outside the scope configured for its team');
    rejected([link({ projectId: OTHER_PROJECT })], 'names a project other than the default project configured for its team');
    rejected([link({ memhubTaskId: teambitionTaskId({ instanceId: INSTANCE, teamId: TEAM, organizationId: ORG, projectId: PROJECT, externalId: 'x' }) })], 'does not name a historical task-* identity');
    rejected([link({ tbTaskId: '' })], 'is missing a non-empty identifier');
  });

  it('rejects an unreadable or non-array file without exposing its content', () => {
    const directory = mkdtempSync(join(tmpdir(), 'panel-teambition-migration-'));
    directories.push(directory);
    expect(() => loadTeambitionMigrationStore(join(directory, 'missing.json'), scopeMap()))
      .toThrow('unreadable');
    const path = join(directory, 'links.json');
    writeFileSync(path, '{"links":[]}', 'utf8');
    expect(() => loadTeambitionMigrationStore(path, scopeMap())).toThrow('must be a JSON array');
    writeFileSync(path, 'not json TENANT-SECRET', 'utf8');
    expect(() => loadTeambitionMigrationStore(path, scopeMap())).toThrow('unreadable');
    try {
      loadTeambitionMigrationStore(path, scopeMap());
    } catch (err) {
      expect((err as Error).message).not.toContain('TENANT-SECRET');
    }
  });

  it('loads the real migration export when its path is provided (66 rows, nothing copied into the repo)', (ctx) => {
    const file = process.env.TEAMBITION_MIGRATION_REAL_FILE;
    const scopeFile = process.env.TEAMBITION_MIGRATION_REAL_SCOPES;
    if (!file || !scopeFile) ctx.skip();
    const realScopes = JSON.parse(readFileSync(scopeFile, 'utf8')) as PanelTeambitionTeamScope[];
    const store = loadTeambitionMigrationStore(file, new Map(realScopes.map((scope) => [scope.teamId, scope])));
    expect(store.size).toBe(66);
    for (const row of store.list()) {
      expect(store.get(row.teamId, row.memhubTaskId)).toEqual(row);
    }
  });
});

describe('Teambition default project and historical resolve', () => {
  it('reports the default project, lists only it, and rejects other projects for the integrated team', async () => {
    const h = await connected([link()]);
    expect((await h.post('status', 'a', {})).body.data).toEqual({
      configured: true,
      connected: true,
      default_project_id: PROJECT,
    });
    h.projects.set(PROJECT, { name: 'Default', isArchived: false, isSuspended: false });
    h.projects.set(OTHER_PROJECT, { name: 'Other', isArchived: false, isSuspended: false });
    const projects = await h.post('projects', 'a', {});
    expect((projects.body.data!.items as Array<{ id?: string }>).map((item) => item.id)).toEqual([PROJECT]);
    const otherTasks = await h.post('tasks', 'a', { project_id: OTHER_PROJECT });
    expect(otherTasks.response.status).toBe(403);
    expect(otherTasks.body.message).toBe('TB_CROSS_PROJECT');
    const otherBind = await h.post('bind', 'a', {
      agent_id: 'agent-a', project_id: OTHER_PROJECT, external_id: 'task-shared', updated: DEFAULT_UPDATED,
    });
    expect(otherBind.response.status).toBe(403);
    expect(otherBind.body.message).toBe('TB_CROSS_PROJECT');
    expect(existsSync(h.bindingPath)).toBe(false);
  });

  it('resolves a historical ID after personal authorization, links the caller Agent so context works, and keeps the legacy ID for traceability', async () => {
    const h = await connected([link()]);
    const resolved = await h.post('resolve', 'a', { agent_id: 'agent-a', task_id: 'task-legacy0001', session_id: 'session-a' });
    expect(resolved.response.status).toBe(200);
    expect(resolved.body.data).toEqual({
      task_id: expect.stringMatching(TASK_ID),
      project_id: PROJECT,
      external_id: 'task-shared',
      legacy_task_id: 'task-legacy0001',
    });
    const taskId = resolved.body.data!.task_id as string;

    const context = await h.post('context', 'a', { agent_id: 'agent-a', task_id: taskId });
    expect(context.response.status).toBe(200);
    expect(context.body.data).toMatchObject({
      task_id: taskId,
      title: 'Migrated task title',
      description: 'Migrated task body',
      remote_changed: false,
      external: { project_id: PROJECT, external_id: 'task-shared' },
    });

    const stored = bindings(h).bindings;
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ taskId, externalId: 'task-shared', legacyTaskIds: ['task-legacy0001'] });
    expect(readFileSync(h.bindingPath, 'utf8')).not.toContain('Migrated task');

    // Another member resolves the same history with their own Agent and TB account: same task, own link.
    const theirs = await h.post('resolve', 'b', { agent_id: 'agent-b', task_id: 'task-legacy0001' });
    expect(theirs.body.data).toMatchObject({ task_id: taskId, legacy_task_id: 'task-legacy0001' });
    expect((await h.post('context', 'b', { agent_id: 'agent-b', task_id: taskId })).response.status).toBe(200);
    const foreignLink = await h.post('context', 'b', { agent_id: 'agent-a', task_id: taskId });
    expect(foreignLink.response.status).toBe(403);
    expect(foreignLink.body.message).toBe('TB_AGENT_NOT_BOUND');
    expect(bindings(h).bindings[0]!.links.map((item) => `${item.userId}:${item.agentId}`).sort())
      .toEqual(['usr-a:agent-a', 'usr-b:agent-b']);
    expect(bindings(h).bindings[0]!.legacyTaskIds).toEqual(['task-legacy0001']);

    h.restart();
    expect((await h.post('context', 'a', { agent_id: 'agent-a', task_id: taskId })).response.status).toBe(200);
    expect(bindings(h).bindings[0]!.legacyTaskIds).toEqual(['task-legacy0001']);
  });

  it('authorizes before consulting the mapping: no grant, foreign Agent and non-legacy IDs never reach the mapping', async () => {
    const h = await connected([link()]);
    await h.post('disconnect', 'a', {});
    const disconnected = await h.post('resolve', 'a', { agent_id: 'agent-a', task_id: 'task-legacy0001' });
    expect(disconnected.response.status).toBe(403);
    expect(disconnected.body.message).toBe('TB_NOT_CONNECTED');

    const foreignAgent = await h.post('resolve', 'b', { agent_id: 'agent-a', task_id: 'task-legacy0001' });
    expect(foreignAgent.response.status).toBe(403);
    expect(foreignAgent.body.message).toBe('TB_AGENT_NOT_OWNED');

    const internal = await h.post('resolve', 'b', { agent_id: 'agent-b', task_id: 'task-tb-0123456789abcdef0123456789abcdef' });
    expect(internal.response.status).toBe(400);
    expect(internal.body.message).toBe('TB_LEGACY_TASK_ID_INVALID');
    expect(existsSync(h.bindingPath)).toBe(false);
  });

  it('distinguishes an unmapped history from a stale mapping target and writes nothing in either case', async () => {
    const h = await connected([link(), link({ memhubTaskId: 'task-legacy0002', tbTaskId: 'task-gone' })]);
    const unmapped = await h.post('resolve', 'a', { agent_id: 'agent-a', task_id: 'task-legacy9999' });
    expect(unmapped.response.status).toBe(404);
    expect(unmapped.body.message).toBe('TB_LEGACY_TASK_NOT_MAPPED');

    const stale = await h.post('resolve', 'a', { agent_id: 'agent-a', task_id: 'task-legacy0002' });
    expect(stale.response.status).toBe(409);
    expect(stale.body.message).toBe('TB_MIGRATION_TARGET_UNAVAILABLE');
    expect(existsSync(h.bindingPath)).toBe(false);

    h.upsertTask(taskFixture({ id: 'task-gone', projectId: OTHER_PROJECT, content: 'Moved', note: null }));
    const moved = await h.post('resolve', 'a', { agent_id: 'agent-a', task_id: 'task-legacy0002' });
    expect(moved.response.status).toBe(409);
    expect(moved.body.message).toBe('TB_MIGRATION_TARGET_UNAVAILABLE');
    expect(existsSync(h.bindingPath)).toBe(false);
  });

  it('closes historical resolution with a sanitized reason when the configured mapping contradicts the team scopes', async () => {
    const h = await connected([link(), link({ memhubTaskId: 'task-legacy0002', projectId: OTHER_PROJECT })]);
    const rejected = await h.post('resolve', 'a', { agent_id: 'agent-a', task_id: 'task-legacy0001' });
    expect(rejected.response.status).toBe(503);
    expect(rejected.body.message).toBe('TB_MIGRATION_INVALID');
    expect(rejected.body.data).toEqual({
      reason: expect.stringContaining('names a project other than the default project configured for its team'),
    });
    expect(JSON.stringify(rejected.body)).not.toContain(OTHER_PROJECT);
    expect((await h.post('context', 'a', { agent_id: 'agent-a', task_id: 'task-tb-0123456789abcdef0123456789abcdef' })).response.status).toBe(404);
  });

  it('keeps a team without a default project on its scope list, where a mapped project inside the scope resolves', async () => {
    const openScopes: PanelTeambitionTeamScope[] = [{ teamId: TEAM, organizationId: ORG, projectIds: [PROJECT, OTHER_PROJECT] }];
    const h = await connected([link({ projectId: OTHER_PROJECT })], { scopes: openScopes, taskProjectId: OTHER_PROJECT });
    expect((await h.post('status', 'a', {})).body.data).toEqual({ configured: true, connected: true });
    h.projects.set(OTHER_PROJECT, { name: 'Other', isArchived: false, isSuspended: false });
    const resolved = await h.post('resolve', 'a', { agent_id: 'agent-a', task_id: 'task-legacy0001' });
    expect(resolved.body.data).toMatchObject({ project_id: OTHER_PROJECT, external_id: 'task-shared', legacy_task_id: 'task-legacy0001' });
    expect((await h.post('context', 'a', { agent_id: 'agent-a', task_id: resolved.body.data!.task_id })).response.status).toBe(200);
  });

  it('treats a team without a migration file as unmapped and leaves native bindings untouched', async () => {
    const h = await connected([], { migration: false });
    const resolved = await h.post('resolve', 'a', { agent_id: 'agent-a', task_id: 'task-legacy0001' });
    expect(resolved.response.status).toBe(404);
    expect(resolved.body.message).toBe('TB_LEGACY_TASK_NOT_MAPPED');
    const bound = await h.post('bind', 'a', { agent_id: 'agent-a', project_id: PROJECT, external_id: 'task-tb-a', updated: DEFAULT_UPDATED });
    expect(bound.response.status).toBe(200);
    expect(bindings(h).bindings[0]!.legacyTaskIds).toBeUndefined();
    const store = new FileTeambitionBindingStore(h.bindingPath);
    expect(store.get(bound.body.data!.task_id as string)).not.toBeNull();
  });
});
