import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_UPDATED,
  ORG,
  PROJECT,
  TEAM,
  createTeambitionHarness,
  taskFixture,
  type TeambitionHarness,
} from './harness.js';
import { teambitionOperationKey } from '../../src/panel/teambition/collaboration-store.js';

const harnesses: TeambitionHarness[] = [];
const sharedDirectories: string[] = [];

function seedUnknownMigrationWrite(
  created: TeambitionHarness,
  taskId: string,
): void {
  const storePath = join(created.directory, 'collaboration.json');
  const stored = JSON.parse(readFileSync(storePath, 'utf8')) as {
    operations: Array<Record<string, unknown>>;
  };
  stored.operations.push({
    key: teambitionOperationKey({
      instanceId: 'instance-a',
      teamId: TEAM,
      userId: 'usr-a',
      agentId: 'agent-a',
      requestId: 'migration-pending-write',
    }),
    requestId: 'migration-pending-write',
    operation: 'comment',
    taskId,
    projectId: 'project-b',
    teamId: TEAM,
    userId: 'usr-a',
    agentId: 'agent-a',
    tbUserId: 'tb-a',
    digest: 'b'.repeat(64),
    state: 'indeterminate',
    createdAt: '2026-12-23T00:00:00.000Z',
    updatedAt: '2026-12-23T00:00:00.000Z',
  });
  writeFileSync(storePath, JSON.stringify(stored, null, 2));
}

afterEach(() => {
  for (const created of harnesses.splice(0)) created.dispose();
  for (const directory of sharedDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('Teambition management migration', () => {
  it('previews a manual multi-project migration and keeps the old mapping as a team draft', async () => {
    const shared = mkdtempSync(join(tmpdir(), 'tb64-management-migration-'));
    sharedDirectories.push(shared);
    const h = createTeambitionHarness({
      scopes: [{
        teamId: TEAM,
        organizationId: ORG,
        projectIds: [PROJECT, 'project-b'],
        defaultProjectId: 'project-b',
        statusMap: { start: 'todo', done: 'done' },
      }],
      sharedStoreDirectory: shared,
      writeEnabled: true,
    });
    harnesses.push(h);
    await h.callback(await h.start('a'));

    const status = await h.post('admin/status', 'a', {});
    expect(status.response.status).toBe(200);
    expect(status.body.data).toMatchObject({
      management_source: 'deployment',
      default_project_id: 'project-b',
      project_ids: [PROJECT, 'project-b'],
    });
    const memberStatus = await h.post('status', 'a', {});
    expect(memberStatus.body.data).not.toHaveProperty('project_ids');

    const missingTarget = await h.post('admin/management-migration/preview', 'a', {});
    expect(missingTarget.response.status).toBe(409);
    expect(missingTarget.body.message).toBe('TB_MIGRATION_TARGET_REQUIRED');

    const invalidTarget = await h.post('admin/management-migration/preview', 'a', {
      target_project_id: 'project-other',
    });
    expect(invalidTarget.response.status).toBe(403);
    expect(invalidTarget.body.message).toBe('TB_MIGRATION_TARGET_INVALID');

    const preview = await h.post('admin/management-migration/preview', 'a', {
      target_project_id: PROJECT,
    });
    expect(preview.response.status).toBe(200);
    expect(preview.body.data).toMatchObject({
      management_source: 'deployment',
      organization_id: ORG,
      project_ids: [PROJECT, 'project-b'],
      default_project_id: 'project-b',
      target_project_id: PROJECT,
      removed_project_ids: ['project-b'],
      project_checks: [{
        project_id: 'project-b',
        active_claims: [],
        pending_writes: [],
        old_session_count: 0,
      }],
      status_mapping: {
        state: 'unpublished',
        revision: 0,
        status_map: {},
        deployment_status_map: { start: 'todo', done: 'done' },
        draft_status_map: null,
      },
    });
    expect(preview.body.data!.project).toMatchObject({
      id: PROJECT,
      organization_id: ORG,
    });

    const failed = await h.post('admin/management-migration', 'a', {
      target_project_id: PROJECT,
      expected_organization_id: ORG,
      expected_project_ids: [PROJECT, 'project-b'],
      confirmed_removed_project_ids: [],
      expected_status_mapping_revision: 0,
      pending_write_confirmation_ids: [],
    });
    expect(failed.response.status).toBe(409);
    expect(failed.body.message).toBe('TB_MIGRATION_REMOVED_PROJECTS_UNCONFIRMED');
    const unchanged = await h.post('admin/status', 'a', {});
    expect(unchanged.body.data).toMatchObject({ management_source: 'deployment' });

    const committed = await h.post('admin/management-migration', 'a', {
      target_project_id: PROJECT,
      expected_organization_id: ORG,
      expected_project_ids: [PROJECT, 'project-b'],
      confirmed_removed_project_ids: ['project-b'],
      expected_status_mapping_revision: 0,
      pending_write_confirmation_ids: [],
    });
    expect(committed.response.status).toBe(200);
    expect(committed.body.data).toMatchObject({
      management_source: 'page',
      configuration_revision: 1,
      previous_revision: 0,
      organization_id: ORG,
      project_id: PROJECT,
      project_name: `Project ${PROJECT}`,
      default_project_id: PROJECT,
      allowed_project_ids: [PROJECT],
      removed_project_ids: ['project-b'],
      migration_marker: {
        source: 'deployment',
        from_project_ids: [PROJECT, 'project-b'],
      },
      status_mapping: {
        state: 'draft',
        revision: 0,
        status_map: {},
      },
      audit: {
        action: 'migrate_management',
        result: 'applied',
      },
    });

    const after = await h.post('admin/status', 'a', {});
    expect(after.body.data).toMatchObject({
      management_source: 'page',
      default_project_id: PROJECT,
      project: { id: PROJECT },
    });
    expect(after.body.data).not.toHaveProperty('project_ids');
    const mapping = await h.post('status-mapping', 'a', {});
    expect(mapping.body.data).toMatchObject({
      management_source: 'page',
      project_id: PROJECT,
      published: false,
      revision: 0,
      status_map: {},
    });

    const configuration = JSON.parse(readFileSync(join(h.directory, 'team-configuration.json'), 'utf8')) as {
      configurations: Array<{
        managementMigration?: {
          source: string;
          fromProjectIds: string[];
          requestId: string;
        };
      }>;
    };
    expect(configuration.configurations[0]!.managementMigration).toMatchObject({
      source: 'deployment',
      fromProjectIds: [PROJECT, 'project-b'],
    });

    const mappingFile = JSON.parse(readFileSync(join(shared, 'status-mapping.json'), 'utf8')) as {
      drafts?: Array<{ teamId: string; projectId: string; statusMap: Record<string, string> }>;
    };
    expect(mappingFile.drafts).toEqual([
      expect.objectContaining({
        teamId: TEAM,
        projectId: PROJECT,
        statusMap: { start: 'todo', done: 'done' },
      }),
    ]);

    h.restart({
      scopes: [{
        teamId: TEAM,
        organizationId: ORG,
        projectIds: [PROJECT, 'project-b'],
        defaultProjectId: 'project-b',
        statusMap: { start: 'todo', done: 'done' },
      }],
      sharedStoreDirectory: shared,
      writeEnabled: true,
    });
    const restarted = await h.post('admin/status', 'a', {});
    expect(restarted.body.data).toMatchObject({
      management_source: 'page',
      default_project_id: PROJECT,
      project: { id: PROJECT },
    });

    const otherTeam = createTeambitionHarness({
      teamId: 'team-b',
      scopes: [{
        teamId: 'team-b',
        organizationId: ORG,
        projectIds: [PROJECT],
        statusMap: { start: 'todo' },
      }],
      sharedStoreDirectory: shared,
    });
    harnesses.push(otherTeam);
    await otherTeam.callback(await otherTeam.start('a'));
    const otherPreview = await otherTeam.post('admin/management-migration/preview', 'a', {
      target_project_id: PROJECT,
    });
    expect(otherPreview.response.status).toBe(200);
    expect(otherPreview.body.data!.status_mapping).toMatchObject({
      state: 'unpublished',
      draft_status_map: null,
    });
  });

  it('refuses migration for members and records the failure without changing the source', async () => {
    const h = createTeambitionHarness({
      scopes: [{
        teamId: TEAM,
        organizationId: ORG,
        projectIds: [PROJECT],
        statusMap: { start: 'todo' },
      }],
      writeEnabled: true,
    });
    harnesses.push(h);
    await h.callback(await h.start('a'));
    h.memberRoles.set('usr-b', 'member');
    await h.callback(await h.start('b'));

    const preview = await h.post('admin/management-migration/preview', 'b', {
      target_project_id: PROJECT,
    });
    expect(preview.response.status).toBe(403);
    expect(preview.body.message).toBe('TB_MANAGEMENT_FORBIDDEN');

    const commit = await h.post('admin/management-migration', 'b', {
      target_project_id: PROJECT,
      expected_organization_id: ORG,
      expected_project_ids: [PROJECT],
      confirmed_removed_project_ids: [],
      expected_status_mapping_revision: 0,
      pending_write_confirmation_ids: [],
    });
    expect(commit.response.status).toBe(403);
    expect(commit.body.message).toBe('TB_MANAGEMENT_FORBIDDEN');
    const status = await h.post('admin/status', 'a', {});
    expect(status.body.data).toMatchObject({ management_source: 'deployment' });
  });

  it('persists pending-write confirmation details in migration audits and replays them', async () => {
    const h = createTeambitionHarness({
      scopes: [{
        teamId: TEAM,
        organizationId: ORG,
        projectIds: [PROJECT, 'project-b'],
        defaultProjectId: 'project-b',
        statusMap: { start: 'todo', done: 'done' },
      }],
      writeEnabled: true,
      sharedTasks: [
        taskFixture({ id: 'task-pending', projectId: 'project-b', tfsId: 'start' }),
      ],
    });
    harnesses.push(h);
    await h.callback(await h.start('a'));

    const bound = await h.post('bind', 'a', {
      agent_id: 'agent-a',
      project_id: 'project-b',
      external_id: 'task-pending',
      updated: DEFAULT_UPDATED,
    });
    expect(bound.response.status).toBe(200);
    const taskId = bound.body.data!.task_id as string;
    const prepared = await h.post('issue', 'a', {
      operation: 'prepare',
      agent_id: 'agent-a',
      teambition: {
        project_id: 'project-b',
        external_id: 'task-pending',
      },
      issue: {
        kind: 'enhancement',
        triage: 'ready-for-agent',
        stage: 'todo',
        acceptance: [{ text: 'Migration pending-write audit', done: false }],
      },
      request_id: 'prepare-migration-pending-audit',
    });
    expect(prepared.response.status).toBe(200);
    seedUnknownMigrationWrite(h, taskId);

    const preview = await h.post('admin/management-migration/preview', 'a', {
      target_project_id: PROJECT,
    });
    expect(preview.response.status).toBe(200);
    expect(preview.body.data!.project_checks).toEqual([
      expect.objectContaining({
        project_id: 'project-b',
        pending_writes: [
          expect.objectContaining({
            confirmation_id: expect.any(String) as string,
            request_id: 'migration-pending-write',
            operation: 'comment',
            task_id: taskId,
            state: 'indeterminate',
          }),
        ],
      }),
    ]);
    const confirmationId = preview.body.data!.project_checks![0]!.pending_writes[0]!
      .confirmation_id;

    const commitInput = {
      request_id: 'migration-pending-audit',
      target_project_id: PROJECT,
      expected_organization_id: ORG,
      expected_project_ids: [PROJECT, 'project-b'],
      confirmed_removed_project_ids: ['project-b'],
      expected_status_mapping_revision: 0,
      pending_write_confirmation_ids: [confirmationId],
    };
    const failed = await h.post('admin/management-migration', 'a', commitInput);
    expect(failed.response.status).toBe(400);
    expect(failed.body.message).toBe('TB_MIGRATION_PENDING_WRITE_REASON_REQUIRED');

    const failureAudits = readFileSync(join(h.directory, 'team-configuration.json.failures.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(failureAudits).toEqual([
      expect.objectContaining({
        requestId: 'migration-pending-audit',
        action: 'migrate_management',
        result: 'failed',
        errorCode: 'TB_MIGRATION_PENDING_WRITE_REASON_REQUIRED',
        pendingWriteConfirmations: [
          expect.objectContaining({
            project_id: 'project-b',
            confirmation_id: confirmationId,
            confirmation_request_id: 'migration-pending-audit',
            reason: null,
            pending_writes: [
              expect.objectContaining({
                request_id: 'migration-pending-write',
                operation: 'comment',
                task_id: taskId,
                state: 'indeterminate',
              }),
            ],
          }),
        ],
      }),
    ]);

    const credentialReason = await h.post('admin/management-migration', 'a', {
      ...commitInput,
      request_id: 'migration-sensitive-reason',
      confirmed_removed_project_ids: [],
      pending_write_reason: 'access_token=tb-access-value',
    });
    expect(credentialReason.response.status).toBe(400);
    expect(credentialReason.body.message).toBe('INVALID_PENDING_WRITE_REASON');
    expect(JSON.stringify(credentialReason.body)).not.toContain('tb-access-value');
    expect(readFileSync(join(h.directory, 'team-configuration.json.failures.jsonl'), 'utf8'))
      .not.toContain('tb-access-value');

    for (const reason of [
      '授权码＝tb-access-value',
      '访问令牌：tb-access-value',
      '令牌 =tb-access-value',
      '密码\t： tb-access-value',
    ]) {
      const rejected = await h.post('admin/management-migration', 'a', {
        ...commitInput,
        request_id: 'migration-sensitive-reason',
        confirmed_removed_project_ids: [],
        pending_write_reason: reason,
      });
      expect(rejected.response.status).toBe(400);
      expect(rejected.body.message).toBe('INVALID_PENDING_WRITE_REASON');
      expect(JSON.stringify(rejected.body)).not.toContain('tb-access-value');
    }

    const committed = await h.post('admin/management-migration', 'a', {
      ...commitInput,
      pending_write_reason: '远端读回暂不可用，管理员确认切换风险。',
    });
    expect(committed.response.status).toBe(200);
    expect(committed.body.data!.audit).toMatchObject({
      request_id: 'migration-pending-audit',
      result: 'applied',
      pending_write_reason: '远端读回暂不可用，管理员确认切换风险。',
      pending_write_confirmations: [
        expect.objectContaining({
          project_id: 'project-b',
          confirmation_id: confirmationId,
          confirmation_request_id: 'migration-pending-audit',
          reason: '远端读回暂不可用，管理员确认切换风险。',
          pending_writes: [
            expect.objectContaining({
              request_id: 'migration-pending-write',
              operation: 'comment',
              task_id: taskId,
              state: 'indeterminate',
            }),
          ],
        }),
      ],
    });

    const replay = await h.post('admin/management-migration', 'a', {
      ...commitInput,
      pending_write_reason: '远端读回暂不可用，管理员确认切换风险。',
    });
    expect(replay.response.status).toBe(200);
    expect(replay.body.data).toEqual(committed.body.data);

    const configuration = JSON.parse(readFileSync(join(h.directory, 'team-configuration.json'), 'utf8')) as {
      audits: Array<{
        requestId: string;
        result: string;
        pendingWriteConfirmations?: unknown[];
      }>;
    };
    expect(configuration.audits).toHaveLength(1);
    expect(configuration.audits[0]).toMatchObject({
      requestId: 'migration-pending-audit',
      result: 'applied',
      pendingWriteConfirmations: [
        expect.objectContaining({
          project_id: 'project-b',
          confirmation_id: confirmationId,
        }),
      ],
    });

    const auditText = JSON.stringify(committed.body.data!.audit);
    expect(auditText).not.toContain('access_token');
    expect(auditText).not.toContain('tb-a');
    expect(auditText).not.toContain('tbUserId');
  });
});
