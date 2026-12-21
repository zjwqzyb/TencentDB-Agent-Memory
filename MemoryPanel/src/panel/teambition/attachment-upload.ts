import { PanelTeambitionError } from './contracts.js';

/**
 * Attachment transport for the official Teambition MCP.
 *
 * `teambition.task.upload-token-create` returns a presigned upload target and
 * a file token in `structuredContent.result`. The bytes are then PUT once to
 * that target without credentials, extra metadata headers, or redirects. The
 * token is passed to `teambition.task.comment` as `fileTokens`.
 *
 * The token, upload URL, form data and object key are credential-like values:
 * they live in memory for one upload and never appear in results, errors or
 * logs.
 */

/**
 * The only host Memhub sends attachment bytes to. Each Teambition environment
 * uses its own OSS account, so the match is exact and never a suffix.
 */
export const TEAMBITION_ATTACHMENT_UPLOAD_HOST =
  'teambition-file.oss-cn-zhangjiakou.aliyuncs.com';

export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
export const ATTACHMENT_UPLOAD_TIMEOUT_MS = 60_000;

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
};
const MIME_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,127}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,127}$/i;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** Parsed upload grant. `uploadUrl` and `fileToken` are sensitive. */
export interface TeambitionUploadGrant {
  uploadUrl: string;
  contentType: string;
  contentDisposition?: string;
  fileToken: string;
}

export interface TeambitionAttachmentUploadOptions {
  fetch?: typeof fetch;
  timeoutMs?: number;
  maxBytes?: number;
}

export function attachmentFileName(name: unknown): string {
  if (typeof name !== 'string' || !name.trim()) throw invalidRequest('attachment_name_invalid');
  if (/[\u0000-\u001f\u007f/\\]/.test(name) || Buffer.byteLength(name) > 255) {
    throw invalidRequest('attachment_name_invalid');
  }
  return name;
}

/** Decode strictly padded base64 and enforce the size limit before decoding. */
export function decodeAttachmentBase64(
  dataBase64: string,
  maxBytes = MAX_ATTACHMENT_BYTES,
): Uint8Array {
  if (typeof dataBase64 !== 'string' || dataBase64.length === 0) {
    throw invalidRequest('attachment_empty');
  }
  if (dataBase64.length > 4 * Math.ceil(maxBytes / 3)) {
    throw invalidRequest('attachment_too_large');
  }
  if (dataBase64.length % 4 !== 0 || !BASE64.test(dataBase64)) {
    throw invalidRequest('attachment_base64_invalid');
  }
  const bytes = Buffer.from(dataBase64, 'base64');
  if (bytes.byteLength === 0 || bytes.byteLength > maxBytes) {
    throw invalidRequest('attachment_too_large');
  }
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** Use the supplied MIME type, or infer it from a known image extension. */
export function attachmentFileType(name: string, mimeType?: string): string {
  const extension = name.includes('.') ? (name.split('.').pop() ?? '') : '';
  const type =
    mimeType === undefined
      ? (MIME_BY_EXTENSION[extension.toLowerCase()] ?? '')
      : mimeType.trim().toLowerCase();
  if (!type || !MIME_TYPE.test(type)) throw invalidRequest('attachment_type_invalid');
  return type;
}

/** Read Teambition's optional content disposition and make it a safe header value. */
function readContentDisposition(upload: unknown): string | undefined {
  const raw = isRecord(upload) ? upload.ContentDisposition : undefined;
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') throw rejected('grant_content_disposition_invalid');
  const value = raw.trim();
  if (!value) return undefined;
  if (/[\u0000-\u001f\u007f]/u.test(value)) {
    throw rejected('grant_content_disposition_invalid');
  }
  return value.replace(/[^\u0020-\u007e]/gu, (character) => {
    const bytes = new TextEncoder().encode(character);
    return Array.from(
      bytes,
      (byte) => `%${byte.toString(16).toUpperCase().padStart(2, '0')}`,
    ).join('');
  });
}

/**
 * Read the upload grant out of the official `upload-token-create` result.
 * The PUT content type is the one Teambition signed (`upload.ContentType`);
 * the requested type is only a fallback when the field is absent. The content
 * disposition is normalized to a safe single-line header value.
 */
export function parseTeambitionUploadGrant(
  payload: Record<string, unknown>,
  requestedType: string,
): TeambitionUploadGrant {
  const result = payload.result;
  if (!isRecord(result)) throw rejected('grant_missing');
  const fileToken = result.token;
  if (typeof fileToken !== 'string' || !fileToken || fileToken.length > 8192 || /[\r\n]/.test(fileToken)) {
    throw rejected('grant_token_invalid');
  }
  const uploadUrl = result.uploadUrl;
  if (typeof uploadUrl !== 'string' || uploadUrl.length === 0 || uploadUrl.length > 4096) {
    throw rejected('grant_url_invalid');
  }
  assertTrustedUploadUrl(uploadUrl);
  const upload = result.upload;
  const contentDisposition = readContentDisposition(upload);
  const contentType =
    isRecord(upload) && typeof upload.ContentType === 'string' && upload.ContentType.trim()
      ? upload.ContentType.trim()
      : requestedType;
  if (!MIME_TYPE.test(contentType)) throw rejected('grant_content_type_invalid');
  return { uploadUrl, contentType, contentDisposition, fileToken };
}

/**
 * PUT the bytes once. Any outcome other than a 2xx response is reported
 * without the URL or token. The presigned URL already carries the signed
 * request contract, so the PUT must not add Content-Type or
 * Content-Disposition headers.
 */
export async function putTeambitionAttachment(
  grant: TeambitionUploadGrant,
  data: Uint8Array,
  options: TeambitionAttachmentUploadOptions = {},
): Promise<void> {
  const fetchImpl = options.fetch ?? fetch;
  let response: Response;
  try {
    response = await fetchImpl(grant.uploadUrl, {
      method: 'PUT',
      headers: {},
      body: data,
      redirect: 'error',
      credentials: 'omit',
      signal: AbortSignal.timeout(options.timeoutMs ?? ATTACHMENT_UPLOAD_TIMEOUT_MS),
    });
  } catch (error) {
    throw indeterminate(
      error instanceof Error && error.name === 'AbortError' ? 'put_timeout' : 'put_no_response',
    );
  }
  await response.body?.cancel();
  if (response.ok) return;
  if (response.status >= 400 && response.status < 500) {
    throw rejected('put_rejected', { httpStatus: response.status });
  }
  throw indeterminate('put_failed', { httpStatus: response.status });
}

function assertTrustedUploadUrl(value: string): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw rejected('upload_url_invalid');
  }
  if (url.protocol !== 'https:') throw rejected('upload_url_not_https');
  // The URL parser lower-cases the hostname, so this is an exact host match.
  if (url.hostname !== TEAMBITION_ATTACHMENT_UPLOAD_HOST) {
    throw rejected('upload_url_host_untrusted');
  }
  if (url.port !== '' || url.username || url.password || url.hash) {
    throw rejected('upload_url_untrusted');
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** The caller's request is unusable; nothing has been sent anywhere. */
function invalidRequest(reason: string): PanelTeambitionError {
  return new PanelTeambitionError('TB_ATTACHMENT_INVALID', 400, 'request_failed', { reason });
}

/** Memhub or Teambition refused the upload before any byte was stored. */
function rejected(reason: string, details: Record<string, unknown> = {}): PanelTeambitionError {
  return new PanelTeambitionError('TB_ATTACHMENT_UPLOAD_REJECTED', 502, 'request_failed', {
    reason,
    ...details,
  });
}

/** The PUT was attempted and its outcome is unknown; reconcile before retrying. */
function indeterminate(reason: string, details: Record<string, unknown> = {}): PanelTeambitionError {
  return new PanelTeambitionError('TB_ATTACHMENT_INDETERMINATE', 504, 'request_failed', {
    reason,
    ...details,
  });
}
