import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ORG,
  PROJECT,
  TEAM,
  createTeambitionHarness,
  taskFixture,
  type TeambitionHarness,
} from './harness.js';

const harnesses: TeambitionHarness[] = [];
const sharedDirectories: string[] = [];

function harness(): TeambitionHarness {
  const created = createTeambitionHarness({ scopes: [], writeEnabled: true });
  harnesses.push(created);
  return created;
}

async function activate(h: TeambitionHarness, teamId = TEAM) {
  const candidate = await h.startCandidate('a', PROJECT, { organizationId: ORG, teamId });
  await h.callback(candidate);
  const confirmed = await h.post('admin/candidates/confirm', 'a', {
    candidate_id: candidate.candidateId,
    version: candidate.version,
  });
  expect(confirmed.response.status).toBe(200);
  const activated = await h.post('admin/activation/activate', 'a', {
    candidate_id: candidate.candidateId,
    version: candidate.version,
    expected_revision: 0,
  });
  expect(activated.response.status).toBe(200);
}

afterEach(() => {
  for (const created of harnesses.splice(0)) created.dispose();
  for (const directory of sharedDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('Teambition shared status mapping', () => {
  it('shows an activated page-managed team before a mapping is published', async () => {
    const h = harness();
    await activate(h);

    const result = await h.post('status-mapping', 'a', {});

    expect(result.response.status).toBe(200);
    expect(result.body.data).toEqual({
      configured: true,
      can_manage: true,
      management_source: 'page',
      project_id: PROJECT,
      published: false,
      revision: 0,
      status_map: {},
    });
    void TEAM;
  });

  it('refuses publication when project management cannot be proven', async () => {
    const h = harness();
    await activate(h);
    await h.callback(await h.start('a'));
    h.setAvailableStatuses('task-tb-a', ['start', 'done', 'cancelled']);

    const result = await h.post('admin/status-mapping/publish', 'a', {
      expected_revision: 0,
      request_id: 'mapping-unverified',
      status_map: { start: 'todo', done: 'done', cancelled: 'cancelled' },
    });

    expect(result.response.status).toBe(403);
    expect(result.body.message).toBe('TB_PROJECT_MANAGEMENT_UNVERIFIED');
    const after = await h.post('status-mapping', 'a', {});
    expect(after.body.data).toMatchObject({ published: false, revision: 0, status_map: {} });
  });

  it('publishes one mapping that both page-managed teams read', async () => {
    const shared = mkdtempSync(join(tmpdir(), 'tb64-status-mapping-'));
    sharedDirectories.push(shared);
    const sharedTasks = [taskFixture({ id: 'mapping-shared', content: 'Mapping shared', tfsId: 'start' })];
    const first = createTeambitionHarness({
      scopes: [],
      writeEnabled: true,
      sharedTasks,
      sharedStoreDirectory: shared,
      projectManagers: { 'tb-a': [PROJECT] },
    });
    const second = createTeambitionHarness({
      scopes: [],
      writeEnabled: true,
      sharedTasks,
      sharedStoreDirectory: shared,
      teamId: 'team-b',
    });
    harnesses.push(first, second);
    await activate(first);
    await activate(second, 'team-b');
    await first.callback(await first.start('a'));
    await second.callback(await second.start('b'));
    first.setAvailableStatuses('task-tb-a', [
      'start',
      'dev',
      'joint',
      'done',
      'cancelled',
    ]);
    first.setAvailableStatuses('mapping-shared', [
      'start',
      'dev',
      'joint',
      'done',
      'cancelled',
    ]);

    const published = await first.post('admin/status-mapping/publish', 'a', {
      expected_revision: 0,
      request_id: 'mapping-publish-001',
      status_map: {
        start: 'todo',
        dev: 'in_progress',
        joint: 'in_progress',
        done: 'done',
        cancelled: 'cancelled',
      },
    });
    expect(published.response.status).toBe(200);
    expect(published.body.data).toMatchObject({
      configured: true,
      can_manage: true,
      management_source: 'page',
      project_id: PROJECT,
      published: true,
      revision: 1,
      previous_revision: 0,
      status_map: {
        start: 'todo',
        dev: 'in_progress',
        joint: 'in_progress',
        done: 'done',
        cancelled: 'cancelled',
      },
    });

    const firstView = await first.post('status-mapping', 'a', {});
    const secondView = await second.post('status-mapping', 'b', {});
    expect(firstView.body.data).toMatchObject({ revision: 1 });
    expect(secondView.body.data).toMatchObject({
      configured: true,
      project_id: PROJECT,
      published: true,
      revision: 1,
      status_map: published.body.data!.status_map,
    });

    const firstTask = await first.post('issue', 'a', {
      operation: 'get',
      agent_id: 'agent-a',
      teambition: { project_id: PROJECT, external_id: 'mapping-shared' },
    });
    const secondTask = await second.post('issue', 'b', {
      operation: 'get',
      agent_id: 'agent-b',
      teambition: { project_id: PROJECT, external_id: 'mapping-shared' },
    });
    expect(firstTask.response.status).toBe(200);
    expect(secondTask.response.status).toBe(200);
    expect(firstTask.body.data!.external).toMatchObject({ mapped_stage: 'todo' });
    expect(secondTask.body.data!.external).toMatchObject({ mapped_stage: 'todo' });
  });

});
