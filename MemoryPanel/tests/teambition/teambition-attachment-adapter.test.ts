import { describe, expect, it } from 'vitest';
import {
  attachmentFileType,
  decodeAttachmentBase64,
  parseTeambitionUploadGrant,
  TEAMBITION_ATTACHMENT_UPLOAD_HOST,
} from '../../src/panel/teambition/attachment-upload.js';
import {
  displayCommentText,
  parseTeambitionCommentContent,
  stripMemhubMarker,
} from '../../src/panel/teambition/comment-text.js';
import {
  PanelTeambitionError,
  TEAMBITION_ATTACHMENT_WRITE_TOOLS,
} from '../../src/panel/teambition/contracts.js';
import { OfficialTeambitionWriteService } from '../../src/panel/teambition/official-mcp-write.js';

const PNG_1PX_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j1ioAAAAASUVORK5CYII=';
const MARKER = 'memhub:op:0123456789abcdef';
const UPLOAD_URL = `https://${TEAMBITION_ATTACHMENT_UPLOAD_HOST}/task/abc`;
const TOKEN = 'token-secret-value';

function toolResult(structuredContent: Record<string, unknown>) {
  return { structuredContent };
}

/** Shape observed from the official upload-token-create tool, with fake values. */
function uploadGrantResult(overrides: Record<string, unknown> = {}) {
  return {
    code: 200,
    errorCode: null,
    errorMessage: null,
    requestId: 'req-1',
    traceId: 'trace-1',
    result: {
      downloadUrl: 'https://download.example/secret',
      sdk: 'oss',
      token: TOKEN,
      upload: {
        Bucket: 'secret-bucket',
        ContentDisposition: 'attachment',
        ContentType: 'image/png',
        Key: 'secret-key',
      },
      uploadFormData: { OSSAccessKeyId: 'secret-id' },
      uploadUrl: UPLOAD_URL,
      ...overrides,
    },
  };
}

function commentActivity(overrides: Record<string, unknown> = {}) {
  return {
    id: 'comment-1',
    action: 'comment',
    boundToObjectId: 'task-1',
    boundToObjectType: 'task',
    content: 'hello',
    creatorId: 'tb-a',
    createTime: '2026-12-18T08:00:00.000Z',
    ...overrides,
  };
}

function recordingFetch(status = 200) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(null, { status });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

function refusingFetch() {
  const fetchImpl = (async () => {
    throw new Error('PUT must not be attempted');
  }) as typeof fetch;
  return fetchImpl;
}

async function expectPanelError(promise: Promise<unknown>, code: string): Promise<PanelTeambitionError> {
  const error = await promise.then(
    () => {
      throw new Error(`expected ${code}`);
    },
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(PanelTeambitionError);
  expect((error as PanelTeambitionError).code).toBe(code);
  return error as PanelTeambitionError;
}

function expectNoSecrets(error: PanelTeambitionError, ...secrets: string[]) {
  const text = `${error.message} ${error.stack ?? ''} ${JSON.stringify(error.details)}`;
  for (const secret of secrets) {
    if (secret) expect(text).not.toContain(secret);
  }
}

describe('comment text', () => {
  it('unwraps the official envelope and hides only the trailing Memhub line', () => {
    const raw = JSON.stringify({
      attachments: [],
      comment: `正文\n\n${MARKER}`,
      isOnlyNotifyMentions: false,
      files: [],
    });
    expect(displayCommentText(raw)).toBe('正文');
    expect(parseTeambitionCommentContent(raw)).toEqual({ comment: `正文\n\n${MARKER}`, files: [] });
  });

  it('keeps the user text intact when the marker is not a complete trailing line', () => {
    expect(displayCommentText(`foo ${MARKER}`)).toBe(`foo ${MARKER}`);
    expect(displayCommentText(`foo\n${MARKER}`)).toBe(`foo\n${MARKER}`);
    expect(displayCommentText(`${MARKER}\nmore`)).toBe(`${MARKER}\nmore`);
    expect(displayCommentText(`foo\n\n${MARKER.toUpperCase()}`)).toBe(
      `foo\n\n${MARKER.toUpperCase()}`,
    );
    expect(displayCommentText(`foo\n\nmemhub:op:0123456789abcde`)).toBe(
      'foo\n\nmemhub:op:0123456789abcde',
    );
    expect(displayCommentText('no marker\n\n')).toBe('no marker\n\n');
  });

  it('removes the separator Memhub added and preserves trailing newlines of the user text', () => {
    expect(stripMemhubMarker(`正文\n\n${MARKER}`)).toBe('正文');
    expect(stripMemhubMarker(`正文\r\n\r\n${MARKER}`)).toBe('正文');
    expect(stripMemhubMarker(`正文\n\n${MARKER}\n`)).toBe('正文');
    expect(stripMemhubMarker(`正文\n\n\n${MARKER}`)).toBe('正文\n');
    expect(stripMemhubMarker(`正文\n\n\n\n${MARKER}`)).toBe('正文\n\n');
  });

  it('returns arbitrary JSON-looking user text unchanged', () => {
    for (const text of [
      '{"foo":1}',
      '["a", "b"]',
      '{"comment":"hi"}',
      JSON.stringify({ comment: 'hi', attachments: [] }),
      JSON.stringify({ comment: 123, attachments: [], files: [] }),
      '"just a string"',
      'null',
    ]) {
      expect(displayCommentText(text)).toBe(text);
      expect(parseTeambitionCommentContent(text)).toBeNull();
    }
  });

  it('extracts files by their stable fileId and skips entries without one', () => {
    const raw = JSON.stringify({
      attachments: [],
      comment: 'see attached',
      isOnlyNotifyMentions: false,
      files: [
        { fileId: 'file-1', fileName: 'a.png', fileSize: 68 },
        { fileId: 'file-2', name: 'b.jpg', size: 12 },
        { fileId: 'file-3', fileName: 'c.gif' },
        { fileName: 'no-id.png' },
        'garbage',
        null,
      ],
    });
    expect(parseTeambitionCommentContent(raw)?.files).toEqual([
      { id: 'file-1', name: 'a.png', size: 68 },
      { id: 'file-2', name: 'b.jpg', size: 12 },
      { id: 'file-3', name: 'c.gif' },
    ]);
  });
});

describe('attachment request validation', () => {
  it('decodes strictly padded base64 within the limit', () => {
    expect(Array.from(decodeAttachmentBase64('AAEC', 10))).toEqual([0, 1, 2]);
    for (const value of ['', 'A', 'AB C', 'AA==AA==', '====', 'AA=A']) {
      expect(() => decodeAttachmentBase64(value, 10)).toThrow(PanelTeambitionError);
    }
    expect(() => decodeAttachmentBase64('AAEC', 2)).toThrow(
      expect.objectContaining({ code: 'TB_ATTACHMENT_INVALID', details: { reason: 'attachment_too_large' } }),
    );
  });

  it('uses the supplied MIME type or infers a known image type from the extension', () => {
    expect(attachmentFileType('a.PNG')).toBe('image/png');
    expect(attachmentFileType('a.jpeg')).toBe('image/jpeg');
    expect(attachmentFileType('a.dat', 'Image/WebP')).toBe('image/webp');
    for (const args of [['a.txt'], ['a', 'text'], ['a', 'image/png\r\nx'], ['a', '']]) {
      expect(() => attachmentFileType(args[0]!, args[1])).toThrow(PanelTeambitionError);
    }
  });
});

describe('upload grant', () => {
  it('accepts only the exact official HTTPS host', () => {
    const grant = parseTeambitionUploadGrant(uploadGrantResult(), 'image/jpeg');
    expect(grant).toEqual({
      uploadUrl: UPLOAD_URL,
      contentType: 'image/png',
      contentDisposition: 'attachment',
      fileToken: TOKEN,
    });
    const untrusted = [
      'http://teambition-file.oss-cn-zhangjiakou.aliyuncs.com/task/abc',
      'https://teambition-file.oss-cn-zhangjiakou.aliyuncs.com.evil.example/task/abc',
      'https://evil-teambition-file.oss-cn-zhangjiakou.aliyuncs.com/task/abc',
      'https://teambition-file.oss-cn-hangzhou.aliyuncs.com/task/abc',
      'https://aliyuncs.com/task/abc',
      'https://teambition-file.oss-cn-zhangjiakou.aliyuncs.com:8443/task/abc',
      'https://user@teambition-file.oss-cn-zhangjiakou.aliyuncs.com/task/abc',
      'https://teambition-file.oss-cn-zhangjiakou.aliyuncs.com/task/abc#frag',
      'not a url',
      '',
    ];
    for (const uploadUrl of untrusted) {
      let error: unknown;
      try {
        parseTeambitionUploadGrant(uploadGrantResult({ uploadUrl }), 'image/png');
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(PanelTeambitionError);
      expect((error as PanelTeambitionError).code).toBe('TB_ATTACHMENT_UPLOAD_REJECTED');
      expectNoSecrets(error as PanelTeambitionError, uploadUrl, TOKEN);
    }
  });

  it('falls back to the requested type and rejects grants without a token', () => {
    const withoutType = uploadGrantResult();
    (withoutType.result.upload as Record<string, unknown>).ContentType = ' ';
    expect(parseTeambitionUploadGrant(withoutType, 'image/gif').contentType).toBe('image/gif');
    expect(() => parseTeambitionUploadGrant({ result: { uploadUrl: UPLOAD_URL } }, 'image/png')).toThrow(
      expect.objectContaining({ code: 'TB_ATTACHMENT_UPLOAD_REJECTED', details: { reason: 'grant_token_invalid' } }),
    );
    expect(() => parseTeambitionUploadGrant({ code: 200 }, 'image/png')).toThrow(
      expect.objectContaining({ details: { reason: 'grant_missing' } }),
    );
  });

  it('passes a legal single-line ContentDisposition and percent-encodes non-ASCII by code point', () => {
    const withChinese = uploadGrantResult();
    (withChinese.result.upload as Record<string, unknown>).ContentDisposition =
      `attachment; filename*=UTF-8''中文.png`;
    expect(
      parseTeambitionUploadGrant(
        withChinese,
        'image/png',
      ).contentDisposition,
    ).toBe(`attachment; filename*=UTF-8''%E4%B8%AD%E6%96%87.png`);

    const ascii = uploadGrantResult();
    (ascii.result.upload as Record<string, unknown>).ContentDisposition =
      'attachment; filename="shot.png"';
    expect(parseTeambitionUploadGrant(ascii, 'image/png').contentDisposition).toBe(
      'attachment; filename="shot.png"',
    );

    const nonBmp = uploadGrantResult();
    (nonBmp.result.upload as Record<string, unknown>).ContentDisposition =
      `attachment; filename*=UTF-8''😀.png`;
    expect(parseTeambitionUploadGrant(nonBmp, 'image/png').contentDisposition).toBe(
      `attachment; filename*=UTF-8''%F0%9F%98%80.png`,
    );

    const missing = uploadGrantResult();
    delete (missing.result.upload as Record<string, unknown>).ContentDisposition;
    expect(parseTeambitionUploadGrant(missing, 'image/png').contentDisposition).toBeUndefined();

    const blank = uploadGrantResult();
    (blank.result.upload as Record<string, unknown>).ContentDisposition = ' ';
    expect(parseTeambitionUploadGrant(blank, 'image/png').contentDisposition).toBeUndefined();
  });
});

describe('official attachment upload', () => {
  it('is an allowed attachment write tool', () => {
    expect(TEAMBITION_ATTACHMENT_WRITE_TOOLS.has('teambition.task.upload-token-create')).toBe(true);
  });

  it('requests a token with the official arguments and PUTs once without credentials', async () => {
    const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
    const { calls: puts, fetchImpl } = recordingFetch(200);
    const service = new OfficialTeambitionWriteService(
      async (tool, args) => {
        calls.push({ tool, args });
        return toolResult(uploadGrantResult());
      },
      { fetch: fetchImpl },
    );

    const result = await service.uploadAttachment({
      taskId: 'task-1',
      name: 'shot.png',
      dataBase64: PNG_1PX_BASE64,
      mimeType: 'image/png',
    });

    expect(calls).toEqual([
      {
        tool: 'teambition.task.upload-token-create',
        args: {
          taskId: 'task-1',
          fileName: 'shot.png',
          fileSize: Buffer.from(PNG_1PX_BASE64, 'base64').byteLength,
          fileType: 'image/png',
        },
      },
    ]);
    expect(puts).toHaveLength(1);
    expect(puts[0]!.url).toBe(UPLOAD_URL);
    expect(puts[0]!.init).toMatchObject({
      method: 'PUT',
      redirect: 'error',
      credentials: 'omit',
    });
    expect(puts[0]!.init.headers).toEqual({});
    expect(Array.from(puts[0]!.init.body as Uint8Array)).toEqual(
      Array.from(Buffer.from(PNG_1PX_BASE64, 'base64')),
    );
    expect(result.fileToken).toBe(TOKEN);
    expect(result.taskId).toBe('task-1');
    expect(result.raw).toEqual({
      taskId: 'task-1',
      fileName: 'shot.png',
      fileSize: Buffer.from(PNG_1PX_BASE64, 'base64').byteLength,
      fileType: 'image/png',
      uploaded: true,
    });
    const serialized = JSON.stringify(result.raw);
    for (const secret of [TOKEN, UPLOAD_URL, 'uploadFormData', 'secret-key', 'secret-bucket', 'downloadUrl']) {
      expect(serialized).not.toContain(secret);
    }
  });

  it('parses the signed metadata but sends a bare PUT', async () => {
    const { calls: puts, fetchImpl } = recordingFetch(200);
    const service = new OfficialTeambitionWriteService(
      async () => toolResult(uploadGrantResult()),
      { fetch: fetchImpl },
    );
    await service.uploadAttachment({ taskId: 'task-1', name: 'photo.JPG', dataBase64: PNG_1PX_BASE64 });
    expect(puts[0]!.init.headers).toEqual({});
  });

  it('omits all metadata headers when the grant has no non-empty value', async () => {
    for (const disposition of [undefined, ' ', '']) {
      const { calls: puts, fetchImpl } = recordingFetch(200);
      const service = new OfficialTeambitionWriteService(
        async () => {
          const result = uploadGrantResult();
          const upload = result.result.upload as Record<string, unknown>;
          if (disposition === undefined) delete upload.ContentDisposition;
          else upload.ContentDisposition = disposition;
          return toolResult(result);
        },
        { fetch: fetchImpl },
      );
      await service.uploadAttachment({ taskId: 'task-1', name: 'photo.JPG', dataBase64: PNG_1PX_BASE64 });
      expect(puts[0]!.init.headers).toEqual({});
    }
  });

  it('rejects unusable requests before calling any tool', async () => {
    let calls = 0;
    const service = new OfficialTeambitionWriteService(
      async () => {
        calls += 1;
        return toolResult(uploadGrantResult());
      },
      { fetch: refusingFetch(), maxBytes: 1024 },
    );
    const invalid = [
      { taskId: 'task-1', name: 'a.png', dataBase64: 'not base64' },
      { taskId: 'task-1', name: 'a.png', dataBase64: '' },
      { taskId: 'task-1', name: '../a.png', dataBase64: PNG_1PX_BASE64 },
      { taskId: 'task-1', name: 'dir/a.png', dataBase64: PNG_1PX_BASE64 },
      { taskId: 'task-1', name: '', dataBase64: PNG_1PX_BASE64 },
      { taskId: 'task-1', name: 'a.txt', dataBase64: PNG_1PX_BASE64 },
      { taskId: 'task-1', name: 'a.png', dataBase64: PNG_1PX_BASE64, mimeType: 'text' },
      { taskId: 'task-1', name: 'a.png', dataBase64: Buffer.alloc(1025).toString('base64') },
    ];
    for (const input of invalid) {
      await expectPanelError(service.uploadAttachment(input), 'TB_ATTACHMENT_INVALID');
    }
    expect(calls).toBe(0);
  });

  it('never PUTs when the grant points elsewhere or is malformed', async () => {
    for (const result of [
      uploadGrantResult({ uploadUrl: 'https://teambition-file.oss-cn-hangzhou.aliyuncs.com/x' }),
      uploadGrantResult({ token: '' }),
      uploadGrantResult({ upload: { ContentType: 'image/png', ContentDisposition: 'attachment\r\nX-Evil: 1' } }),
      { downloadUrl: 'x' },
    ]) {
      const service = new OfficialTeambitionWriteService(async () => toolResult({ code: 200, result }), {
        fetch: refusingFetch(),
      });
      const error = await expectPanelError(
        service.uploadAttachment({ taskId: 'task-1', name: 'a.png', dataBase64: PNG_1PX_BASE64 }),
        'TB_ATTACHMENT_UPLOAD_REJECTED',
      );
      expectNoSecrets(error, TOKEN, UPLOAD_URL);
    }
  });

  it('maps official token errors without a PUT', async () => {
    for (const [payload, code] of [
      [{ code: 500, errorMessage: 'failed' }, 'TB_WRITE_FAILED'],
      [{ error: 'permission_denied' }, 'TB_WRITE_REJECTED'],
      [{ error: 'not_found' }, 'TB_TASK_NOT_FOUND'],
    ] as const) {
      const service = new OfficialTeambitionWriteService(async () => toolResult(payload), {
        fetch: refusingFetch(),
      });
      await expectPanelError(
        service.uploadAttachment({ taskId: 'task-1', name: 'a.png', dataBase64: PNG_1PX_BASE64 }),
        code,
      );
    }
  });

  it('reports a refused PUT as rejected and an unknown PUT outcome as indeterminate', async () => {
    const base = { taskId: 'task-1', name: 'a.png', dataBase64: PNG_1PX_BASE64 };
    const grant = async () => toolResult(uploadGrantResult());

    const refused = new OfficialTeambitionWriteService(grant, { fetch: recordingFetch(403).fetchImpl });
    const rejected = await expectPanelError(
      refused.uploadAttachment(base),
      'TB_ATTACHMENT_UPLOAD_REJECTED',
    );
    expect(rejected.details).toEqual({ reason: 'put_rejected', httpStatus: 403 });
    expectNoSecrets(rejected, TOKEN, UPLOAD_URL);

    const failed = new OfficialTeambitionWriteService(grant, { fetch: recordingFetch(500).fetchImpl });
    await expectPanelError(failed.uploadAttachment(base), 'TB_ATTACHMENT_INDETERMINATE');

    const redirected = new OfficialTeambitionWriteService(grant, {
      fetch: (async () => {
        throw new TypeError('fetch failed');
      }) as typeof fetch,
    });
    const network = await expectPanelError(
      redirected.uploadAttachment(base),
      'TB_ATTACHMENT_INDETERMINATE',
    );
    expect(network.details).toEqual({ reason: 'put_no_response' });
    expectNoSecrets(network, TOKEN, UPLOAD_URL);

    const timedOut = new OfficialTeambitionWriteService(grant, {
      fetch: (async () => {
        const error = new Error('The operation was aborted');
        error.name = 'AbortError';
        throw error;
      }) as typeof fetch,
    });
    await expectPanelError(timedOut.uploadAttachment(base), 'TB_ATTACHMENT_INDETERMINATE');
  });
});

describe('comment file tokens and read-back', () => {
  it('passes fileTokens to the official comment tool and validates them first', async () => {
    const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
    const service = new OfficialTeambitionWriteService(async (tool, args) => {
      calls.push({ tool, args });
      return toolResult({ id: 'comment-1' });
    });
    const result = await service.commentTask({
      taskId: 'task-1',
      content: 'hello',
      fileTokens: ['token-a', 'token-b'],
    });
    expect(result.commentId).toBe('comment-1');
    expect(calls).toEqual([
      {
        tool: 'teambition.task.comment',
        args: { taskId: 'task-1', content: 'hello', fileTokens: ['token-a', 'token-b'] },
      },
    ]);
    for (const fileTokens of [[], [''], ['a', ''], new Array(31).fill('a')]) {
      await expectPanelError(service.commentTask({ taskId: 'task-1', content: 'x', fileTokens }), 'TB_ATTACHMENT_INVALID');
    }
    expect(calls).toHaveLength(1);
  });

  it('keeps raw comment content for reconciliation and adds parsed files', async () => {
    const withFiles = JSON.stringify({
      attachments: [],
      comment: `see attached\n\n${MARKER}`,
      isOnlyNotifyMentions: false,
      files: [{ fileId: 'file-1', fileName: 'shot.png', fileSize: 68 }],
    });
    const service = new OfficialTeambitionWriteService(async () =>
      toolResult({
        result: [
          commentActivity({ id: 'comment-1', content: withFiles }),
          commentActivity({ id: 'comment-2', content: `plain\n\n${MARKER}` }),
        ],
        nextPageToken: null,
      }),
    );
    const comments = await service.readComments('task-1');
    expect(comments).toEqual([
      {
        id: 'comment-1',
        taskId: 'task-1',
        authorId: 'tb-a',
        content: withFiles,
        createdAt: '2026-12-18T08:00:00.000Z',
        files: [{ id: 'file-1', name: 'shot.png', size: 68 }],
      },
      {
        id: 'comment-2',
        taskId: 'task-1',
        authorId: 'tb-a',
        content: `plain\n\n${MARKER}`,
        createdAt: '2026-12-18T08:00:00.000Z',
      },
    ]);
    expect(comments[0]!.content).toContain(MARKER);
    expect(displayCommentText(comments[0]!.content)).toBe('see attached');
  });

  it('keeps bare official file ids unresolved while reading comments', async () => {
    const FILE_A = 'a00000000000000000000001';
    const FILE_B = 'b00000000000000000000002';
    const withIds = JSON.stringify({
      attachments: [],
      comment: `see attached\n\n${MARKER}`,
      isOnlyNotifyMentions: false,
      files: [FILE_A, FILE_B, FILE_A, 'not-an-id', 42, null],
    });
    const mixed = JSON.stringify({
      attachments: [],
      comment: 'mixed',
      files: [{ fileId: 'file-1', fileName: 'inline.png', fileSize: 3 }, FILE_B],
    });
    const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
    const service = new OfficialTeambitionWriteService(async (tool, args) => {
      calls.push({ tool, args });
      return toolResult({
        result: [
          commentActivity({ id: 'comment-1', content: withIds }),
          commentActivity({ id: 'comment-2', content: mixed }),
          commentActivity({ id: 'comment-3', content: 'plain text' }),
        ],
        nextPageToken: null,
      });
    });
    const comments = await service.readComments('task-1');
    expect(comments.map((comment) => [comment.id, comment.files, comment.fileIds])).toEqual([
      ['comment-1', [], [FILE_A, FILE_B]],
      ['comment-2', [{ id: 'file-1', name: 'inline.png', size: 3 }], [FILE_B]],
      ['comment-3', undefined, undefined],
    ]);
    // Reading a task never queries file metadata.
    expect(calls.map((call) => call.tool)).toEqual(['teambition.task.activity']);
  });

  it('reads file metadata for one comment only, keeping requested ids with a name and size', async () => {
    const FILE_A = 'a00000000000000000000001';
    const FILE_B = 'b00000000000000000000002';
    const FILE_C = 'c00000000000000000000003';
    const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
    const service = new OfficialTeambitionWriteService(async (tool, args) => {
      calls.push({ tool, args });
      return toolResult({
        result: [
          // Requested and complete.
          { id: FILE_A, fileName: 'a.png', fileSize: 8, mimeType: 'image/png', downloadUrl: 'https://signed.example/SECRET' },
          // Requested twice; the second row is ignored.
          { id: FILE_A, fileName: 'dup.png', fileSize: 9 },
          // Requested, but without a name or without a size: left unverified.
          { id: FILE_B, fileSize: 12 },
          { id: FILE_B, fileName: 'b.png' },
          // Complete, but not requested for this comment.
          { id: FILE_C, fileName: 'c.png', fileSize: 1 },
          // Not a file id at all.
          { id: 'not-an-id', fileName: 'x.png', fileSize: 1 },
          'garbage',
          null,
        ],
      });
    });
    const files = await service.readCommentFiles('task-1', 'comment-1', [FILE_A, FILE_B, FILE_A, 'bad']);
    expect(files).toEqual([{ id: FILE_A, name: 'a.png', size: 8, mimeType: 'image/png' }]);
    expect(calls).toEqual([
      {
        tool: 'teambition.task.file-query',
        args: { taskId: 'task-1', activityId: 'comment-1', fileIds: `${FILE_A},${FILE_B}`, needSign: false },
      },
    ]);
    expect(JSON.stringify(files)).not.toContain('SECRET');
  });

  it('does not query files without a valid id and refuses a malformed file query result', async () => {
    let calls = 0;
    let malformed = false;
    const service = new OfficialTeambitionWriteService(async () => {
      calls += 1;
      return toolResult(malformed ? { result: { id: 'a00000000000000000000001' } } : {});
    });
    expect(await service.readCommentFiles('task-1', 'comment-1', [])).toEqual([]);
    expect(await service.readCommentFiles('task-1', 'comment-1', ['not-an-id'])).toEqual([]);
    expect(calls).toBe(0);
    malformed = true;
    await expect(
      service.readCommentFiles('task-1', 'comment-1', ['a00000000000000000000001']),
    ).rejects.toMatchObject({ code: 'TB_MCP_INVALID_RESPONSE' });
  });
});
