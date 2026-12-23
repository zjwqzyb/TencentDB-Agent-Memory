import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import type { PanelDeps } from '../../src/panel/panel-deps.js';
import { registerTeambitionChangePreviewRoutes } from '../../src/panel/http/routes/teambition-change-preview.js';
import {
  DEFAULT_UPDATED,
  ORG,
  PROJECT,
  TEAM,
  createTeambitionHarness,
  taskFixture,
  type HarnessUser,
  type TeambitionHarness,
} from './harness.js';

const PROBE = fileURLToPath(new URL('./python_mcp_probe.py', import.meta.url));
const SECOND_TEAM = 'team-b';
const TARGET_PROJECT = 'project-b';
const PNG = Buffer.from('89504e470d0a1a0a', 'hex').toString('base64');
const TASK_ID = /^task-tb-[0-9a-f]{32}$/;

interface ProbeStep {
  step: string;
  ok: boolean;
  error?: string;
  [key: string]: unknown;
}

interface ProbeResult {
  scenario: string;
  user: HarnessUser;
  steps: ProbeStep[];
}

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
  session: string,
  externalId: string,
): Promise<ProbeResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'python3',
      [PROBE, connectionFile, user, 'handoff-bind'],
      {
        env: {
          ...process.env,
          PYTHONIOENCODING: 'utf-8',
          TB_SESSION_ID: session,
          TB_INITIAL_EXTERNAL_ID: externalId,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.on('data', (chunk: string) => { stderr += chunk; });
    const label = `probe ${user}/${session}`;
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

function bindStep(result: ProbeResult): ProbeStep {
  const found = result.steps.find((item) => item.step === 'bind');
  expect(found, `missing bind step for ${result.user}: ${JSON.stringify(result.steps)}`).toBeDefined();
  return found!;
}

async function activate(harness: TeambitionHarness, teamId: string): Promise<void> {
  const candidate = await harness.startCandidate('a', PROJECT, { teamId, organizationId: ORG });
  await harness.callback(candidate);
  const confirmed = await harness.post('admin/candidates/confirm', 'a', {
    team_id: teamId,
    candidate_id: candidate.candidateId,
    version: candidate.version,
  });
  expect(confirmed.response.status, confirmed.body.message).toBe(200);
  const activated = await harness.post('admin/activation/activate', 'a', {
    team_id: teamId,
    candidate_id: candidate.candidateId,
    version: candidate.version,
    expected_revision: 0,
  });
  expect(activated.response.status, activated.body.message).toBe(200);
}

async function connect(harness: TeambitionHarness, user: HarnessUser, teamId: string): Promise<void> {
  const callback = await harness.callback(await harness.start(user, teamId));
  expect(callback.headers.get('location')).toBe('/#/?teambition=connected');
}

async function changeTargetProject(harness: TeambitionHarness): Promise<void> {
  const status = await harness.post('admin/status', 'a', {});
  expect(status.response.status).toBe(200);
  const revision = status.body.data?.configuration_revision;
  expect(typeof revision).toBe('number');
  const preview = await harness.post('admin/change/preview', 'a', { project_id: PROJECT });
  expect(preview.response.status, preview.body.message).toBe(200);
  const confirmationId = preview.body.data?.confirmation?.id;
  expect(typeof confirmationId).toBe('string');
  const confirmed = await harness.post('admin/change/confirm', 'a', {
    project_id: PROJECT,
    confirmation_id: confirmationId,
  });
  expect(confirmed.response.status, confirmed.body.message).toBe(200);
  const applied = await harness.post('admin/change/apply', 'a', {
    project_id: PROJECT,
    target_project_id: TARGET_PROJECT,
    confirmation_id: confirmationId,
    expected_revision: revision,
  });
  expect(applied.response.status, applied.body.message).toBe(200);
  expect(applied.body.data).toMatchObject({
    default_project_id: TARGET_PROJECT,
    task_source: 'teambition',
  });
}

describe('Teambition team routing acceptance', () => {
  let blocked: string | null = null;
  let sharedDirectory = '';
  let teamA: TeambitionHarness | undefined;
  let teamB: TeambitionHarness | undefined;
  let connectionA = '';
  let connectionB = '';

  beforeAll(async () => {
    blocked = (await loopbackPermission()) ?? pythonAvailable();
    if (blocked) return;

    sharedDirectory = mkdtempSync(join(tmpdir(), 'tb64-team-routing-'));
    const sharedTasks = [
      taskFixture({ id: 'task-before', projectId: PROJECT }),
      taskFixture({ id: 'task-after', projectId: TARGET_PROJECT }),
    ];
    const sharedOptions = {
      scopes: [],
      writeEnabled: true,
      attachmentWriteEnabled: true,
      sharedStoreDirectory: sharedDirectory,
      configurationStorePath: join(sharedDirectory, 'team-configuration.json'),
      sharedTasks,
    };

    teamA = createTeambitionHarness({ ...sharedOptions, teamId: TEAM });
    teamB = createTeambitionHarness({ ...sharedOptions, teamId: SECOND_TEAM });
    for (const harness of [teamA, teamB]) {
      harness.projects.set(TARGET_PROJECT, {
        name: 'Target project',
        isArchived: false,
        isSuspended: false,
      });
    }
    mountChangeRoutes(teamA);
    mountChangeRoutes(teamB);

    await activate(teamA, TEAM);
    await activate(teamB, SECOND_TEAM);
    for (const user of ['a', 'b'] as HarnessUser[]) {
      await connect(teamA, user, TEAM);
      await connect(teamB, user, SECOND_TEAM);
    }

    connectionA = join(sharedDirectory, 'connection-a.json');
    connectionB = join(sharedDirectory, 'connection-b.json');
    await teamA.startServer({ connectionFile: connectionA });
    await teamB.startServer({ connectionFile: connectionB });
  });

  afterAll(async () => {
    for (const harness of [teamA, teamB]) {
      if (harness) {
        await harness.closeServer();
        harness.dispose();
      }
    }
    if (sharedDirectory) rmSync(sharedDirectory, { recursive: true, force: true });
  });

  it('routes two teams and two members to the effective project without a restart', async (ctx) => {
    if (blocked) return ctx.skip(blocked);
    const harnessA = teamA!;
    const harnessB = teamB!;

    async function bindAll(
      harness: TeambitionHarness,
      connectionFile: string,
      sessionPrefix: string,
      externalId: string,
    ): Promise<Record<HarnessUser, ProbeResult>> {
      const results: Record<HarnessUser, ProbeResult> = {} as Record<HarnessUser, ProbeResult>;
      for (const user of ['a', 'b'] as HarnessUser[]) {
        results[user] = await runProbe(
          connectionFile,
          user,
          `${sessionPrefix}-${user}`,
          externalId,
        );
      }
      return results;
    }

    const before = {
      a: await bindAll(harnessA, connectionA, 'team-a-before', 'task-before'),
      b: await bindAll(harnessB, connectionB, 'team-b-before', 'task-before'),
    };
    for (const teamResult of Object.values(before)) {
      for (const result of Object.values(teamResult)) {
        const bound = bindStep(result);
        expect(bound.ok, bound.error).toBe(true);
        expect(bound.task_id).toMatch(TASK_ID);
        expect(bound.external).toMatchObject({
          project_id: PROJECT,
          external_id: 'task-before',
        });
      }
    }

    await changeTargetProject(harnessA);
    expect((await harnessB.post('status', 'a', {})).body.data).toMatchObject({
      configured: true,
      connected: true,
      default_project_id: PROJECT,
    });

    const after = {
      a: await bindAll(harnessA, connectionA, 'team-a-after', 'task-after'),
      b: await bindAll(harnessB, connectionB, 'team-b-after', 'task-before'),
    };
    for (const result of Object.values(after.a)) {
      const bound = bindStep(result);
      expect(bound.ok, bound.error).toBe(true);
      expect(bound.external).toMatchObject({
        project_id: TARGET_PROJECT,
        external_id: 'task-after',
      });
    }
    for (const result of Object.values(after.b)) {
      const bound = bindStep(result);
      expect(bound.ok, bound.error).toBe(true);
      expect(bound.external).toMatchObject({
        project_id: PROJECT,
        external_id: 'task-before',
      });
    }

    const teamAQueries = harnessA.mcpCalls.filter((call) => (
      call.tool === 'teambition.project.query'
      && call.args.projectId === TARGET_PROJECT
    ));
    expect(teamAQueries?.length).toBeGreaterThan(0);
    const teamBQueries = harnessB.mcpCalls.filter((call) => (
      call.tool === 'teambition.project.query'
      && call.args.projectId === PROJECT
    ));
    expect(teamBQueries.length).toBeGreaterThan(0);

    const targetTaskId = bindStep(after.a.a).task_id as string;
    const taskWriteCount = harnessA.mcpCalls
      .filter((call) => call.tool === 'teambition.task.update').length;
    const updated = await harnessA.post('issue', 'a', {
      operation: 'update',
      agent_id: 'agent-a',
      task_id: targetTaskId,
      teambition: { updated: DEFAULT_UPDATED },
      expected_revision: 0,
      title: 'Target project write',
      request_id: 'routing-create',
    });
    expect(updated.response.status, updated.body.message).toBe(200);
    expect(updated.body.data?.external).toMatchObject({
      project_id: TARGET_PROJECT,
    });
    const targetTaskUpdated = updated.body.data?.external?.updated as string;
    expect(targetTaskUpdated).toBeTruthy();
    expect(harnessA.mcpCalls
      .filter((call) => call.tool === 'teambition.task.update').length)
      .toBe(taskWriteCount + 1);

    const attachmentRequest = (requestId: string) => ({
      operation: 'comment',
      agent_id: 'agent-a',
      task_id: targetTaskId,
      expected_revision: 0,
      body: 'Routing attachment probe',
      images: [{ name: 'probe.png', data_base64: PNG }],
      request_id: requestId,
    });

    const attachmentWriteCount = harnessA.mcpCalls
      .filter((call) => call.tool === 'teambition.task.upload-token-create').length;
    const applied = await harnessA.post('issue', 'a', attachmentRequest('routing-attachment'));
    expect(applied.response.status, applied.body.message).toBe(200);
    expect(applied.body.data?.attachments?.remote).toEqual([
      expect.objectContaining({ name: 'probe.png', state: 'applied' }),
    ]);
    expect(harnessA.mcpCalls
      .filter((call) => call.tool === 'teambition.task.upload-token-create').length)
      .toBe(attachmentWriteCount + 1);

    await harnessA.closeServer();
    harnessA.restart({ writeEnabled: false, attachmentWriteEnabled: false });
    const disabledCreateCount = harnessA.mcpCalls
      .filter((call) => call.tool === 'teambition.task.update').length;
    const taskWriteDisabled = await harnessA.post('issue', 'a', {
      operation: 'update',
      agent_id: 'agent-a',
      task_id: targetTaskId,
      teambition: { updated: targetTaskUpdated },
      expected_revision: 0,
      title: 'Task writes off',
      request_id: 'routing-task-disabled',
    });
    expect(taskWriteDisabled.response.status, taskWriteDisabled.body.message).toBe(503);
    expect(taskWriteDisabled.body.message).toBe('TB_WRITE_DISABLED');
    expect(harnessA.mcpCalls
      .filter((call) => call.tool === 'teambition.task.update').length)
      .toBe(disabledCreateCount);

    harnessA.restart({ writeEnabled: true, attachmentWriteEnabled: false });
    const attachmentDisabledCount = harnessA.mcpCalls
      .filter((call) => call.tool === 'teambition.task.upload-token-create').length;
    const attachmentDisabled = await harnessA.post(
      'issue',
      'a',
      attachmentRequest('routing-attachment-disabled'),
    );
    expect(attachmentDisabled.response.status, attachmentDisabled.body.message).toBe(200);
    const disabledRemote = attachmentDisabled.body.data?.attachments?.remote as Array<{
      name: string;
      state: string;
      reason?: string;
    }>;
    expect(disabledRemote).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: 'probe.png',
        state: 'disabled',
        reason: 'attachment_write_disabled',
      }),
    ]));
    expect(attachmentDisabled.body.data?.warnings).toContain('TB_ATTACHMENT_WRITE_DISABLED');
    expect(harnessA.mcpCalls
      .filter((call) => call.tool === 'teambition.task.upload-token-create').length)
      .toBe(attachmentDisabledCount);

    harnessA.restart({ writeEnabled: true, attachmentWriteEnabled: true });
    harnessA.failNext.set('attachment-upload', 'timeout');
    const unknown = await harnessA.post(
      'issue',
      'a',
      attachmentRequest('routing-attachment-unknown'),
    );
    expect(unknown.response.status).toBe(409);
    expect(unknown.body.message).toBe('TB_ATTACHMENT_INDETERMINATE');
    expect(unknown.body.data?.attachments).toEqual(expect.arrayContaining([
      {
        name: 'probe.png',
        state: 'indeterminate',
        reason: 'TB_ATTACHMENT_INDETERMINATE',
        detail: 'put_timeout',
      },
    ]));
  }, 180_000);
});
