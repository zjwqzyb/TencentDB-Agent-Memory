import { afterEach, describe, expect, it, vi } from 'vitest';
import { teambitionStatusMappingApi } from '../web/src/components/team/teambition-status-mapping-api';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  localStorage.clear();
  vi.restoreAllMocks();
});

function useSession() {
  localStorage.setItem('tdai-panel.session', JSON.stringify({
    instanceId: 'instance-a',
    userKey: 'key-a',
  }));
}

function envelope(data: unknown) {
  return { code: 0, message: 'ok', request_id: 'request-http', data };
}

describe('Teambition shared status mapping Web API', () => {
  it('reads the shared mapping through the Panel contract', async () => {
    useSession();
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(envelope({
      configured: true,
      can_manage: true,
      management_source: 'page',
      project_id: 'project-a',
      published: true,
      revision: 2,
      status_map: {
        start: 'todo',
        dev: 'in_progress',
        joint: 'in_progress',
        done: 'done',
        cancelled: 'cancelled',
      },
    })), { status: 200, headers: { 'content-type': 'application/json' } }));
    globalThis.fetch = fetchMock as typeof fetch;

    const result = await teambitionStatusMappingApi.view('team-a');

    expect(result.status_map.dev).toBe('in_progress');
    expect(result.status_map.joint).toBe('in_progress');
    expect(result.revision).toBe(2);
    expect(fetchMock).toHaveBeenCalledOnce();
    const [path, init] = fetchMock.mock.calls[0]!;
    expect(path).toBe('/api/v1/teambition/status-mapping');
    expect(init?.method).toBe('POST');
    expect(init?.headers).toEqual({
      'X-Tdai-Service-Id': 'instance-a',
      'X-Tdai-User-Key': 'key-a',
      'content-type': 'application/json',
    });
    expect(JSON.parse(String(init?.body))).toEqual({ team_id: 'team-a' });
  });

  it('publishes only the reviewed revision and verifies the returned project scope', async () => {
    useSession();
    const statusMap = {
      start: 'todo',
      dev: 'in_progress',
      joint: 'in_progress',
      done: 'done',
      cancelled: 'cancelled',
    } as const;
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(envelope({
      configured: true,
      can_manage: true,
      management_source: 'page',
      project_id: 'project-a',
      published: true,
      revision: 3,
      previous_revision: 2,
      status_map: statusMap,
    })), { status: 200, headers: { 'content-type': 'application/json' } }));
    globalThis.fetch = fetchMock as typeof fetch;

    const result = await teambitionStatusMappingApi.publish('team-a', {
      expected_revision: 2,
      request_id: 'mapping-publish-003',
      status_map: statusMap,
    }, { projectId: 'project-a', previousRevision: 2 });

    expect(result.previous_revision).toBe(2);
    const [path, init] = fetchMock.mock.calls[0]!;
    expect(path).toBe('/api/v1/teambition/admin/status-mapping/publish');
    expect(JSON.parse(String(init?.body))).toEqual({
      team_id: 'team-a',
      expected_revision: 2,
      request_id: 'mapping-publish-003',
      status_map: statusMap,
    });
  });

  it('does not accept a publication response for another project', async () => {
    useSession();
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify(envelope({
      configured: true,
      can_manage: true,
      management_source: 'page',
      project_id: 'project-b',
      published: true,
      revision: 1,
      previous_revision: 0,
      status_map: { start: 'todo' },
    })), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch;

    await expect(teambitionStatusMappingApi.publish('team-a', {
      expected_revision: 0,
      request_id: 'mapping-publish-wrong-project',
      status_map: { start: 'todo' },
    }, { projectId: 'project-a', previousRevision: 0 })).rejects.toThrow(
      'does not match the reviewed request',
    );
  });
});
