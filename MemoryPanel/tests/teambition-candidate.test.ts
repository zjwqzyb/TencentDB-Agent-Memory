import { afterEach, describe, expect, it } from 'vitest';
import {
  ORG,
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
});
