import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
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

const harnesses: TeambitionHarness[] = [];

afterEach(() => {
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
  body: Record<string, unknown> = {},
): Promise<HttpResult> {
  const response = await fetch(`${baseUrl}${API_PREFIX}/teambition/${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Tdai-Service-Id': INSTANCE,
      'X-Tdai-User-Key': user === 'a' ? 'key-a' : 'key-b',
    },
    body: JSON.stringify({ team_id: TEAM, ...body }),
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
  return { response, body: parsed };
}

async function migrateToPage(baseUrl: string): Promise<Record<string, any>> {
  const migrated = await postTeambition(baseUrl, 'admin/management-migration', 'a', {
    request_id: 'rollback-audit-migration',
    target_project_id: PROJECT,
    expected_organization_id: ORG,
    expected_project_ids: [PROJECT],
    confirmed_removed_project_ids: [],
    expected_status_mapping_revision: 0,
    pending_write_confirmation_ids: [],
  });
  expect(migrated.response.status).toBe(200);
  return migrated.body.data!;
}

function rollbackInput(
  preview: Record<string, any>,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  const projectChecks = (preview.project_checks ?? []) as Array<{ project_id?: string }>;
  return {
    request_id: 'rollback-audit-commit',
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

async function createPendingComment(
  baseUrl: string,
): Promise<{ taskId: string; externalId: string; requestId: string }> {
  const externalId = 'task-rollback-pending';
  const bound = await postTeambition(baseUrl, 'bind', 'a', {
    agent_id: 'agent-a',
    project_id: PROJECT,
    external_id: externalId,
    updated: DEFAULT_UPDATED,
  });
  expect(bound.response.status).toBe(200);
  const taskId = bound.body.data!.task_id as string;

  const context = await postTeambition(baseUrl, 'context', 'a', {
    agent_id: 'agent-a',
    task_id: taskId,
    session_id: 'rollback-audit-session',
  });
  expect(context.response.status).toBe(200);

  const prepared = await postTeambition(baseUrl, 'issue', 'a', {
    operation: 'prepare',
    agent_id: 'agent-a',
    teambition: {
      project_id: PROJECT,
      external_id: externalId,
    },
    issue: {
      kind: 'enhancement',
      triage: 'ready-for-agent',
      stage: 'todo',
      acceptance: [{ text: 'Rollback pending write audit', done: false }],
    },
    request_id: 'rollback-audit-prepare',
  });
  expect(prepared.response.status).toBe(200);
  const revision = prepared.body.data!.work_item.revision as number;

  const requestId = 'rollback-pending-write';
  const harness = harnesses[0]!;
  harness.failNext.set('teambition.task.comment', 'timeout');
  const comment = await postTeambition(baseUrl, 'issue', 'a', {
    operation: 'comment',
    agent_id: 'agent-a',
    task_id: taskId,
    body: 'rollback pending write',
    expected_revision: revision,
    teambition: { updated: DEFAULT_UPDATED },
    request_id: requestId,
  });
  expect(comment.response.status).toBe(409);
  expect(comment.body.message).toBe('TB_WRITE_INDETERMINATE');
  return { taskId, externalId, requestId };
}

function activityCallsForTask(
  harness: TeambitionHarness,
  externalId: string,
): number {
  return harness.mcpCalls.filter((call) =>
    call.tool === 'teambition.task.activity' && call.args.taskId === externalId
  ).length;
}

function commentWriteCallsForTask(
  harness: TeambitionHarness,
  externalId: string,
): number {
  return harness.mcpCalls.filter((call) =>
    call.tool === 'teambition.task.comment' && call.args.taskId === externalId
  ).length;
}

describe('Teambition management rollback audit', () => {
  it('binds preview confirmation IDs to reconciled pending-write impact', async () => {
    const h = createTeambitionHarness({
      scopes: [{
        teamId: TEAM,
        organizationId: ORG,
        projectIds: [PROJECT],
        statusMap: { start: 'todo', done: 'done' },
      }],
      writeEnabled: true,
      sharedTasks: [
        taskFixture({ id: 'task-rollback-pending', projectId: PROJECT, tfsId: 'start' }),
      ],
    });
    harnesses.push(h);
    const { baseUrl } = await h.startServer({ authorize: ['a'] });
    const pending = await createPendingComment(baseUrl);
    await migrateToPage(baseUrl);

    const beforePreview = activityCallsForTask(h, pending.externalId);
    const preview = await postTeambition(
      baseUrl,
      'admin/management-rollback/preview',
      'a',
    );
    expect(preview.response.status).toBe(200);
    const projectCheck = preview.body.data!.project_checks![0]!;
    const pendingWrite = projectCheck.pending_writes![0]!;
    expect(pendingWrite).toMatchObject({
      request_id: pending.requestId,
      operation: 'comment',
      task_id: pending.taskId,
      agent_id: 'agent-a',
      user_id: 'usr-a',
      state: 'indeterminate',
      reconciliation: { state: 'unknown', reason: 'not_found' },
    });
    expect(projectCheck).toMatchObject({
      active_claims: [],
      old_session_count: 1,
    });
    const confirmationId = pendingWrite.confirmation_id as string;
    expect(confirmationId).toBeTruthy();
    expect(confirmationId).not.toBe(pending.requestId);
    expect(activityCallsForTask(h, pending.externalId)).toBe(beforePreview + 1);
  });

  it('persists pending-write confirmation details in rollback audits', async () => {
    const h = createTeambitionHarness({
      scopes: [{
        teamId: TEAM,
        organizationId: ORG,
        projectIds: [PROJECT],
        statusMap: { start: 'todo', done: 'done' },
      }],
      writeEnabled: true,
      sharedTasks: [
        taskFixture({ id: 'task-rollback-pending', projectId: PROJECT, tfsId: 'start' }),
      ],
    });
    harnesses.push(h);
    const { baseUrl } = await h.startServer({ authorize: ['a'] });
    const pending = await createPendingComment(baseUrl);
    await migrateToPage(baseUrl);

    const commentWritesBeforePreview = commentWriteCallsForTask(h, pending.externalId);
    const preview = await postTeambition(
      baseUrl,
      'admin/management-rollback/preview',
      'a',
    );
    expect(preview.response.status).toBe(200);
    const pendingWrite = preview.body.data!.project_checks![0]!.pending_writes![0]!;
    const confirmationId = pendingWrite.confirmation_id as string;
    expect(confirmationId).toBeTruthy();
    expect(commentWriteCallsForTask(h, pending.externalId)).toBe(commentWritesBeforePreview);

    const beforeCommit = activityCallsForTask(h, pending.externalId);
    const commentWritesBeforeCommit = commentWriteCallsForTask(h, pending.externalId);
    const reason = 'Remote read-back is still unknown; administrator confirms rollback risk.';
    const rollback = await postTeambition(baseUrl, 'admin/management-rollback', 'a', {
      ...rollbackInput(preview.body.data!, {
        request_id: 'rollback-audit-commit',
      }),
      pending_write_confirmation_ids: [confirmationId],
      pending_write_reason: reason,
    });
    expect(rollback.response.status).toBe(200);
    expect(rollback.body.data!.audit).toMatchObject({
      request_id: 'rollback-audit-commit',
      action: 'rollback_management',
      result: 'applied',
      pending_write_reason: reason,
      pending_write_confirmations: [
        expect.objectContaining({
          project_id: PROJECT,
          confirmation_id: confirmationId,
          confirmation_request_id: 'rollback-audit-commit',
          reason,
          pending_writes: [
            expect.objectContaining({
              request_id: pending.requestId,
              operation: 'comment',
              task_id: pending.taskId,
              state: 'indeterminate',
              reconciliation: { state: 'unknown', reason: 'not_found' },
            }),
          ],
        }),
      ],
    });

    const auditText = JSON.stringify(rollback.body.data!.audit);
    expect(auditText).not.toContain('tbUserId');
    expect(auditText).not.toContain('"tb-a"');
    expect(auditText).not.toContain('access_token');
    expect(auditText).not.toContain('rollback pending write');
    expect(activityCallsForTask(h, pending.externalId)).toBe(beforeCommit + 2);
    expect(commentWriteCallsForTask(h, pending.externalId)).toBe(commentWritesBeforeCommit);
  });

  it('keeps rollback replay available to managers and rejects it after privilege loss', async () => {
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
    h.teamOwnerUserId = 'usr-b';
    const { baseUrl } = await h.startServer({ authorize: ['a', 'b'] });
    await migrateToPage(baseUrl);

    const preview = await postTeambition(
      baseUrl,
      'admin/management-rollback/preview',
      'a',
    );
    expect(preview.response.status).toBe(200);
    const input = rollbackInput(preview.body.data!, {
      request_id: 'rollback-replay-request',
    });
    const rollback = await postTeambition(baseUrl, 'admin/management-rollback', 'a', input);
    expect(rollback.response.status).toBe(200);
    expect(rollback.body.data!.audit).toMatchObject({
      request_id: 'rollback-replay-request',
      result: 'applied',
    });

    const replay = await postTeambition(baseUrl, 'admin/management-rollback', 'a', input);
    expect(replay.response.status).toBe(200);
    expect(replay.body.data!.audit).toMatchObject({
      request_id: 'rollback-replay-request',
      result: 'applied',
    });

    const configurationPath = h.config.configurationStorePath;
    const configurationBeforePrivilegeLoss = readFileSync(configurationPath, 'utf8');
    const metaCallsBeforeDemotion = h.metaCalls.length;
    h.memberRoles.set('usr-a', 'member');
    const demoted = await postTeambition(baseUrl, 'admin/management-rollback', 'a', input);
    expect(demoted.response.status).toBe(403);
    expect(demoted.body.message).toBe('TB_MANAGEMENT_FORBIDDEN');
    const demotionMetaCalls = h.metaCalls.slice(metaCallsBeforeDemotion);
    expect(demotionMetaCalls.some((call) =>
      call.action === 'team/get' && call.userKey === 'key-a'
    )).toBe(true);
    expect(demotionMetaCalls.some((call) =>
      call.action === 'team-member/get' &&
      call.userKey === 'key-a' &&
      call.body.user_id === 'usr-a'
    )).toBe(true);
    expect(readFileSync(configurationPath, 'utf8')).toBe(configurationBeforePrivilegeLoss);
    const failureAudits = readFileSync(`${configurationPath}.failures.jsonl`, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(failureAudits.at(-1)).toMatchObject({
      requestId: input.request_id,
      action: 'rollback_management',
      errorCode: 'TB_MANAGEMENT_FORBIDDEN',
    });

    h.teamOwnerUserId = 'usr-a';
    h.memberRoles.set('usr-b', 'member');
    const member = await postTeambition(baseUrl, 'admin/management-rollback', 'b', input);
    expect(member.response.status).toBe(403);
    expect(member.body.message).toBe('TB_MANAGEMENT_FORBIDDEN');
    expect(readFileSync(configurationPath, 'utf8')).toBe(configurationBeforePrivilegeLoss);
  });

  it('rejects commits after deployment scope changes or incomplete project confirmation', async () => {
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
    const { baseUrl } = await h.startServer({ authorize: ['a'] });
    await migrateToPage(baseUrl);

    const oldPreview = await postTeambition(
      baseUrl,
      'admin/management-rollback/preview',
      'a',
    );
    expect(oldPreview.response.status).toBe(200);
    const oldInput = rollbackInput(oldPreview.body.data!);

    const changedScopes = [{
      teamId: TEAM,
      organizationId: ORG,
      projectIds: [PROJECT, 'project-b'],
      defaultProjectId: 'project-b',
      statusMap: { start: 'todo' },
    }];
    h.restart({
      scopes: changedScopes,
      writeEnabled: true,
    });
    const { baseUrl: restartedBaseUrl } = await h.startServer({ authorize: ['a'] });

    const stale = await postTeambition(
      restartedBaseUrl,
      'admin/management-rollback',
      'a',
      oldInput,
    );
    expect(stale.response.status).toBe(409);
    expect(stale.body.message).toBe('TB_DEPLOYMENT_SCOPE_CHANGED');

    const currentPreview = await postTeambition(
      restartedBaseUrl,
      'admin/management-rollback/preview',
      'a',
    );
    expect(currentPreview.response.status).toBe(200);
    const unconfirmed = await postTeambition(
      restartedBaseUrl,
      'admin/management-rollback',
      'a',
      rollbackInput(currentPreview.body.data!, {
        confirmed_project_ids: [PROJECT],
      }),
    );
    expect(unconfirmed.response.status).toBe(409);
    expect(unconfirmed.body.message).toBe('TB_ROLLBACK_PROJECTS_UNCONFIRMED');

    const status = await postTeambition(restartedBaseUrl, 'admin/status', 'a');
    expect(status.response.status).toBe(200);
    expect(status.body.data).toMatchObject({
      management_source: 'page',
      configuration_revision: 1,
      default_project_id: PROJECT,
    });
  });
});
