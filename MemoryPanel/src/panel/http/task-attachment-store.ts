import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
export const ATTACHMENT_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

export interface Attachment {
  id: string;
  name: string;
  size: number;
  created_at: string;
}

/** Same scope formula for independent and Teambition tasks. */
export function attachmentScope(instanceId: string, teamId: string, taskId: string): string {
  return createHash('sha256')
    .update(JSON.stringify([instanceId, teamId, taskId]))
    .digest('hex');
}

export function attachmentDir(
  root: string,
  instanceId: string,
  teamId: string,
  taskId: string,
): string {
  return join(root, attachmentScope(instanceId, teamId, taskId));
}

export function attachmentUrl(taskId: string, fileId: string): string {
  return `/api/v1/task/${encodeURIComponent(taskId)}/attachments/${fileId}`;
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT';
}

export async function listAttachments(dir: string): Promise<Attachment[]> {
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
  return items;
}

/** Writes bytes to a private directory and returns only after the atomic rename. */
export async function saveAttachment(
  dir: string,
  name: string,
  bytes: Buffer,
): Promise<Attachment> {
  if (bytes.byteLength > MAX_ATTACHMENT_BYTES) {
    throw new Error('FILE_TOO_LARGE');
  }
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const pending = await mkdtemp(join(dir, '.upload-'));
  try {
    await writeFile(join(pending, 'file'), bytes, { flag: 'wx', mode: 0o600 });
    const data: Attachment = {
      id: randomUUID(),
      name,
      size: bytes.byteLength,
      created_at: new Date().toISOString(),
    };
    await writeFile(join(pending, 'info.json'), JSON.stringify(data), { mode: 0o600 });
    await rename(pending, join(dir, data.id));
    return data;
  } catch (error) {
    await rm(pending, { recursive: true, force: true });
    throw error;
  }
}

export async function readAttachment(
  dir: string,
  fileId: string,
): Promise<{ info: Attachment; bytes: Buffer } | null> {
  if (!ATTACHMENT_ID.test(fileId)) return null;
  try {
    const info = JSON.parse(await readFile(join(dir, fileId, 'info.json'), 'utf8')) as Attachment;
    const handle = await open(join(dir, fileId, 'file'), 'r');
    try {
      const bytes = await handle.readFile();
      return { info, bytes };
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}
