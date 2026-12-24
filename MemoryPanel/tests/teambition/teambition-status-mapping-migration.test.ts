import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  decideStatusMappingMigration,
  statusDefaultImpact,
  statusMappingDiff,
} from '../../src/panel/teambition/status-mapping-migration.js';
import { resolveStatusTarget } from '../../src/panel/teambition/status-target.js';
import type {
  TeambitionAuthorizedAccess,
  TeambitionCaller,
  TeambitionIssueStage,
  TeambitionStatusMappingContext,
} from '../../src/panel/teambition/contracts.js';
import { PanelTeambitionStatusMappingService } from '../../src/panel/teambition/status-mapping-service.js';
import { FileTeambitionStatusMappingStore } from '../../src/panel/teambition/status-mapping-store.js';
import { createTeambitionProjectEligibilityVerifier } from '../../src/panel/teambition/project-eligibility-verifier.js';

const LEGACY = {
  start: 'todo',
  dev: 'in_progress',
  done: 'done',
  cancelled: 'cancelled',
} satisfies Record<string, TeambitionIssueStage>;

const SHARED = {
  start: 'todo',
  dev: 'in_progress',
  joint: 'in_progress',
  done: 'done',
  cancelled: 'cancelled',
} satisfies Record<string, TeambitionIssueStage>;

const REVISED_SHARED = {
  start: 'todo',
  joint: 'in_progress',
  done: 'done',
  cancelled: 'cancelled',
} satisfies Record<string, TeambitionIssueStage>;

const DEFAULTS: Partial<Record<TeambitionIssueStage, string>> = {
  in_progress: 'dev',
};

describe('Teambition status mapping migration', () => {
  it('compares a legacy mapping with a shared mapping', () => {
    const diff = statusMappingDiff(LEGACY, SHARED);

    expect(diff).toEqual([
      { statusId: 'cancelled', legacyStage: 'cancelled', sharedStage: 'cancelled', change: 'unchanged' },
      { statusId: 'dev', legacyStage: 'in_progress', sharedStage: 'in_progress', change: 'unchanged' },
      { statusId: 'done', legacyStage: 'done', sharedStage: 'done', change: 'unchanged' },
      { statusId: 'joint', legacyStage: null, sharedStage: 'in_progress', change: 'shared_only' },
      { statusId: 'start', legacyStage: 'todo', sharedStage: 'todo', change: 'unchanged' },
    ]);
  });

  it('keeps a legal default and reports an invalid one', () => {
    const impact = statusDefaultImpact(LEGACY, REVISED_SHARED, DEFAULTS);

    expect(impact).toEqual([
      { stage: 'in_progress', statusId: 'dev', state: 'missing_in_shared' },
    ]);

    const valid = statusDefaultImpact(LEGACY, SHARED, DEFAULTS);
    expect(valid).toEqual([
      { stage: 'in_progress', statusId: 'dev', state: 'valid' },
    ]);
  });

  it('uses an existing shared mapping without project-management permission', () => {
    const decision = decideStatusMappingMigration({
      legacy: LEGACY,
      shared: SHARED,
      defaults: DEFAULTS,
    });

    expect(decision).toMatchObject({
      action: 'use_shared',
      requiredPermission: 'team_management',
      effectiveMapping: SHARED,
      draftMapping: null,
    });
    expect(decision.diff).toEqual(statusMappingDiff(LEGACY, SHARED));
    expect(decision.defaultImpact).toEqual(statusDefaultImpact(LEGACY, SHARED, DEFAULTS));
  });

  it('keeps the legacy mapping as an inactive draft when no shared mapping exists', () => {
    const decision = decideStatusMappingMigration({
      legacy: LEGACY,
      shared: null,
      defaults: DEFAULTS,
    });

    expect(decision).toEqual({
      action: 'save_draft',
      requiredPermission: 'team_and_project_management',
      effectiveMapping: null,
      draftMapping: LEGACY,
      diff: [],
      defaultImpact: [],
    });
  });

  it('forces a recompare when a shared mapping appears before a draft is published', () => {
    const decision = decideStatusMappingMigration({
      legacy: LEGACY,
      shared: REVISED_SHARED,
      draft: LEGACY,
      defaults: DEFAULTS,
    });

    expect(decision).toMatchObject({
      action: 'recompare',
      requiredPermission: 'team_management',
      effectiveMapping: REVISED_SHARED,
      draftMapping: null,
    });
    expect(decision.defaultImpact).toEqual([
      { stage: 'in_progress', statusId: 'dev', state: 'missing_in_shared' },
    ]);
  });

  it('lets an explicit status win even when the team default is no longer valid', () => {
    const decision = decideStatusMappingMigration({
      legacy: LEGACY,
      shared: REVISED_SHARED,
      defaults: DEFAULTS,
    });

    const target = resolveStatusTarget({
      mapping: decision.effectiveMapping!,
      stage: 'in_progress',
      explicitStatusId: 'joint',
      teamDefaultStatusId: 'dev',
    });

    expect(target).toEqual({
      statusId: 'joint',
      stage: 'in_progress',
      source: 'explicit',
    });
  });
});

describe('Teambition status mapping migration service', () => {
  const INSTANCE = 'instance-a';
  const ORG_ID = 'org-a';
  const PROJECT_ID = 'project-a';
  const TEAM_A = 'team-a';
  const TEAM_B = 'team-b';
  const FIXED_NOW = 1_700_000_000_000;

  const directories: string[] = [];

  afterEach(() => {
    for (const directory of directories.splice(0)) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  function callerFor(teamId: string): TeambitionCaller {
    return { instanceId: INSTANCE, userKey: `user-key-${teamId}`, teamId };
  }

  function contextFor(
    teamId: string,
    statusMap: Record<string, string>,
  ): TeambitionStatusMappingContext {
    return {
      memhubUserId: `usr-${teamId}`,
      canManage: true,
      managementSource: 'page',
      scope: {
        organizationId: ORG_ID,
        projectId: PROJECT_ID,
        statusMap,
      },
    };
  }

  function accessFor(
    teamId: string,
    statusIds: string[],
  ): TeambitionAuthorizedAccess {
    const workflowId = `workflow-${PROJECT_ID}`;
    return {
      caller: callerFor(teamId),
      memhubUserId: `usr-${teamId}`,
      scope: {
        instanceId: INSTANCE,
        teamId,
        memhubUserId: `usr-${teamId}`,
        organizationId: ORG_ID,
        projectIds: [PROJECT_ID],
        statusMap: {},
      },
      query: {
        listTasks: async (
          projectId: string,
          page?: { pageSize?: number; pageToken?: string },
        ) => {
          expect(projectId).toBe(PROJECT_ID);
          expect(page).toEqual({ pageSize: 50 });
          return {
            items: [{
              id: 'task-1',
              projectId: PROJECT_ID,
              content: 'Status mapping migration task',
              note: null,
              startDate: null,
              dueDate: null,
              updated: '2026-12-24T01:00:00.000Z',
              executorId: null,
              isArchived: false,
              isDone: false,
              tfsId: statusIds[0] ?? null,
              uniqueId: 'T-1',
              ancestorIds: [],
            }],
            nextPageToken: null,
            hasMore: false,
            truncated: false,
            pages: 1,
          };
        },
      },
      authorization: {
        tbUserId: `tb-${teamId}`,
      },
      write: true,
      callTool: async () => ({}),
      projectAllowed: (projectId: string) => {
        expect(projectId).toBe(PROJECT_ID);
      },
      callReadTool: async (tool: string, args: Record<string, unknown>) => {
        if (tool === 'teambition.project.query') {
          expect(args).toEqual({ projectId: PROJECT_ID });
          return {
            structuredContent: {
              result: [{
                id: PROJECT_ID,
                organizationId: ORG_ID,
                name: 'Project A',
                isArchived: false,
                isSuspended: false,
              }],
            },
          };
        }
        expect(tool).toBe('teambition.task.tfs-query');
        expect(args).toEqual({ taskId: 'task-1' });
        return {
          structuredContent: {
            code: 200,
            result: statusIds.map((statusId) => ({
              id: statusId,
              taskflowId: workflowId,
              isDeleted: false,
              kind: 'normal',
              name: statusId,
            })),
          },
        };
      },
      assertGrantUnchanged: () => undefined,
      assertSourceUnchanged: () => undefined,
    } as unknown as TeambitionAuthorizedAccess;
  }

  function createService(
    statusIds: string[],
    options: { revokeTeamManagementOnSecondRead?: boolean } = {},
  ) {
    const directory = mkdtempSync(join(tmpdir(), 'tb64-migration-service-'));
    directories.push(directory);
    const store = new FileTeambitionStatusMappingStore(
      join(directory, 'status-mapping.json'),
    );
    let contextReadCount = 0;
    const service = new PanelTeambitionStatusMappingService({
      store,
      context: async (caller) => {
        const canManage = !options.revokeTeamManagementOnSecondRead || contextReadCount === 0;
        contextReadCount += 1;
        return {
          ...contextFor(caller.teamId, {}),
          canManage,
        };
      },
      access: async (caller) => accessFor(caller.teamId, statusIds),
      projectEligibilityVerifier: createTeambitionProjectEligibilityVerifier(),
      now: () => FIXED_NOW,
    });
    return { service, store };
  }

  it('keeps two teams’ drafts separate before any shared mapping is published', async () => {
    const { service } = createService(['start', 'dev', 'joint', 'done', 'cancelled']);
    const teamAMap = { start: 'todo', dev: 'in_progress', done: 'done', cancelled: 'cancelled' };
    const teamBMap = { start: 'todo', joint: 'in_progress', done: 'done', cancelled: 'cancelled' };

    const stagedA = await service.stageMigrationDraft({
      instanceId: INSTANCE,
      teamId: TEAM_A,
      organizationId: ORG_ID,
      projectId: PROJECT_ID,
      deploymentStatusMap: teamAMap,
      requestId: 'draft-team-a',
    });
    const stagedB = await service.stageMigrationDraft({
      instanceId: INSTANCE,
      teamId: TEAM_B,
      organizationId: ORG_ID,
      projectId: PROJECT_ID,
      deploymentStatusMap: teamBMap,
      requestId: 'draft-team-b',
    });

    expect(stagedA).toMatchObject({
      state: 'draft',
      draft_status_map: teamAMap,
    });
    expect(stagedB).toMatchObject({
      state: 'draft',
      draft_status_map: teamBMap,
    });

    const replayA = await service.stageMigrationDraft({
      instanceId: INSTANCE,
      teamId: TEAM_A,
      organizationId: ORG_ID,
      projectId: PROJECT_ID,
      deploymentStatusMap: teamAMap,
      requestId: 'draft-team-a',
    });
    expect(replayA).toMatchObject({ state: 'draft', draft_status_map: teamAMap });

    const readBackA = await service.viewForMigration({
      instanceId: INSTANCE,
      teamId: TEAM_A,
      organizationId: ORG_ID,
      projectId: PROJECT_ID,
    });
    expect(readBackA).toMatchObject({
      state: 'draft',
      status_map: {},
      draft_status_map: teamAMap,
      deployment_status_map: teamAMap,
    });
  });

  it('rejects publication when team management is revoked after live checks', async () => {
    const { service, store } = createService(
      ['start', 'dev', 'joint', 'done', 'cancelled'],
      { revokeTeamManagementOnSecondRead: true },
    );

    await expect(service.publish(callerFor(TEAM_A), {
      expectedRevision: 0,
      requestId: 'publish-revoked-team-admin',
      statusMap: {
        start: 'todo',
        dev: 'in_progress',
        joint: 'in_progress',
        done: 'done',
        cancelled: 'cancelled',
      },
    })).rejects.toMatchObject({ code: 'TB_MANAGEMENT_FORBIDDEN' });
    expect(store.get(INSTANCE, ORG_ID, PROJECT_ID)).toBeNull();
  });

  it('uses the existing shared mapping after another team publishes', async () => {
    const { service } = createService(['start', 'dev', 'joint', 'done', 'cancelled']);
    const teamAMap = { start: 'todo', dev: 'in_progress', done: 'done', cancelled: 'cancelled' };
    const teamBMap = { start: 'todo', joint: 'in_progress', done: 'done', cancelled: 'cancelled' };

    await service.stageMigrationDraft({
      instanceId: INSTANCE,
      teamId: TEAM_A,
      organizationId: ORG_ID,
      projectId: PROJECT_ID,
      deploymentStatusMap: teamAMap,
      requestId: 'draft-team-a',
    });
    await service.stageMigrationDraft({
      instanceId: INSTANCE,
      teamId: TEAM_B,
      organizationId: ORG_ID,
      projectId: PROJECT_ID,
      deploymentStatusMap: teamBMap,
      requestId: 'draft-team-b',
    });

    const published = await service.publish(callerFor(TEAM_A), {
      expectedRevision: 0,
      requestId: 'publish-team-a',
      statusMap: teamAMap,
    });
    expect(published.revision).toBe(1);

    const viewA = await service.viewForMigration({
      instanceId: INSTANCE,
      teamId: TEAM_A,
      organizationId: ORG_ID,
      projectId: PROJECT_ID,
      deploymentStatusMap: teamAMap,
      teamDefaults: { in_progress: 'dev' },
    });
    const viewB = await service.viewForMigration({
      instanceId: INSTANCE,
      teamId: TEAM_B,
      organizationId: ORG_ID,
      projectId: PROJECT_ID,
      deploymentStatusMap: teamBMap,
      teamDefaults: { in_progress: 'joint' },
    });

    expect(viewA).toMatchObject({
      state: 'published',
      revision: 1,
      status_map: teamAMap,
      draft_status_map: null,
    });
    expect(viewB).toMatchObject({
      state: 'published',
      revision: 1,
      status_map: teamAMap,
      draft_status_map: null,
    });
    expect(viewB.invalid_defaults).toEqual([
      {
        stage: 'in_progress',
        status_id: 'joint',
        reason: 'status_not_in_shared_mapping',
      },
    ]);

    const readBackB = await service.viewForMigration({
      instanceId: INSTANCE,
      teamId: TEAM_B,
      organizationId: ORG_ID,
      projectId: PROJECT_ID,
    });
    expect(readBackB).toMatchObject({
      state: 'published',
      revision: 1,
      status_map: teamAMap,
      draft_status_map: null,
      deployment_status_map: teamBMap,
    });
  });

  it('rejects a stale draft commit after another team publishes', async () => {
    const { service } = createService(['start', 'dev', 'joint', 'done', 'cancelled']);
    const teamAMap = { start: 'todo', dev: 'in_progress', done: 'done', cancelled: 'cancelled' };
    const teamBMap = { start: 'todo', joint: 'in_progress', done: 'done', cancelled: 'cancelled' };

    await service.stageMigrationDraft({
      instanceId: INSTANCE,
      teamId: TEAM_A,
      organizationId: ORG_ID,
      projectId: PROJECT_ID,
      deploymentStatusMap: teamAMap,
      requestId: 'draft-team-a',
    });
    await service.stageMigrationDraft({
      instanceId: INSTANCE,
      teamId: TEAM_B,
      organizationId: ORG_ID,
      projectId: PROJECT_ID,
      deploymentStatusMap: teamBMap,
      requestId: 'draft-team-b',
    });
    await service.publish(callerFor(TEAM_A), {
      expectedRevision: 0,
      requestId: 'publish-team-a',
      statusMap: teamAMap,
    });

    await expect(service.validateMigrationCommit({
      instanceId: INSTANCE,
      teamId: TEAM_B,
      organizationId: ORG_ID,
      projectId: PROJECT_ID,
      expectedRevision: 0,
    })).rejects.toMatchObject({ code: 'TB_STATUS_MAPPING_CHANGED' });

    const validatedA = await service.validateMigrationCommit({
      instanceId: INSTANCE,
      teamId: TEAM_A,
      organizationId: ORG_ID,
      projectId: PROJECT_ID,
      expectedRevision: 1,
    });
    expect(validatedA).toMatchObject({
      state: 'published',
      revision: 1,
      status_map: teamAMap,
    });
  });
});
