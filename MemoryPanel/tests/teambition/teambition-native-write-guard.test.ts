import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { PanelTeambitionTeamScope } from '../../src/panel/config/panel-config.js';
import { registerMetaProxyRoutes } from '../../src/panel/http/routes/meta/proxy.js';
import type { PanelDeps } from '../../src/panel/panel-deps.js';
import { ORG, PROJECT, TEAM, createTeambitionHarness, type TeambitionHarness } from './harness.js';

const NATIVE_TEAM = 'team-native';
const TB_TASK = 'task-tb-0123456789abcdef0123456789abcdef';
const WRITES = ['issue/update', 'issue/comment', 'task/update', 'task/delete', 'task/archive'] as const;
const harnesses: TeambitionHarness[] = [];

type TaskRow = { team_id?: string } | null;

function setup(options: { scopes?: PanelTeambitionTeamScope[]; enabled?: boolean } = {}) {
  const harness = createTeambitionHarness({
    enabled: options.enabled ?? true,
    scopes: options.scopes ?? [
      { teamId: TEAM, organizationId: ORG, projectIds: [PROJECT], defaultProjectId: PROJECT },
      { teamId: NATIVE_TEAM, organizationId: ORG, projectIds: [PROJECT] },
    ],
  });
  harnesses.push(harness);
  const tasks = new Map<string, TaskRow>([
    ['task-tbteam-1', { team_id: TEAM }],
    ['task-native-1', { team_id: NATIVE_TEAM }],
  ]);
  const taskRead = { mode: 'ok' as 'ok' | 'null' | 'no-team' | 'not-found' };
  const invoke = vi.fn(async (action: string, body: Record<string, unknown>) => {
    if (action === 'task/get') {
      if (taskRead.mode === 'not-found') return { code: 404, message: 'task_not_found', request_id: 't', data: null };
      if (taskRead.mode === 'null') return { code: 0, message: 'ok', request_id: 't', data: null };
      const row = tasks.get(String(body.task_id)) ?? null;
      if (taskRead.mode === 'no-team') return { code: 0, message: 'ok', request_id: 't', data: { task_id: body.task_id } };
      return { code: 0, message: 'ok', request_id: 't', data: row ? { task_id: body.task_id, ...row } : null };
    }
    return { code: 0, message: 'ok', request_id: 't', data: { action } };
  });
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => logger };
  const deps = {
    instanceRegistry: {
      resolve: (instanceId: string) => ({
        instance_id: instanceId,
        gateway_endpoint: 'http://kernel.invalid',
        api_key: 'gateway-test',
      }),
    },
    metaKernel: { invoke },
    logger,
    teambition: harness.service,
  } as unknown as PanelDeps;
  const app = new Hono();
  registerMetaProxyRoutes(app, deps);
  const post = (action: string, body: Record<string, unknown>) =>
    app.request(`/meta/${action}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Tdai-Service-Id': 'instance-a',
        'X-Tdai-User-Key': 'key-a',
      },
      body: JSON.stringify(body),
    });
  return { harness, invoke, logger, post, taskRead, tasks };
}

afterEach(() => {
  for (const created of harnesses.splice(0)) created.dispose();
});

describe('Teambition native write guard in the meta proxy', () => {
  it('rejects every native business write for an integrated team by the real task team and never forwards it', async () => {
    const { invoke, post } = setup();
    for (const action of WRITES) {
      invoke.mockClear();
      const response = await post(action, { task_id: 'task-tbteam-1' });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({
        code: 409,
        message: expect.stringContaining('TB_NATIVE_WRITE_REJECTED'),
        data: null,
      });
      expect(invoke.mock.calls).toEqual([['task/get', { task_id: 'task-tbteam-1' }, expect.any(Object)]]);
    }
  });

  it('ignores a forged team_id on non-create writes and judges the task itself', async () => {
    const { invoke, post } = setup();
    const forgedNative = await post('issue/update', { task_id: 'task-tbteam-1', team_id: NATIVE_TEAM, issue: { title: 'x' } });
    expect(forgedNative.status).toBe(409);
    expect(invoke.mock.calls.map((call) => call[0])).toEqual(['task/get']);

    invoke.mockClear();
    const forgedTeambition = await post('issue/comment', { task_id: 'task-native-1', team_id: TEAM, body: 'native comment' });
    expect(forgedTeambition.status).toBe(200);
    expect(invoke.mock.calls.map((call) => call[0])).toEqual(['task/get', 'issue/comment']);
  });

  it('rejects task-tb- identities and native children of them without any kernel call', async () => {
    const { invoke, post } = setup();
    for (const action of WRITES) {
      const response = await post(action, { task_id: TB_TASK });
      expect(response.status).toBe(409);
    }
    const child = await post('issue/create', { team_id: NATIVE_TEAM, parent_id: TB_TASK, title: 'native child' });
    expect(child.status).toBe(409);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('judges create actions by the team they name, before the duplicate check runs', async () => {
    const { invoke, post } = setup();
    for (const action of ['issue/create', 'task/create']) {
      const response = await post(action, { team_id: TEAM, title: 'duplicate-name' });
      expect(response.status).toBe(409);
    }
    expect(invoke).not.toHaveBeenCalled();

    const native = await post('task/create', { team_id: NATIVE_TEAM, title: 'native task' });
    expect(native.status).toBe(200);
    expect(invoke.mock.calls.map((call) => call[0])).toEqual(['task/list', 'task/create']);
  });

  it('fails closed when task/get cannot establish the owning team, including code=0 without a task', async () => {
    const { invoke, post, taskRead } = setup();
    for (const mode of ['null', 'no-team'] as const) {
      invoke.mockClear();
      taskRead.mode = mode;
      const response = await post('issue/update', { task_id: 'task-tbteam-1', issue: { title: 'x' } });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: 409, message: expect.stringContaining('TB_TEAM_UNVERIFIED') });
      expect(invoke.mock.calls.map((call) => call[0])).toEqual(['task/get']);
    }

    invoke.mockClear();
    taskRead.mode = 'not-found';
    const missing = await post('task/archive', { task_id: 'task-tbteam-1' });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ code: 404, message: 'task_not_found' });
    expect(invoke.mock.calls.map((call) => call[0])).toEqual(['task/get']);
  });

  it('leaves reads, native history, associations and session defaults untouched for an integrated team', async () => {
    const { invoke, post } = setup();
    const requests: Array<[string, Record<string, unknown>]> = [
      ['issue/get', { task_id: 'task-tbteam-1' }],
      ['task/get', { task_id: 'task-tbteam-1' }],
      ['issue/list', { team_id: TEAM }],
      ['task/list', { team_id: TEAM }],
      ['task-agent/link', { task_id: 'task-tbteam-1', agent_id: 'agent-a' }],
      ['task-agent/unlink', { task_id: 'task-tbteam-1', agent_id: 'agent-a' }],
      ['participation-log/append', { task_id: 'task-tbteam-1', agent_id: 'agent-a' }],
      ['user-session-default/set', { team_id: TEAM, task_id: 'task-tbteam-1' }],
    ];
    for (const [action, body] of requests) {
      const response = await post(action, body);
      expect(response.status, action).toBe(200);
    }
    expect(invoke.mock.calls.map((call) => call[0])).toEqual(requests.map(([action]) => action));
  });

  it('keeps the plain pass-through without any extra read when no team is integrated', async () => {
    const plain = setup({ scopes: [{ teamId: TEAM, organizationId: ORG, projectIds: [PROJECT] }] });
    const response = await plain.post('issue/update', { task_id: 'task-1', issue: { title: 'x' } });
    expect(response.status).toBe(200);
    expect(plain.invoke.mock.calls.map((call) => call[0])).toEqual(['issue/update']);

    const disabled = setup({
      scopes: [{ teamId: TEAM, organizationId: ORG, projectIds: [PROJECT], defaultProjectId: PROJECT }],
      enabled: false,
    });
    const disabledResponse = await disabled.post('issue/update', { task_id: 'task-1', issue: { title: 'x' } });
    expect(disabledResponse.status).toBe(200);
    expect(disabled.invoke.mock.calls.map((call) => call[0])).toEqual(['issue/update']);
  });
});
