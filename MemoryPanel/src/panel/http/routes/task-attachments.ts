import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Hono } from 'hono';
import type { PanelDeps } from '../../panel-deps.js';
import { respondControlError, respondEnvelope } from '../envelope.js';
import { validatePanelMetaHeaders } from '../middleware/validate-panel-headers.js';
import { attachmentDir } from '../task-attachment-store.js';
import { PanelTeambitionError } from '../../teambition/contracts.js';

const MAX_BYTES = 20 * 1024 * 1024;
const ATTACHMENT_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
interface Attachment {
  id: string;
  name: string;
  size: number;
  created_at: string;
}

function uploadName(encoded?: string): string | undefined {
  try {
    const name = decodeURIComponent(encoded ?? '');
    if (name.trim() && !/[\u0000-\u001f\u007f/\\]/.test(name) && Buffer.byteLength(name) <= 255)
      return name;
  } catch {
    /* malformed percent-encoding */
  }
}

function isMissing(error: unknown) {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT';
}

export function registerTaskAttachmentRoutes(api: Hono, deps: PanelDeps) {
  const files = new Hono<{ Variables: { attachmentDir: string } }>();
  files.use('*', validatePanelMetaHeaders(deps));
  files.use('*', async (c, next) => {
    const meta = c.get('panelMeta');
    const id = c.req.param('taskId');
    if (!id) return respondControlError(c, 400, 'MISSING_TASK_ID');
    // Teambition tasks are not Core issues. Their attachments are authorized by
    // the local binding and team membership, and remain readable when the
    // integration is disabled.
    if (id.startsWith('task-tb-')) {
      if (!deps.teambition) return respondControlError(c, 404, 'TB_ATTACHMENT_NOT_FOUND');
      try {
        const allowed = await deps.teambition.collaboration.authorizeAttachment(id, {
          instanceId: meta.instanceId,
          userKey: meta.userKey ?? '',
        });
        if (!allowed) return respondControlError(c, 404, 'TB_ATTACHMENT_NOT_FOUND');
        c.set(
          'attachmentDir',
          attachmentDir(deps.config.taskAttachmentDir, meta.instanceId, allowed.teamId, id),
        );
        c.header('Cache-Control', 'private, no-store');
        await next();
        return;
      } catch (error) {
        if (error instanceof PanelTeambitionError) {
          return respondControlError(c, error.status, error.code);
        }
        throw error;
      }
    }
    // Issue reads and comments use the same Core team-membership check, including legacy tasks.
    const env = await deps.metaKernel.invoke(
      'issue/get',
      { task_id: id },
      { ...meta, reqId: c.get('reqId') },
    );
    if (env.code !== 0) return respondEnvelope(c, env);
    const task = env.data as { task_id?: string; team_id?: string } | null;
    if (task?.task_id !== id || !task.team_id) return respondControlError(c, 404, 'TASK_NOT_FOUND');
    c.set(
      'attachmentDir',
      attachmentDir(deps.config.taskAttachmentDir, meta.instanceId, task.team_id, id),
    );
    c.header('Cache-Control', 'private, no-store');
    await next();
  });

  files.get('/', async (c) => {
    const dir = c.get('attachmentDir');
    let names: string[];
    try {
      names = await readdir(dir);
    } catch (error) {
      if (!isMissing(error)) throw error;
      names = [];
    }
    const items: Attachment[] = [];
    for (const id of names.filter((name) => ATTACHMENT_ID.test(name))) {
      items.push(JSON.parse(await readFile(join(dir, id, 'info.json'), 'utf8')) as Attachment);
    }
    items.sort((a, b) => b.created_at.localeCompare(a.created_at) || a.id.localeCompare(b.id));
    return c.json({ code: 0, message: 'ok', request_id: c.get('reqId'), data: { items } });
  });

  files.post('/', async (c) => {
    const name = uploadName(c.req.header('X-Attachment-Name'));
    if (!name) return respondControlError(c, 400, 'INVALID_ATTACHMENT_NAME');
    if (Number(c.req.header('content-length')) > MAX_BYTES)
      return respondControlError(c, 413, 'FILE_TOO_LARGE');
    const dir = c.get('attachmentDir');
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const pending = await mkdtemp(join(dir, '.upload-'));
    const overflow = new Error('FILE_TOO_LARGE');
    let size = 0;
    try {
      const body = c.req.raw.body;
      const source = body ? Readable.fromWeb(body) : Readable.from([]);
      const counter = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          size += chunk.byteLength;
          callback(size > MAX_BYTES ? overflow : null, chunk);
        },
      });
      await pipeline(
        source,
        counter,
        createWriteStream(join(pending, 'file'), { flags: 'wx', mode: 0o600 }),
      );
      const data: Attachment = {
        id: randomUUID(),
        name,
        size,
        created_at: new Date().toISOString(),
      };
      await writeFile(join(pending, 'info.json'), JSON.stringify(data), { mode: 0o600 });
      await rename(pending, join(dir, data.id));
      return c.json({ code: 0, message: 'ok', request_id: c.get('reqId'), data }, 201);
    } catch (error) {
      await rm(pending, { recursive: true, force: true });
      if (error === overflow) return respondControlError(c, 413, 'FILE_TOO_LARGE');
      throw error;
    }
  });

  files.get('/:fileId', async (c) => {
    const id = c.req.param('fileId');
    if (!ATTACHMENT_ID.test(id)) return respondControlError(c, 404, 'ATTACHMENT_NOT_FOUND');
    const dir = join(c.get('attachmentDir'), id);
    try {
      const info = JSON.parse(await readFile(join(dir, 'info.json'), 'utf8')) as Attachment;
      const file = await open(join(dir, 'file'), 'r');
      const encoded = encodeURIComponent(info.name).replace(
        /['()*]/g,
        (ch) => `%${ch.charCodeAt(0).toString(16)}`,
      );
      return c.body(Readable.toWeb(file.createReadStream()), 200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(info.size),
        'Content-Disposition': `attachment; filename*=UTF-8''${encoded}`,
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
      });
    } catch (error) {
      if (isMissing(error)) return respondControlError(c, 404, 'ATTACHMENT_NOT_FOUND');
      throw error;
    }
  });
  api.route('/task/:taskId/attachments', files);

  api.get(
    '/task/:taskId/comment-attachments/:activityId/:fileId',
    validatePanelMetaHeaders(deps),
    async (c) => {
      c.header('Cache-Control', 'private, no-store');
      if (!deps.teambition) return respondControlError(c, 404, 'TB_ATTACHMENT_NOT_FOUND');
      const meta = c.get('panelMeta');
      try {
        const file = await deps.teambition.collaboration.downloadAttachment(
          { instanceId: meta.instanceId, userKey: meta.userKey ?? '' },
          {
            taskId: c.req.param('taskId'),
            activityId: c.req.param('activityId'),
            fileId: c.req.param('fileId'),
          },
        );
        const encoded = encodeURIComponent(file.name).replace(
          /['()*]/g,
          (ch) => `%${ch.charCodeAt(0).toString(16)}`,
        );
        return c.body(file.data, 200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(file.size),
          'Content-Disposition': `attachment; filename*=UTF-8''${encoded}`,
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'; sandbox",
        });
      } catch (error) {
        if (error instanceof PanelTeambitionError) {
          return respondControlError(c, error.status, error.code);
        }
        throw error;
      }
    },
  );
}
