import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_UPDATED,
  PROJECT,
  SCOPES,
  TEAM,
  createTeambitionHarness,
  taskFixture,
  type HarnessUser,
  type TeambitionHarness,
} from './harness.js';

const SECOND_TEAM = 'team-b';
const PNG = Buffer.from('89504e470d0a1a0a', 'hex').toString('base64');
const harnesses: TeambitionHarness[] = [];
let requestCounter = 0;

function requestId(prefix: string): string {
  requestCounter += 1;
  return `${prefix}-${requestCounter}`;
}

function createHarness(): TeambitionHarness {
  const harness = createTeambitionHarness({
    scopes: [],
    writeEnabled: true,
    attachmentWriteEnabled: true,
    sharedTasks: [taskFixture({ id: 'task-member-shared' })],
  });
  harnesses.push(harness);
  return harness;
}

async function activate(h: TeambitionHarness, teamId = TEAM, user: HarnessUser = 'a') {
  const pending = await h.startCandidate(user, PROJECT, { teamId });
  await h.callback(pending);
  const confirmed = await h.post('admin/candidates/confirm', user, {
    team_id: teamId,
    candidate_id: pending.candidateId,
    version: pending.version,
  });
  expect(confirmed.response.status).toBe(200);
  const activated = await h.post('admin/activation/activate', user, {
    team_id: teamId,
    candidate_id: pending.candidateId,
    version: pending.version,
    expected_revision: 0,
  });
  expect(activated.response.status).toBe(200);
  return activated;
}

async function connect(h: TeambitionHarness, user: HarnessUser, teamId = TEAM) {
  const response = await h.callback(await h.start(user, teamId));
  expect(response.headers.get('location')).toBe('/#/?teambition=connected');
}

function toolCalls(h: TeambitionHarness, tool: string) {
  return h.mcpCalls.filter((call) => call.tool === tool);
}

function commentRequest(taskId: string) {
  return {
    operation: 'comment',
    agent_id: 'agent-a',
    task_id: taskId,
    expected_revision: 0,
    body: 'Member authorization probe',
    images: [{ name: 'probe.png', data_base64: PNG }],
    request_id: requestId('member-comment'),
  };
}

afterEach(() => {
  for (const harness of harnesses.splice(0)) harness.dispose();
});

describe('page-managed Teambition member authorization', () => {
  it('keeps two members and the same member in two teams independently authorized', async () => {
    const h = createHarness();
    await activate(h);

    expect((await h.post('status', 'a', {})).body.data).toMatchObject({
      configured: true,
      connected: false,
      default_project_id: PROJECT,
      configuration_revision: 1,
      association_generation: 1,
    });
    expect((await h.post('status', 'b', {})).body.data).toMatchObject({
      configured: true,
      connected: false,
      default_project_id: PROJECT,
      configuration_revision: 1,
      association_generation: 1,
    });

    await connect(h, 'b');
    expect((await h.post('status', 'b', {})).body.data).toMatchObject({
      configured: true,
      connected: true,
    });
    expect((await h.post('status', 'a', {})).body.data).toMatchObject({
      configured: true,
      connected: false,
    });

    const readsBefore = h.mcpCalls.length;
    const denied = await h.post('tasks', 'a', { project_id: PROJECT });
    expect(denied.response.status).toBe(403);
    expect(denied.body.message).toBe('TB_NOT_CONNECTED');
    expect(h.mcpCalls.slice(readsBefore).some((call) => call.token === 'access-b')).toBe(false);

    const tasks = await h.post('tasks', 'b', { project_id: PROJECT });
    expect(tasks.response.status).toBe(200);
    expect((tasks.body.data?.items as Array<{ id: string }>).map((item) => item.id)).toEqual([
      'task-tb-b',
      'task-member-shared',
    ]);
    expect(h.mcpCalls.slice(readsBefore).some((call) => call.token === 'access-b')).toBe(true);

    await connect(h, 'a');

    h.agents.set('agent-a2', {
      agent_id: 'agent-a2',
      team_id: SECOND_TEAM,
      owner_user_id: 'usr-a',
      status: 'active',
      name: 'Agent A2',
    });
    await activate(h, SECOND_TEAM);
    await connect(h, 'a', SECOND_TEAM);

    expect((await h.post('status', 'a', {})).body.data).toMatchObject({
      configured: true,
      connected: true,
    });
    expect((await h.post('status', 'a', { team_id: SECOND_TEAM })).body.data).toMatchObject({
      configured: true,
      connected: true,
    });

    const secondTeamTasks = await h.post('tasks', 'a', { team_id: SECOND_TEAM, project_id: PROJECT });
    expect(secondTeamTasks.response.status).toBe(200);
    expect((secondTeamTasks.body.data?.items as Array<{ id: string }>).map((item) => item.id)).toEqual([
      'task-tb-a',
      'task-member-shared',
    ]);

    const disconnected = await h.post('disconnect', 'a', {});
    expect(disconnected.body.data).toMatchObject({
      configured: true,
      connected: false,
      remote_revoked: true,
    });
    expect((await h.post('status', 'a', {})).body.data).toMatchObject({
      configured: true,
      connected: false,
    });
    expect((await h.post('status', 'a', { team_id: SECOND_TEAM })).body.data).toMatchObject({
      configured: true,
      connected: true,
    });
    expect((await h.post('status', 'b', {})).body.data).toMatchObject({
      configured: true,
      connected: true,
    });
    expect((await h.post('admin/status', 'a', {})).body.data).toMatchObject({
      configured: true,
      management_source: 'page',
    });

    const otherInstance = createHarnessWithInstance('instance-b', join(h.directory, 'team-configuration.json'));
    await activate(otherInstance);
    await connect(otherInstance, 'a');
    expect((await otherInstance.post('status', 'a', {})).body.data).toMatchObject({
      configured: true,
      connected: true,
    });
    for (const instanceHarness of [h, otherInstance]) {
      const serializedGrant = readFileSync(instanceHarness.grantPath, 'utf8');
      for (const secret of ['access-a', 'refresh-a', 'access-b', 'refresh-b']) {
        expect(serializedGrant).not.toContain(secret);
      }
    }

    await otherInstance.post('disconnect', 'a', {});
    expect((await otherInstance.post('status', 'a', {})).body.data).toMatchObject({
      configured: true,
      connected: false,
    });
    expect((await h.post('status', 'a', { team_id: SECOND_TEAM })).body.data).toMatchObject({
      configured: true,
      connected: true,
    });
  });

  it('fails closed for task writes, read-only grants, attachment writes, and unknown uploads', async () => {
    const h = createHarness();
    await activate(h);

    h.setTokenScopes(SCOPES.split(' '));
    await connect(h, 'a');
    expect((await h.post('status', 'a', {})).body.data).toMatchObject({
      configured: true,
      connected: true,
      default_project_id: PROJECT,
      write_reauthorization_required: true,
      configuration_revision: 1,
      association_generation: 1,
    });
    const unauthorizedCreate = await h.post('issue', 'a', {
      operation: 'create',
      agent_id: 'agent-a',
      teambition: { project_id: PROJECT },
      title: 'Read-only member',
      issue: { stage: 'todo' },
      request_id: requestId('readonly'),
    });
    expect(unauthorizedCreate.response.status).toBe(403);
    expect(unauthorizedCreate.body.message).toBe('TB_WRITE_REAUTH_REQUIRED');
    expect(toolCalls(h, 'teambition.task.create')).toHaveLength(0);

    h.setTokenScopes(undefined);
    await connect(h, 'a');
    expect((await h.post('status', 'a', {})).body.data).toMatchObject({
      configured: true,
      connected: true,
      default_project_id: PROJECT,
      configuration_revision: 1,
      association_generation: 1,
    });

    const bound = await h.post('bind', 'a', {
      agent_id: 'agent-a',
      project_id: PROJECT,
      external_id: 'task-member-shared',
      updated: DEFAULT_UPDATED,
    });
    expect(bound.response.status).toBe(200);
    const taskId = bound.body.data!.task_id as string;

    const applied = await h.post('issue', 'a', commentRequest(taskId));
    expect(applied.response.status).toBe(200);
    expect(applied.body.data?.attachments?.remote).toEqual([
      expect.objectContaining({ name: 'probe.png', state: 'applied' }),
    ]);
    expect(toolCalls(h, 'teambition.task.upload-token-create')).toHaveLength(1);
    expect(h.putCalls).toHaveLength(1);

    h.restart({ writeEnabled: false, attachmentWriteEnabled: false });
    const taskWriteCount = toolCalls(h, 'teambition.task.create').length;
    const taskDisabled = await h.post('issue', 'a', {
      operation: 'create',
      agent_id: 'agent-a',
      teambition: { project_id: PROJECT },
      title: 'Task writes off',
      issue: { stage: 'todo' },
      request_id: requestId('task-disabled'),
    });
    expect(taskDisabled.response.status).toBe(503);
    expect(taskDisabled.body.message).toBe('TB_WRITE_DISABLED');
    expect(toolCalls(h, 'teambition.task.create')).toHaveLength(taskWriteCount);

    h.restart({ writeEnabled: true, attachmentWriteEnabled: false });
    const attachmentDisabled = await h.post('issue', 'a', commentRequest(taskId));
    expect(attachmentDisabled.response.status).toBe(200);
    expect(attachmentDisabled.body.data?.attachments?.remote).toEqual([
      expect.objectContaining({ name: 'probe.png', state: 'applied' }),
      { name: 'probe.png', state: 'disabled', reason: 'attachment_write_disabled' },
    ]);
    expect(attachmentDisabled.body.data?.warnings).toContain('TB_ATTACHMENT_WRITE_DISABLED');

    h.restart({ writeEnabled: true, attachmentWriteEnabled: true });
    h.failNext.set('attachment-upload', 'timeout');
    const unknown = await h.post('issue', 'a', commentRequest(taskId));
    expect(unknown.response.status).toBe(409);
    expect(unknown.body.message).toBe('TB_ATTACHMENT_INDETERMINATE');
    expect(unknown.body.data?.attachments).toEqual(expect.arrayContaining([
      {
        name: 'probe.png',
        state: 'indeterminate',
        reason: 'TB_ATTACHMENT_INDETERMINATE',
        detail: 'put_timeout',
      },
    ]));
    expect(unknown.body.data?.attachments?.some((item) => item.state === 'indeterminate')).toBe(true);
  });
});

function createHarnessWithInstance(instanceId: string, configurationStorePath: string) {
  const harness = createTeambitionHarness({
    instanceId,
    configurationStorePath,
    scopes: [],
    writeEnabled: true,
    attachmentWriteEnabled: true,
    sharedTasks: [taskFixture({ id: 'task-member-shared' })],
  });
  harnesses.push(harness);
  return harness;
}
