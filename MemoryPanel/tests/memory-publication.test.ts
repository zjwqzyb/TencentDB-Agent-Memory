import { beforeEach, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { registerMetaProxyRoutes } from '../src/panel/http/routes/meta/proxy.js';
import type { PanelDeps } from '../src/panel/panel-deps.js';

let app: Hono;
let invoke: ReturnType<typeof vi.fn>;
const headers = {
  'Content-Type': 'application/json',
  'X-Tdai-Service-Id': 'publication-instance',
  'X-Tdai-User-Key': 'caller-fixture-key',
};
beforeEach(() => {
  invoke = vi.fn(async () => ({ code: 0, message: 'ok', request_id: 'core-request', data: {
    can_review: false, state: { revision: 7, active_release_id: 'release-current' },
  } }));
  const deps = {
    instanceRegistry: { resolve: () => ({ instance_id: 'publication-instance', gateway_endpoint: 'http://fixture.invalid', api_key: 'gateway-fixture-key' }) },
    auth: { resolveSession: () => null },
    config: { auth: { sessionCookieName: 'fixture-session' } },
    metaKernel: { invoke },
    logger: { debug: vi.fn(), info: vi.fn(), error: vi.fn(), warn: vi.fn() },
  } as unknown as PanelDeps;
  app = new Hono();
  registerMetaProxyRoutes(app, deps);
});

it.each(['get', 'update'])('forwards publication/%s with the caller identity and complete decision', async (action) => {
  const body = { team_id: 'team-fixture', agent_id: 'agent-fixture', expected_revision: 7,
    request_id: 'decision-fixture', candidate_id: 'candidate-fixture', action: 'validate',
    evidence_refs: ['source-fixture'], confirm_high_risk: true, reason: 'Reviewed original scope' };
  const response = await app.request(`/meta/memory-publication/${action}`, {
    method: 'POST', headers, body: JSON.stringify(body),
  });
  expect(response.status).toBe(200);
  expect((await response.json()).data).toEqual({ can_review: false, state: { revision: 7, active_release_id: 'release-current' } });
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(invoke).toHaveBeenCalledWith(`memory-publication/${action}`, body, expect.objectContaining({
    instanceId: 'publication-instance', userKey: 'caller-fixture-key', gatewayApiKey: 'gateway-fixture-key',
  }));
});

it('preserves a conflict and never retries or rewrites a stale decision', async () => {
  const conflict = { code: 409, message: 'publication_conflict', request_id: 'conflict-fixture', data: null };
  invoke.mockResolvedValue(conflict);
  const response = await app.request('/meta/memory-publication/update', {
    method: 'POST', headers, body: JSON.stringify({ expected_revision: 1, request_id: 'stale-request', action: 'publish' }),
  });
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual(conflict);
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(invoke.mock.calls[0][1]).toMatchObject({ expected_revision: 1, request_id: 'stale-request', action: 'publish' });
});

it('propagates a reader denial without substituting an owner or gateway identity', async () => {
  invoke.mockResolvedValue({ code: 403, message: 'permission_denied', request_id: 'denied-fixture', data: null });
  const response = await app.request('/meta/memory-publication/update', {
    method: 'POST', headers, body: JSON.stringify({ action: 'publish' }),
  });
  expect(response.status).toBe(403);
  expect((await response.json()).message).toBe('permission_denied');
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(invoke.mock.calls[0][2].userKey).toBe('caller-fixture-key');
});

it('rejects an unauthenticated publication call before invoking the kernel', async () => {
  const response = await app.request('/meta/memory-publication/get', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Tdai-Service-Id': 'publication-instance' }, body: '{}',
  });
  expect(response.status).toBe(400);
  expect((await response.json()).message).toBe('MISSING_USER_KEY');
  expect(invoke).not.toHaveBeenCalled();
});
