import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { teambitionTaskId } from '../../src/panel/teambition/binding-store.js';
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
const TASK_ID = /^task-tb-[0-9a-f]{32}$/;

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

// The harness HTTP server runs in this process, so the probe must never block
// the event loop (spawnSync would stall every Panel request it makes).
function runProbe(
  connectionFile: string,
  user: HarnessUser,
  scenario: string,
  taskId?: string,
): Promise<ProbeResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'python3',
      [PROBE, connectionFile, user, scenario, ...(taskId ? [taskId] : [])],
      { env: { ...process.env, PYTHONIOENCODING: 'utf-8' }, stdio: ['ignore', 'pipe', 'pipe'] },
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

describe('Teambition harness over real HTTP with the Python MCP adapter', () => {
  let blocked: string | null = null;
  let harness: TeambitionHarness | undefined;
  let connectionFile = '';
  let baseUrl = '';
  let sharedTaskId = '';

  beforeAll(async () => {
    blocked = (await loopbackPermission()) ?? pythonAvailable();
    if (blocked) return;
    harness = createTeambitionHarness({
      sharedTasks: [taskFixture({ id: 'task-shared', content: 'Shared task title', note: 'Shared task body' })],
    });
    connectionFile = join(harness.directory, 'connection.json');
    baseUrl = (await harness.startServer({ connectionFile, authorize: ['a', 'b'] })).baseUrl;
  });

  afterAll(async () => {
    if (!harness) return;
    await harness.closeServer();
    harness.dispose();
  });

  it('binds through project_session end to end: server.py -> project_api.py -> Panel -> simulated TB', async (ctx) => {
    if (blocked) return ctx.skip(blocked);
    const result = await runProbe(connectionFile, 'a', 'full');
    for (const item of result.steps) expect(item, `${item.step}: ${item.error ?? ''}`).toMatchObject({ ok: true });

    expect(step(result, 'projects').project_count).toBe(1);
    expect(step(result, 'tasks_page_1')).toMatchObject({ count: 1, next: '1', complete: false });
    expect(step(result, 'tasks_page_2')).toMatchObject({ count: 1, next: null, complete: true });

    const bound = step(result, 'bind');
    expect(bound.task_id).toMatch(TASK_ID);
    expect(bound).toMatchObject({
      title: 'Shared task title',
      description: 'Shared task body',
      source_type: 'external',
      remote_changed: false,
      external: {
        provider: 'teambition',
        project_id: PROJECT,
        external_id: 'task-shared',
        updated: '2026-12-17T00:00:00.000Z',
      },
      assets: [],
    });
    expect(bound.asset_errors).toBeNull();
    const context = step(result, 'context');
    expect(context.task_id).toBe(bound.task_id);
    expect(context.title).toBe('Shared task title');
    expect(context.remote_changed).toBe(false);
    sharedTaskId = bound.task_id as string;

    expect(harness!.mcpCalls.some((call) => call.token === 'access-a' && call.tool === 'teambition.task.query')).toBe(true);
    const stored = readFileSync(harness!.bindingPath, 'utf8');
    expect(stored).toContain(sharedTaskId);
    expect(stored).toContain('"tbUserId": "tb-a"');
    expect(stored).not.toContain('Shared task title');
    expect(stored).not.toContain('Shared task body');
    expect(readFileSync(harness!.grantPath, 'utf8')).not.toContain('Shared task');
  });

  it('rejects an unbound task_id, then maps the same TB task to the same team-level id for the second user', async (ctx) => {
    if (blocked) return ctx.skip(blocked);
    const rejected = await runProbe(connectionFile, 'b', 'select', sharedTaskId);
    const select = step(rejected, 'select_by_task_id');
    expect(select.ok).toBe(false);
    expect(select.error).toContain('TB_AGENT_NOT_BOUND');

    const result = await runProbe(connectionFile, 'b', 'full');
    for (const item of result.steps) expect(item, `${item.step}: ${item.error ?? ''}`).toMatchObject({ ok: true });
    const bound = step(result, 'bind');
    expect(bound.task_id).toBe(sharedTaskId);
    expect(step(result, 'context').task_id).toBe(sharedTaskId);

    const stored = JSON.parse(readFileSync(harness!.bindingPath, 'utf8')) as {
      bindings: Array<{ taskId: string; links: Array<{ userId: string; agentId: string; tbUserId: string }> }>;
    };
    expect(stored.bindings).toHaveLength(1);
    expect(stored.bindings[0]!.taskId).toBe(sharedTaskId);
    expect(stored.bindings[0]!.links).toHaveLength(2);
    expect(stored.bindings[0]!.links.map((link) => [link.userId, link.agentId, link.tbUserId]).sort()).toEqual([
      ['usr-a', 'agent-a', 'tb-a'],
      ['usr-b', 'agent-b', 'tb-b'],
    ]);
  });

  it('blocks context after the personal grant is removed while the other member stays connected', async (ctx) => {
    if (blocked) return ctx.skip(blocked);
    expect(sharedTaskId).toMatch(TASK_ID);
    const before = harness!.mcpCalls.length;
    const response = await fetch(`${baseUrl}${API_PREFIX}/teambition/disconnect`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Tdai-Service-Id': INSTANCE,
        'X-Tdai-User-Key': 'key-a',
      },
      body: JSON.stringify({ team_id: TEAM }),
    });
    expect(response.status).toBe(200);
    expect(((await response.json()) as { data: { connected: boolean } }).data.connected).toBe(false);

    const revoked = await runProbe(connectionFile, 'a', 'context');
    const context = step(revoked, 'context');
    expect(context.ok).toBe(false);
    expect(context.error).toContain('TB_NOT_CONNECTED');
    const taskReads = harness!.mcpCalls.slice(before).filter((call) => call.tool === 'teambition.task.query');
    expect(taskReads).toHaveLength(0);

    const other = await runProbe(connectionFile, 'b', 'context');
    const otherContext = step(other, 'context');
    expect(otherContext.ok).toBe(true);
    expect(otherContext.task_id).toBe(sharedTaskId);
    expect(harness!.mcpCalls.slice(before).some((call) => call.token === 'access-b' && call.tool === 'teambition.task.query')).toBe(true);
  });

  it('routes a page-activated team through the Python adapter and isolates a disconnected member', async (ctx) => {
    if (blocked) return ctx.skip(blocked);
    const pageHarness = createTeambitionHarness({
      scopes: [],
      writeEnabled: true,
      attachmentWriteEnabled: true,
      sharedTasks: [taskFixture({
        id: 'task-shared',
        content: 'Page-managed shared task',
        note: 'Page-managed shared task body',
      })],
    });
    try {
      const pending = await pageHarness.startCandidate('a', PROJECT, { organizationId: ORG });
      await pageHarness.callback(pending);
      const confirmed = await pageHarness.post('admin/candidates/confirm', 'a', {
        candidate_id: pending.candidateId,
        version: pending.version,
      });
      expect(confirmed.response.status).toBe(200);
      const activated = await pageHarness.post('admin/activation/activate', 'a', {
        candidate_id: pending.candidateId,
        version: pending.version,
        expected_revision: 0,
      });
      expect(activated.response.status).toBe(200);

      const pageConnectionFile = join(pageHarness.directory, 'connection-page.json');
      const pageBaseUrl = (
        await pageHarness.startServer({ connectionFile: pageConnectionFile, authorize: ['b'] })
      ).baseUrl;

      const unauthorized = await runProbe(pageConnectionFile, 'a', 'full');
      const projects = step(unauthorized, 'projects');
      expect(projects.ok).toBe(false);
      expect(projects.error).toContain('TB_NOT_CONNECTED');

      const memberB = await runProbe(pageConnectionFile, 'b', 'full');
      for (const item of memberB.steps) {
        expect(item, `b ${item.step}: ${item.error ?? ''}`).toMatchObject({ ok: true });
      }

      await pageHarness.callback(await pageHarness.start('a'));
      // The failed full probe leaves the real persisted session at
      // agent_task_select. Resume reads that state instead of clearing it.
      const resumed = await runProbe(pageConnectionFile, 'a', 'resume');
      for (const item of resumed.steps) {
        expect(item, `a resume ${item.step}: ${item.error ?? ''}`).toMatchObject({ ok: true });
      }
      const existingStatus = step(resumed, 'existing_status');
      expect(existingStatus.state).toBe('agent_task_select');
      const boundTaskId = step(resumed, 'resume_bind').task_id;
      expect(boundTaskId).toMatch(TASK_ID);

      const before = pageHarness.mcpCalls.length;
      const disconnected = await fetch(`${pageBaseUrl}${API_PREFIX}/teambition/disconnect`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Tdai-Service-Id': INSTANCE,
          'X-Tdai-User-Key': 'key-a',
        },
        body: JSON.stringify({ team_id: TEAM }),
      });
      expect(disconnected.status).toBe(200);
      expect(((await disconnected.json()) as { data: { connected: boolean } }).data.connected).toBe(false);

      const revoked = await runProbe(pageConnectionFile, 'a', 'context');
      const revokedContext = step(revoked, 'context');
      expect(revokedContext.ok).toBe(false);
      expect(revokedContext.error).toContain('TB_NOT_CONNECTED');
      expect(pageHarness.mcpCalls.slice(before).filter((call) => call.token === 'access-a')).toHaveLength(0);

      const other = await runProbe(pageConnectionFile, 'b', 'context');
      const otherContext = step(other, 'context');
      expect(otherContext.ok).toBe(true);
      expect(otherContext.task_id).toBe(boundTaskId);
      expect(pageHarness.mcpCalls.slice(before).some((call) => call.token === 'access-b')).toBe(true);
    } finally {
      await pageHarness.closeServer();
      pageHarness.dispose();
    }
  });
});

describe('Teambition historical task-* resolution over real HTTP with the Python MCP adapter', () => {
  const LEGACY = 'task-legacyhttp01';
  const UNMAPPED = 'task-legacymissing';
  let blocked: string | null = null;
  let harness: TeambitionHarness | undefined;
  let connectionFile = '';
  let migrationDirectory = '';

  beforeAll(async () => {
    blocked = (await loopbackPermission()) ?? pythonAvailable();
    if (blocked) return;
    migrationDirectory = mkdtempSync(join(tmpdir(), 'panel-teambition-legacy-'));
    const migrationPath = join(migrationDirectory, 'migration-links.json');
    writeFileSync(migrationPath, JSON.stringify([
      { teamId: TEAM, organizationId: ORG, projectId: PROJECT, memhubTaskId: LEGACY, tbTaskId: 'task-shared' },
    ]), 'utf8');
    harness = createTeambitionHarness({
      scopes: [{ teamId: TEAM, organizationId: ORG, projectIds: [PROJECT], defaultProjectId: PROJECT }],
      sharedTasks: [taskFixture({ id: 'task-shared', content: 'Shared task title', note: 'Shared task body' })],
      migrationPath,
    });
    connectionFile = join(harness.directory, 'connection-legacy.json');
    await harness.startServer({ connectionFile, authorize: ['a'] });
    // The adapter reads the default project from Panel status. No local
    // teambition_project_id is written into the installed client profiles.
  });

  afterAll(async () => {
    if (harness) {
      await harness.closeServer();
      harness.dispose();
    }
    if (migrationDirectory) rmSync(migrationDirectory, { recursive: true, force: true });
  });

  it('rejects a historical ID without a mapping before anything is bound, with no native fallback', async (ctx) => {
    if (blocked) return ctx.skip(blocked);
    const before = harness!.mcpCalls.length;
    const result = await runProbe(connectionFile, 'a', 'legacy-unmapped', UNMAPPED);
    expect(step(result, 'confirm_assets')).toMatchObject({ ok: true });
    expect(step(result, 'select_team')).toMatchObject({ ok: true });
    const select = step(result, 'select_legacy');
    expect(select.ok).toBe(false);
    expect(select.error).toContain('TB_LEGACY_TASK_NOT_MAPPED');
    expect(step(result, 'status')).toMatchObject({
      ok: true,
      task_id: null,
      state: 'agent_task_select',
      task_source: 'teambition',
    });
    expect(harness!.mcpCalls.slice(before).filter((call) => call.tool === 'teambition.task.query')).toHaveLength(0);
    expect(existsSync(harness!.bindingPath)).toBe(false);
  });

  it('routes a historical ID through resolve -> context -> get to one stable TB task and keeps the legacy ID for traceability', async (ctx) => {
    if (blocked) return ctx.skip(blocked);
    const expectedTaskId = teambitionTaskId({
      instanceId: INSTANCE,
      teamId: TEAM,
      organizationId: ORG,
      projectId: PROJECT,
      externalId: 'task-shared',
    });
    const before = harness!.mcpCalls.length;
    const result = await runProbe(connectionFile, 'a', 'legacy', LEGACY);
    for (const item of result.steps) expect(item, `${item.step}: ${item.error ?? ''}`).toMatchObject({ ok: true });

    const select = step(result, 'select_legacy');
    expect(select.task_id).toBe(expectedTaskId);
    expect(select).toMatchObject({
      source_type: 'external',
      remote_changed: false,
      task_source: 'teambition',
      teambition_project_id: PROJECT,
    });
    expect(select.external).toMatchObject({
      provider: 'teambition',
      project_id: PROJECT,
      external_id: 'task-shared',
      legacy_task_id: LEGACY,
    });

    const context = step(result, 'context');
    expect(context.task_id).toBe(expectedTaskId);
    expect(context.title).toBe('Shared task title');
    expect(context.remote_changed).toBe(false);
    expect(context.external).toMatchObject({ project_id: PROJECT, external_id: 'task-shared' });

    const get = step(result, 'get_legacy');
    expect(get.task_id).toBe(expectedTaskId);
    expect(get).toMatchObject({
      title: 'Shared task title',
      source_type: 'external',
      read_only: true,
      external: { provider: 'teambition', project_id: PROJECT, external_id: 'task-shared' },
    });

    // resolve read the mapped task itself before linking; context and get read it again.
    // Every read targets the mapped Teambition task, never a native row.
    const reads = harness!.mcpCalls
      .slice(before)
      .filter((call) => call.tool === 'teambition.task.query')
      .map((call) => call.args.taskId);
    expect(reads.length).toBeGreaterThanOrEqual(3);
    expect(new Set(reads)).toEqual(new Set(['task-shared']));

    const stored = JSON.parse(readFileSync(harness!.bindingPath, 'utf8')) as {
      bindings: Array<{ taskId: string; externalId: string; legacyTaskIds?: string[]; links: unknown[] }>;
    };
    expect(stored.bindings).toHaveLength(1);
    expect(stored.bindings[0]).toMatchObject({
      taskId: expectedTaskId,
      externalId: 'task-shared',
      legacyTaskIds: [LEGACY],
    });
    expect(stored.bindings[0]!.links).toHaveLength(1);
    expect(readFileSync(harness!.bindingPath, 'utf8')).not.toContain('Shared task');
  });
});
