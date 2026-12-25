import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerMetaProxyRoutes } from '../src/panel/http/routes/meta/proxy.js';
import type { PanelDeps } from '../src/panel/panel-deps.js';

let app: Hono;
let invoke: ReturnType<typeof vi.fn>;
let templateDir: string;

beforeEach(() => {
  templateDir = mkdtempSync(join(tmpdir(), 'meta-team-member-create-'));
  invoke = vi.fn(async (action: string) => {
    if (action === 'user/list') return { code: 0, message: 'ok', request_id: 'req-test', data: { items: [], total: 0 } };
    if (action === 'user/get') return { code: 0, message: 'ok', request_id: 'req-test', data: { user_id: 'user-new', username: 'new-user' } };
    if (action === 'agent/list') {
      return {
        code: 0,
        message: 'ok',
        request_id: 'req-test',
        data: { items: [{ agent_id: 'agt-existing', name: 'default-agent-new-user' }], total: 1 },
      };
    }
    if (action === 'team-member/create-user') {
      return { code: 0, message: 'ok', request_id: 'req-test', data: { user_id: 'user-new' } };
    }
    return { code: 0, message: 'ok', request_id: 'req-test', data: {} };
  });
  const deps = {
    instanceRegistry: {
      resolve: (instanceId: string) => ({
        instance_id: instanceId,
        gateway_endpoint: 'http://kernel.invalid',
        api_key: 'gateway-test',
      }),
    },
    metaKernel: { invoke },
    config: { agentTemplateDir: templateDir },
    logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
  } as unknown as PanelDeps;
  app = new Hono();
  registerMetaProxyRoutes(app, deps);
});

async function request(body: Record<string, unknown>) {
  return app.request('/meta/team-member/create-user', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Tdai-Service-Id': 'instance-a',
      'X-Tdai-User-Key': 'team-admin-key',
    },
    body: JSON.stringify(body),
  });
}

describe('Panel team-member/create-user proxy', () => {
  it('checks duplicate usernames in the target team and forwards the restricted action', async () => {
    const body = { team_id: 'team-a', username: 'new-user' };
    const response = await request(body);

    expect(response.status).toBe(200);
    expect(invoke).toHaveBeenNthCalledWith(1, 'user/list', {
      team_id: 'team-a',
      username: 'new-user',
      limit: 1,
    }, expect.objectContaining({ instanceId: 'instance-a', userKey: 'team-admin-key' }));
    expect(invoke).toHaveBeenNthCalledWith(2, 'team-member/create-user', body, expect.objectContaining({
      instanceId: 'instance-a',
      userKey: 'team-admin-key',
    }));
  });

  it('passes the created user_id into the shared post-join initialization', async () => {
    await request({ team_id: 'team-a', username: 'new-user' });
    expect(invoke).toHaveBeenCalledWith('user/get', { user_id: 'user-new' }, expect.objectContaining({
      instanceId: 'instance-a',
      userKey: 'team-admin-key',
    }));
  });
});
