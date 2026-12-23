import {
  DEFAULT_UPDATED,
  INSTANCE,
  ORG,
  PROJECT,
  TEAM,
  createTeambitionHarness,
  taskFixture,
  type TeambitionHarness,
} from '../harness.js';

const REMOVED_PROJECT = 'project-b';
const PENDING_EXTERNAL_ID = 'task-audit-pending';
const CLAIM_EXTERNAL_ID = 'task-audit-release';

interface ApiResult {
  status: number;
  message?: string;
  data?: Record<string, unknown>;
}

function result(call: {
  response: Response;
  body: { message?: string; data?: Record<string, unknown> };
}): ApiResult {
  return {
    status: call.response.status,
    message: call.body.message,
    data: call.body.data,
  };
}

function nested(value: unknown, path: string[]): unknown {
  return path.reduce<unknown>((current, key) => {
    if (current && typeof current === 'object' && key in current) {
      return (current as Record<string, unknown>)[key];
    }
    return undefined;
  }, value);
}

function firstPendingWrite(preview: Record<string, unknown> | undefined): Record<string, unknown> {
  const checks = (preview?.project_checks ?? []) as Array<Record<string, unknown>>;
  for (const check of checks) {
    const writes = (check.pending_writes ?? []) as Array<Record<string, unknown>>;
    if (writes[0]) return writes[0];
  }
  throw new Error('No pending write was returned by preview');
}

function redactionCheck(text: string): {
  passed: boolean;
  forbidden_terms: string[];
} {
  const forbiddenTerms = [
    'access_token',
    'refresh_token',
    'client_secret',
    'authorization_code',
    'oauth_code',
    'tbUserId',
    'tb-a',
    'tb-b',
  ];
  const hits = forbiddenTerms.filter((term) => text.includes(term));
  return { passed: hits.length === 0, forbidden_terms: hits };
}

async function createUnknownMigrationWrite(
  harness: TeambitionHarness,
): Promise<Record<string, unknown>> {
  const bound = await harness.post('bind', 'a', {
    agent_id: 'agent-a',
    project_id: REMOVED_PROJECT,
    external_id: PENDING_EXTERNAL_ID,
    updated: DEFAULT_UPDATED,
  });
  const taskId = nested(bound.body.data, ['task_id']);
  if (typeof taskId !== 'string') throw new Error('Pending task bind did not return task_id');

  const prepared = await harness.post('issue', 'a', {
    operation: 'prepare',
    agent_id: 'agent-a',
    teambition: { project_id: REMOVED_PROJECT, external_id: PENDING_EXTERNAL_ID },
    issue: {
      kind: 'enhancement',
      triage: 'ready-for-agent',
      stage: 'todo',
      acceptance: [{ text: 'Audit sample pending write', done: false }],
    },
    request_id: 'audit-prepare-001',
  });
  const revision = nested(prepared.body.data, ['work_item', 'revision']);

  harness.failNext.set('teambition.task.comment', 'timeout');
  const comment = await harness.post('issue', 'a', {
    operation: 'comment',
    agent_id: 'agent-a',
    task_id: taskId,
    body: 'Synthetic comment for indeterminate-write audit',
    expected_revision: revision,
    teambition: { updated: DEFAULT_UPDATED },
    request_id: 'audit-pending-comment-001',
  });

  return {
    bind_status: bound.response.status,
    prepare_status: prepared.response.status,
    task_id: taskId,
    work_item_revision_before_comment: revision,
    comment_status: comment.response.status,
    comment_error: comment.body.message,
    request_id: 'audit-pending-comment-001',
  };
}

async function createReleaseAudit(
  harness: TeambitionHarness,
): Promise<Record<string, unknown>> {
  const prepared = await harness.post('issue', 'a', {
    operation: 'prepare',
    agent_id: 'agent-a',
    teambition: { project_id: PROJECT, external_id: CLAIM_EXTERNAL_ID },
    issue: {
      kind: 'enhancement',
      triage: 'ready-for-agent',
      stage: 'todo',
      acceptance: [{ text: 'Audit sample claim release', done: false }],
    },
    request_id: 'audit-prepare-release-001',
  });
  const taskId = nested(prepared.body.data, ['task_id']);
  const revisionBefore = nested(prepared.body.data, ['work_item', 'revision']);

  const claim = await harness.post('issue', 'a', {
    operation: 'claim',
    agent_id: 'agent-a',
    task_id: taskId,
    expected_revision: revisionBefore,
    request_id: 'audit-claim-001',
  });
  const revisionAfterClaim = nested(claim.body.data, ['work_item', 'revision']);

  const releaseReason = 'Synthetic administrator handover for audit sampling';
  const release = await harness.post('issue', 'b', {
    operation: 'release',
    agent_id: 'agent-b',
    task_id: taskId,
    expected_revision: revisionAfterClaim,
    request_id: 'audit-force-release-001',
    reason: releaseReason,
  });

  return {
    task_id: taskId,
    request_id: 'audit-force-release-001',
    claim_request_id: 'audit-claim-001',
    work_item_revision_before_claim: revisionBefore,
    work_item_revision_after_claim: revisionAfterClaim,
    work_item_revision_after_release: nested(release.body.data, ['work_item', 'revision']),
    claim_status: claim.response.status,
    release_status: release.response.status,
    release_role: nested(release.body.data, ['trace', 'claims', '0', 'release', 'role']),
    release_reason: releaseReason,
    task_stage_after_release: nested(release.body.data, ['work_item', 'stage']),
    external_is_done_after_release: nested(release.body.data, ['external', 'is_done']),
    trace_release_user: nested(release.body.data, ['trace', 'claims', '0', 'release', 'user_id']),
    trace_release_agent: nested(release.body.data, ['trace', 'claims', '0', 'release', 'agent_id']),
  };
}

async function main(): Promise<void> {
  const migrationHarness = createTeambitionHarness({
    instanceId: INSTANCE,
    teamId: TEAM,
    scopes: [{
      teamId: TEAM,
      organizationId: ORG,
      projectIds: [PROJECT, REMOVED_PROJECT],
      defaultProjectId: REMOVED_PROJECT,
      statusMap: { start: 'todo', done: 'done' },
    }],
    writeEnabled: true,
    sharedTasks: [
      taskFixture({ id: PENDING_EXTERNAL_ID, projectId: REMOVED_PROJECT, tfsId: 'start' }),
    ],
  });

  const releaseHarness = createTeambitionHarness({
    instanceId: INSTANCE,
    teamId: TEAM,
    scopes: [{
      teamId: TEAM,
      organizationId: ORG,
      projectIds: [PROJECT],
      statusMap: { start: 'todo', done: 'done' },
    }],
    writeEnabled: true,
    sharedTasks: [
      taskFixture({ id: CLAIM_EXTERNAL_ID, projectId: PROJECT, tfsId: 'start' }),
    ],
  });

  try {
    await migrationHarness.callback(await migrationHarness.start('a'));
    await releaseHarness.callback(await releaseHarness.start('a'));
    await releaseHarness.callback(await releaseHarness.start('b'));

    const pending = await createUnknownMigrationWrite(migrationHarness);

    const migrationPreview = await migrationHarness.post(
      'admin/management-migration/preview',
      'a',
      { target_project_id: PROJECT },
    );
    const migrationPending = firstPendingWrite(migrationPreview.body.data);
    const migrationConfirmationId = migrationPending.confirmation_id;
    if (typeof migrationConfirmationId !== 'string') {
      throw new Error('Migration preview did not return a confirmation_id');
    }

    const migration = await migrationHarness.post('admin/management-migration', 'a', {
      request_id: 'audit-migration-001',
      target_project_id: PROJECT,
      expected_organization_id: ORG,
      expected_project_ids: [PROJECT, REMOVED_PROJECT],
      confirmed_removed_project_ids: [REMOVED_PROJECT],
      expected_status_mapping_revision: 0,
      pending_write_confirmation_ids: [migrationConfirmationId],
      pending_write_reason: 'Synthetic pending write remains unknown after reconciliation.',
    });

    const rollbackPreview = await migrationHarness.post(
      'admin/management-rollback/preview',
      'a',
      {},
    );
    const rollbackPending = firstPendingWrite(rollbackPreview.body.data);
    const rollbackConfirmationId = rollbackPending.confirmation_id;
    if (typeof rollbackConfirmationId !== 'string') {
      throw new Error('Rollback preview did not return a confirmation_id');
    }

    const rollbackData = rollbackPreview.body.data ?? {};
    const deployment = (rollbackData.deployment ?? {}) as Record<string, unknown>;
    const projectChecks = (rollbackData.project_checks ?? []) as Array<Record<string, unknown>>;
    const rollbackInput = {
      request_id: 'audit-rollback-001',
      expected_revision: rollbackData.configuration_revision,
      expected_migration_request_id: nested(rollbackData, ['migration_marker', 'request_id']),
      expected_organization_id: deployment.organization_id,
      expected_project_ids: deployment.project_ids,
      expected_default_project_id: deployment.default_project_id,
      expected_status_map: deployment.status_map,
      confirmed_project_ids: projectChecks
        .map((check) => check.project_id)
        .filter((projectId): projectId is string => typeof projectId === 'string'),
      pending_write_confirmation_ids: [rollbackConfirmationId],
      pending_write_reason: 'Synthetic unknown write retained after rollback reconciliation.',
    };
    const rollback = await migrationHarness.post('admin/management-rollback', 'a', rollbackInput);

    migrationHarness.memberRoles.set('usr-b', 'member');
    const forbidden = await migrationHarness.post('admin/management-rollback', 'b', {
      ...rollbackInput,
      request_id: 'audit-unauthorized-rollback-001',
    });

    const release = await createReleaseAudit(releaseHarness);

    const report = {
      environment: {
        instance_id: INSTANCE,
        team_id: TEAM,
        organization_id: ORG,
        project_id: PROJECT,
        removed_project_id: REMOVED_PROJECT,
        source: 'synthetic local Teambition harness',
        loopback_http_used: false,
        synthetic_clock: true,
      },
      unknown_write: pending,
      migration_preview: {
        status: migrationPreview.response.status,
        target_project_id: PROJECT,
        removed_project_ids: migrationPreview.body.data?.removed_project_ids,
        pending_write: migrationPending,
      },
      migration: {
        request_id: 'audit-migration-001',
        status: migration.response.status,
        result: result(migration),
      },
      rollback_preview: {
        status: rollbackPreview.response.status,
        configuration_revision: rollbackData.configuration_revision,
        pending_write: rollbackPending,
      },
      rollback: {
        request_id: 'audit-rollback-001',
        status: rollback.response.status,
        result: result(rollback),
      },
      unauthorized_rollback: {
        request_id: 'audit-unauthorized-rollback-001',
        status: forbidden.response.status,
        message: forbidden.body.message,
      },
      release,
    };

    const reportText = JSON.stringify(report, null, 2);
    const redaction = redactionCheck(reportText);
    if (!redaction.passed) {
      throw new Error(`Audit report contains forbidden terms: ${redaction.forbidden_terms.join(', ')}`);
    }
    console.log(JSON.stringify({ ...report, redaction }, null, 2));
  } finally {
    migrationHarness.dispose();
    releaseHarness.dispose();
  }
}

await main();
