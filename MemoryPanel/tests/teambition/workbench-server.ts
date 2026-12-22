import { mkdirSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import {
  DEFAULT_UPDATED,
  ORG,
  PROJECT,
  TEAM,
  createTeambitionHarness,
  taskFixture,
} from './harness.js';
import { commentAttachmentUrl } from '../../src/panel/teambition/attachment-download.js';

const { values } = parseArgs({
  options: {
    out: { type: 'string' },
    help: { type: 'boolean', default: false },
  },
});

const DYNAMIC_PROJECT = 'project-b';
const dynamicProject = process.env.QA_TB_DYNAMIC_PROJECT === '1';

if (values.help || !values.out) {
  console.error('usage: npx tsx tests/teambition/workbench-server.ts --out <connection.json>');
  process.exit(2);
}

const outFile = resolve(values.out);
mkdirSync(dirname(outFile), { recursive: true });

const harness = createTeambitionHarness({
  writeEnabled: true,
  attachmentWriteEnabled: true,
  scopes: [{
    teamId: TEAM,
    organizationId: ORG,
    projectIds: [PROJECT, ...(dynamicProject ? [DYNAMIC_PROJECT] : [])],
    ...(process.env.QA_TB_DEFAULT_PROJECT === '1' ? { defaultProjectId: PROJECT } : {}),
    statusMap: {
      start: 'todo',
      doing: 'in_progress',
      done: 'done',
      cancelled: 'cancelled',
    },
  }],
  taskUrlTemplate: 'https://tb.example/project/{project_id}/task/{external_id}',
  publicBaseUrl: 'http://127.0.0.1:5173',
});
if (dynamicProject) {
  harness.projects.set(DYNAMIC_PROJECT, {
    name: 'Isolated Project B',
    isArchived: false,
    isSuspended: false,
  });
}
await harness.callback(await harness.start('a'));
harness.setTaskStatus('task-tb-a', { tfsId: 'start' });
harness.tasks.get('tb-a')![0]!.content = 'Teambition accepted delivery';
harness.tasks.get('tb-a')![0]!.note = 'The source description remains in Teambition.';
harness.upsertTask(taskFixture({
  id: 'task-tb-active',
  content: 'Agent is verifying webhook retries',
  note: 'Inspect retry evidence and preserve the existing task identity.',
  tfsId: 'start',
}));

async function call(
  path: string,
  body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const result = await harness.post(path, 'a', body);
  if (result.response.status !== 200) {
    throw new Error(
      `${path} failed: ${result.response.status} ${result.body.message ?? ''} ${JSON.stringify(result.body.data ?? null)}`,
    );
  }
  return result.body.data!;
}

async function prepare(externalId: string, acceptance: Array<{ text: string; done: boolean }>) {
  const task = harness.tasks.get('tb-a')!.find((item) => item.id === externalId);
  if (!task) throw new Error(`Missing fixture ${externalId}`);
  const bound = await call('bind', {
    agent_id: 'agent-a',
    project_id: PROJECT,
    external_id: externalId,
    updated: task.updated,
  });
  const taskId = String(bound.task_id);
  const prepared = await call('issue', {
    operation: 'prepare',
    agent_id: 'agent-a',
    task_id: taskId,
    issue: {
      kind: 'enhancement',
      triage: 'ready-for-agent',
      stage: 'todo',
      acceptance,
    },
    request_id: `workbench-prepare-${externalId}`,
  });
  const claimed = await call('issue', {
    operation: 'claim',
    agent_id: 'agent-a',
    task_id: taskId,
    expected_revision: (prepared.work_item as { revision: number }).revision,
    request_id: `workbench-claim-${externalId}`,
  });
  await call('context', {
    agent_id: 'agent-a',
    task_id: taskId,
    session_id: `session-${externalId}`,
  });
  return { taskId, revision: (claimed.work_item as { revision: number }).revision };
}

const accepted = await prepare('task-tb-a', [
  { text: 'The evidence is visible to the owning Agent', done: false },
]);
const acceptedTaskId = accepted.taskId;
await call('issue', {
  operation: 'complete',
  agent_id: 'agent-a',
  task_id: acceptedTaskId,
  expected_revision: accepted.revision,
  issue: {
    acceptance: [{ text: 'The evidence is visible to the owning Agent', done: true }],
    evidence: 'PASS: local route, session and evidence reconciliation completed.',
  },
  request_id: 'workbench-complete-task-tb-a',
});
const writebackComment = harness.comments.get('task-tb-a')?.at(-1)?.content ?? '';
const writebackDetailUrl = writebackComment
  .split('\n')
  .find((line) => line.startsWith('详情: '))
  ?.slice('详情: '.length);
if (!writebackDetailUrl) throw new Error('The acceptance write-back did not contain a detail URL');
const active = await prepare('task-tb-active', [
    { text: 'Retry behavior is covered', done: true },
    { text: 'Evidence is attached to the internal task', done: false },
  ]);
const activeTaskId = active.taskId;
const PREVIEW_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC';
await call('issue', {
  operation: 'comment',
  agent_id: 'agent-a',
  task_id: activeTaskId,
  body: 'Preview attachment: a valid PNG for the local workbench check.',
  expected_revision: active.revision,
  teambition: { updated: DEFAULT_UPDATED },
  request_id: 'workbench-comment-preview-png',
  images: [{ name: 'tb-preview.png', data_base64: PREVIEW_PNG_BASE64 }],
});
const previewComment = harness.activities.get('task-tb-active')
  ?.find((row) => row.action === 'comment');
const previewFile = harness.uploads.find((upload) => upload.attachedTo === 'task-tb-active');
if (!previewComment || !previewFile) {
  throw new Error('The local workbench preview comment was not attached');
}
const commentPreviewUrl = commentAttachmentUrl(
  activeTaskId,
  previewComment.id,
  previewFile.fileId,
);

const now = '2026-12-18T00:00:00.000Z';
function nativeIssue(
  taskId: string,
  title: string,
  stage: 'in_progress' | 'done',
  external: boolean,
): Record<string, unknown> {
  return {
    task_id: taskId,
    team_id: TEAM,
    creator_user_id: 'usr-a',
    title,
    description: external
      ? 'Imported TAPD snapshot. Its source link and internal identity remain available.'
      : 'Historical standalone task. Existing task IDs and evidence are unchanged.',
    source_type: external ? 'external' : 'manual',
    source_url: external ? 'https://tapd.example/workitems/123' : '',
    status: stage === 'done' ? 'completed' : 'running',
    auto_assign_floating_assets: 0,
    risk_level: 'low',
    created_at: DEFAULT_UPDATED,
    updated_at: now,
    metadata_json: external ? JSON.stringify({ external: { provider: 'tapd' } }) : '{}',
    issue: {
      kind: 'enhancement',
      stage,
      triage: 'ready-for-human',
      labels: external ? ['tapd'] : ['standalone'],
      parent_id: null,
      blocked_by: [],
      assignee_agent_id: null,
      milestone: '',
      acceptance: [{ text: 'Existing behavior remains readable', done: stage === 'done' }],
      evidence: stage === 'done' ? 'Historical verification evidence.' : '',
      revision: 0,
      comments: [],
    },
    unresolved_blockers: [],
    children: [],
    progress: { done: 0, cancelled: 0, total: 0 },
    ready: false,
  };
}

const nativeTasks = [
  nativeIssue('task-tapd-open', 'TAPD imported task', 'in_progress', true),
  nativeIssue('task-local-history', 'Standalone historical task', 'done', false),
];
const user = {
  user_id: 'usr-a',
  auth_provider: 'local',
  external_id: 'usr-a',
  username: 'local-user-a',
  display_name: 'Local User A',
  status: 'active',
  created_at: DEFAULT_UPDATED,
  updated_at: now,
  user_type: 'user',
};
const team = {
  team_id: TEAM,
  name: 'Local TB Workbench QA',
  description: 'Standalone, TAPD and Teambition compatibility fixtures.',
  owner_user_id: 'usr-a',
  status: 'active',
  created_at: DEFAULT_UPDATED,
  updated_at: now,
  metadata_json: '{}',
};
const agents = [...harness.agents.values()].map((agent) => ({
  ...agent,
  description: '',
  prompt: '',
  visibility: 'team',
  created_at: DEFAULT_UPDATED,
  updated_at: now,
  metadata_json: '{}',
}));

function envelope(data: unknown) {
  return { code: 0, message: 'ok', request_id: 'workbench-qa', data };
}

const app = new Hono();
app.get('/api/v1/meta/instances', (c) => c.json({
  instances: [{
    instance_id: 'instance-a',
    name: 'Local TB QA',
    gateway_endpoint: 'http://127.0.0.1',
  }],
  capabilities: { analyticsEnabled: false },
}));
app.post('/api/v1/meta/*', async (c) => {
  const action = c.req.path.slice('/api/v1/meta/'.length);
  const body = await c.req.json().catch(() => ({})) as Record<string, unknown>;
  if (action === 'auth/verify') return c.json(envelope({ valid: true, user }));
  if (action === 'team/list') return c.json(envelope({ items: [team], total: 1 }));
  if (action === 'team/get') return c.json(envelope(team));
  if (action === 'team-member/list') {
    return c.json(envelope({
      items: [{
        id: 'member-a',
        team_id: TEAM,
        user_id: 'usr-a',
        role: 'member',
        joined_at: DEFAULT_UPDATED,
        status: 'active',
        username: user.display_name,
      }],
      total: 1,
    }));
  }
  if (action === 'agent/list') return c.json(envelope({ items: agents, total: agents.length }));
  if (action === 'user/get') return c.json(envelope(user));
  if (action === 'participation-log/list' || action === 'task-agent/list') {
    return c.json(envelope({ items: [], total: 0 }));
  }
  if (action === 'issue/list') {
    const state = body.state;
    const filtered = nativeTasks.filter((task) => {
      const issue = task.issue as { stage: string };
      if (state === 'open') return !['done', 'cancelled'].includes(issue.stage);
      if (state === 'closed') return ['done', 'cancelled'].includes(issue.stage);
      return true;
    });
    return c.json(envelope({ items: filtered, total: filtered.length }));
  }
  if (action === 'issue/get') {
    const task = nativeTasks.find((item) => item.task_id === body.task_id);
    return task
      ? c.json(envelope(task))
      : c.json({ code: 404, message: 'not_found', request_id: 'workbench-qa', data: null });
  }
  return c.json({ code: 404, message: `unsupported QA action: ${action}`, request_id: 'workbench-qa', data: null });
});
app.post('/api/v1/task/source/providers', (c) => c.json(envelope({
  providers: [{
    id: 'tapd',
    item_types: [{ id: 'story', label: 'Story' }],
    max_batch_size: 20,
    needs_workspace: true,
    auth_schemes: [{ kind: 'bearer', label: 'TAPD token' }],
  }],
})));
app.post('/api/v1/task/list-with-agents', (c) => c.json(envelope({ items: [], total: 0 })));
app.get('/health', (c) => c.json({ ok: true }));
app.post('/__qa/disable', (c) => {
  harness.restart({ enabled: false });
  return c.json({ teambition_enabled: false });
});
app.post('/__qa/disconnect', async (c) => {
  const result = await harness.post('disconnect', 'a');
  return c.json({ status: result.response.status });
});
app.post('/__qa/default-project', async (c) => {
  if (!dynamicProject) return c.json({ error: 'dynamic project QA is disabled' }, 404);
  const body = await c.req.json().catch(() => ({})) as { project_id?: unknown };
  if (body.project_id !== null && ![PROJECT, DYNAMIC_PROJECT].includes(String(body.project_id))) {
    return c.json({ error: 'unknown QA project' }, 400);
  }
  harness.restart({
    scopes: [{
      teamId: TEAM,
      organizationId: ORG,
      projectIds: [PROJECT, DYNAMIC_PROJECT],
      ...(body.project_id === null ? {} : { defaultProjectId: String(body.project_id) }),
      statusMap: {
        start: 'todo',
        doing: 'in_progress',
        done: 'done',
        cancelled: 'cancelled',
      },
    }],
  });
  return c.json({ default_project_id: body.project_id });
});
app.all('/api/v1/*', (c) => {
  if (
    c.req.method === 'GET' &&
    /^\/api\/v1\/task\/(?!task-tb-)[^/]+\/attachments\/?$/.test(c.req.path)
  ) {
    return c.json(envelope({ items: [] }));
  }
  return harness.app.request(c.req.raw);
});

const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
await new Promise<void>((resolveListen, reject) => {
  server.once('listening', () => resolveListen());
  server.once('error', reject);
});
const { port } = server.address() as AddressInfo;
const connection = {
  base_url: `http://127.0.0.1:${port}`,
  team_id: TEAM,
  project_id: PROJECT,
  instance_id: 'instance-a',
  user,
  user_key: 'key-a',
  agent_id: 'agent-a',
  other_agent_id: 'agent-b',
  accepted_task_id: acceptedTaskId,
  active_task_id: activeTaskId,
  comment_task_id: activeTaskId,
  comment_activity_id: previewComment.id,
  comment_file_id: previewFile.fileId,
  comment_file_name: previewFile.fileName,
  comment_preview_url: commentPreviewUrl,
  writeback_detail_url: writebackDetailUrl,
  native_task_ids: nativeTasks.map((task) => task.task_id),
  simulated: true,
  default_project: process.env.QA_TB_DEFAULT_PROJECT === '1',
};
writeFileSync(outFile, JSON.stringify(connection, null, 2), { mode: 0o600 });
console.log(JSON.stringify({ event: 'listening', ...connection }));

let stopping = false;
async function shutdown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  server.closeAllConnections?.();
  await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  harness.dispose();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
