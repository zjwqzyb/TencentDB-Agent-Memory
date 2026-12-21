import { beforeEach, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { registerChatMemoryRoutes } from '../src/panel/http/routes/chat-memory.js';
import { registerMetaProxyRoutes } from '../src/panel/http/routes/meta/proxy.js';
import type { PanelDeps } from '../src/panel/panel-deps.js';

let app: Hono, invoke: ReturnType<typeof vi.fn>, post: ReturnType<typeof vi.fn>;
const block = 'chat_memory-team-a-agt-a';
let asset: Record<string, unknown>;
beforeEach(() => {
  asset = { asset_id: block, team_id: 'team-a', owner_user_id: 'owner', asset_type: 'chat_memory', visibility: 'private', status: 'active' };
  invoke = vi.fn(async (action: string) => ({ code: 0, message: 'ok', request_id: 'fixture', data:
    action === 'auth/verify' ? { valid: true, user: { user_id: 'owner' } } : action === 'asset/get' ? asset : {} }));
  post = vi.fn(async () => ({ code: 0, message: 'ok', request_id: 'fixture', data: {
    content: 'Historical raw body', injection: { allowed: false, state: 'quarantined', revision: 2 },
  } }));
  const deps = {
    instanceRegistry: { resolve: () => ({ instance_id: 'instance-a', gateway_endpoint: 'http://fixture.invalid', api_key: 'fixture' }) },
    metaKernel: { invoke }, kernelHttp: { postEnvelope: post },
    logger: { debug: vi.fn(), info: vi.fn(), error: vi.fn(), warn: vi.fn() },
  } as unknown as PanelDeps;
  app = new Hono(); registerChatMemoryRoutes(app, deps); registerMetaProxyRoutes(app, deps);
});
async function request(route: string, body: object) {
  return app.request(route, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Tdai-Service-Id': 'instance-a', 'X-Tdai-User-Key': 'fixture-key' }, body: JSON.stringify(body) });
}
it('preserves raw review, visible status and caller credentials', async () => {
  const r = await request('/chat-memory/layer', { block_id: block, layer: 'L3' });
  expect(r.status).toBe(200);
  expect((await r.json()).data).toMatchObject({ items: [{ body: 'Historical raw body' }], injection: { state: 'quarantined', allowed: false } });
  expect(post).toHaveBeenCalledWith('/v3/core/read', expect.objectContaining({ team_id: 'team-a', agent_id: 'agt-a', purpose: 'review' }), expect.objectContaining({ userKey: 'fixture-key' }));
});
it('suppresses a stale or incompatible kernel body on automatic reads', async () => {
  let r = await request('/chat-memory/layer', { block_id: block, layer: 'L3', purpose: 'injection' });
  expect((await r.json()).data.items).toEqual([]);
  post.mockResolvedValueOnce({ code: 0, data: { content: 'Legacy unreviewed' } });
  r = await request('/chat-memory/layer', { block_id: block, layer: 'L3', purpose: 'injection' });
  expect((await r.json()).data).toMatchObject({ items: [], injection: { state: 'unavailable', allowed: false } });
});
it('returns an explicitly allowed body on fresh automatic reads', async () => {
  post.mockResolvedValueOnce({ code: 0, data: { content: 'Reviewed body', injection: { allowed: true, state: 'allowed', revision: 3 } } });
  const r = await request('/chat-memory/layer', { block_id: block, layer: 'L3', purpose: 'injection' });
  expect((await r.json()).data.items[0].body).toBe('Reviewed body');
});
it('rejects invalid purposes and inaccessible assets before data-plane reads', async () => {
  expect((await request('/chat-memory/layer', { block_id: block, layer: 'L3', purpose: 'injecton' })).status).toBe(400);
  invoke.mockImplementation(async (action: string) => action === 'auth/verify'
    ? { code: 0, data: { valid: true, user: { user_id: 'owner' } } } : { code: 404, message: 'not found' });
  const r = await request('/chat-memory/layer', { block_id: block, layer: 'L3', purpose: 'injection' });
  expect(r.status).toBe(404); expect(post).not.toHaveBeenCalled();
});
it.each(['memory-injection/get', 'memory-injection/update'])('forwards the %s control API with caller identity', async (action) => {
  const body = { team_id: 'team-a', agent_id: 'agt-a', expected_revision: 2, state: 'withdrawn' };
  const r = await request(`/meta/${action}`, body);
  expect(r.status).toBe(200);
  expect(invoke).toHaveBeenCalledWith(action, body, expect.objectContaining({ userKey: 'fixture-key', instanceId: 'instance-a' }));
});
