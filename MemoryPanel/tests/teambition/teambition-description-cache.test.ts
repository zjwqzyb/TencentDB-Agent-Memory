import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import type { TeambitionIssueView } from '../../src/panel/teambition/contracts.js';
import {
  DEFAULT_UPDATED,
  ORG,
  PROJECT,
  TEAM,
  createTeambitionHarness,
  taskFixture,
  type HarnessOptions,
  type TeambitionHarness,
} from './harness.js';

const harnesses: TeambitionHarness[] = [];
const STATUS_SCOPE = {
  teamId: TEAM,
  organizationId: ORG,
  projectIds: [PROJECT],
  statusMap: {
    start: 'todo',
    doing: 'in_progress',
    done: 'done',
    cancelled: 'cancelled',
  },
};
const PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC';
let requestCounter = 0;
function requestId(prefix: string): string {
  requestCounter += 1;
  return `${prefix}-${requestCounter}`;
}

async function connected(options: HarnessOptions = {}) {
  const h = createTeambitionHarness({
    sharedTasks: [taskFixture({ id: 'cache-source', content: 'Cache source' })],
    scopes: [STATUS_SCOPE],
    writeEnabled: true,
    attachmentWriteEnabled: true,
    ...options,
  });
  harnesses.push(h);
  await h.callback(await h.start('a'));
  return h;
}

async function get(h: TeambitionHarness, taskId: string) {
  const result = await h.post('issue', 'a', {
    operation: 'get',
    agent_id: 'agent-a',
    task_id: taskId,
  });
  expect(result.response.status).toBe(200);
  return result.body.data as unknown as TeambitionIssueView;
}

async function createWithDescription(
  h: TeambitionHarness,
  title: string,
  withImage = true,
) {
  const result = await h.post('issue', 'a', {
    operation: 'create',
    agent_id: 'agent-a',
    teambition: { project_id: PROJECT },
    title,
    description: 'Original text',
    ...(withImage ? { images: [{ name: 'a.png', data_base64: PNG }] } : {}),
    issue: { stage: 'todo' },
    request_id: requestId('create-cache'),
  });
  expect(result.response.status).toBe(200);
  const taskId = result.body.data!.task_id as string;
  const prepared = await h.post('issue', 'a', {
    operation: 'prepare',
    agent_id: 'agent-a',
    task_id: taskId,
    issue: {
      kind: 'enhancement',
      triage: 'ready-for-agent',
      stage: 'todo',
      acceptance: [{ text: 'A', done: false }],
    },
    request_id: requestId('prepare-cache'),
  });
  expect(prepared.response.status).toBe(200);
  return taskId;
}

async function update(
  h: TeambitionHarness,
  taskId: string,
  patch: Record<string, unknown>,
) {
  const before = await get(h, taskId);
  const result = await h.post('issue', 'a', {
    operation: 'update',
    agent_id: 'agent-a',
    task_id: taskId,
    expected_revision: before.work_item?.revision ?? 0,
    teambition: { updated: before.external.updated },
    request_id: requestId('update-cache'),
    ...patch,
  });
  expect(result.response.status).toBe(200);
  return result.body.data as unknown as TeambitionIssueView;
}

function localDescriptions(h: TeambitionHarness) {
  const stored = JSON.parse(readFileSync(h.config.collaborationStorePath, 'utf8')) as {
    localDescriptions: Array<{
      taskId: string;
      description: string;
      remoteNoteSha256?: string;
      updatedAt: string;
    }>;
  };
  return stored.localDescriptions;
}

afterEach(() => {
  for (const h of harnesses.splice(0)) h.dispose();
});

describe('Teambition description cache consistency', () => {
  it('keeps the original text and images across title and stage patches', async () => {
    const h = await connected();
    const taskId = await createWithDescription(h, 'Cache title');
    const before = localDescriptions(h).find((item) => item.taskId === taskId);
    const externalId = (await get(h, taskId)).external.external_id;

    const renamed = await update(h, taskId, { title: 'Renamed only' });
    expect(renamed.description).toContain('Original text');
    expect(renamed.description).toContain('/attachments/');
    const progressed = await update(h, taskId, { issue: { stage: 'in_progress' } });
    expect(progressed.description).toContain('Original text');
    expect(progressed.description).toContain('/attachments/');
    expect(localDescriptions(h).find((item) => item.taskId === taskId)).toEqual(before);
    const remote = h.tasks.get('tb-a')!.find((task) => task.id === externalId)!;
    expect(remote.note).toContain('Original text');
    expect(remote.note).toContain('[图片: a.png]');
    expect(remote.note).not.toContain('/attachments/');
    expect((await get(h, taskId)).description).toContain('/attachments/');
  });

  it('appends images while retaining the old text in both Teambition and Memhub', async () => {
    const h = await connected();
    const taskId = await createWithDescription(h, 'Append image');
    const externalId = (await get(h, taskId)).external.external_id;
    const appended = await update(h, taskId, {
      images: [{ name: 'b.png', data_base64: PNG }],
    });
    expect(appended.description).toContain('Original text');
    expect(appended.description).toContain('a.png');
    expect(appended.description).toContain('b.png');
    expect(appended.description.match(/\/attachments\//g)).toHaveLength(2);

    const remote = h.tasks.get('tb-a')!.find((task) => task.id === externalId)!;
    expect(remote.note).toContain('Original text');
    expect(remote.note).toContain('[图片: a.png]');
    expect(remote.note).toContain('[图片: b.png]');
    expect(remote.note).not.toContain('/attachments/');
    const local = localDescriptions(h).find((item) => item.taskId === taskId)!;
    expect(local.remoteNoteSha256).toBe(createHash('sha256').update(remote.note).digest('hex'));
    expect((await get(h, taskId)).description).toEqual(appended.description);
  });

  it('prefers manual Teambition edits and a cleared note over stale local rendering', async () => {
    const h = await connected();
    const taskId = await createWithDescription(h, 'Manual edit wins');
    const externalId = (await get(h, taskId)).external.external_id;
    const remote = h.tasks.get('tb-a')!.find((task) => task.id === externalId)!;

    remote.note = 'Manual Teambition edit';
    expect((await get(h, taskId)).description).toBe('Manual Teambition edit');
    const renamed = await update(h, taskId, { title: 'Title after manual edit' });
    expect(renamed.description).toBe('Manual Teambition edit');
    expect((await get(h, taskId)).description).toBe('Manual Teambition edit');

    remote.note = '';
    const cleared = await get(h, taskId);
    expect(cleared.description).toBe('');
    expect(cleared.attachments!.local).toHaveLength(1);
    expect(cleared.attachments!.remote[0]!.state).toBe('applied');
  });

  it('uses legacy text cache only when it matches Teambition and falls back for legacy images', async () => {
    const h = await connected();
    const textTaskId = await createWithDescription(h, 'Legacy text', false);
    const imageTaskId = await createWithDescription(h, 'Legacy image');
    const stored = JSON.parse(readFileSync(h.config.collaborationStorePath, 'utf8')) as {
      localDescriptions: Array<Record<string, unknown>>;
    };
    for (const record of stored.localDescriptions) delete record.remoteNoteSha256;
    writeFileSync(h.config.collaborationStorePath, JSON.stringify(stored, null, 2));
    h.restart();

    const textView = await get(h, textTaskId);
    expect(textView.description).toContain('Original text');
    const imageView = await get(h, imageTaskId);
    expect(imageView.description).toContain('[图片: a.png]');
    expect(imageView.description).not.toContain('/attachments/');
    expect(imageView.attachments!.local).toHaveLength(1);
  });
});
