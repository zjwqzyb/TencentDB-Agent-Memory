import { afterEach, describe, expect, it, vi } from 'vitest';
import { teambitionChangeImpactApi } from '../../web/src/components/team/teambition-change-impact-api.js';
import { teambitionManagementMigrationApi } from '../../web/src/components/team/teambition-management-migration-api.js';
import { teambitionAdminApi } from '../../web/src/pages/WorkbenchPage/components/teambition-connection-api.js';

const TEAM = 'team-a';
const ORG = 'org-a';
const PROJECT = 'project-a';
const OLD_PROJECT = 'project-old';
const PROJECT_VIEW = {
  id: PROJECT,
  organization_id: ORG,
  name: '业务设计工作台',
  unique_id_prefix: '',
};
const STATUS_MAPPING = {
  state: 'draft',
  revision: 0,
  status_map: {},
  deployment_status_map: {},
  differences: [],
  invalid_defaults: [],
};

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

function stubResponses(...values: unknown[]): void {
  localStorage.setItem(
    'tdai-panel.session',
    JSON.stringify({ instanceId: 'instance-a', userKey: 'key-a' }),
  );
  vi.stubGlobal('fetch', async () => {
    const data = values.shift();
    expect(data).toBeDefined();
    return new Response(JSON.stringify({ code: 0, message: 'ok', data }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });
}

function migrationPreview(project: Record<string, unknown> = PROJECT_VIEW) {
  return {
    management_source: 'deployment',
    organization_id: ORG,
    project_ids: [PROJECT, OLD_PROJECT],
    default_project_id: PROJECT,
    project,
    target_project_id: PROJECT,
    removed_project_ids: [OLD_PROJECT],
    project_checks: [{
      project_id: OLD_PROJECT,
      active_claims: [],
      pending_writes: [],
      old_session_count: 0,
    }],
    status_mapping: STATUS_MAPPING,
  };
}

function migrationResult() {
  return {
    management_source: 'page',
    configuration_revision: 1,
    previous_revision: 0,
    organization_id: ORG,
    project_id: PROJECT,
    project_name: PROJECT_VIEW.name,
    default_project_id: PROJECT,
    allowed_project_ids: [PROJECT],
    removed_project_ids: [OLD_PROJECT],
    migration_marker: {
      source: 'deployment',
      from_project_ids: [PROJECT, OLD_PROJECT],
      request_id: 'migration-request',
    },
    status_mapping: { state: 'draft', revision: 0, status_map: {} },
    audit: { request_id: 'migration-request', action: 'migrate_management', result: 'applied' },
  };
}

const MIGRATION_INPUT = {
  request_id: 'migration-request',
  target_project_id: PROJECT,
  expected_organization_id: ORG,
  expected_project_ids: [PROJECT, OLD_PROJECT],
  confirmed_removed_project_ids: [OLD_PROJECT],
  expected_status_mapping_revision: 0,
  pending_write_confirmation_ids: [],
};

function changeTarget(project: Record<string, unknown> = PROJECT_VIEW) {
  return {
    current_project: { id: OLD_PROJECT, organization_id: ORG },
    target_project: project,
    authorization_mode: 'reused_personal_grant',
    target_verified_at: '2026-12-24T00:00:00.000Z',
    task_source_unchanged: true,
  };
}

describe('Teambition frontend empty project prefix contract', () => {
  it('accepts an empty prefix in a validated candidate', async () => {
    stubResponses({
      configured: false,
      connected: false,
      oauth_available: true,
      can_manage: true,
      management_source: 'none',
      default_project_id: null,
      candidate: {
        candidate_id: 'candidate-a',
        version: 1,
        status: 'validated',
        project: PROJECT_VIEW,
        requested_organization_id: ORG,
        created_at: '2026-12-24T00:00:00.000Z',
        expires_at: '2026-12-24T01:00:00.000Z',
        validated_at: '2026-12-24T00:00:00.000Z',
        failure: null,
      },
    });

    await expect(teambitionAdminApi.status(TEAM)).resolves.toMatchObject({
      candidate: { project: PROJECT_VIEW },
    });
  });

  it('accepts the production empty prefix during migration preview and commit', async () => {
    stubResponses(migrationPreview(), migrationResult());

    const preview = await teambitionManagementMigrationApi.preview(
      TEAM,
      PROJECT,
      [PROJECT, OLD_PROJECT],
    );
    expect(preview.project).toEqual(PROJECT_VIEW);
    await expect(
      teambitionManagementMigrationApi.commit(TEAM, MIGRATION_INPUT, [OLD_PROJECT]),
    ).resolves.toMatchObject({ project_id: PROJECT, project_name: PROJECT_VIEW.name });
  });

  it('accepts an empty prefix when previewing and applying a project change', async () => {
    stubResponses(changeTarget(), {
      configuration_revision: 2,
      previous_revision: 1,
      management_source: 'page',
      project: PROJECT_VIEW,
      default_project_id: PROJECT,
      allowed_project_ids: [PROJECT],
      task_source: 'teambition',
      authorization_mode: 'reused_personal_grant',
      association_generation: 2,
      invalidated_association_generation: 1,
      session_handoff: {
        required: true,
        selection_required: true,
        historical_context_available: true,
        write_binding_policy: 'current_generation_only',
      },
      audit: { request_id: 'change-request', result: 'applied' },
    });

    const target = await teambitionChangeImpactApi.target(TEAM, { targetProjectId: PROJECT });
    expect(target.target_project).toEqual(PROJECT_VIEW);
    await expect(teambitionChangeImpactApi.apply(TEAM, {
      projectId: OLD_PROJECT,
      target,
      confirmationId: 'confirmation-a',
      expectedRevision: 1,
      requestId: 'change-request',
    })).resolves.toMatchObject({ project: PROJECT_VIEW });
  });

  it('keeps migration and change project identity fields required', async () => {
    for (const field of ['id', 'organization_id', 'name'] as const) {
      const invalidProject = { ...PROJECT_VIEW, [field]: '' };
      stubResponses(migrationPreview(invalidProject));
      await expect(
        teambitionManagementMigrationApi.preview(TEAM, PROJECT, [PROJECT, OLD_PROJECT]),
      ).rejects.toThrow(`Invalid Teambition migration response field: project.${field}`);

      stubResponses(changeTarget(invalidProject));
      await expect(
        teambitionChangeImpactApi.target(TEAM, { targetProjectId: PROJECT }),
      ).rejects.toThrow(
        `Invalid Teambition change response field: target.target_project.${field}`,
      );
    }
  });

  it('still rejects a non-string migration prefix with the original error type', async () => {
    stubResponses(migrationPreview({ ...PROJECT_VIEW, unique_id_prefix: null }));

    await expect(
      teambitionManagementMigrationApi.preview(TEAM, PROJECT, [PROJECT, OLD_PROJECT]),
    ).rejects.toThrow('Invalid Teambition migration response field: project.unique_id_prefix');
  });
});
