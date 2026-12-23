import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import type { PanelDeps } from '../../src/panel/panel-deps.js';
import { registerTeambitionChangePreviewRoutes } from '../../src/panel/http/routes/teambition-change-preview.js';
import {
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
const OLD_SESSION = 'handoff-old-a';
const CHOICE_SESSION = 'handoff-choice-a';
const TASK_ID = /^task-tb-[0-9a-f]{32}$/;
const TB_WRITE_TOOLS = /^teambition\.task\.(create|update|update-status|comment|dependency-create|attachment-upload)$/;

function mountChangeRoutes(created: TeambitionHarness): void {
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
  created.app.route('/api/v1', api);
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
      resolve(code === 'EPERM' || code === 'EACCES' ? `loopback listening is blocked here (${code})` : String(err));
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

describe('Teambition Panel change driven MCP and Hooks handoff', () => {
  let blocked: string | null = null;
  let harness: TeambitionHarness | undefined;
  let connectionFile = '';

  beforeAll(async () => {
    blocked = (await loopbackPermission()) ?? pythonAvailable();
    if (blocked) return;

    const created = createTeambitionHarness({
      scopes: [],
      writeEnabled: true,
      sharedTasks: [
        taskFixture({ id: 'task-leave', projectId: PROJECT, tfsId: 'start' }),
        taskFixture({ id: 'task-target', projectId: TARGET_PROJECT, tfsId: 'start' }),
      ],
    });
    harness = created;
    mountChangeRoutes(created);

    const candidate = await created.startCandidate('a', PROJECT, { organizationId: ORG });
    await created.callback(candidate);
    const confirmed = await created.post('admin/candidates/confirm', 'a', {
      candidate_id: candidate.candidateId,
      version: candidate.version,
    });
    expect(confirmed.response.status).toBe(200);
    const activated = await created.post('admin/activation/activate', 'a', {
      candidate_id: candidate.candidateId,
      version: candidate.version,
      expected_revision: 0,
    });
    expect(activated.response.status).toBe(200);
    await created.callback(await created.start('a'));

    const target = await created.post('admin/change/target', 'a', {
      target_project_id: TARGET_PROJECT,
    });
    if (target.response.status === 404) {
      blocked = 'T10/T11 admin/change/target is not merged in this worktree';
      return;
    }
    expect(target.response.status).toBe(200);

    connectionFile = join(created.directory, 'connection-cross-client.json');
    await created.startServer({ connectionFile });
  });

  afterAll(async () => {
    if (!harness) return;
    await harness.closeServer();
    harness.dispose();
  });

  it('keeps old bindings historical and requires explicit selection after change, disconnect, and reconnect', async (ctx) => {
    if (blocked) return ctx.skip(blocked);
    const created = harness!;
    const probeEnvironment = {
      TB_INITIAL_EXTERNAL_ID: 'task-leave',
      TB_TARGET_PROJECT_ID: TARGET_PROJECT,
      TB_TARGET_EXTERNAL_ID: 'task-target',
    };

    const initial = await runProbe(connectionFile, 'a', 'handoff-bind', {
      ...probeEnvironment,
      TB_SESSION_ID: OLD_SESSION,
    });
    const bound = step(initial, 'bind');
    expect(bound.ok, bound.error).toBe(true);
    expect(bound.task_id).toMatch(TASK_ID);
    expect(bound.external).toMatchObject({
      project_id: PROJECT,
      external_id: 'task-leave',
    });
    const oldTaskId = bound.task_id as string;

    async function currentRevision(): Promise<number> {
      const status = await created.post('admin/status', 'a', {});
      expect(status.response.status).toBe(200);
      const revision = status.body.data?.configuration_revision;
      expect(typeof revision).toBe('number');
      return revision as number;
    }

    async function confirmation(projectId: string): Promise<string> {
      const preview = await created.post('admin/change/preview', 'a', { project_id: projectId });
      expect(preview.response.status).toBe(200);
      const confirmationId = preview.body.data?.confirmation?.id;
      expect(typeof confirmationId).toBe('string');
      const confirmed = await created.post('admin/change/confirm', 'a', {
        project_id: projectId,
        confirmation_id: confirmationId,
      });
      expect(confirmed.response.status).toBe(200);
      return confirmationId as string;
    }

    const beforeRevision = await currentRevision();
    const changeConfirmation = await confirmation(PROJECT);
    const changed = await created.post('admin/change/apply', 'a', {
      project_id: PROJECT,
      target_project_id: TARGET_PROJECT,
      confirmation_id: changeConfirmation,
      expected_revision: beforeRevision,
    });
    expect(changed.response.status).toBe(200);
    const changedData = changed.body.data!;
    expect(changedData.default_project_id).toBe(TARGET_PROJECT);
    expect(changedData.task_source).toBe('teambition');
    expect(changedData.association_generation).toBeGreaterThan(changedData.invalidated_association_generation);
    expect(changedData.session_handoff).toMatchObject({
      required: true,
      selection_required: true,
      historical_context_available: true,
    });

    const writeCallsBeforeGuard = created.mcpCalls.filter((call) => TB_WRITE_TOOLS.test(call.tool)).length;
    const changedGuard = await runProbe(connectionFile, 'a', 'handoff-guard', {
      ...probeEnvironment,
      TB_SESSION_ID: OLD_SESSION,
    });
    const changedContext = step(changedGuard, 'old_context');
    expect(changedContext.ok).toBe(false);
    expect(sourceChanged(changedContext.error)).toBe(true);
    const changedUpdate = step(changedGuard, 'old_update');
    expect(changedUpdate.ok).toBe(false);
    expect(sourceChanged(changedUpdate.error)).toBe(true);
    const changedMemory = step(changedGuard, 'hook_save_v2');
    expect(changedMemory.ok).toBe(false);
    expect(sourceChanged(changedMemory.error)).toBe(true);
    expect(created.mcpCalls.filter((call) => TB_WRITE_TOOLS.test(call.tool))).toHaveLength(writeCallsBeforeGuard);

    const deferred = await runProbe(connectionFile, 'a', 'handoff-defer', {
      ...probeEnvironment,
      TB_SESSION_ID: CHOICE_SESSION,
    });
    for (const item of deferred.steps) {
      expect(item, `${item.step}: ${item.error ?? ''}`).toMatchObject({ ok: true });
    }
    expect(step(deferred, 'defer').task_selection_deferred).toBe(true);
    expect(step(deferred, 'context').task_id).toBeNull();
    const deferredMemory = step(deferred, 'hook_save_v2');
    expect(deferredMemory.target).toBeNull();
    const deferredKernelCalls = created.kernelCalls.filter((call) => (
      call.path === '/v3/conversation/add'
      && Array.isArray(call.body.messages)
      && call.body.messages.some((message) => (message as { content?: unknown }).content === 'deferred memory')
    ));
    expect(deferredKernelCalls).toHaveLength(1);
    expect(deferredKernelCalls[0]!.body.task_id).toBeUndefined();

    const rebound = await runProbe(connectionFile, 'a', 'handoff-rebind', {
      ...probeEnvironment,
      TB_SESSION_ID: CHOICE_SESSION,
    });
    for (const item of rebound.steps) {
      expect(item, `${item.step}: ${item.error ?? ''}`).toMatchObject({ ok: true });
    }
    expect(step(rebound, 'rebind').external).toMatchObject({
      project_id: TARGET_PROJECT,
      external_id: 'task-target',
    });
    const reboundTaskId = step(rebound, 'rebind').task_id as string;
    const reboundMemory = step(rebound, 'hook_save_v2');
    expect(reboundMemory.target).toBe(reboundTaskId);
    const reboundKernelCalls = created.kernelCalls.filter((call) => (
      call.path === '/v3/conversation/add'
      && Array.isArray(call.body.messages)
      && call.body.messages.some((message) => (message as { content?: unknown }).content === 'rebound memory')
    ));
    expect(reboundKernelCalls).toHaveLength(1);
    expect(reboundKernelCalls[0]!.body.task_id).toBe(reboundTaskId);
    expect(reboundKernelCalls[0]!.body.task_id).not.toBe(oldTaskId);
    expect(step(rebound, 'context').teambition_project_id).toBe(TARGET_PROJECT);

    const revisionAfterChange = await currentRevision();
    const disconnectConfirmation = await confirmation(TARGET_PROJECT);
    const disconnected = await created.post('admin/change/disconnect', 'a', {
      project_id: TARGET_PROJECT,
      confirmation_id: disconnectConfirmation,
      expected_revision: revisionAfterChange,
    });
    expect(disconnected.response.status).toBe(200);
    const disconnectedData = disconnected.body.data!;
    expect(disconnectedData.task_source).toBe('native');
    expect(disconnectedData.default_project_id).toBeUndefined();
    expect(disconnectedData.association_generation).toBeGreaterThan(disconnectedData.invalidated_association_generation);

    const disconnectedGuard = await runProbe(connectionFile, 'a', 'handoff-guard', {
      ...probeEnvironment,
      TB_SESSION_ID: OLD_SESSION,
    });
    const disconnectedContext = step(disconnectedGuard, 'old_context');
    expect(disconnectedContext.ok, disconnectedContext.error).toBe(true);
    expect(disconnectedContext.task_id).toBe(oldTaskId);
    expect(disconnectedContext.task_source).toBe('native');
    expect(disconnectedContext.handoff).toMatchObject({
      required: true,
      task_id: oldTaskId,
      historical_context_available: true,
      selection_required: true,
      write_blocked: true,
    });
    const disconnectedUpdate = step(disconnectedGuard, 'old_update');
    expect(disconnectedUpdate.ok).toBe(false);
    expect(sourceChanged(disconnectedUpdate.error)).toBe(true);
    const disconnectedMemory = step(disconnectedGuard, 'hook_save_v2');
    expect(disconnectedMemory.ok).toBe(false);
    expect(sourceChanged(disconnectedMemory.error)).toBe(true);

    const revisionAfterDisconnect = await currentRevision();
    const reconnectCandidate = await created.startCandidate('a', PROJECT, { organizationId: ORG });
    await created.callback(reconnectCandidate);
    const reconnectConfirmed = await created.post('admin/candidates/confirm', 'a', {
      candidate_id: reconnectCandidate.candidateId,
      version: reconnectCandidate.version,
    });
    expect(reconnectConfirmed.response.status).toBe(200);
    const reconnected = await created.post('admin/activation/activate', 'a', {
      candidate_id: reconnectCandidate.candidateId,
      version: reconnectCandidate.version,
      expected_revision: revisionAfterDisconnect,
    });
    expect(reconnected.response.status).toBe(200);
    const reconnectedData = reconnected.body.data!;
    expect(reconnectedData.default_project_id).toBe(PROJECT);
    expect(reconnectedData.association_generation).toBeGreaterThan(disconnectedData.association_generation);

    const reconnectGuard = await runProbe(connectionFile, 'a', 'handoff-guard', {
      ...probeEnvironment,
      TB_SESSION_ID: OLD_SESSION,
    });
    const reconnectContext = step(reconnectGuard, 'old_context');
    expect(reconnectContext.ok).toBe(false);
    expect(reconnectContext.error).toContain('TB_ASSOCIATION_GENERATION_CHANGED');
    const reconnectUpdate = step(reconnectGuard, 'old_update');
    expect(reconnectUpdate.ok).toBe(false);
    expect(reconnectUpdate.error).toContain('TB_ASSOCIATION_GENERATION_CHANGED');
    const reconnectMemory = step(reconnectGuard, 'hook_save_v2');
    expect(reconnectMemory.ok).toBe(false);
    expect(reconnectMemory.error).toContain('TB_ASSOCIATION_GENERATION_CHANGED');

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
    expect(bindings.length).toBeGreaterThan(0);
    expect(bindings.some((row) => JSON.parse(row.data).task_id === oldTaskId)).toBe(true);
    const writes = historyStep.writes as Array<{ id: string }>;
    expect(writes.map((row) => row.id)).not.toContain('handoff-old-memory');
    expect(readFileSync(created.bindingPath, 'utf8')).toContain(oldTaskId);
  }, 90_000);
});
