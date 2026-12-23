import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FileTeambitionTeamConfigurationStore } from '../../src/panel/teambition/team-configuration-store.js';
import {
  API_PREFIX,
  INSTANCE,
  ORG,
  PROJECT,
  TEAM,
  createTeambitionHarness,
  taskFixture,
  type HarnessUser,
  type TeambitionHarness,
} from './harness.js';

const OTHER_PROJECT = 'project-b';
const DEPLOYMENT_MAPPING = {
  start: 'todo',
  done: 'done',
  cancelled: 'cancelled',
} satisfies Record<string, string>;
const SHARED_MAPPING = {
  start: 'todo',
  dev: 'in_progress',
  done: 'done',
  cancelled: 'cancelled',
} satisfies Record<string, string>;

const harnesses: TeambitionHarness[] = [];
const sharedDirectories: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const created of harnesses.splice(0)) created.dispose();
  for (const directory of sharedDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

type HttpResult = {
  response: Response;
  body: {
    data?: Record<string, any>;
    message?: string;
  };
};

async function postTeambition(
  baseUrl: string,
  path: string,
  user: HarnessUser,
  teamId: string,
  body: Record<string, unknown> = {},
): Promise<HttpResult> {
  const response = await fetch(`${baseUrl}${API_PREFIX}/teambition/${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Tdai-Service-Id': INSTANCE,
      'X-Tdai-User-Key': user === 'a' ? 'key-a' : 'key-b',
    },
    body: JSON.stringify({ team_id: teamId, ...body }),
  });
  const text = await response.text();
  return {
    response,
    body: text ? JSON.parse(text) : {},
  };
}

async function startHarness(
  options: Parameters<typeof createTeambitionHarness>[0],
): Promise<{ harness: TeambitionHarness; baseUrl: string }> {
  const harness = createTeambitionHarness(options);
  harnesses.push(harness);
  const { baseUrl } = await harness.startServer({ authorize: ['a'] });
  return { harness, baseUrl };
}

function migrationBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    request_id: 'migration-boundary-request',
    target_project_id: PROJECT,
    expected_organization_id: ORG,
    expected_project_ids: [PROJECT],
    confirmed_removed_project_ids: [],
    expected_status_mapping_revision: 0,
    pending_write_confirmation_ids: [],
    ...overrides,
  };
}

describe('Teambition management migration boundary', () => {
  it('migrates a single deployment project directly over real HTTP', async () => {
    const { baseUrl } = await startHarness({
      scopes: [{
        teamId: TEAM,
        organizationId: ORG,
        projectIds: [PROJECT],
        statusMap: DEPLOYMENT_MAPPING,
      }],
      writeEnabled: true,
    });

    const preview = await postTeambition(
      baseUrl,
      'admin/management-migration/preview',
      'a',
      TEAM,
      { target_project_id: PROJECT },
    );
    expect(preview.response.status).toBe(200);
    expect(preview.body.data).toMatchObject({
      target_project_id: PROJECT,
      removed_project_ids: [],
      default_project_id: null,
    });

    const migrated = await postTeambition(
      baseUrl,
      'admin/management-migration',
      'a',
      TEAM,
      migrationBody(),
    );
    expect(migrated.response.status).toBe(200);
    expect(migrated.body.data).toMatchObject({
      management_source: 'page',
      project_id: PROJECT,
      default_project_id: PROJECT,
      allowed_project_ids: [PROJECT],
      removed_project_ids: [],
      status_mapping: {
        state: 'draft',
        revision: 0,
        status_map: {},
      },
    });

    const status = await postTeambition(baseUrl, 'admin/status', 'a', TEAM);
    expect(status.response.status).toBe(200);
    expect(status.body.data).toMatchObject({
      management_source: 'page',
      default_project_id: PROJECT,
      project: { id: PROJECT },
    });
  });

  it('keeps deployment management effective when the configuration commit fails', async () => {
    const { harness, baseUrl } = await startHarness({
      scopes: [{
        teamId: TEAM,
        organizationId: ORG,
        projectIds: [PROJECT],
        statusMap: DEPLOYMENT_MAPPING,
      }],
      writeEnabled: true,
    });

    const preview = await postTeambition(
      baseUrl,
      'admin/management-migration/preview',
      'a',
      TEAM,
      { target_project_id: PROJECT },
    );
    expect(preview.response.status).toBe(200);
    expect(preview.body.data).toMatchObject({
      status_mapping: {
        state: 'unpublished',
        revision: 0,
        deployment_status_map: DEPLOYMENT_MAPPING,
        draft_status_map: null,
      },
    });

    const commitFile = vi.spyOn(
      FileTeambitionTeamConfigurationStore.prototype as unknown as {
        commitFile(previous: unknown, next: unknown): void;
      },
      'commitFile',
    ).mockImplementationOnce(() => {
      throw new Error('forced management migration write failure');
    });

    try {
      const failed = await postTeambition(
        baseUrl,
        'admin/management-migration',
        'a',
        TEAM,
        migrationBody({ request_id: 'migration-write-failure' }),
      );
      expect(failed.response.status).toBe(409);
      expect(failed.body.message).toBe('TB_CONFIGURATION_WRITE_FAILED');
    } finally {
      commitFile.mockRestore();
    }

    const status = await postTeambition(baseUrl, 'admin/status', 'a', TEAM);
    expect(status.response.status).toBe(200);
    expect(status.body.data).toMatchObject({
      configured: true,
      management_source: 'deployment',
      default_project_id: null,
      project_ids: [PROJECT],
    });

    const mapping = await postTeambition(baseUrl, 'status-mapping', 'a', TEAM);
    expect(mapping.response.status).toBe(200);
    expect(mapping.body.data).toMatchObject({
      management_source: 'deployment',
      project_id: PROJECT,
      published: false,
      revision: 0,
      status_map: DEPLOYMENT_MAPPING,
    });

    const storedDrafts = (JSON.parse(readFileSync(
      join(harness.directory, 'status-mapping.json'),
      'utf8',
    )) as { drafts?: Array<{ statusMap: Record<string, string> }> }).drafts;
    expect(storedDrafts).toEqual([
      expect.objectContaining({ statusMap: DEPLOYMENT_MAPPING }),
    ]);
  });

  it('rejects migration after a project removed by preview gains a valid claim', async () => {
    const { baseUrl } = await startHarness({
      scopes: [{
        teamId: TEAM,
        organizationId: ORG,
        projectIds: [PROJECT, OTHER_PROJECT],
        defaultProjectId: OTHER_PROJECT,
        statusMap: DEPLOYMENT_MAPPING,
      }],
      writeEnabled: true,
      sharedTasks: [
        taskFixture({ id: 'task-claimed-after-preview', projectId: OTHER_PROJECT, tfsId: 'start' }),
      ],
    });

    const preview = await postTeambition(
      baseUrl,
      'admin/management-migration/preview',
      'a',
      TEAM,
      { target_project_id: PROJECT },
    );
    expect(preview.response.status).toBe(200);
    expect(preview.body.data).toMatchObject({
      removed_project_ids: [OTHER_PROJECT],
      project_checks: [{
        project_id: OTHER_PROJECT,
        active_claims: [],
      }],
    });

    const prepared = await postTeambition(baseUrl, 'issue', 'a', TEAM, {
      operation: 'prepare',
      agent_id: 'agent-a',
      teambition: { project_id: OTHER_PROJECT, external_id: 'task-claimed-after-preview' },
      issue: {
        kind: 'enhancement',
        triage: 'ready-for-agent',
        stage: 'todo',
        acceptance: [{ text: 'A', done: false }],
      },
      request_id: 'claim-after-preview-prepare',
    });
    expect(prepared.response.status).toBe(200);

    const claimed = await postTeambition(baseUrl, 'issue', 'a', TEAM, {
      operation: 'claim',
      agent_id: 'agent-a',
      task_id: prepared.body.data!.task_id,
      expected_revision: prepared.body.data!.work_item.revision,
      request_id: 'claim-after-preview-claim',
    });
    expect(claimed.response.status).toBe(200);
    expect(claimed.body.data).toMatchObject({
      claim: { agent_id: 'agent-a', state: 'claimed' },
    });

    const migrated = await postTeambition(
      baseUrl,
      'admin/management-migration',
      'a',
      TEAM,
      migrationBody({
        request_id: 'migration-after-claim',
        expected_project_ids: [PROJECT, OTHER_PROJECT],
        confirmed_removed_project_ids: [OTHER_PROJECT],
      }),
    );
    expect(migrated.response.status).toBe(409);
    expect(migrated.body.message).toBe('TB_MIGRATION_CLAIMS_ACTIVE');

    const status = await postTeambition(baseUrl, 'admin/status', 'a', TEAM);
    expect(status.response.status).toBe(200);
    expect(status.body.data).toMatchObject({
      management_source: 'deployment',
      default_project_id: OTHER_PROJECT,
      project_ids: [PROJECT, OTHER_PROJECT],
    });
  });

  it('refuses to overwrite a mapping published by another team after preview', async () => {
    const shared = mkdtempSync(join(tmpdir(), 'tb64-management-migration-boundary-'));
    sharedDirectories.push(shared);
    const first = await startHarness({
      scopes: [{
        teamId: TEAM,
        organizationId: ORG,
        projectIds: [PROJECT, OTHER_PROJECT],
        defaultProjectId: OTHER_PROJECT,
        statusMap: DEPLOYMENT_MAPPING,
      }],
      sharedStoreDirectory: shared,
      writeEnabled: true,
    });
    const second = await startHarness({
      teamId: 'team-b',
      scopes: [{
        teamId: 'team-b',
        organizationId: ORG,
        projectIds: [PROJECT],
        defaultProjectId: PROJECT,
        statusMap: DEPLOYMENT_MAPPING,
      }],
      sharedStoreDirectory: shared,
      writeEnabled: true,
      projectManagers: { 'tb-a': [PROJECT] },
      sharedTasks: [taskFixture({ id: 'mapping-boundary-task', tfsId: 'start' })],
    });

    const firstPreview = await postTeambition(
      first.baseUrl,
      'admin/management-migration/preview',
      'a',
      TEAM,
      { target_project_id: PROJECT },
    );
    expect(firstPreview.response.status).toBe(200);
    expect(firstPreview.body.data).toMatchObject({
      status_mapping: {
        state: 'unpublished',
        revision: 0,
        draft_status_map: null,
      },
    });

    const secondPreview = await postTeambition(
      second.baseUrl,
      'admin/management-migration/preview',
      'a',
      'team-b',
      { target_project_id: PROJECT },
    );
    expect(secondPreview.response.status).toBe(200);
    const secondMigrated = await postTeambition(
      second.baseUrl,
      'admin/management-migration',
      'a',
      'team-b',
      migrationBody({ request_id: 'other-team-migration' }),
    );
    expect(secondMigrated.response.status).toBe(200);

    for (const taskId of ['task-tb-a', 'mapping-boundary-task']) {
      second.harness.setAvailableStatuses(taskId, [
      'start',
      'dev',
      'done',
      'cancelled',
      ]);
    }

    const published = await postTeambition(
      second.baseUrl,
      'admin/status-mapping/publish',
      'a',
      'team-b',
      {
        expected_revision: 0,
        request_id: 'other-team-mapping-publish',
        status_map: SHARED_MAPPING,
      },
    );
    expect(published.response.status).toBe(200);
    expect(published.body.data).toMatchObject({
      published: true,
      revision: 1,
      status_map: SHARED_MAPPING,
    });

    const staleCommit = await postTeambition(
      first.baseUrl,
      'admin/management-migration',
      'a',
      TEAM,
      migrationBody({
        request_id: 'stale-migration-after-publish',
        expected_project_ids: [PROJECT, OTHER_PROJECT],
        confirmed_removed_project_ids: [OTHER_PROJECT],
      }),
    );
    expect(staleCommit.response.status).toBe(409);
    expect(staleCommit.body.message).toBe('TB_STATUS_MAPPING_CHANGED');

    const recheckedPreview = await postTeambition(
      first.baseUrl,
      'admin/management-migration/preview',
      'a',
      TEAM,
      { target_project_id: PROJECT },
    );
    expect(recheckedPreview.response.status).toBe(200);
    expect(recheckedPreview.body.data).toMatchObject({
      status_mapping: {
        state: 'published',
        revision: 1,
        status_map: SHARED_MAPPING,
        deployment_status_map: DEPLOYMENT_MAPPING,
      },
    });

    const status = await postTeambition(first.baseUrl, 'admin/status', 'a', TEAM);
    expect(status.response.status).toBe(200);
    expect(status.body.data).toMatchObject({
      management_source: 'deployment',
      default_project_id: OTHER_PROJECT,
      project_ids: [PROJECT, OTHER_PROJECT],
    });

    const storedMapping = JSON.parse(readFileSync(join(shared, 'status-mapping.json'), 'utf8')) as {
      records: Array<{ statusMap: Record<string, string> }>;
    };
    expect(storedMapping.records).toEqual([
      expect.objectContaining({ statusMap: SHARED_MAPPING }),
    ]);
  });
});
