import { PanelTeambitionError } from './contracts.js';
import {
  attachmentFileName,
  MAX_ATTACHMENT_BYTES,
} from './attachment-upload.js';
import type { TeambitionCommentFile } from './comment-text.js';

/**
 * Exact HTTPS object-store hosts verified for the official Teambition file
 * tool. Do not add a suffix match or an unverified regional alias here.
 */
export const TEAMBITION_ATTACHMENT_DOWNLOAD_HOSTS: ReadonlySet<string> = new Set([
  'teambition-file.oss-cn-zhangjiakou.aliyuncs.com',
]);

export const ATTACHMENT_DOWNLOAD_TIMEOUT_MS = 60_000;
const MIME_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,127}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,127}$/i;
const BLOCKED_MIME_TYPES = new Set(['text/html', 'text/xml', 'image/svg+xml']);

export interface TeambitionDownloadOptions {
  fetch?: typeof fetch;
  timeoutMs?: number;
  maxBytes?: number;
}

export interface TeambitionSignedFile extends Omit<TeambitionCommentFile, 'size' | 'mimeType'> {
  size: number;
  mimeType: string;
  downloadUrl: string;
}

export function commentAttachmentUrl(
  taskId: string,
  activityId: string,
  fileId: string,
): string {
  return `/api/v1/task/${encodeURIComponent(taskId)}/comment-attachments/${encodeURIComponent(activityId)}/${encodeURIComponent(fileId)}`;
}

/** Validate a signed URL without ever including it in an error. */
export function assertTrustedAttachmentDownloadUrl(value: string): URL {
  if (value.length > 4096) throw downloadRejected('download_url_invalid');
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw downloadRejected('download_url_invalid');
  }
  if (url.protocol !== 'https:') throw downloadRejected('download_url_not_https');
  if (!TEAMBITION_ATTACHMENT_DOWNLOAD_HOSTS.has(url.hostname)) {
    throw downloadRejected('download_url_host_untrusted');
  }
  if (url.port !== '' || url.username || url.password || url.hash) {
    throw downloadRejected('download_url_untrusted');
  }
  return url;
}

/**
 * Fetch one already-authorized comment file. The signed URL is used in memory
 * only. Redirects and credentials are forbidden, bytes are capped while they
 * are read, and the declared metadata must match the actual response.
 */
export async function downloadTeambitionAttachment(
  file: TeambitionSignedFile,
  options: TeambitionDownloadOptions = {},
): Promise<{ data: Uint8Array<ArrayBuffer>; name: string; size: number; mimeType: string }> {
  const name = attachmentFileName(file.name);
  const maxBytes = options.maxBytes ?? MAX_ATTACHMENT_BYTES;
  if (!Number.isSafeInteger(file.size) || file.size < 0 || file.size > maxBytes) {
    throw new PanelTeambitionError('TB_ATTACHMENT_TOO_LARGE', 413);
  }
  const mimeType = file.mimeType?.trim().toLowerCase() ?? '';
  if (!mimeType || !MIME_TYPE.test(mimeType) || BLOCKED_MIME_TYPES.has(mimeType)) {
    throw downloadRejected('file_type_invalid');
  }
  const url = assertTrustedAttachmentDownloadUrl(file.downloadUrl);
  let response: Response;
  try {
    response = await (options.fetch ?? fetch)(url, {
      method: 'GET',
      headers: {},
      redirect: 'error',
      credentials: 'omit',
      signal: AbortSignal.timeout(options.timeoutMs ?? ATTACHMENT_DOWNLOAD_TIMEOUT_MS),
    });
  } catch (error) {
    throw new PanelTeambitionError(
      'TB_ATTACHMENT_DOWNLOAD_INDETERMINATE',
      504,
      'request_failed',
      { reason: error instanceof Error && error.name === 'AbortError' ? 'download_timeout' : 'download_no_response' },
    );
  }
  if (response.redirected || !response.ok) {
    await response.body?.cancel();
    throw downloadRejected(
      response.redirected || (response.status >= 300 && response.status < 400)
        ? 'download_redirect_rejected'
        : 'download_rejected',
      { httpStatus: response.status },
    );
  }
  const responseMimeType = (response.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase();
  if (
    responseMimeType &&
    !['application/octet-stream', 'binary/octet-stream'].includes(responseMimeType) &&
    responseMimeType !== mimeType
  ) {
    await response.body?.cancel();
    throw downloadRejected('response_type_mismatch');
  }
  const declaredLength = response.headers.get('content-length');
  if (declaredLength !== null && (!/^\d+$/.test(declaredLength) || Number(declaredLength) !== file.size)) {
    await response.body?.cancel();
    throw downloadRejected('response_size_mismatch');
  }
  let data: Uint8Array<ArrayBuffer>;
  try {
    data = await readBytes(response, file.size, maxBytes);
  } catch (error) {
    if (error instanceof PanelTeambitionError) throw error;
    throw new PanelTeambitionError(
      'TB_ATTACHMENT_DOWNLOAD_INDETERMINATE',
      504,
      'request_failed',
      { reason: 'download_interrupted' },
    );
  }
  if (data.byteLength !== file.size) throw downloadRejected('response_size_mismatch');
  if (!matchesImageSignature(mimeType, data)) {
    throw downloadRejected('file_signature_mismatch');
  }
  return { data, name, size: data.byteLength, mimeType };
}

async function readBytes(
  response: Response,
  expectedSize: number,
  maxBytes: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const reader = response.body?.getReader();
  if (!reader) {
    if (expectedSize === 0) return new Uint8Array();
    throw downloadRejected('response_size_mismatch');
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw new PanelTeambitionError('TB_ATTACHMENT_TOO_LARGE', 413);
      }
      if (size > expectedSize) {
        await reader.cancel();
        throw downloadRejected('response_size_mismatch');
      }
      chunks.push(chunk.value);
    }
  } finally {
    reader.releaseLock();
  }
  const data = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    data.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return data;
}

function matchesImageSignature(mimeType: string, data: Uint8Array): boolean {
  if (mimeType === 'image/png') {
    return data.length >= 8 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e &&
      data[3] === 0x47 && data[4] === 0x0d && data[5] === 0x0a && data[6] === 0x1a && data[7] === 0x0a;
  }
  if (mimeType === 'image/jpeg') {
    return data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
  }
  if (mimeType === 'image/gif') {
    return data.length >= 6 && ['GIF87a', 'GIF89a'].includes(
      String.fromCharCode(...data.slice(0, 6)),
    );
  }
  if (mimeType === 'image/webp') {
    return data.length >= 12 && String.fromCharCode(...data.slice(0, 4)) === 'RIFF' &&
      String.fromCharCode(...data.slice(8, 12)) === 'WEBP';
  }
  return true;
}

function downloadRejected(
  reason: string,
  details: Record<string, unknown> = {},
): PanelTeambitionError {
  return new PanelTeambitionError('TB_ATTACHMENT_DOWNLOAD_REJECTED', 502, 'request_failed', {
    reason,
    ...details,
  });
}
