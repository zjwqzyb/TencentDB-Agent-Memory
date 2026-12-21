import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createUserTbQueryService } from '../../MemoryCore/src/task-source/teambition/query-service.js';
import { FileTeambitionGrantStore } from '../src/panel/teambition/grant-store.js';
import { OfficialTeambitionMcpTransport } from '../src/panel/teambition/official-mcp.js';
import { TEAMBITION_WRITE_TOOLS } from '../src/panel/teambition/official-mcp-write.js';
import { loadCreateUserTbQueryService } from '../src/panel/teambition/query-loader.js';
import { TEAMBITION_READ_ONLY_TOOLS } from '../src/panel/teambition/contracts.js';
import {
  CALLBACK,
  MCP,
  ORG,
  PROJECT,
  SCOPES,
  TEAM,
  WRITE_SCOPES,
  createTeambitionHarness,
  type HarnessOptions,
  type TeambitionHarness,
} from './teambition/harness.js';

// The simulated Teambition, OAuth endpoints and Meta kernel live in
// ./teambition/harness.ts so the HTTP/Python integration test reuses them.
const directories: string[] = [];
const harnesses: TeambitionHarness[] = [];

function harness(options: HarnessOptions | boolean = {}): TeambitionHarness {
  const created = createTeambitionHarness(typeof options === 'boolean' ? { enabled: options } : options);
  harnesses.push(created);
  return created;
}

async function start(h: TeambitionHarness, user: 'a' | 'b') {
  const pending = await h.start(user);
  expect(pending.setCookie).toContain('HttpOnly');
  expect(pending.setCookie).toContain('SameSite=Lax');
  expect(pending.setCookie).toContain('Secure');
  return pending;
}

function callback(
  h: TeambitionHarness,
  pending: Awaited<ReturnType<typeof start>>,
  overrides: { cookie?: string; state?: string; returnTo?: string } = {},
) {
  return h.callback(pending, overrides);
}

function post(h: TeambitionHarness, path: string, user: 'a' | 'b', body: Record<string, unknown>) {
  return h.post(path, user, body);
}

async function connect(h: TeambitionHarness, user: 'a' | 'b' = 'a') {
  const pending = await start(h, user);
  expect((await callback(h, pending)).headers.get('location')).toBe('/#/?teambition=connected');
}

function createRequest() {
  return {
    operation: 'create',
    agent_id: 'agent-a',
    teambition: { project_id: PROJECT },
    title: 'Scope probe',
    request_id: `scope-${randomUUID()}`,
  };
}

function createCalls(h: TeambitionHarness) {
  return h.mcpCalls.filter((call) => call.tool === 'teambition.task.create');
}

function refreshBody(h: TeambitionHarness) {
  const body = h.tokenBodies.find((item) => item.get('grant_type') === 'refresh_token');
  expect(body).toBeDefined();
  return body!;
}

afterEach(() => {
  for (const created of harnesses.splice(0)) created.dispose();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe('Teambition personal authorization', () => {
  it('uses real Core queries and keeps two users isolated through Panel routes', async () => {
    const h = harness();
    const pendingA = await start(h, 'a');
    const pendingB = await start(h, 'b');
    expect(pendingA.state).not.toBe(pendingB.state);
    expect(pendingA.cookie).not.toBe(pendingB.cookie);

    expect((await callback(h, pendingA)).headers.get('location')).toBe('/#/?teambition=connected');
    expect((await callback(h, pendingB)).headers.get('location')).toBe('/#/?teambition=connected');
    expect((await post(h, 'status', 'a', {})).body.data).toEqual({ configured: true, connected: true });
    expect((await post(h, 'status', 'b', {})).body.data).toEqual({ configured: true, connected: true });

    const tasksA = await post(h, 'tasks', 'a', { project_id: PROJECT });
    const tasksB = await post(h, 'tasks', 'b', { project_id: PROJECT });
    expect(tasksA.response.status).toBe(200);
    expect(tasksB.response.status).toBe(200);
    expect((tasksA.body.data?.items as Array<{ id: string }>).map((item) => item.id)).toEqual(['task-tb-a']);
    expect((tasksB.body.data?.items as Array<{ id: string }>).map((item) => item.id)).toEqual(['task-tb-b']);

    const verifier = h.tokenBodies[0]!.get('code_verifier')!;
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    expect(pendingA.url.searchParams.get('code_challenge')).toBe(challenge);
    expect(pendingA.url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(pendingA.url.searchParams.get('scope')).toBe(SCOPES);
    expect(pendingA.url.searchParams.get('resource')).toBe(MCP);
    expect(h.tokenBodies[0]!.has('client_secret')).toBe(false);
    expect(h.tokenBodies[0]!.get('redirect_uri')).toBe(CALLBACK);
    const serialized = readFileSync(h.grantPath, 'utf8');
    expect(serialized).not.toContain('access-a');
    expect(serialized).not.toContain('access-b');
    expect(serialized).not.toContain('refresh-a');
    expect(serialized).not.toContain('refresh-b');
  });

  it('requires the initiating browser cookie, consumes state once, and ignores return_to', async () => {
    const h = harness();
    const first = await start(h, 'a');
    const other = await start(h, 'b');
    const wrongBrowser = await callback(h, first, { cookie: other.cookie });
    expect(wrongBrowser.headers.get('location')).toContain('reason=browser_binding_required');
    expect(h.tokenBodies).toHaveLength(0);

    const missingBrowser = await start(h, 'a');
    expect((await callback(h, missingBrowser, { cookie: '' })).headers.get('location'))
      .toContain('reason=browser_binding_required');
    expect(h.tokenBodies).toHaveLength(0);

    const valid = await start(h, 'a');
    const success = await callback(h, valid, { returnTo: 'https://attacker.example/' });
    expect(success.status).toBe(302);
    expect(success.headers.get('location')).toBe('/#/?teambition=connected');
    const replay = await callback(h, valid, { returnTo: 'https://attacker.example/' });
    expect(replay.headers.get('location')).toContain('reason=browser_binding_required');
    expect(h.tokenBodies).toHaveLength(1);
  });

  it('rejects expired state and rechecks active membership before exchanging code', async () => {
    const h = harness();
    const expired = await start(h, 'a');
    h.advance(301_000);
    expect((await callback(h, expired)).headers.get('location'))
      .toContain('reason=browser_binding_required');
    expect(h.tokenBodies).toHaveLength(0);

    const current = await start(h, 'a');
    h.members.delete('usr-a');
    expect((await callback(h, current)).headers.get('location'))
      .toContain('reason=request_failed');
    expect(h.tokenBodies).toHaveLength(0);
  });

  it('returns disabled without kernel access and uses 403 for missing or expired TB grants', async () => {
    const disabled = harness(false);
    const disabledStatus = await post(disabled, 'status', 'a', {});
    expect(disabledStatus.body.data).toEqual({ configured: false, connected: false });
    expect(disabled.metaCalls).toHaveLength(0);
    expect((await post(disabled, 'start', 'a', {})).body.data).toEqual({ configured: false, connected: false });

    const h = harness();
    expect((await post(h, 'tasks', 'a', { project_id: PROJECT })).response.status).toBe(403);
    h.setTokenLifetime(1, false);
    const pending = await start(h, 'a');
    await callback(h, pending);
    h.advance(2_000);
    expect((await post(h, 'status', 'a', {})).body.data).toEqual({ configured: true, connected: false });
    expect((await post(h, 'tasks', 'a', { project_id: PROJECT })).response.status).toBe(403);
  });

  it('rejects inactive Panel membership even with a configured team scope', async () => {
    const h = harness();
    h.memberStatus.set('usr-a', 'inactive');
    const status = await post(h, 'status', 'a', {});
    expect(status.response.status).toBe(403);
    expect(status.body.code).toBe(403);
    expect((await post(h, 'start', 'a', {})).response.status).toBe(403);
  });

  it('removes the current grant after official MCP 401 and returns 403 without fallback', async () => {
    const h = harness();
    const a = await start(h, 'a');
    const b = await start(h, 'b');
    await callback(h, a);
    await callback(h, b);
    h.unauthorizedTokens.add('access-a');
    const result = await post(h, 'tasks', 'a', { project_id: PROJECT });
    expect(result.response.status).toBe(403);
    expect((await post(h, 'status', 'a', {})).body.data).toEqual({ configured: true, connected: false });
    expect((await post(h, 'status', 'b', {})).body.data).toEqual({ configured: true, connected: true });
    expect((await post(h, 'tasks', 'b', { project_id: PROJECT })).response.status).toBe(200);
  });

  it('rejects refresh revocation without borrowing another user grant', async () => {
    const h = harness();
    const a = await start(h, 'a');
    const b = await start(h, 'b');
    await callback(h, a);
    await callback(h, b);
    h.advance(3_600_000);
    h.rejectRefresh('refresh-a');
    expect((await post(h, 'tasks', 'a', { project_id: PROJECT })).response.status).toBe(403);
    expect((await post(h, 'status', 'a', {})).body.data).toEqual({ configured: true, connected: false });
    expect((await post(h, 'status', 'b', {})).body.data).toEqual({ configured: true, connected: true });
    expect((await post(h, 'tasks', 'b', { project_id: PROJECT })).response.status).toBe(200);
    expect(h.mcpCalls.some((call) => call.token === 'refreshed-a')).toBe(false);
  });

  it('rejects a swapped Teambition identity and leaves the other user connected', async () => {
    const h = harness();
    const a = await start(h, 'a');
    const b = await start(h, 'b');
    await callback(h, a);
    await callback(h, b);
    h.tokenUsers.set('access-a', 'tb-b');
    expect((await post(h, 'tasks', 'a', { project_id: PROJECT })).response.status).toBe(403);
    expect((await post(h, 'status', 'a', {})).body.data).toEqual({ configured: true, connected: false });
    expect((await post(h, 'status', 'b', {})).body.data).toEqual({ configured: true, connected: true });
    expect((await post(h, 'tasks', 'b', { project_id: PROJECT })).response.status).toBe(200);
  });

  it('disconnects only the caller, clears pending authorization, and reports uncertain revocation', async () => {
    const h = harness();
    const a = await start(h, 'a');
    const b = await start(h, 'b');
    await callback(h, a);
    await callback(h, b);
    const pending = await start(h, 'a');
    const disconnected = await post(h, 'disconnect', 'a', {});
    expect(disconnected.body.data).toEqual({ configured: true, connected: false, remote_revoked: true });
    expect((await callback(h, pending)).headers.get('location')).toContain('reason=browser_binding_required');
    expect(h.revokedBodies).toHaveLength(1);
    expect(h.revokedBodies[0]!.get('token')).toBe('refresh-a');
    expect((await post(h, 'status', 'b', {})).body.data).toEqual({ configured: true, connected: true });

    h.setRevocationStatus(500);
    const uncertain = await post(h, 'disconnect', 'b', {});
    expect(uncertain.body.data).toEqual({ configured: true, connected: false, remote_revoked: false });
    expect((await post(h, 'status', 'b', {})).body.data).toEqual({ configured: true, connected: false });
  });

  it('enforces configured project scope and the official read-only tool allowlist', async () => {
    const h = harness();
    const pending = await start(h, 'a');
    await callback(h, pending);
    expect((await post(h, 'tasks', 'a', { project_id: 'project-b' })).response.status).toBe(403);
    expect((await post(h, 'task', 'a', { task_id: 'task-tb-a', project_id: 'project-b' })).response.status).toBe(403);
    const projects = await post(h, 'projects', 'a', {});
    expect(projects.response.status).toBe(200);
    expect(projects.body.data?.items).toHaveLength(1);

    const transport = new OfficialTeambitionMcpTransport({
      endpoint: MCP,
      accessToken: 'not-used',
      timeoutMs: 1000,
      onAuthorizationRejected: () => undefined,
    });
    await expect(transport.call('teambition.task.update', { taskId: 'task-1' }))
      .rejects.toMatchObject({ code: 'TB_TOOL_NOT_ALLOWED' });
  });

  it('does not publish an in-memory grant when the atomic disk replacement fails', () => {
    const directory = mkdtempSync(join(tmpdir(), 'panel-teambition-store-'));
    directories.push(directory);
    const filePath = join(directory, 'grants.json');
    const store = new FileTeambitionGrantStore(filePath);
    mkdirSync(filePath);
    const record = {
      key: 'grant-key',
      grantId: randomUUID(),
      instanceId: 'instance-a',
      teamId: TEAM,
      memhubUserId: 'usr-a',
      organizationId: ORG,
      encryptedGrant: 'ciphertext',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    expect(() => store.save(record)).toThrow();
    expect(store.get(record.key)).toBeNull();
  });

  it('loads the actual Core factory in source mode', async () => {
    const factory = await loadCreateUserTbQueryService();
    expect(factory).toBe(createUserTbQueryService);
  });

  it('requests task:write only when Panel writes are enabled and never requests project:write', async () => {
    const readOnly = harness();
    expect((await start(readOnly, 'a')).url.searchParams.get('scope')).toBe(SCOPES);

    const h = harness({ writeEnabled: true });
    const pending = await start(h, 'a');
    expect(pending.url.searchParams.get('scope')).toBe(WRITE_SCOPES);
    await callback(h, pending);
    expect((await post(h, 'status', 'a', {})).body.data).toEqual({ configured: true, connected: true });
    expect((await post(h, 'issue', 'a', createRequest())).response.status).toBe(200);
    expect(createCalls(h)).toHaveLength(1);

    const writeTransport = new OfficialTeambitionMcpTransport({
      endpoint: MCP,
      accessToken: 'not-used',
      timeoutMs: 1000,
      onAuthorizationRejected: () => undefined,
      allowedTools: new Set([...TEAMBITION_READ_ONLY_TOOLS, ...TEAMBITION_WRITE_TOOLS]),
    });
    for (const tool of ['teambition.project.update', 'teambition.project.create', 'teambition.program.create']) {
      await expect(writeTransport.call(tool, { projectId: PROJECT }))
        .rejects.toMatchObject({ code: 'TB_TOOL_NOT_ALLOWED' });
    }
  });

  it('rejects a token whose scope exceeds the request, including task:write and project:write', async () => {
    for (const granted of [['task:write'], ['project:write']]) {
      const h = harness();
      h.setTokenScopes([...SCOPES.split(' '), ...granted]);
      const pending = await start(h, 'a');
      expect((await callback(h, pending)).headers.get('location')).toContain('reason=exchange_failed');
      expect((await post(h, 'status', 'a', {})).body.data).toEqual({ configured: true, connected: false });
      expect(h.tokenBodies).toHaveLength(1);
      expect(h.logs).toContainEqual({
        level: 'warn',
        message: 'Teambition personal authorization callback failed',
        fields: {
          phase: 'token_exchange',
          reason: 'exchange_failed',
          stage: 'token_scope',
          httpStatus: 200,
          tokenScope: granted[0] === 'task:write' ? 'exceeds_request' : 'invalid_grant',
        },
      });
    }
  });

  it('records safe token HTTP and MCP failure diagnostics without raw upstream errors', async () => {
    const rejected = harness();
    rejected.setTokenResponseStatus(400);
    const rejectedPending = await start(rejected, 'a');
    expect((await callback(rejected, rejectedPending)).headers.get('location'))
      .toContain('reason=exchange_failed');
    expect(rejected.logs).toContainEqual({
      level: 'warn',
      message: 'Teambition personal authorization callback failed',
      fields: {
        phase: 'token_exchange',
        reason: 'exchange_failed',
        stage: 'token_http',
        httpStatus: 400,
      },
    });

    const h = harness();
    h.failNext.set('teambition.user.me', 'timeout');
    const pending = await start(h, 'a');
    expect((await callback(h, pending)).headers.get('location'))
      .toContain('reason=identity_unavailable');
    expect(h.logs).toContainEqual({
      level: 'warn',
      message: 'Teambition personal authorization callback failed',
      fields: {
        phase: 'identity',
        reason: 'identity_unavailable',
        stage: 'mcp_tool_call',
        httpStatus: 'no_response',
        tokenScope: 'as_requested',
      },
    });
    expect(JSON.stringify(h.logs)).not.toContain('simulated timeout');
    for (const value of ['access-a', 'refresh-a', 'key-a', 'usr-a', 'tb-a', ORG]) {
      expect(JSON.stringify([...rejected.logs, ...h.logs])).not.toContain(value);
    }

    const transport = new OfficialTeambitionMcpTransport({
      endpoint: MCP,
      accessToken: 'not-used',
      timeoutMs: 1000,
      fetch: async () => new Response(null, { status: 503 }),
      onAuthorizationRejected: () => undefined,
    });
    await expect(transport.call('teambition.user.me', {})).rejects.toMatchObject({
      code: 'TB_MCP_UPSTREAM_ERROR',
      diagnostic: { stage: 'mcp_initialize', httpStatus: 503 },
    });
  });

  it('keeps an older read-only grant read-only after writes are enabled until the member authorizes again', async () => {
    const h = harness();
    await connect(h);
    h.restart({ writeEnabled: true });
    expect((await post(h, 'status', 'a', {})).body.data)
      .toEqual({ configured: true, connected: true, write_reauthorization_required: true });
    expect((await post(h, 'tasks', 'a', { project_id: PROJECT })).response.status).toBe(200);

    const refused = await post(h, 'issue', 'a', createRequest());
    expect(refused.response.status).toBe(403);
    expect(refused.body.message).toBe('TB_WRITE_REAUTH_REQUIRED');
    expect(createCalls(h)).toHaveLength(0);

    await connect(h);
    expect((await post(h, 'status', 'a', {})).body.data).toEqual({ configured: true, connected: true });
    expect((await post(h, 'issue', 'a', createRequest())).response.status).toBe(200);
    expect(createCalls(h)).toHaveLength(1);
  });

  it('refreshes only with the scopes the grant already holds and never gains task:write', async () => {
    const h = harness();
    await connect(h);
    h.restart({ writeEnabled: true });
    h.advance(3_600_000);
    expect((await post(h, 'tasks', 'a', { project_id: PROJECT })).response.status).toBe(200);
    expect(refreshBody(h).get('scope')).toBe(SCOPES);
    expect((await post(h, 'status', 'a', {})).body.data)
      .toEqual({ configured: true, connected: true, write_reauthorization_required: true });
    expect((await post(h, 'issue', 'a', createRequest())).body.message).toBe('TB_WRITE_REAUTH_REQUIRED');
    expect(createCalls(h)).toHaveLength(0);
  });

  it('refuses a refresh that answers with a scope the grant never had', async () => {
    const h = harness();
    await connect(h);
    h.restart({ writeEnabled: true });
    h.setTokenScopes([...SCOPES.split(' '), 'task:write']);
    h.advance(3_600_000);
    const result = await post(h, 'tasks', 'a', { project_id: PROJECT });
    expect(result.response.status).toBe(403);
    expect(result.body.message).toBe('TB_OAUTH_SCOPE_INVALID');
    expect((await post(h, 'issue', 'a', createRequest())).response.status).toBe(403);
    expect(createCalls(h)).toHaveLength(0);
  });

  it('drops task:write when Teambition narrows the scope on refresh', async () => {
    const h = harness({ writeEnabled: true });
    await connect(h);
    expect((await post(h, 'issue', 'a', createRequest())).response.status).toBe(200);
    h.setTokenScopes(SCOPES.split(' '));
    h.advance(3_600_000);
    expect((await post(h, 'tasks', 'a', { project_id: PROJECT })).response.status).toBe(200);
    expect(refreshBody(h).get('scope')).toBe(WRITE_SCOPES);
    expect((await post(h, 'status', 'a', {})).body.data)
      .toEqual({ configured: true, connected: true, write_reauthorization_required: true });
    expect((await post(h, 'issue', 'a', createRequest())).body.message).toBe('TB_WRITE_REAUTH_REQUIRED');
    expect(createCalls(h)).toHaveLength(1);
  });

  it('treats a token response without scope as read-only', async () => {
    const h = harness({ writeEnabled: true });
    h.setTokenScopes(null);
    await connect(h);
    expect((await post(h, 'status', 'a', {})).body.data)
      .toEqual({ configured: true, connected: true, write_reauthorization_required: true });
    expect((await post(h, 'tasks', 'a', { project_id: PROJECT })).response.status).toBe(200);
    expect((await post(h, 'issue', 'a', createRequest())).body.message).toBe('TB_WRITE_REAUTH_REQUIRED');
    expect(createCalls(h)).toHaveLength(0);
  });

  it('closes writes when the deployment disables them or the member disconnects', async () => {
    const h = harness({ writeEnabled: true });
    await connect(h);
    expect((await post(h, 'issue', 'a', createRequest())).response.status).toBe(200);
    h.restart({ writeEnabled: false });
    expect((await post(h, 'status', 'a', {})).body.data).toEqual({ configured: true, connected: true });
    expect((await post(h, 'issue', 'a', createRequest())).body.message).toBe('TB_WRITE_DISABLED');
    expect(createCalls(h)).toHaveLength(1);

    h.restart({ writeEnabled: true });
    expect((await post(h, 'disconnect', 'a', {})).body.data)
      .toEqual({ configured: true, connected: false, remote_revoked: true });
    expect((await post(h, 'status', 'a', {})).body.data).toEqual({ configured: true, connected: false });
    expect((await post(h, 'issue', 'a', createRequest())).response.status).toBe(403);
    expect(createCalls(h)).toHaveLength(1);
  });
});
