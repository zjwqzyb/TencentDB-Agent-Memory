import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ORG,
  PROJECT,
  TEAM,
  createTeambitionHarness,
  type TeambitionHarness,
} from './harness.js';

const harnesses: TeambitionHarness[] = [];

afterEach(() => {
  for (const created of harnesses.splice(0)) created.dispose();
});

describe('Teambition management rollback main flow', () => {
  it('explicitly restores deployment management and survives restart', async () => {
    const scopes = [{
      teamId: TEAM,
      organizationId: ORG,
      projectIds: [PROJECT],
      defaultProjectId: PROJECT,
      statusMap: { start: 'todo', done: 'done' },
    }];
    const h = createTeambitionHarness({ scopes, writeEnabled: true });
    harnesses.push(h);
    await h.callback(await h.start('a'));

    const migrated = await h.post('admin/management-migration', 'a', {
      request_id: 'migration-request',
      target_project_id: PROJECT,
      expected_organization_id: ORG,
      expected_project_ids: [PROJECT],
      confirmed_removed_project_ids: [],
      expected_status_mapping_revision: 0,
      pending_write_confirmation_ids: [],
    });
    expect(migrated.response.status).toBe(200);

    const preview = await h.post('admin/management-rollback/preview', 'a', {});
    expect(preview.response.status).toBe(200);
    expect(preview.body.data).toMatchObject({
      management_source: 'page',
      page_state: 'active',
      configuration_revision: 1,
      page_project_id: PROJECT,
      page_project_in_deployment_scope: true,
      leaving_project_ids: [PROJECT],
      migration_marker: { request_id: 'migration-request' },
      deployment: {
        organization_id: ORG,
        project_ids: [PROJECT],
        default_project_id: PROJECT,
        status_map: { start: 'todo', done: 'done' },
      },
      native_task_checks: { claimed: [] },
      rollback_available: true,
      blocking: {
        active_claims: false,
        unconfirmed_pending_writes: false,
      },
    });

    const rollback = await h.post('admin/management-rollback', 'a', {
      request_id: 'rollback-request',
      expected_revision: preview.body.data!.configuration_revision,
      expected_migration_request_id: 'migration-request',
      expected_organization_id: ORG,
      expected_project_ids: [PROJECT],
      expected_default_project_id: PROJECT,
      expected_status_map: { start: 'todo', done: 'done' },
      confirmed_project_ids: [PROJECT],
      pending_write_confirmation_ids: [],
    });
    expect(rollback.response.status).toBe(200);
    expect(rollback.body.data).toMatchObject({
      management_source: 'deployment',
      task_source: 'teambition',
      configuration_revision: 2,
      previous_revision: 1,
      association_generation: 2,
      invalidated_association_generation: 1,
      organization_id: ORG,
      project_ids: [PROJECT],
      default_project_id: PROJECT,
      audit: {
        request_id: 'rollback-request',
        action: 'rollback_management',
        result: 'applied',
        before_revision: 1,
        after_revision: 2,
      },
    });

    const status = await h.post('admin/status', 'a', {});
    expect(status.body.data).toMatchObject({
      management_source: 'deployment',
      configuration_revision: 2,
      association_generation: 2,
      default_project_id: PROJECT,
      project_ids: [PROJECT],
    });

    const connection = await h.post('status', 'a', {});
    expect(connection.body.data).toMatchObject({
      configured: true,
      default_project_id: PROJECT,
      configuration_revision: 2,
      association_generation: 2,
    });

    h.restart({ scopes, writeEnabled: true });
    const restarted = await h.post('admin/status', 'a', {});
    expect(restarted.body.data).toMatchObject({
      management_source: 'deployment',
      configuration_revision: 2,
      default_project_id: PROJECT,
      project_ids: [PROJECT],
    });

    const store = JSON.parse(readFileSync(join(h.directory, 'team-configuration.json'), 'utf8')) as {
      configurations: Array<{ state: string; managementMigration?: { requestId: string } }>;
      audits: Array<{ action: string; requestId: string }>;
    };
    expect(store.configurations[0]).toMatchObject({
      state: 'deployment_rollback',
      managementMigration: { requestId: 'migration-request' },
    });
    expect(store.audits).toContainEqual(expect.objectContaining({
      action: 'rollback_management',
      requestId: 'rollback-request',
    }));
  });

  it('rolls back after an explicit page disconnect', async () => {
    const scopes = [{
      teamId: TEAM,
      organizationId: ORG,
      projectIds: [PROJECT],
      defaultProjectId: PROJECT,
      statusMap: { start: 'todo' },
    }];
    const h = createTeambitionHarness({ scopes, writeEnabled: true });
    harnesses.push(h);
    await h.callback(await h.start('a'));

    const migrated = await h.post('admin/management-migration', 'a', {
      request_id: 'migration-request',
      target_project_id: PROJECT,
      expected_organization_id: ORG,
      expected_project_ids: [PROJECT],
      confirmed_removed_project_ids: [],
      expected_status_mapping_revision: 0,
      pending_write_confirmation_ids: [],
    });
    expect(migrated.response.status).toBe(200);

    const configurationPath = join(h.directory, 'team-configuration.json');
    const disconnectedStore = JSON.parse(readFileSync(configurationPath, 'utf8')) as {
      configurations: Array<Record<string, unknown>>;
    };
    disconnectedStore.configurations[0]!.state = 'disconnected';
    disconnectedStore.configurations[0]!.revision = 2;
    disconnectedStore.configurations[0]!.associationGeneration = 2;
    writeFileSync(configurationPath, JSON.stringify(disconnectedStore, null, 2));
    h.restart({ scopes, writeEnabled: true });

    const preview = await h.post('admin/management-rollback/preview', 'a', {});
    expect(preview.response.status).toBe(200);
    expect(preview.body.data).toMatchObject({
      page_state: 'disconnected',
      configuration_revision: 2,
      leaving_project_ids: [PROJECT],
      rollback_available: true,
    });

    const rollback = await h.post('admin/management-rollback', 'a', {
      request_id: 'rollback-request',
      expected_revision: 2,
      expected_migration_request_id: 'migration-request',
      expected_organization_id: ORG,
      expected_project_ids: [PROJECT],
      expected_default_project_id: PROJECT,
      expected_status_map: { start: 'todo' },
      confirmed_project_ids: [PROJECT],
      pending_write_confirmation_ids: [],
    });
    expect(rollback.response.status).toBe(200);
    expect(rollback.body.data).toMatchObject({
      management_source: 'deployment',
      task_source: 'teambition',
      configuration_revision: 3,
      previous_revision: 2,
    });
    expect((await h.post('admin/status', 'a', {})).body.data).toMatchObject({
      management_source: 'deployment',
      default_project_id: PROJECT,
      project_ids: [PROJECT],
    });
  });
});
