import { getPanelSession } from '@/lib/panelSession';

export interface Att {
  id: string;
  name: string;
  size: number;
  created_at: string;
}

export function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
  const s = getPanelSession();
  if (!s) throw new Error('No panel session');
  const h: Record<string, string> = { 'X-Tdai-Service-Id': s.instanceId, ...extra };
  if (s.userKey) h['X-Tdai-User-Key'] = s.userKey;
  return h;
}

export async function fetchAttachment(
  base: string,
  id: string,
  signal: AbortSignal,
): Promise<Blob> {
  const r = await fetch(`${base}/${encodeURIComponent(id)}`, {
    headers: authHeaders(),
    credentials: 'include',
    signal,
  });
  if (!r.ok) throw new Error(String(r.status));
  return r.blob();
}

export async function uploadAttachment(
  base: string,
  file: File,
  signal?: AbortSignal,
): Promise<Att> {
  const r = await fetch(base, {
    method: 'POST',
    credentials: 'include',
    signal,
    headers: authHeaders({ 'X-Attachment-Name': encodeURIComponent(file.name) }),
    body: file,
  });
  if (!r.ok) throw new Error(String(r.status));
  const j = await r.json();
  if (j.code !== 0) throw new Error(j.code);
  return j.data;
}
