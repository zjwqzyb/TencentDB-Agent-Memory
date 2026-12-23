import { writeFileSync } from 'node:fs';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PanelDeps } from '../../src/panel/panel-deps.js';
import { registerTeambitionChangePreviewRoutes } from '../../src/panel/http/routes/teambition-change-preview.js';
import { FileTeambitionTeamConfigurationStore } from '../../src/panel/teambition/team-configuration-store.js';
import {
  API_PREFIX,
  DEFAULT_UPDATED,
  INSTANCE,
  ORG,
  PROJECT,
  TEAM,
  createTeambitionHarness,
  taskFixture,
  type HarnessUser,
  type TeambitionHarness,
} from './harness.js';

const DEPLOYMENT_MAPPING = {
  start: 'todo',
  done: 'done',
  cancelled: 'cancelled',
} satisfies Record<string, string>;

const harnesses: TeambitionHarness[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const created of harnesses.splice(0)) created.dispose();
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
  let parsed: Record<string, any> = {};
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = {};
    }
  }
  return {
    response,
    body: parsed,
  };
}

async function postNativeIssue(
  baseUrl: string,
  title: string,
  assigneeAgentId: string | null,
): Promise<HttpResult> {
  const response = await fetch(`${baseUrl}${API_PREFIX}/meta/issue/create`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Tdai-Service-Id': INSTANCE,
      'X-Tdai-User-Key': 'key-a',
    },
    body: JSON.stringify({
      team_id: TEAM,
      title,
      issue: {
        stage: assigneeAgentId ? 'in_progress' : 'todo',
        assignee_agent_id: assigneeAgentId,
      },
    }),
  });
  const text = await response.text();
  let parsed: Record<string, any> = {};
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = {};
    }
  }
  return {
    response,
    body: parsed,
  };
}

async function startHarness(
  options: Parameters<typeof createTeambitionHarness>[0],
): Promise<{ harness: TeambitionHarness; baseUrl: string }> {
  const harness = createTeambitionHarness(options);
  harnesses.push(harness);
  const changeRoutes = new Hono();
  registerTeambitionChangePreviewRoutes(changeRoutes, {
    config: { auth: { sessionSecure: true } },
    instanceRegistry: harness.instanceRegistry,
    teambition: harness.service,
    logger: {
      child: () => ({ warn: () => undefined }),
      warn: () => undefined,
    },
  } as unknown as PanelDeps);
  harness.app.route(API_PREFIX, changeRoutes);
  const { baseUrl } = await harness.startServer({ authorize: ['a'] });
  return { harness, baseUrl };
}

async function migrateToPage(
  baseUrl: string,
  expectedProjectIds: string[],
  targetProjectId: string,
): Promise<Record<string, any>> {
  const preview = await postTeambition(
    baseUrl,
    'admin/management-migration/preview',
    'a',
    TEAM,
    { target_project_id: targetProjectId },
  );
  expect(preview.response.status).toBe(200);

  const migrated = await postTeambition(
    baseUrl,
    'admin/management-migration',
    'a',
    TEAM,
    {
      request_id: 'rollback-boundary-migration',
      target_project_id: targetProjectId,
      expected_organization_id: ORG,
      expected_project_ids: expectedProjectIds,
      confirmed_removed_project_ids: expectedProjectIds.filter((projectId) => projectId !== targetProjectId),
      expected_status_mapping_revision: 0,
      pending_write_confirmation_ids: [],
    },
  );
  expect(migrated.response.status).toBe(200);
  return migrated.body.data!;
}

async function disconnectPage(
  baseUrl: string,
  expectedRevision: number,
): Promise<void> {
  const preview = await postTeambition(
    baseUrl,
    'admin/change/preview',
    'a',
    TEAM,
    { project_id: PROJECT },
  );
  expect(preview.response.status).toBe(200);
  const confirmationId = preview.body.data!.confirmation!.id as string;

  const confirmed = await postTeambition(
    baseUrl,
    'admin/change/confirm',
    'a',
    TEAM,
    { project_id: PROJECT, confirmation_id: confirmationId },
  );
  expect(confirmed.response.status).toBe(200);

  const disconnected = await postTeambition(
    baseUrl,
    'admin/change/disconnect',
    'a',
    TEAM,
    {
      project_id: PROJECT,
      confirmation_id: confirmationId,
      expected_revision: expectedRevision,
    },
  );
  expect(disconnected.response.status).toBe(200);
  expect(disconnected.body.data).toMatchObject({ task_source: 'native' });
}

async function claimTeambitionTask(
  baseUrl: string,
  projectId: string,
  externalId: string,
): Promise<void> {
  const bound = await postTeambition(baseUrl, 'bind', 'a', TEAM, {
    agent_id: 'agent-a',
    project_id: projectId,
    external_id: externalId,
    updated: DEFAULT_UPDATED,
  });
  expect(bound.response.status).toBe(200);

  const prepared = await postTeambition(baseUrl, 'issue', 'a', TEAM, {
    operation: 'prepare',
    agent_id: 'agent-a',
    teambition: { project_id: projectId, external_id: externalId },
    issue: {
      kind: 'enhancement',
      triage: 'ready-for-agent',
      stage: 'todo',
      acceptance: [{ text: 'Rollback boundary claim', done: false }],
    },
    request_id: `prepare-${externalId}`,
  });
  expect(prepared.response.status).toBe(200);

  const claimed = await postTeambition(baseUrl, 'issue', 'a', TEAM, {
    operation: 'claim',
    agent_id: 'agent-a',
    task_id: prepared.body.data!.task_id,
    expected_revision: prepared.body.data!.work_item.revision,
    request_id: `claim-${externalId}`,
  });
  expect(claimed.response.status).toBe(200);
  expect(claimed.body.data).toMatchObject({
    claim: { agent_id: 'agent-a', state: 'claimed' },
  });
}

function rollbackInput(
  preview: Record<string, any>,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  const projectChecks = (preview.project_checks ?? []) as Array<{ project_id?: string }>;
  return {
    request_id: 'rollback-boundary-commit',
    expected_revision: preview.configuration_revision,
    expected_migration_request_id: preview.migration_marker?.request_id,
    expected_organization_id: preview.deployment?.organization_id,
    expected_project_ids: preview.deployment?.project_ids ?? [],
    expected_default_project_id: preview.deployment?.default_project_id ?? null,
    expected_status_map: preview.deployment?.status_map ?? {},
    confirmed_project_ids: projectChecks
      .map((check) => check.project_id)
      .filter((projectId): projectId is string => typeof projectId === 'string'),
    pending_write_confirmation_ids: [],
    ...overrides,
  };
}

describe('Teambition management rollback boundary', () => {
  it('blocks rollback after a disconnected team gains a native claim and survives restart', async () => {
    const { harness, baseUrl } = await startHarness({
      scopes: [{
        teamId: TEAM,
        organizationId: ORG,
        projectIds: [PROJECT],
        statusMap: DEPLOYMENT_MAPPING,
      }],
      writeEnabled: true,
    });
    await migrateToPage(baseUrl, [PROJECT], PROJECT);
    await disconnectPage(baseUrl, 1);

    const nativeClaim = await postNativeIssue(
      baseUrl,
      'Native claim after disconnect',
      'agent-a',
    );
    expect(nativeClaim.response.status).toBe(200);

    const preview = await postTeambition(
      baseUrl,
      'admin/management-rollback/preview',
      'a',
      TEAM,
    );
    expect(preview.response.status).toBe(200);
    expect(preview.body.data).toMatchObject({
      management_source: 'page',
      page_state: 'disconnected',
      page_project_id: PROJECT,
      page_project_in_deployment_scope: true,
      leaving_project_ids: [PROJECT],
      native_task_checks: {
        claimed: [
          expect.objectContaining({
            title: 'Native claim after disconnect',
            assignee_agent_id: 'agent-a',
          }),
        ],
      },
      blocking: { active_claims: true },
    });

    const rejected = await postTeambition(
      baseUrl,
      'admin/management-rollback',
      'a',
      TEAM,
      rollbackInput(preview.body.data!, {
        request_id: 'rollback-after-native-claim',
      }),
    );
    expect(rejected.response.status).toBe(409);
    expect(rejected.body.message).toBe('TB_NATIVE_CLAIMS_ACTIVE');

    const status = await postTeambition(baseUrl, 'admin/status', 'a', TEAM);
    expect(status.response.status).toBe(200);
    expect(status.body.data).toMatchObject({
      configured: false,
      management_source: 'page',
      configuration_revision: 2,
      default_project_id: null,
    });

    harness.restart({
      scopes: [{
        teamId: TEAM,
        organizationId: ORG,
        projectIds: [PROJECT],
        statusMap: DEPLOYMENT_MAPPING,
      }],
      writeEnabled: true,
    });
    const { baseUrl: restartedBaseUrl } = await harness.startServer();
    const restartedStatus = await postTeambition(
      restartedBaseUrl,
      'admin/status',
      'a',
      TEAM,
    );
    expect(restartedStatus.response.status).toBe(200);
    expect(restartedStatus.body.data).toMatchObject({
      configured: false,
      management_source: 'page',
      configuration_revision: 2,
      default_project_id: null,
    });

    const nativeAfterRestart = await postNativeIssue(
      restartedBaseUrl,
      'Native work remains available after restart',
      null,
    );
    expect(nativeAfterRestart.response.status).toBe(200);
  });

  it('checks claims on the leaving page project when it is absent from deployment scope', async () => {
    const deploymentProject = 'project-deployment-only';
    const { harness, baseUrl } = await startHarness({
      scopes: [{
        teamId: TEAM,
        organizationId: ORG,
        projectIds: [PROJECT],
        statusMap: DEPLOYMENT_MAPPING,
      }],
      writeEnabled: true,
      projectManagers: { 'tb-a': [PROJECT] },
      sharedTasks: [
        taskFixture({ id: 'task-leaving-claim', projectId: PROJECT, tfsId: 'start' }),
      ],
    });
    await migrateToPage(baseUrl, [PROJECT], PROJECT);
    harness.setAvailableStatuses('task-leaving-claim', ['start', 'done', 'cancelled']);
    const published = await postTeambition(
      baseUrl,
      'admin/status-mapping/publish',
      'a',
      TEAM,
      {
        expected_revision: 0,
        request_id: 'rollback-boundary-status-mapping',
        status_map: DEPLOYMENT_MAPPING,
      },
    );
    expect(published.response.status).toBe(200);
    await claimTeambitionTask(baseUrl, PROJECT, 'task-leaving-claim');

    harness.restart({
      scopes: [{
        teamId: TEAM,
        organizationId: ORG,
        projectIds: [deploymentProject],
        defaultProjectId: deploymentProject,
        statusMap: DEPLOYMENT_MAPPING,
      }],
      writeEnabled: true,
    });
    const { baseUrl: restartedBaseUrl } = await harness.startServer();

    const preview = await postTeambition(
      restartedBaseUrl,
      'admin/management-rollback/preview',
      'a',
      TEAM,
    );
    expect(preview.response.status).toBe(200);
    expect(preview.body.data).toMatchObject({
      management_source: 'page',
      page_state: 'active',
      configuration_revision: 1,
      page_project_id: PROJECT,
      page_project_in_deployment_scope: false,
      leaving_project_ids: [PROJECT],
      deployment: {
        organization_id: ORG,
        project_ids: [deploymentProject],
        default_project_id: deploymentProject,
      },
      project_checks: expect.arrayContaining([
        expect.objectContaining({
          project_id: PROJECT,
          active_claims: [
            expect.objectContaining({
              external_id: 'task-leaving-claim',
              agent_id: 'agent-a',
            }),
          ],
        }),
      ]),
      blocking: { active_claims: true },
    });
    expect(preview.body.data!.default_status_changes).toEqual([
      { stage: 'todo', previous_status_id: null, next_status_id: 'start', reason: 'target_changed' },
      { stage: 'done', previous_status_id: null, next_status_id: 'done', reason: 'target_changed' },
      {
        stage: 'cancelled',
        previous_status_id: null,
        next_status_id: 'cancelled',
        reason: 'target_changed',
      },
    ]);

    const rejected = await postTeambition(
      restartedBaseUrl,
      'admin/management-rollback',
      'a',
      TEAM,
      rollbackInput(preview.body.data!, {
        request_id: 'rollback-with-leaving-project-claim',
      }),
    );
    expect(rejected.response.status).toBe(409);
    expect(rejected.body.message).toBe('TB_MIGRATION_CLAIMS_ACTIVE');

    const status = await postTeambition(restartedBaseUrl, 'admin/status', 'a', TEAM);
    expect(status.response.status).toBe(200);
    expect(status.body.data).toMatchObject({
      configured: true,
      management_source: 'page',
      configuration_revision: 1,
      default_project_id: PROJECT,
    });
  });

  it('keeps the last page state when rollback storage fails or the primary file is damaged', async () => {
    const { harness, baseUrl } = await startHarness({
      scopes: [{
        teamId: TEAM,
        organizationId: ORG,
        projectIds: [PROJECT],
        statusMap: DEPLOYMENT_MAPPING,
      }],
      writeEnabled: true,
    });
    await migrateToPage(baseUrl, [PROJECT], PROJECT);

    const preview = await postTeambition(
      baseUrl,
      'admin/management-rollback/preview',
      'a',
      TEAM,
    );
    expect(preview.response.status).toBe(200);

    const commitFile = vi.spyOn(
      FileTeambitionTeamConfigurationStore.prototype as unknown as {
        commitFile(previous: unknown, next: unknown): void;
      },
      'commitFile',
    ).mockImplementationOnce(() => {
      throw new Error('forced management rollback write failure');
    });

    try {
      const failed = await postTeambition(
        baseUrl,
        'admin/management-rollback',
        'a',
        TEAM,
        rollbackInput(preview.body.data!, {
          request_id: 'rollback-storage-write-failure',
        }),
      );
      expect(failed.response.status).toBe(409);
      expect(failed.body.message).toBe('TB_CONFIGURATION_WRITE_FAILED');
    } finally {
      commitFile.mockRestore();
    }

    const afterWriteFailure = await postTeambition(baseUrl, 'admin/status', 'a', TEAM);
    expect(afterWriteFailure.response.status).toBe(200);
    expect(afterWriteFailure.body.data).toMatchObject({
      configured: true,
      management_source: 'page',
      configuration_revision: 1,
      default_project_id: PROJECT,
    });

    writeFileSync(harness.config.configurationStorePath, 'not-json');
    const afterDamage = await postTeambition(baseUrl, 'admin/status', 'a', TEAM);
    expect(afterDamage.response.status).toBe(200);
    expect(afterDamage.body.data).toMatchObject({
      configured: true,
      management_source: 'page',
      configuration_revision: 1,
      default_project_id: PROJECT,
    });

    const damagedPreview = await postTeambition(
      baseUrl,
      'admin/management-rollback/preview',
      'a',
      TEAM,
    );
    expect(damagedPreview.response.status).toBe(503);
    expect(damagedPreview.body.message).toBe('TB_CONFIGURATION_STORE_INVALID');

    harness.restart({
      scopes: [{
        teamId: TEAM,
        organizationId: ORG,
        projectIds: [PROJECT],
        statusMap: DEPLOYMENT_MAPPING,
      }],
      writeEnabled: true,
    });
    const { baseUrl: restartedBaseUrl } = await harness.startServer();
    const restartedStatus = await postTeambition(
      restartedBaseUrl,
      'admin/status',
      'a',
      TEAM,
    );
    expect(restartedStatus.response.status).toBe(200);
    expect(restartedStatus.body.data).toMatchObject({
      configured: true,
      management_source: 'page',
      configuration_revision: 1,
      default_project_id: PROJECT,
    });
  });
});
