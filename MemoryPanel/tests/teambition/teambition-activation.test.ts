import { afterEach, describe, expect, it } from 'vitest';
import { ORG, PROJECT, createTeambitionHarness, type TeambitionHarness } from './harness.js';

const harnesses: TeambitionHarness[] = [];

function harness(): TeambitionHarness {
  const created = createTeambitionHarness({ scopes: [], writeEnabled: true });
  harnesses.push(created);
  return created;
}

async function confirmedCandidate(h: TeambitionHarness) {
  const pending = await h.startCandidate('a', PROJECT, { organizationId: ORG });
  await h.callback(pending);
  const confirmed = await h.post('admin/candidates/confirm', 'a', {
    candidate_id: pending.candidateId,
    version: pending.version,
  });
  expect(confirmed.response.status).toBe(200);
  return pending;
}

afterEach(() => {
  for (const created of harnesses.splice(0)) created.dispose();
});

describe('Teambition team project activation', () => {
  it('activates a verified project without preset scopes and persists the effective revision', async () => {
    const h = harness();
    const candidate = await confirmedCandidate(h);

    const preview = await h.post('admin/activation/preview', 'a', {
      candidate_id: candidate.candidateId,
      version: candidate.version,
    });
    expect(preview.response.status).toBe(200);
    expect(preview.body.data).toMatchObject({
      configuration_revision: 0,
      management_source: 'none',
      default_project_id: PROJECT,
      project: { id: PROJECT, organization_id: ORG },
      status_map: {},
    });

    const activated = await h.post('admin/activation/activate', 'a', {
      candidate_id: candidate.candidateId,
      version: candidate.version,
      expected_revision: 0,
    });
    expect(activated.response.status).toBe(200);
    expect(activated.body.data).toMatchObject({
      configuration_revision: 1,
      management_source: 'page',
      previous_revision: 0,
      default_project_id: PROJECT,
      allowed_project_ids: [PROJECT],
      audit: { action: 'activate', result: 'applied', before_revision: 0, after_revision: 1 },
    });

    const management = await h.post('admin/status', 'a', {});
    expect(management.body.data).toMatchObject({
      configured: true,
      management_source: 'page',
      configuration_revision: 1,
      default_project_id: PROJECT,
    });
    expect((await h.post('status', 'a', {})).body.data).toMatchObject({
      configured: true,
      connected: false,
      default_project_id: PROJECT,
    });
    expect((await h.post('tasks', 'a', { project_id: PROJECT })).body.message).toBe('TB_NOT_CONNECTED');

    await h.callback(await h.start('b'));
    const tasks = await h.post('tasks', 'b', { project_id: PROJECT });
    expect(tasks.response.status).toBe(200);
    expect(tasks.body.data).toMatchObject({ nextPageToken: null });

    h.restart();
    expect((await h.post('admin/status', 'a', {})).body.data).toMatchObject({
      configured: true,
      management_source: 'page',
      configuration_revision: 1,
      default_project_id: PROJECT,
    });
    expect((await h.post('status', 'b', {})).body.data).toMatchObject({
      configured: true,
      connected: true,
      default_project_id: PROJECT,
    });
  });
});
