import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PanelDeps } from '../../src/panel/panel-deps.js';
import { registerTeambitionChangePreviewRoutes } from '../../src/panel/http/routes/teambition-change-preview.js';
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

const PROBE = fileURLToPath(new URL('./python_mcp_probe.py', import.meta.url));
const TARGET_PROJECT = 'project-b';
const OLD_SESSION = 'deployment-handoff-old-a';
const CHOICE_SESSION = 'deployment-handoff-choice-a';
const TASK_ID = /^task-tb-[0-9a-f]{32}$/;
const TB_WRITE_TOOLS = /^teambition\.task\.(create|update|update-status|comment|dependency-create|attachment-upload)$/;
let serverBaseUrl = '';

function mountChangePreviewRoutes(created: TeambitionHarness): void {
  const api = new Hono();
  const deps = {
    config: {
      auth: { sessionSecure: true },
      teambition: created.config,
    },
    instanceRegistry: created.instanceRegistry,
    auth: { resolveSession: () => null },
    teambition: created.service,
  } as unknown as PanelDeps;
  registerTeambitionChangePreviewRoutes(api, deps);
  created.app.route(API_PREFIX, api);
}

interface ProbeStep {
  step: string;
  ok: boolean;
  error?: string;
  [key: string]: unknown;
}

interface ProbeResult {
  scenario: string;
  user: string;
  steps: ProbeStep[];
}

async function loopbackPermission(): Promise<string | null> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once('error', (err) => {
      const code = (err as NodeJS.ErrnoException).code ?? '';
      resolve(code === 'EPERM' || code === 'EACCES'
        ? `loopback listening is blocked here (${code})`
        : String(err));
    });
    probe.listen(0, '127.0.0.1', () => probe.close(() => resolve(null)));
  });
}

function pythonAvailable(): string | null {
  const version = spawnSync('python3', ['--version'], { encoding: 'utf8', timeout: 10_000 });
  return version.status === 0 ? null : `python3 is unavailable (${version.stderr?.trim() || version.error})`;
}

function runProbe(
  connectionFile: string,
  user: HarnessUser,
  scenario: string,
  environment: Record<string, string> = {},
): Promise<ProbeResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'python3',
      [PROBE, connectionFile, user, scenario],
      {
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', ...environment },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.on('data', (chunk: string) => { stderr += chunk; });
    const label = `probe ${user}/${scenario}`;
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`${label} timed out\n${stderr}`));
    }, 60_000);
    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`${label} exited with ${code}\n${stderr}`));
        return;
      }
      try {
        resolve(JSON.parse(stdout) as ProbeResult);
      } catch {
        reject(new Error(`${label} printed invalid JSON: ${stdout}\n${stderr}`));
      }
    });
  });
}

function step(result: ProbeResult, name: string): ProbeStep {
  const found = result.steps.find((item) => item.step === name);
  expect(found, `missing step ${name}`).toBeDefined();
  return found!;
}

function sourceChanged(error: string | undefined): boolean {
  return Boolean(
    error &&
    /TB_(CROSS_PROJECT|ASSOCIATION_GENERATION_CHANGED|TASK_SOURCE_CHANGED|BINDING_SOURCE_CHANGED)/.test(error),
  );
}

async function requestMigration(
  path: string,
  body: Record<string, unknown>,
): Promise<{
  response: Response;
  body: { data?: Record<string, unknown>; message?: string; request_id?: string } | null;
}> {
  const response = await fetch(`${serverBaseUrl}${API_PREFIX}/teambition/${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Tdai-Service-Id': INSTANCE,
      'X-Tdai-User-Key': 'key-a',
    },
    body: JSON.stringify({ team_id: TEAM, ...body }),
  });
  const text = await response.text();
  if (!text) return { response, body: null };
  try {
    return {
      response,
      body: JSON.parse(text) as { data?: Record<string, unknown>; message?: string; request_id?: string },
    };
  } catch {
    return { response, body: null };
  }
}

describe('Teambition client routing after deployment handoff', () => {
  let blocked: string | null = null;
  let harness: TeambitionHarness | undefined;
  let connectionFile = '';

  beforeAll(async () => {
    blocked = (await loopbackPermission()) ?? pythonAvailable();
    if (blocked) return;

    const created = createTeambitionHarness({
      scopes: [{
        teamId: TEAM,
        organizationId: ORG,
        projectIds: [PROJECT, TARGET_PROJECT],
        defaultProjectId: PROJECT,
      }],
      writeEnabled: true,
      sharedTasks: [
        taskFixture({ id: 'task-deployment-default', projectId: PROJECT, tfsId: 'start' }),
        taskFixture({ id: 'task-page-selected', projectId: TARGET_PROJECT, tfsId: 'start' }),
      ],
    });
    harness = created;
    mountChangePreviewRoutes(created);
    connectionFile = join(created.directory, 'connection-deployment-handoff.json');
    const started = await created.startServer({ connectionFile, authorize: ['a'] });
    serverBaseUrl = started.baseUrl;
  });

  afterAll(async () => {
    if (!harness) return;
    await harness.closeServer();
    harness.dispose();
  });

  it('keeps page-managed routing authoritative over residual deployment scopes and old bindings historical', async (ctx) => {
    if (blocked) return ctx.skip(blocked);
    const created = harness!;
    const probeEnvironment = {
      TB_INITIAL_EXTERNAL_ID: 'task-deployment-default',
      TB_TARGET_PROJECT_ID: TARGET_PROJECT,
      TB_TARGET_EXTERNAL_ID: 'task-page-selected',
    };

    const initialManagement = await created.post('admin/status', 'a', {});
    expect(initialManagement.response.status).toBe(200);
    expect(initialManagement.body.data).toMatchObject({
      configured: true,
      management_source: 'deployment',
      default_project_id: PROJECT,
    });

    const initial = await runProbe(connectionFile, 'a', 'handoff-bind', {
      ...probeEnvironment,
      TB_SESSION_ID: OLD_SESSION,
    });
    const bound = step(initial, 'bind');
    expect(bound.ok, bound.error).toBe(true);
    expect(bound.task_id).toMatch(TASK_ID);
    expect(bound.external).toMatchObject({
      project_id: PROJECT,
      external_id: 'task-deployment-default',
    });
    const oldTaskId = bound.task_id as string;

    const preview = await requestMigration('admin/management-migration/preview', {
      target_project_id: TARGET_PROJECT,
    });
    expect(
      preview.response.status,
      'T12 requires the real management-migration route; a 404 must fail',
    ).toBe(200);
    expect(preview.body?.data).toMatchObject({
      management_source: 'deployment',
      organization_id: ORG,
      project_ids: [PROJECT, TARGET_PROJECT],
      default_project_id: PROJECT,
      target_project_id: TARGET_PROJECT,
      removed_project_ids: [PROJECT],
    });

    const previewStatus = await created.post('admin/status', 'a', {});
    expect(previewStatus.response.status).toBe(200);
    expect(previewStatus.body.data).toMatchObject({
      management_source: 'deployment',
      default_project_id: PROJECT,
    });

    const statusMapping = preview.body?.data?.status_mapping as { revision?: unknown };
    expect(typeof statusMapping.revision).toBe('number');
    const migrated = await requestMigration('admin/management-migration', {
      request_id: 'deployment-handoff-migration-001',
      target_project_id: TARGET_PROJECT,
      expected_organization_id: ORG,
      expected_project_ids: [PROJECT, TARGET_PROJECT],
      confirmed_removed_project_ids: [PROJECT],
      expected_status_mapping_revision: statusMapping.revision,
      pending_write_confirmation_ids: [],
    });
    expect(migrated.response.status).toBe(200);
    expect(migrated.body?.data).toMatchObject({
      management_source: 'page',
      configuration_revision: 1,
      previous_revision: 0,
      organization_id: ORG,
      project_id: TARGET_PROJECT,
      default_project_id: TARGET_PROJECT,
      allowed_project_ids: [TARGET_PROJECT],
      removed_project_ids: [PROJECT],
      migration_marker: {
        source: 'deployment',
        from_project_ids: [PROJECT, TARGET_PROJECT],
        request_id: 'deployment-handoff-migration-001',
      },
      audit: {
        request_id: 'deployment-handoff-migration-001',
        action: 'migrate_management',
        result: 'applied',
      },
    });

    const pageManagement = await created.post('admin/status', 'a', {});
    expect(pageManagement.response.status).toBe(200);
    expect(pageManagement.body.data).toMatchObject({
      configured: true,
      management_source: 'page',
      configuration_revision: 1,
      default_project_id: TARGET_PROJECT,
    });

    const writeCallsBeforeGuard = created.mcpCalls.filter((call) => TB_WRITE_TOOLS.test(call.tool)).length;
    const guard = await runProbe(connectionFile, 'a', 'handoff-guard', {
      ...probeEnvironment,
      TB_SESSION_ID: OLD_SESSION,
    });
    const oldContext = step(guard, 'old_context');
    expect(oldContext.ok, oldContext.error).toBe(false);
    expect(sourceChanged(oldContext.error)).toBe(true);
    const oldUpdate = step(guard, 'old_update');
    expect(oldUpdate.ok, oldUpdate.error).toBe(false);
    expect(sourceChanged(oldUpdate.error)).toBe(true);
    const oldMemory = step(guard, 'hook_save_v2');
    expect(oldMemory.ok, oldMemory.error).toBe(false);
    expect(sourceChanged(oldMemory.error)).toBe(true);
    expect(created.mcpCalls.filter((call) => TB_WRITE_TOOLS.test(call.tool))).toHaveLength(writeCallsBeforeGuard);

    const rebound = await runProbe(connectionFile, 'a', 'handoff-rebind', {
      ...probeEnvironment,
      TB_SESSION_ID: CHOICE_SESSION,
    });
    for (const item of rebound.steps) {
      expect(item, `${item.step}: ${item.error ?? ''}`).toMatchObject({ ok: true });
    }
    const rebind = step(rebound, 'rebind');
    expect(rebind.external).toMatchObject({
      project_id: TARGET_PROJECT,
      external_id: 'task-page-selected',
    });
    const reboundTaskId = rebind.task_id as string;
    const reboundContext = step(rebound, 'context');
    expect(reboundContext.teambition_project_id).toBe(TARGET_PROJECT);
    const reboundMemory = step(rebound, 'hook_save_v2');
    expect(reboundMemory.target).toBe(reboundTaskId);
    expect(reboundMemory.target).not.toBe(oldTaskId);

    const history = await runProbe(connectionFile, 'a', 'history', {
      TB_SESSION_ID: OLD_SESSION,
    });
    const historyStep = step(history, 'history');
    expect(historyStep.ok).toBe(true);
    expect(historyStep.session).toMatchObject({
      sid: OLD_SESSION,
      task_id: oldTaskId,
    });
    const bindings = historyStep.bindings as Array<{ generation: number; data: string }>;
    expect(bindings.some((row) => JSON.parse(row.data).task_id === oldTaskId)).toBe(true);
    const writes = historyStep.writes as Array<{ id: string }>;
    expect(writes.map((row) => row.id)).not.toContain('handoff-old-memory');
  }, 90_000);

  it('requires explicit management rollback after a disconnected page-managed team', async (ctx) => {
    if (blocked) return ctx.skip(blocked);
    const created = harness!;

    created.restart();
    mountChangePreviewRoutes(created);
    const restartedServer = await created.startServer({ connectionFile });
    serverBaseUrl = restartedServer.baseUrl;
    const pageAfterRestart = await created.post('admin/status', 'a', {});
    expect(pageAfterRestart.response.status).toBe(200);
    expect(pageAfterRestart.body.data).toMatchObject({
      configured: true,
      connected: true,
      management_source: 'page',
      configuration_revision: 1,
      default_project_id: TARGET_PROJECT,
    });

    const restartSession = 'deployment-handoff-restart-a';
    const restartedBinding = await runProbe(connectionFile, 'a', 'handoff-bind', {
      TB_INITIAL_EXTERNAL_ID: 'task-page-selected',
      TB_TARGET_PROJECT_ID: TARGET_PROJECT,
      TB_TARGET_EXTERNAL_ID: 'task-page-selected',
      TB_SESSION_ID: restartSession,
    });
    const restartedBind = step(restartedBinding, 'bind');
    expect(restartedBind.ok, restartedBind.error).toBe(true);
    expect(restartedBind.external).toMatchObject({
      project_id: TARGET_PROJECT,
      external_id: 'task-page-selected',
    });

    async function currentRevision(): Promise<number> {
      const status = await created.post('admin/status', 'a', {});
      expect(status.response.status).toBe(200);
      const revision = status.body.data?.configuration_revision;
      expect(typeof revision).toBe('number');
      return revision as number;
    }

    async function disconnectConfirmation(projectId: string): Promise<string> {
      const preview = await requestMigration('admin/change/preview', { project_id: projectId });
      expect(preview.response.status).toBe(200);
      const confirmationId = preview.body?.data?.confirmation?.id;
      expect(typeof confirmationId).toBe('string');
      const confirmed = await requestMigration('admin/change/confirm', {
        project_id: projectId,
        confirmation_id: confirmationId,
      });
      expect(confirmed.response.status).toBe(200);
      return confirmationId as string;
    }

    const revisionBeforeDisconnect = await currentRevision();
    const confirmationId = await disconnectConfirmation(TARGET_PROJECT);
    const disconnected = await requestMigration('admin/change/disconnect', {
      project_id: TARGET_PROJECT,
      confirmation_id: confirmationId,
      expected_revision: revisionBeforeDisconnect,
    });
    expect(disconnected.response.status).toBe(200);
    expect(disconnected.body.data).toMatchObject({
      configuration_revision: 2,
      previous_revision: 1,
      task_source: 'native',
      grants_removed: 1,
      session_handoff: {
        required: true,
        selection_required: true,
        historical_context_available: true,
        write_binding_policy: 'rebind_required',
      },
      audit: { action: 'disconnect', result: 'applied' },
    });
    expect(disconnected.body.data).not.toHaveProperty('default_project_id');
    expect((await created.post('admin/status', 'a', {})).body.data).toMatchObject({
      configured: false,
      connected: false,
      management_source: 'page',
      configuration_revision: 2,
      default_project_id: null,
    });

    created.restart({
      scopes: [{
        teamId: TEAM,
        organizationId: ORG,
        projectIds: [PROJECT],
        defaultProjectId: PROJECT,
      }],
    });
    mountChangePreviewRoutes(created);
    const residualServer = await created.startServer({ connectionFile });
    serverBaseUrl = residualServer.baseUrl;
    const residualStatus = await created.post('admin/status', 'a', {});
    expect(residualStatus.response.status).toBe(200);
    expect(residualStatus.body.data).toMatchObject({
      configured: false,
      connected: false,
      management_source: 'page',
      configuration_revision: 2,
      default_project_id: null,
    });
    const nativeWrite = await created.app.request(`${API_PREFIX}/meta/issue/create`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Tdai-Service-Id': INSTANCE,
        'X-Tdai-User-Key': 'key-a',
      },
      body: JSON.stringify({ team_id: TEAM, title: 'native after residual deployment restart' }),
    });
    expect(nativeWrite.status).toBe(200);

    created.memberRoles.set('usr-b', 'member');
    const memberPreview = await created.post('admin/management-rollback/preview', 'b', {});
    expect(memberPreview.response.status).toBe(403);
    expect(memberPreview.body.message).toBe('TB_MANAGEMENT_FORBIDDEN');

    const rollbackPreview = await requestMigration('admin/management-rollback/preview', {});
    expect(
      rollbackPreview.response.status,
      'T13 requires the real management-rollback route; a 404 must fail',
    ).toBe(200);
    const previewData = rollbackPreview.body?.data ?? {};
    expect(previewData).toMatchObject({
      management_source: 'page',
      page_state: 'disconnected',
      configuration_revision: 2,
      migration_marker: {
        source: 'deployment',
        from_project_ids: [PROJECT, TARGET_PROJECT],
        request_id: 'deployment-handoff-migration-001',
      },
      deployment: {
        organization_id: ORG,
        project_ids: [PROJECT],
        default_project_id: PROJECT,
      },
      page_project_id: TARGET_PROJECT,
      page_project_in_deployment_scope: false,
      leaving_project_ids: [TARGET_PROJECT],
      history: {
        old_sessions_preserved: true,
      },
      rollback_available: true,
      blocking: {
        active_claims: false,
        unconfirmed_pending_writes: false,
        configuration_changed: false,
        deployment_scope_changed: false,
      },
    });

    const projectChecks = previewData.project_checks as Array<{ project_id: string }>;
    expect(projectChecks.map((item) => item.project_id).sort()).toEqual([PROJECT, TARGET_PROJECT].sort());
    const nativeChecks = previewData.native_task_checks as {
      claimed: unknown[];
      unclaimed_bound_count: number;
      session_count: number;
    };
    expect(nativeChecks.claimed).toEqual([]);
    expect(nativeChecks.unclaimed_bound_count).toBeGreaterThanOrEqual(0);
    expect(nativeChecks.session_count).toBeGreaterThanOrEqual(0);
    expect(Array.isArray(previewData.default_status_changes)).toBe(true);

    const migrationMarker = previewData.migration_marker as { request_id: string };
    const deployment = previewData.deployment as {
      organization_id: string;
      project_ids: string[];
      default_project_id: string | null;
      status_map: Record<string, string>;
    };
    const confirmedProjectIds = [...new Set([
      ...deployment.project_ids,
      previewData.page_project_id as string,
    ])];
    const rollbackBase = {
      expected_revision: 2,
      expected_migration_request_id: migrationMarker.request_id,
      expected_organization_id: deployment.organization_id,
      expected_project_ids: deployment.project_ids,
      expected_default_project_id: deployment.default_project_id,
      expected_status_map: deployment.status_map,
      pending_write_confirmation_ids: [],
    };

    const stale = await requestMigration('admin/management-rollback', {
      ...rollbackBase,
      request_id: 'deployment-handoff-rollback-stale',
      expected_revision: 1,
      confirmed_project_ids: confirmedProjectIds,
    });
    expect(stale.response.status).toBe(409);
    expect(stale.body?.message).toBe('TB_CONFIGURATION_CHANGED');

    const unconfirmed = await requestMigration('admin/management-rollback', {
      ...rollbackBase,
      request_id: 'deployment-handoff-rollback-unconfirmed',
      confirmed_project_ids: [],
    });
    expect(unconfirmed.response.status).toBe(409);
    expect(unconfirmed.body?.message).toBe('TB_ROLLBACK_PROJECTS_UNCONFIRMED');
    expect((await created.post('admin/status', 'a', {})).body.data).toMatchObject({
      configured: false,
      connected: false,
      management_source: 'page',
      configuration_revision: 2,
      default_project_id: null,
    });

    const rollback = await requestMigration('admin/management-rollback', {
      ...rollbackBase,
      request_id: 'deployment-handoff-rollback-001',
      confirmed_project_ids: confirmedProjectIds,
    });
    expect(rollback.response.status).toBe(200);
    expect(rollback.body?.data).toMatchObject({
      management_source: 'deployment',
      task_source: 'teambition',
      configuration_revision: 3,
      previous_revision: 2,
      invalidated_association_generation: 2,
      organization_id: ORG,
      project_ids: [PROJECT],
      default_project_id: PROJECT,
      grants_removed: 0,
      session_handoff: {
        required: true,
        selection_required: true,
        historical_context_available: true,
        write_binding_policy: 'rebind_required',
      },
      audit: {
        request_id: 'deployment-handoff-rollback-001',
        action: 'rollback_management',
        result: 'applied',
        before_revision: 2,
        after_revision: 3,
      },
    });
    expect(rollback.body?.data?.association_generation).toBeGreaterThan(2);
    expect(JSON.stringify(rollback.body)).not.toMatch(/access-a|refresh-a|authorization_code|refresh_token/i);

    expect((await created.post('admin/status', 'a', {})).body.data).toMatchObject({
      configured: true,
      connected: false,
      management_source: 'deployment',
      configuration_revision: 3,
      default_project_id: PROJECT,
    });
    expect((await created.post('status', 'b', {})).body.data).toMatchObject({
      configured: true,
      connected: false,
    });

    const adminStatusAfterRollback = await created.post('status', 'a', {});
    expect(adminStatusAfterRollback.body.data).toMatchObject({
      configured: true,
      connected: false,
    });
    const pendingAdminAuthorization = await created.start('a');
    await created.callback(pendingAdminAuthorization);

    const rollbackSession = 'deployment-handoff-rollback-a';
    const deploymentBinding = await runProbe(connectionFile, 'a', 'handoff-bind', {
      TB_INITIAL_EXTERNAL_ID: 'task-deployment-default',
      TB_TARGET_PROJECT_ID: PROJECT,
      TB_TARGET_EXTERNAL_ID: 'task-deployment-default',
      TB_SESSION_ID: rollbackSession,
    });
    const deploymentBind = step(deploymentBinding, 'bind');
    expect(deploymentBind.ok, deploymentBind.error).toBe(true);
    expect(deploymentBind.external).toMatchObject({
      project_id: PROJECT,
      external_id: 'task-deployment-default',
    });
    const memberBinding = await runProbe(connectionFile, 'b', 'handoff-bind', {
      TB_INITIAL_EXTERNAL_ID: 'task-deployment-default',
      TB_TARGET_PROJECT_ID: PROJECT,
      TB_TARGET_EXTERNAL_ID: 'task-deployment-default',
      TB_SESSION_ID: 'deployment-handoff-rollback-b',
    });
    const memberBind = step(memberBinding, 'bind');
    expect(memberBind.ok).toBe(false);
    expect(memberBind.error).toMatch(/TB_NOT_CONNECTED|Teambition access rejected/);

    const history = await runProbe(connectionFile, 'a', 'history', {
      TB_SESSION_ID: OLD_SESSION,
    });
    const historyStep = step(history, 'history');
    expect(historyStep.ok).toBe(true);
    expect(historyStep.session).toMatchObject({
      sid: OLD_SESSION,
      task_id: expect.any(String),
    });
    const bindings = historyStep.bindings as Array<{ generation: number; data: string }>;
    expect(bindings.length).toBeGreaterThan(0);
  }, 90_000);
});
