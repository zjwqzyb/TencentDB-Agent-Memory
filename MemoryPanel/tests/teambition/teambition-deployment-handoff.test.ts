import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
): Promise<{ response: Response; body: { data?: Record<string, unknown> } | null }> {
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
    return { response, body: JSON.parse(text) as { data?: Record<string, unknown> } };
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
});
