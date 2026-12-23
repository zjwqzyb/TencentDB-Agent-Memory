import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ORG,
  PROJECT,
  TEAM,
  createTeambitionHarness,
  taskFixture,
  type HarnessUser,
  type NativeIssueFixture,
  type TeambitionHarness,
} from './harness.js';
import {
  FileTeambitionTeamConfigurationStore,
  type TeambitionConfigurationAuditRecord,
} from '../../src/panel/teambition/team-configuration-store.js';

const harnesses: TeambitionHarness[] = [];
const migrationDirectories: string[] = [];

function activeConfiguration(projectId = PROJECT) {
  return {
    version: 1 as 1 | 2,
    commitState: undefined as 'committed' | undefined,
    configurations: [{
      instanceId: 'instance-a',
      teamId: 'team-a',
      revision: 1,
      managementSource: 'page',
      state: 'active',
      organizationId: ORG,
      projectId,
      projectName: `Project ${projectId}`,
      uniqueIdPrefix: 'P',
      statusMap: {},
      updatedByUserId: 'usr-a',
      updatedAt: '2026-12-22T00:00:00Z',
    }],
    audits: [] as TeambitionConfigurationAuditRecord[],
  };
}

function harness(): TeambitionHarness {
  const created = createTeambitionHarness({ scopes: [], writeEnabled: true });
  harnesses.push(created);
  return created;
}

async function confirmedCandidate(h: TeambitionHarness, user: HarnessUser = 'a') {
  const pending = await h.startCandidate(user, PROJECT, { organizationId: ORG });
  await h.callback(pending);
  const confirmed = await h.post('admin/candidates/confirm', user, {
    candidate_id: pending.candidateId,
    version: pending.version,
  });
  expect(confirmed.response.status).toBe(200);
  return pending;
}

afterEach(() => {
  for (const created of harnesses.splice(0)) created.dispose();
  for (const directory of migrationDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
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

  it('blocks activation for open native claims and allows unclaimed historical bindings', async () => {
    const h = harness();
    const candidate = await confirmedCandidate(h);
    h.localIssues.push({
      task_id: 'task-1',
      team_id: 'team-a',
      title: '进行中的原生任务',
      status: 'running',
      updated_at: '2026-12-22T00:00:00Z',
      issue: { stage: 'in_progress', assignee_agent_id: 'agent-a' },
    });
    h.participationLogs.push({
      id: 'participation-1',
      team_id: 'team-a',
      task_id: 'task-1',
      agent_id: 'agent-a',
      user_id: 'usr-a',
      source: 'session',
      metadata_json: JSON.stringify({ session_id: 'session-1' }),
      created_at: '2026-12-22T00:00:00Z',
      updated_at: '2026-12-22T00:00:00Z',
    });

    const preview = await h.post('admin/activation/preview', 'a', {
      candidate_id: candidate.candidateId,
      version: candidate.version,
    });
    expect(preview.response.status).toBe(200);
    expect(preview.body.data).toMatchObject({
      native_tasks: {
        total: 1,
        claimed: [{
          task_id: 'task-1',
          stage: 'in_progress',
          assignee_agent_id: 'agent-a',
          session_ids: ['session-1'],
        }],
        unclaimed_bound: [],
      },
      sessions: {
        total: 1,
        items: [{
          task_id: 'task-1',
          agent_id: 'agent-a',
          user_id: 'usr-a',
          session_id: 'session-1',
        }],
      },
    });

    const blocked = await h.post('admin/activation/activate', 'a', {
      candidate_id: candidate.candidateId,
      version: candidate.version,
      expected_revision: 0,
    });
    expect(blocked.response.status).toBe(409);
    expect(blocked.body.message).toBe('TB_NATIVE_CLAIMS_ACTIVE');
    expect((await h.post('admin/status', 'a', {})).body.data).toMatchObject({
      configured: false,
      management_source: 'none',
    });

    h.localIssues[0]!.issue.assignee_agent_id = null;
    const activated = await h.post('admin/activation/activate', 'a', {
      candidate_id: candidate.candidateId,
      version: candidate.version,
      expected_revision: 0,
    });
    expect(activated.response.status).toBe(200);
    expect(activated.body.data).toMatchObject({ configuration_revision: 1 });
  });

  it('rechecks native claims when activation is submitted', async () => {
    const h = harness();
    const candidate = await confirmedCandidate(h);
    const preview = await h.post('admin/activation/preview', 'a', {
      candidate_id: candidate.candidateId,
      version: candidate.version,
    });
    expect(preview.response.status).toBe(200);

    h.localIssues.push({
      task_id: 'task-late-claim',
      team_id: 'team-a',
      title: '预览后领取的原生任务',
      status: 'running',
      updated_at: '2026-12-22T00:00:00Z',
      issue: { stage: 'in_progress', assignee_agent_id: 'agent-a' },
    });
    const rejected = await h.post('admin/activation/activate', 'a', {
      candidate_id: candidate.candidateId,
      version: candidate.version,
      expected_revision: 0,
    });

    expect(rejected.response.status).toBe(409);
    expect(rejected.body.message).toBe('TB_NATIVE_CLAIMS_ACTIVE');
    expect((await h.post('admin/status', 'a', {})).body.data).toMatchObject({
      configured: false,
      management_source: 'none',
    });
  });

  it('fails closed when a native issue row cannot be parsed', async () => {
    const h = harness();
    const candidate = await confirmedCandidate(h);
    h.localIssues.push({
      task_id: 'task-malformed-claim',
      team_id: 'team-a',
      title: undefined,
      status: 'running',
      updated_at: '2026-12-22T00:00:00Z',
      issue: { stage: 'in_progress', assignee_agent_id: 'agent-a' },
    } as unknown as NativeIssueFixture);

    const preview = await h.post('admin/activation/preview', 'a', {
      candidate_id: candidate.candidateId,
      version: candidate.version,
    });
    expect(preview.response.status).toBe(503);
    expect(preview.body.message).toBe('TB_NATIVE_PREVIEW_UNAVAILABLE');

    const rejected = await h.post('admin/activation/activate', 'a', {
      candidate_id: candidate.candidateId,
      version: candidate.version,
      expected_revision: 0,
    });
    expect(rejected.response.status).toBe(503);
    expect(rejected.body.message).toBe('TB_NATIVE_PREVIEW_UNAVAILABLE');
    expect((await h.post('admin/status', 'a', {})).body.data).toMatchObject({
      configured: false,
      management_source: 'none',
    });
  });

  it('fails closed when native issue pagination reaches its safety limit', async () => {
    const h = harness();
    const candidate = await confirmedCandidate(h);
    for (let index = 0; index < 10_001; index += 1) {
      h.localIssues.push({
        task_id: `task-limit-${index}`,
        team_id: 'team-a',
        title: `Native task ${index}`,
        status: 'running',
        updated_at: '2026-12-22T00:00:00Z',
        issue: { stage: 'todo', assignee_agent_id: null },
      });
    }

    const preview = await h.post('admin/activation/preview', 'a', {
      candidate_id: candidate.candidateId,
      version: candidate.version,
    });
    expect(preview.response.status).toBe(503);
    expect(preview.body.message).toBe('TB_NATIVE_PREVIEW_UNAVAILABLE');
  });

  it('uses the page-managed project for historical resolution and collaboration context', async () => {
    const migrationDirectory = mkdtempSync(join(tmpdir(), 'tb64-activation-migration-'));
    migrationDirectories.push(migrationDirectory);
    const migrationPath = join(migrationDirectory, 'migration-links.json');
    writeFileSync(migrationPath, JSON.stringify([{
      teamId: TEAM,
      organizationId: ORG,
      projectId: PROJECT,
      memhubTaskId: 'task-legacy0001',
      tbTaskId: 'task-shared',
    }]));
    const h = createTeambitionHarness({
      scopes: [],
      writeEnabled: true,
      migrationPath,
      sharedTasks: [taskFixture({
        id: 'task-shared',
        projectId: PROJECT,
        content: 'Migrated task title',
        note: 'Migrated task body',
      })],
    });
    harnesses.push(h);
    const candidate = await confirmedCandidate(h);
    const activated = await h.post('admin/activation/activate', 'a', {
      candidate_id: candidate.candidateId,
      version: candidate.version,
      expected_revision: 0,
    });
    expect(activated.response.status).toBe(200);
    await h.callback(await h.start('a'));

    const resolved = await h.post('resolve', 'a', {
      agent_id: 'agent-a',
      task_id: 'task-legacy0001',
    });
    expect(resolved.response.status).toBe(200);
    expect(resolved.body.data).toMatchObject({
      project_id: PROJECT,
      external_id: 'task-shared',
      legacy_task_id: 'task-legacy0001',
    });

    const context = await h.post('context', 'a', {
      agent_id: 'agent-a',
      task_id: resolved.body.data!.task_id,
    });
    expect(context.response.status).toBe(200);
    expect(context.body.data).toMatchObject({
      title: 'Migrated task title',
      external: { project_id: PROJECT, external_id: 'task-shared' },
    });

    const defaults = await h.post('status-defaults', 'a', {});
    expect(defaults.response.status).toBe(200);
    expect(defaults.body.data).toMatchObject({
      configured: true,
      project_id: PROJECT,
    });
  });

  it('records safe audit entries for rejected activations', async () => {
    const h = harness();
    const candidate = await confirmedCandidate(h);
    h.localIssues.push({
      task_id: 'task-blocked',
      team_id: 'team-a',
      title: 'Blocked native claim',
      status: 'running',
      updated_at: '2026-12-22T00:00:00Z',
      issue: { stage: 'in_progress', assignee_agent_id: 'agent-a' },
    });

    const rejected = await h.post('admin/activation/activate', 'a', {
      candidate_id: candidate.candidateId,
      version: candidate.version,
      expected_revision: 0,
    });
    expect(rejected.response.status).toBe(409);
    const requestId = rejected.body.data?.request_id;
    expect(typeof requestId).toBe('string');

    const audit = await h.post('admin/activation/audit', 'a', { request_id: requestId });
    expect(audit.response.status).toBe(200);
    expect(audit.body.data).toMatchObject({
      items: [{
        request_id: requestId,
        action: 'activate',
        result: 'failed',
        error_code: 'TB_NATIVE_CLAIMS_ACTIVE',
        before_revision: 0,
        after_revision: 0,
      }],
    });
    expect(JSON.stringify(audit.body.data)).not.toContain('access');
  });

  it('rejects non-managers and candidate owners other than the configurator', async () => {
    const h = harness();
    const candidate = await confirmedCandidate(h);
    h.memberRoles.set('usr-b', 'member');

    const memberPreview = await h.post('admin/activation/preview', 'b', {
      candidate_id: candidate.candidateId,
      version: candidate.version,
    });
    expect(memberPreview.response.status).toBe(403);
    expect(memberPreview.body.message).toBe('TB_MANAGEMENT_FORBIDDEN');

    h.memberRoles.set('usr-b', 'admin');
    const otherAdminPreview = await h.post('admin/activation/preview', 'b', {
      candidate_id: candidate.candidateId,
      version: candidate.version,
    });
    expect(otherAdminPreview.response.status).toBe(403);
    expect(otherAdminPreview.body.message).toBe('TB_CANDIDATE_FORBIDDEN');
    expect((await h.post('admin/status', 'a', {})).body.data).toMatchObject({
      configured: false,
    });
  });

  it('accepts only one concurrent activation based on the current revision', async () => {
    const h = harness();
    const first = await confirmedCandidate(h, 'a');
    const second = await confirmedCandidate(h, 'b');

    const results = await Promise.all([
      h.post('admin/activation/activate', 'a', {
        candidate_id: first.candidateId,
        version: first.version,
        expected_revision: 0,
      }),
      h.post('admin/activation/activate', 'b', {
        candidate_id: second.candidateId,
        version: second.version,
        expected_revision: 0,
      }),
    ]);
    const successful = results.find((result) => result.response.status === 200);
    const rejected = results.find((result) => result.response.status === 409);
    expect(successful?.body.data).toMatchObject({
      configuration_revision: 1,
      previous_revision: 0,
    });
    expect(rejected?.body.message).toBe('TB_CONFIGURATION_CHANGED');
    expect(rejected?.body.data).toMatchObject({ current_revision: 1 });

    const audit = await h.post('admin/activation/audit', 'a', {});
    expect(audit.body.data?.items).toHaveLength(2);
    expect(audit.body.data?.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: 'activate',
          result: 'failed',
          error_code: 'TB_CONFIGURATION_CHANGED',
          before_revision: 1,
          after_revision: 1,
        }),
        expect.objectContaining({
          action: 'activate',
          result: 'applied',
          before_revision: 0,
          after_revision: 1,
        }),
      ]),
    );
  });

  it('keeps the previous configuration when the transaction cannot be written', async () => {
    const h = harness();
    const configurationPath = join(h.directory, 'team-configuration.json');
    const transactionPath = `${configurationPath}.transaction.json`;
    const store = new FileTeambitionTeamConfigurationStore(configurationPath);

    await expect(store.activate({
      instanceId: 'instance-a',
      teamId: 'team-a',
      expectedRevision: 0,
      organizationId: ORG,
      project: {
        id: PROJECT,
        organization_id: ORG,
        name: '业务设计工作台',
        unique_id_prefix: 'P',
      },
      userId: 'usr-a',
      requestId: 'write-failure',
      now: '2026-12-22T00:00:00Z',
      beforeCommit: () => {
        mkdirSync(transactionPath);
      },
    })).rejects.toMatchObject({ code: 'TB_CONFIGURATION_WRITE_FAILED' });

    rmSync(transactionPath, { recursive: true, force: true });
    expect(store.get('instance-a', 'team-a')).toBeNull();
  });

  it('rolls back when the primary file rename fails after preparing the transaction', async () => {
    const h = harness();
    const configurationPath = join(h.directory, 'team-configuration.json');
    const store = new FileTeambitionTeamConfigurationStore(configurationPath);

    await expect(store.activate({
      instanceId: 'instance-a',
      teamId: 'team-a',
      expectedRevision: 0,
      organizationId: ORG,
      project: {
        id: PROJECT,
        organization_id: ORG,
        name: '业务设计工作台',
        unique_id_prefix: 'P',
      },
      userId: 'usr-a',
      requestId: 'primary-rename-failure',
      now: '2026-12-22T00:00:00Z',
      beforeCommit: () => {
        mkdirSync(configurationPath);
      },
    })).rejects.toMatchObject({ code: 'TB_CONFIGURATION_WRITE_FAILED' });

    expect(store.get('instance-a', 'team-a')).toBeNull();
  });

  it('keeps a committed activation when the backup cannot be updated', async () => {
    const h = harness();
    const candidate = await confirmedCandidate(h);
    await h.post('admin/status', 'a', {});
    mkdirSync(join(h.directory, 'team-configuration.json.last-good.json'));

    const committed = await h.post('admin/activation/activate', 'a', {
      candidate_id: candidate.candidateId,
      version: candidate.version,
      expected_revision: 0,
    });
    expect(committed.response.status).toBe(200);
    expect((await h.post('admin/status', 'a', {})).body.data).toMatchObject({
      configured: true,
      management_source: 'page',
      configuration_revision: 1,
    });
  });

  it('uses the last-good configuration when the primary file is damaged and blocks changes', async () => {
    const h = harness();
    const candidate = await confirmedCandidate(h);
    const activated = await h.post('admin/activation/activate', 'a', {
      candidate_id: candidate.candidateId,
      version: candidate.version,
      expected_revision: 0,
    });
    expect(activated.response.status).toBe(200);
    writeFileSync(join(h.directory, 'team-configuration.json'), 'not-json');

    expect((await h.post('admin/status', 'a', {})).body.data).toMatchObject({
      configured: true,
      management_source: 'page',
      configuration_revision: 1,
      default_project_id: PROJECT,
    });
    const nativeWrite = await h.app.request('/api/v1/meta/issue/create', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Tdai-Service-Id': 'instance-a',
        'X-Tdai-User-Key': 'key-a',
      },
      body: JSON.stringify({ team_id: 'team-a', title: 'native after damage' }),
    });
    expect(nativeWrite.status).toBe(409);
    expect(await nativeWrite.json()).toMatchObject({
      message: expect.stringContaining('TB_NATIVE_WRITE_REJECTED'),
    });

    const nextCandidate = await confirmedCandidate(h);
    const blocked = await h.post('admin/activation/activate', 'a', {
      candidate_id: nextCandidate.candidateId,
      version: nextCandidate.version,
      expected_revision: 1,
    });
    expect(blocked.response.status).toBe(503);
    expect(blocked.body.message).toBe('TB_CONFIGURATION_STORE_INVALID');
    expect(readFileSync(join(h.directory, 'team-configuration.json'), 'utf8')).toBe('not-json');

    h.restart();
    expect((await h.post('admin/status', 'a', {})).body.data).toMatchObject({
      configured: true,
      management_source: 'page',
      configuration_revision: 1,
      default_project_id: PROJECT,
    });
  });

  it('fails closed when no verifiable configuration is available', async () => {
    const h = harness();
    writeFileSync(join(h.directory, 'team-configuration.json'), 'not-json');

    const status = await h.post('admin/status', 'a', {});
    expect(status.response.status).toBe(503);
    expect(status.body.message).toBe('TB_CONFIGURATION_UNAVAILABLE');

    const nativeWrite = await h.app.request('/api/v1/meta/issue/create', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Tdai-Service-Id': 'instance-a',
        'X-Tdai-User-Key': 'key-a',
      },
      body: JSON.stringify({ team_id: 'team-a', title: 'native while unavailable' }),
    });
    expect(nativeWrite.status).toBe(503);
    expect(await nativeWrite.json()).toMatchObject({
      message: expect.stringContaining('TB_CONFIGURATION_UNAVAILABLE'),
    });
  });

  it('does not let page activation leak into another instance', async () => {
    const h = harness();
    const candidate = await confirmedCandidate(h);
    const activated = await h.post('admin/activation/activate', 'a', {
      candidate_id: candidate.candidateId,
      version: candidate.version,
      expected_revision: 0,
    });
    expect(activated.response.status).toBe(200);
    expect((await h.post('admin/status', 'a', {}, 'instance-b')).body.data).toMatchObject({
      configured: false,
      management_source: 'none',
    });
  });

  it('keeps deployment-managed teams under deployment control', async () => {
    const h = createTeambitionHarness({
      scopes: [{ teamId: 'team-a', organizationId: ORG, projectIds: [PROJECT] }],
    });
    harnesses.push(h);
    const candidate = await confirmedCandidate(h);

    const preview = await h.post('admin/activation/preview', 'a', {
      candidate_id: candidate.candidateId,
      version: candidate.version,
    });
    expect(preview.response.status).toBe(409);
    expect(preview.body.message).toBe('TB_DEPLOYMENT_MANAGED');
    expect((await h.post('admin/status', 'a', {})).body.data).toMatchObject({
      management_source: 'deployment',
      default_project_id: null,
    });
  });

  it('reads a disconnected page-managed team without recovering deployment configuration', async () => {
    const h = createTeambitionHarness({
      scopes: [{ teamId: 'team-a', organizationId: ORG, projectIds: [PROJECT] }],
    });
    harnesses.push(h);
    await h.callback(await h.start('a'));

    const disconnected = activeConfiguration(PROJECT);
    disconnected.configurations[0]!.state = 'disconnected';
    writeFileSync(join(h.directory, 'team-configuration.json'), JSON.stringify(disconnected));

    const management = await h.post('admin/status', 'a', {});
    expect(management.response.status).toBe(200);
    expect(management.body.data).toMatchObject({
      configured: false,
      connected: false,
      management_source: 'page',
      configuration_revision: 1,
      default_project_id: null,
    });
    expect(management.body.data?.project).toBeUndefined();

    const memberStatus = await h.post('status', 'a', {});
    expect(memberStatus.body.data).toMatchObject({
      configured: false,
      connected: false,
    });

    const nativeWrite = await h.app.request('/api/v1/meta/issue/create', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Tdai-Service-Id': 'instance-a',
        'X-Tdai-User-Key': 'key-a',
      },
      body: JSON.stringify({ team_id: 'team-a', title: 'native after disconnected page management' }),
    });
    expect(nativeWrite.status).toBe(200);
  });

  it('does not recover a candidate from an uncommitted last-good file', async () => {
    const h = harness();
    writeFileSync(
      join(h.directory, 'team-configuration.json.last-good.json'),
      JSON.stringify(activeConfiguration('project-uncommitted')),
    );

    const status = await h.post('admin/status', 'a', {});
    expect(status.response.status).toBe(503);
    expect(status.body.message).toBe('TB_CONFIGURATION_UNAVAILABLE');
  });

  it('rejects a version-two file without a commit marker', async () => {
    const h = harness();
    const uncommitted = activeConfiguration('project-uncommitted');
    writeFileSync(
      join(h.directory, 'team-configuration.json'),
      JSON.stringify({ ...uncommitted, version: 2 }),
    );

    const status = await h.post('admin/status', 'a', {});
    expect(status.response.status).toBe(503);
    expect(status.body.message).toBe('TB_CONFIGURATION_UNAVAILABLE');
  });

  it('rejects a committed version-two file with semantically invalid records', async () => {
    const h = harness();
    const invalid = activeConfiguration('');
    invalid.version = 2;
    invalid.commitState = 'committed';
    invalid.configurations[0]!.statusMap = { tfs: 123 };
    invalid.audits.push({} as unknown as TeambitionConfigurationAuditRecord);
    writeFileSync(
      join(h.directory, 'team-configuration.json'),
      JSON.stringify(invalid),
    );

    const status = await h.post('admin/status', 'a', {});
    expect(status.response.status).toBe(503);
    expect(status.body.message).toBe('TB_CONFIGURATION_UNAVAILABLE');

    const nativeWrite = await h.app.request('/api/v1/meta/issue/create', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Tdai-Service-Id': 'instance-a',
        'X-Tdai-User-Key': 'key-a',
      },
      body: JSON.stringify({ team_id: 'team-a', title: 'native after invalid config' }),
    });
    expect(nativeWrite.status).toBe(503);
    expect(await nativeWrite.json()).toMatchObject({
      message: 'TB_CONFIGURATION_UNAVAILABLE',
    });
  });

  it('rejects duplicate instance and team records in a configuration file', async () => {
    const h = harness();
    const duplicate = activeConfiguration(PROJECT);
    duplicate.version = 2;
    duplicate.commitState = 'committed';
    duplicate.configurations.push({ ...duplicate.configurations[0]!, projectId: 'project-other' });
    writeFileSync(
      join(h.directory, 'team-configuration.json'),
      JSON.stringify(duplicate),
    );

    const status = await h.post('admin/status', 'a', {});
    expect(status.response.status).toBe(503);
    expect(status.body.message).toBe('TB_CONFIGURATION_UNAVAILABLE');
  });

  it('rolls back a primary rename that did not reach the commit marker', async () => {
    const h = harness();
    const previous = activeConfiguration('project-previous');
    const next = activeConfiguration('project-uncommitted');
    writeFileSync(
      join(h.directory, 'team-configuration.json'),
      JSON.stringify(next),
    );
    writeFileSync(
      join(h.directory, 'team-configuration.json.transaction.json'),
      JSON.stringify({
        version: 1,
        state: 'prepared',
        previous,
        next,
      }),
    );

    const status = await h.post('admin/status', 'a', {});
    expect(status.response.status).toBe(200);
    expect(status.body.data).toMatchObject({
      configured: true,
      management_source: 'page',
      default_project_id: 'project-previous',
    });
  });

  it('uses a committed transaction when the primary file is damaged', async () => {
    const h = harness();
    const previous = activeConfiguration('project-previous');
    const next = activeConfiguration(PROJECT);
    writeFileSync(join(h.directory, 'team-configuration.json'), 'not-json');
    writeFileSync(
      join(h.directory, 'team-configuration.json.transaction.json'),
      JSON.stringify({
        version: 1,
        state: 'committed',
        previous,
        next,
      }),
    );

    const status = await h.post('admin/status', 'a', {});
    expect(status.response.status).toBe(200);
    expect(status.body.data).toMatchObject({
      configured: true,
      management_source: 'page',
      configuration_revision: 1,
      default_project_id: PROJECT,
    });
  });
});
