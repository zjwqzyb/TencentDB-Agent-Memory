import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { PanelTeambitionTeamScope } from '../../src/panel/config/panel-config.js';
import { loadTeambitionMigrationStore } from '../../src/panel/teambition/migration-store.js';
import type { TeambitionMigrationLink } from '../../src/panel/teambition/migration-store.js';
import {
  DEFAULT_UPDATED,
  createTeambitionHarness,
  taskFixture,
  type HarnessUser,
  type TeambitionHarness,
} from './harness.js';

type WorkflowFixture = {
  panel: {
    instance_id: string;
    team_id: string;
    organization_id: string;
    project_id: string;
  };
  workflow: {
    status_map: Record<string, string>;
    expected_stage_candidates: Record<string, string[]>;
    default_status: { stage: string; status_id: string };
    explicit_status: { stage: string; status_id: string };
    invalid_status: string;
  };
  permission_matrix: Array<{
    name: string;
    user: HarnessUser;
    team_role: 'admin' | 'member';
    project_state?: 'archived' | 'wrong_organization';
    token_scopes?: string[];
    token_lifetime_seconds?: number;
    token_refresh?: boolean;
    advance_seconds?: number;
    expected: {
      status: number;
      error_codes?: string[];
    };
  }>;
  migration_sample: {
    file: string;
    row_count: number;
    real_export_required_env: string[];
  };
};

const fixtureUrl = new URL(
  '../../../docs/qa/teambition/fixtures/workflow-fixture.json',
  import.meta.url,
);
const fixture = JSON.parse(readFileSync(fixtureUrl, 'utf8')) as WorkflowFixture;
const migrationUrl = new URL(
  `./${fixture.migration_sample.file}`,
  fixtureUrl,
);
const migrationPath = fileURLToPath(migrationUrl);
const { instance_id: INSTANCE, team_id: TEAM, organization_id: ORG, project_id: PROJECT } =
  fixture.panel;

const harnesses: TeambitionHarness[] = [];

function fixtureScope(): PanelTeambitionTeamScope {
  return {
    teamId: TEAM,
    organizationId: ORG,
    projectIds: [PROJECT],
    defaultProjectId: PROJECT,
  };
}

async function activate(h: TeambitionHarness): Promise<void> {
  const candidate = await h.startCandidate('a', PROJECT, { organizationId: ORG });
  await h.callback(candidate);
  const confirmed = await h.post('admin/candidates/confirm', 'a', {
    candidate_id: candidate.candidateId,
    version: candidate.version,
  });
  expect(confirmed.response.status).toBe(200);
  const activated = await h.post('admin/activation/activate', 'a', {
    candidate_id: candidate.candidateId,
    version: candidate.version,
    expected_revision: 0,
  });
  expect(activated.response.status).toBe(200);
}

async function createActivatedHarness(): Promise<TeambitionHarness> {
  const h = createTeambitionHarness({
    scopes: [],
    writeEnabled: true,
  });
  harnesses.push(h);
  await activate(h);
  await h.callback(await h.start('a'));
  for (const taskList of h.tasks.values()) {
    for (const task of taskList) task.projectId = PROJECT;
  }
  h.setAvailableStatuses('task-tb-a', Object.keys(fixture.workflow.status_map));
  h.setAvailableStatuses('task-tb-b', Object.keys(fixture.workflow.status_map));
  return h;
}

afterEach(() => {
  for (const h of harnesses.splice(0)) h.dispose();
});

describe('Teambition workflow fixture', () => {
  it('loads the synthetic 66-row migration sample through the production importer', () => {
    const rows = JSON.parse(readFileSync(migrationUrl, 'utf8')) as TeambitionMigrationLink[];
    expect(rows).toHaveLength(fixture.migration_sample.row_count);
    for (const [index, row] of rows.entries()) {
      expect(row.memhubTaskId).toBe(`task-legacy-fixture-${String(index + 1).padStart(4, '0')}`);
      expect(row.tbTaskId).toBe(`tb-task-fixture-${String(index + 1).padStart(4, '0')}`);
    }

    const store = loadTeambitionMigrationStore(migrationPath, new Map([
      [TEAM, fixtureScope()],
    ]));
    expect(store.size).toBe(fixture.migration_sample.row_count);
    expect(store.get(TEAM, rows[0]!.memhubTaskId)).toEqual(rows[0]);
    expect(store.get(TEAM, 'task-legacy-fixture-9999')).toBeNull();
    expect(store.get('team-other', rows[0]!.memhubTaskId)).toBeNull();
    expect(fixture.migration_sample.real_export_required_env).toEqual([
      'TEAMBITION_MIGRATION_REAL_FILE',
      'TEAMBITION_MIGRATION_REAL_SCOPES',
    ]);
  });

  it('enforces the fixture permission matrix for shared mapping publication', async () => {
    for (const permissionCase of fixture.permission_matrix) {
      const h = await createActivatedHarness();
      h.memberRoles.set(`usr-${permissionCase.user}`, permissionCase.team_role);
      if (permissionCase.project_state === 'archived') {
        h.projects.set(PROJECT, {
          name: 'Project Fixture',
          isArchived: true,
          isSuspended: false,
        });
      } else if (permissionCase.project_state === 'wrong_organization') {
        h.projectQueryMode = 'wrong-organization';
      }

      if (permissionCase.user === 'b') {
        if (permissionCase.token_scopes) h.setTokenScopes(permissionCase.token_scopes);
        if (permissionCase.token_lifetime_seconds !== undefined) {
          h.setTokenLifetime(
            permissionCase.token_lifetime_seconds,
            permissionCase.token_refresh ?? true,
          );
        }
        await h.callback(await h.start('b'));
        if (permissionCase.advance_seconds) {
          h.advance(permissionCase.advance_seconds * 1_000);
        }
      }

      const publish = await h.post('admin/status-mapping/publish', permissionCase.user, {
        expected_revision: 0,
        request_id: `workflow-fixture-${permissionCase.name}`,
        status_map: fixture.workflow.status_map,
      });
      expect(publish.response.status, permissionCase.name).toBe(permissionCase.expected.status);
      if (permissionCase.expected.error_codes) {
        expect(permissionCase.expected.error_codes, permissionCase.name)
          .toContain(publish.body.message);
      }

      const view = await h.post('status-mapping', 'a', {});
      expect(view.response.status, permissionCase.name).toBe(200);
      expect(view.body.data, permissionCase.name).toMatchObject({
        published: permissionCase.expected.status === 200,
        revision: permissionCase.expected.status === 200 ? 1 : 0,
        status_map: permissionCase.expected.status === 200
          ? fixture.workflow.status_map
          : {},
      });
    }
  });

  it('verifies workflow mapping, defaults, ambiguity, explicit target, and cancelled blockers', async () => {
    const h = await createActivatedHarness();
    const published = await h.post('admin/status-mapping/publish', 'a', {
      expected_revision: 0,
      request_id: 'workflow-fixture-publish',
      status_map: fixture.workflow.status_map,
    });
    expect(published.response.status).toBe(200);

    const mapping = await h.post('status-mapping', 'a', {});
    expect(mapping.body.data).toMatchObject({
      project_id: PROJECT,
      published: true,
      revision: 1,
      status_map: fixture.workflow.status_map,
    });

    const defaultSet = await h.post('admin/status-defaults', 'a', {
      stage: fixture.workflow.default_status.stage,
      status_id: fixture.workflow.default_status.status_id,
    });
    expect(defaultSet.response.status).toBe(200);
    const defaults = await h.post('status-defaults', 'a', {});
    expect(defaults.response.status).toBe(200);
    const stages = defaults.body.data!.stages as Array<{
      stage: string;
      candidates: string[];
      default_status_id: string | null;
      default_effective: boolean;
      resolution: string;
    }>;
    const stageByName = Object.fromEntries(stages.map((stage) => [stage.stage, stage]));
    expect(stageByName).toMatchObject(
      Object.fromEntries(Object.entries(fixture.workflow.expected_stage_candidates).map(
        ([stage, candidates]) => [stage, { candidates }],
      )),
    );
    expect(stages.find((stage) => stage.stage === 'in_progress')).toMatchObject({
      default_status_id: fixture.workflow.default_status.status_id,
      default_effective: true,
      resolution: 'team_default',
    });

    const clearDefault = await h.post('admin/status-defaults/clear', 'a', {
      stage: 'in_progress',
    });
    expect(clearDefault.response.status).toBe(200);
    const cleared = await h.post('status-defaults', 'a', {});
    const clearedStages = cleared.body.data!.stages as typeof stages;
    expect(clearedStages.find((stage) => stage.stage === 'in_progress')).toMatchObject({
      default_status_id: null,
      default_effective: false,
      resolution: 'ambiguous',
    });

    h.setTaskStatus('task-tb-a', { tfsId: 'status-ready' });
    h.setAvailableStatuses('task-tb-a', ['status-dev', 'status-joint']);
    const bound = await h.post('bind', 'a', {
      agent_id: 'agent-a',
      project_id: PROJECT,
      external_id: 'task-tb-a',
      updated: DEFAULT_UPDATED,
    });
    expect(bound.response.status).toBe(200);
    const taskId = bound.body.data!.task_id as string;
    const prepared = await h.post('issue', 'a', {
      operation: 'prepare',
      agent_id: 'agent-a',
      task_id: taskId,
      issue: {
        kind: 'enhancement',
        triage: 'ready-for-agent',
        stage: 'todo',
        acceptance: [{ text: 'Fixture acceptance', done: false }],
      },
      request_id: 'workflow-fixture-prepare',
    });
    expect(prepared.response.status).toBe(200);
    const before = await h.post('issue', 'a', {
      operation: 'get',
      agent_id: 'agent-a',
      task_id: taskId,
    });
    const updated = await h.post('issue', 'a', {
      operation: 'update',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: before.body.data!.work_item.revision,
      teambition: { updated: before.body.data!.external.updated },
      issue: {
        stage: fixture.workflow.explicit_status.stage,
        status_id: fixture.workflow.explicit_status.status_id,
      },
      request_id: 'workflow-fixture-explicit-update',
    });
    expect(updated.response.status).toBe(200);
    const afterUpdate = await h.post('issue', 'a', {
      operation: 'get',
      agent_id: 'agent-a',
      task_id: taskId,
    });
    expect(afterUpdate.body.data!.external.tfs_id).toBe(
      fixture.workflow.explicit_status.status_id,
    );
    expect(afterUpdate.body.data!.work_item.stage).toBe(
      fixture.workflow.explicit_status.stage,
    );

    const invalid = await h.post('issue', 'a', {
      operation: 'update',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: afterUpdate.body.data!.work_item.revision,
      teambition: { updated: afterUpdate.body.data!.external.updated },
      issue: {
        stage: fixture.workflow.explicit_status.stage,
        status_id: fixture.workflow.invalid_status,
      },
      request_id: 'workflow-fixture-invalid-update',
    });
    expect(invalid.response.status).toBe(409);
    expect(invalid.body.message).toBe('TB_STATUS_TARGET_INVALID');

    const main = taskFixture({
      id: 'fixture-main',
      projectId: PROJECT,
      content: 'Fixture main task',
      tfsId: 'status-ready',
    });
    const blocker = taskFixture({
      id: 'fixture-blocker',
      projectId: PROJECT,
      content: 'Fixture blocker task',
      tfsId: 'status-ready',
    });
    h.upsertTask(main);
    h.upsertTask(blocker);
    h.dependencies.set(main.id, new Set([blocker.id]));
    const boundMain = await h.post('bind', 'a', {
      agent_id: 'agent-a',
      project_id: PROJECT,
      external_id: main.id,
      updated: DEFAULT_UPDATED,
    });
    expect(boundMain.response.status).toBe(200);
    const preparedMain = await h.post('issue', 'a', {
      operation: 'prepare',
      agent_id: 'agent-a',
      task_id: boundMain.body.data!.task_id,
      issue: {
        kind: 'enhancement',
        triage: 'ready-for-agent',
        stage: 'todo',
        acceptance: [{ text: 'Blocked acceptance', done: false }],
      },
      request_id: 'workflow-fixture-prepare-main',
    });
    expect(preparedMain.response.status).toBe(200);

    h.setTaskStatus(blocker.id, { tfsId: 'status-cancelled', isDone: false });
    const cancelledClaim = await h.post('issue', 'a', {
      operation: 'claim',
      agent_id: 'agent-a',
      task_id: boundMain.body.data!.task_id,
      expected_revision: 0,
      request_id: 'workflow-fixture-claim-cancelled',
    });
    expect(cancelledClaim.response.status).toBe(409);
    expect(cancelledClaim.body.message).toBe('TB_NOT_READY');
    expect(cancelledClaim.body.data!.reasons).toContain('blocker_cancelled');

    h.setTaskStatus(blocker.id, { tfsId: 'status-done', isDone: true });
    const readyClaim = await h.post('issue', 'a', {
      operation: 'claim',
      agent_id: 'agent-a',
      task_id: boundMain.body.data!.task_id,
      expected_revision: 0,
      request_id: 'workflow-fixture-claim-ready',
    });
    expect(readyClaim.response.status).toBe(200);
  });
});
