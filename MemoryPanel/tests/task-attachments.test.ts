import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { registerTaskAttachmentRoutes } from '../src/panel/http/routes/task-attachments.js';
import type { PanelDeps } from '../src/panel/panel-deps.js';

let dir: string;
let team = 'team-a';
const base = '/task/task-legacy/attachments';
const headers = { 'X-Tdai-Service-Id': 'service-a', 'X-Tdai-User-Key': 'member' };
const invoke = vi.fn(async (_action, { task_id }, ctx) =>
  ctx.userKey !== 'member'
    ? { code: 403, message: 'forbidden', data: null }
    : { code: 0, data: { team_id: team, task_id } },
);
function panel() {
  const app = new Hono();
  registerTaskAttachmentRoutes(app, {
    config: { taskAttachmentDir: dir },
    instanceRegistry: { resolve: (id: string) => ({ instance_id: id }) },
    metaKernel: { invoke },
  } as unknown as PanelDeps);
  return app;
}
function upload(app: Hono, name = '验收记录.md', body: BodyInit = '# 任务', extra = {}) {
  return app.request(base, {
    method: 'POST',
    headers: { ...headers, 'X-Attachment-Name': encodeURIComponent(name), ...extra },
    body,
  });
}
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'task-attachment-'));
  team = 'team-a';
  invoke.mockClear();
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

it('keeps a historical task read-only and empty until first upload', async () => {
  const res = await panel().request(base, { headers });
  expect(res.status).toBe(200);
  expect((await res.json()).data.items).toEqual([]);
  expect(await readdir(dir)).toEqual([]);
  expect(invoke.mock.calls.map(([action]) => action)).toEqual(['issue/get']);
});
it('stores parallel same-name uploads independently and serves original bytes after reopening', async () => {
  const app = panel();
  const [a, b] = await Promise.all([upload(app), upload(app, '验收记录.md', 'second')]);
  expect([a.status, b.status]).toEqual([201, 201]);
  const one = (await a.json()).data,
    two = (await b.json()).data;
  expect(one.id).not.toBe(two.id);
  const fresh = panel();
  const list = await fresh.request(base, { headers });
  expect((await list.json()).data.items).toHaveLength(2);
  const res = await fresh.request(`${base}/${one.id}`, { headers });
  expect(res.headers.get('content-disposition')).toContain(encodeURIComponent('验收记录.md'));
  expect(res.headers.get('content-type')).toBe('application/octet-stream');
  expect(res.headers.get('cache-control')).toContain('no-store');
  expect(await res.text()).toBe('# 任务');
});
it('checks membership for each operation and scopes file IDs to task, team and instance', async () => {
  const app = panel();
  const id = (await (await upload(app)).json()).data.id;
  const other = { ...headers, 'X-Tdai-User-Key': 'revoked' };
  expect((await app.request(base, { headers: other })).status).toBe(403);
  expect((await upload(app, 'x', 'x', other)).status).toBe(403);
  expect((await app.request(`${base}/${id}`, { headers: other })).status).toBe(403);
  expect((await app.request(`/task/other/attachments/${id}`, { headers })).status).toBe(404);
  expect(
    (
      await app.request(`${base}/${id}`, {
        headers: { ...headers, 'X-Tdai-Service-Id': 'service-b' },
      })
    ).status,
  ).toBe(404);
  team = 'moved';
  expect((await app.request(`${base}/${id}`, { headers })).status).toBe(404);
});
it('rejects oversized streams before publishing and invalid filenames before creating directories', async () => {
  const app = panel();
  expect((await upload(app, '../escape')).status).toBe(400);
  expect(await readdir(dir)).toEqual([]);
  const size = 20 * 1024 * 1024 + 1;
  expect((await upload(app, 'large.xlsx', new Uint8Array(size))).status).toBe(413);
  const folders = await readdir(dir);
  expect(await readdir(join(dir, folders[0]!))).toEqual([]);
  expect((await upload(app, 'large.xlsx', 'x', { 'Content-Length': String(size) })).status).toBe(
    413,
  );
});
