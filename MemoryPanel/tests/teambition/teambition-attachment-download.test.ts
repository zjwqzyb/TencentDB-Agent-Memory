import { describe, expect, it } from 'vitest';
import {
  assertTrustedAttachmentDownloadUrl,
  downloadTeambitionAttachment,
} from '../../src/panel/teambition/attachment-download.js';
import { PanelTeambitionError } from '../../src/panel/teambition/contracts.js';

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const URL_VALUE =
  'https://teambition-file.oss-cn-zhangjiakou.aliyuncs.com/download/file?sig=SECRET-SIGNATURE';
const FILE = {
  id: 'a00000000000000000000001',
  name: '截图.png',
  size: PNG.byteLength,
  mimeType: 'image/png',
  downloadUrl: URL_VALUE,
};

function pngResponse(options: {
  bytes?: Uint8Array;
  type?: string;
  length?: string;
  status?: number;
} = {}) {
  const bytes = options.bytes ?? PNG;
  const headers = new Headers();
  if (options.type !== undefined) headers.set('content-type', options.type);
  if (options.length !== undefined) headers.set('content-length', options.length);
  return new Response(bytes, { status: options.status ?? 200, headers });
}

async function errorCode(promise: Promise<unknown>): Promise<string> {
  const error = await promise.then(
    () => {
      throw new Error('expected rejection');
    },
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(PanelTeambitionError);
  return (error as PanelTeambitionError).code;
}

describe('Teambition signed attachment download', () => {
  it('accepts only the exact verified official HTTPS host', () => {
    expect(assertTrustedAttachmentDownloadUrl(URL_VALUE).hostname).toBe(
      'teambition-file.oss-cn-zhangjiakou.aliyuncs.com',
    );
    for (const value of [
      'http://teambition-file.oss-cn-zhangjiakou.aliyuncs.com/file',
      'https://teambition-file.oss-cn-hangzhou.aliyuncs.com/file',
      'https://teambition-file.oss-cn-zhangjiakou.aliyuncs.com.evil.example/file',
      'https://teambition-file.oss-cn-zhangjiakou.aliyuncs.com:8443/file',
      'https://user@teambition-file.oss-cn-zhangjiakou.aliyuncs.com/file',
      'https://teambition-file.oss-cn-zhangjiakou.aliyuncs.com/file#fragment',
      'not a url',
    ]) {
      expect(() => assertTrustedAttachmentDownloadUrl(value)).toThrow(
        expect.objectContaining({ code: 'TB_ATTACHMENT_DOWNLOAD_REJECTED' }),
      );
    }
  });

  it('downloads without credentials or redirects and validates image bytes', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return pngResponse({ type: 'image/png', length: String(PNG.byteLength) });
    }) as typeof fetch;
    const result = await downloadTeambitionAttachment(FILE, { fetch: fetchImpl });
    expect(result).toEqual({
      data: PNG,
      name: '截图.png',
      size: PNG.byteLength,
      mimeType: 'image/png',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.init).toMatchObject({ method: 'GET', redirect: 'error', credentials: 'omit' });
    expect(new Headers(calls[0]!.init.headers).has('authorization')).toBe(false);
  });

  it('refuses oversized or active metadata before any network request', async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return pngResponse();
    }) as typeof fetch;
    expect(await errorCode(downloadTeambitionAttachment(
      { ...FILE, size: 20 * 1024 * 1024 + 1 },
      { fetch: fetchImpl },
    ))).toBe('TB_ATTACHMENT_TOO_LARGE');
    expect(await errorCode(downloadTeambitionAttachment(
      { ...FILE, mimeType: 'image/svg+xml' },
      { fetch: fetchImpl },
    ))).toBe('TB_ATTACHMENT_DOWNLOAD_REJECTED');
    expect(calls).toBe(0);
  });

  it('rejects redirects, MIME, length and PNG signature mismatches without leaking the URL', async () => {
    const cases = [
      pngResponse({ status: 302 }),
      pngResponse({ type: 'image/jpeg' }),
      pngResponse({ length: '9' }),
      pngResponse({ bytes: PNG.slice(0, 7) }),
      pngResponse({ bytes: new Uint8Array(8) }),
    ];
    for (const response of cases) {
      const fetchImpl = (async () => response) as typeof fetch;
      const error = await downloadTeambitionAttachment(FILE, { fetch: fetchImpl }).then(
        () => null,
        (reason: unknown) => reason as PanelTeambitionError,
      );
      expect(error).toBeInstanceOf(PanelTeambitionError);
      expect(error!.code).toBe('TB_ATTACHMENT_DOWNLOAD_REJECTED');
      expect(`${error!.message} ${JSON.stringify(error!.details)} ${error!.stack}`).not.toContain(
        'SECRET-SIGNATURE',
      );
    }
  });

  it('caps a body larger than the declared and configured limits while reading', async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(20 * 1024 * 1024 + 1));
      },
      cancel() {
        cancelled = true;
      },
    });
    const fetchImpl = (async () => new Response(stream)) as typeof fetch;
    expect(await errorCode(downloadTeambitionAttachment(
      { ...FILE, size: 20 * 1024 * 1024, mimeType: 'application/octet-stream' },
      { fetch: fetchImpl },
    ))).toBe('TB_ATTACHMENT_TOO_LARGE');
    expect(cancelled).toBe(true);
  });

  it('reports a transport timeout as indeterminate without including the signed URL', async () => {
    const fetchImpl = (async () => {
      throw Object.assign(new Error(URL_VALUE), { name: 'AbortError' });
    }) as typeof fetch;
    const error = await downloadTeambitionAttachment(FILE, { fetch: fetchImpl }).then(
      () => null,
      (reason: unknown) => reason as PanelTeambitionError,
    );
    expect(error).toMatchObject({
      code: 'TB_ATTACHMENT_DOWNLOAD_INDETERMINATE',
      details: { reason: 'download_timeout' },
    });
    expect(`${error!.message} ${JSON.stringify(error!.details)} ${error!.stack}`).not.toContain(
      'SECRET-SIGNATURE',
    );
  });
});
