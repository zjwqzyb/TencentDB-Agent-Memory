import { useEffect, useRef, useState, type MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert } from 'tea-component';
import {
  Download,
  Eye,
  File as FileIcon,
  Image as ImageIcon,
  MessageSquare,
  X,
} from 'lucide-react';
import { authHeaders } from './task-attachment-api';
import {
  safeTeambitionCommentAttachmentUrl,
  type TeambitionCommentFile,
  type TeambitionIssueComment,
} from './teambition-connection-api';
import { TaskDescriptionBody } from './TaskDescription';
import './task-attachments.css';

type LocalizedText = readonly [zh: string, en: string];

const ERROR_TEXT: Record<string, LocalizedText> = {
  TB_ATTACHMENT_URL_INVALID: [
    '附件地址未通过安全校验，已阻止本次请求。请刷新详情后重试。',
    'The attachment URL failed validation. The request was blocked. Refresh the details and retry.',
  ],
  TB_ATTACHMENT_INVALID: ['附件地址无效', 'The attachment URL is invalid'],
  TB_NOT_CONNECTED: ['TB 尚未连接，请重新授权', 'Teambition is not connected. Authorize again.'],
  TB_AUTH_REQUIRED: ['需要重新授权 TB 账号', 'Teambition authorization is required'],
  TB_AUTH_REJECTED: ['TB 拒绝了当前授权，请重新授权', 'Teambition rejected the authorization'],
  TB_ATTACHMENT_ACCESS_DENIED: [
    '当前用户与任务缺少本人 Agent 关联，无法读取附件',
    'The task is not linked to your Agent, so the attachment cannot be read',
  ],
  TB_ATTACHMENT_NOT_FOUND: [
    '附件不存在、已删除或当前 TB 账号无权访问',
    'The attachment was not found, was deleted, or is outside your Teambition access',
  ],
  TB_TASK_NOT_FOUND: ['TB 任务不存在或当前不可访问', 'The Teambition task is unavailable'],
  TB_ATTACHMENT_TOO_LARGE: ['附件超过 20 MiB，无法下载', 'The attachment exceeds 20 MiB'],
  TB_ATTACHMENT_DOWNLOAD_REJECTED: [
    'TB 返回的附件未通过安全校验',
    'The attachment returned by Teambition failed security validation',
  ],
  TB_ATTACHMENT_DOWNLOAD_INDETERMINATE: [
    '下载超时或结果不明，可以重试只读下载',
    'The download timed out or its outcome is unknown. Retry the read-only download.',
  ],
  TB_ATTACHMENT_NOT_IMAGE: [
    '文件内容不是支持的 PNG、JPEG、GIF 或 WebP 图片，可以使用下载按钮保存后查看。',
    'The file is not a supported PNG, JPEG, GIF or WebP image. Download it to inspect the content.',
  ],
};

const IMAGE_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
};
const SUPPORTED_IMAGE_MIME = new Set(Object.values(IMAGE_MIME));
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const MAX_ERROR_BYTES = 64 * 1024;

interface CommentScope {
  controller: AbortController;
  objectUrls: Set<string>;
  revokeTimers: Set<number>;
}

interface PreviewSelection {
  key: string;
  name: string;
  url: string;
  blob: Blob;
}

interface PendingAction {
  key: string;
  action: 'preview' | 'download';
}

function imageMime(file: TeambitionCommentFile): string | null {
  if (file.mime_type && SUPPORTED_IMAGE_MIME.has(file.mime_type)) return file.mime_type;
  const extension = file.name?.split('.').pop()?.toLowerCase() ?? '';
  return IMAGE_MIME[extension] ?? null;
}

function fileName(file: TeambitionCommentFile): string {
  return file.name?.trim() || file.id;
}

function formatSize(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1048576) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1048576).toFixed(1)} MB`;
}

export async function fetchProtectedAttachment(path: string, signal: AbortSignal): Promise<Blob> {
  const response = await fetch(path, {
    headers: authHeaders(),
    credentials: 'include',
    redirect: 'error',
    signal,
  });
  if (response.ok) return readBoundedBody(response, MAX_ATTACHMENT_BYTES);

  let code = `HTTP_${response.status}`;
  try {
    const body = await (await readBoundedBody(response, MAX_ERROR_BYTES)).text();
    const envelope = JSON.parse(body) as { message?: unknown };
    if (typeof envelope.message === 'string' && envelope.message) code = envelope.message;
  } catch {
    // Invalid or oversized failures use the HTTP status fallback.
  }
  throw new Error(code);
}

async function readBoundedBody(response: Response, limit: number): Promise<Blob> {
  const declaredLength = response.headers.get('content-length');
  if (declaredLength !== null) {
    if (!/^\d+$/.test(declaredLength)) {
      await response.body?.cancel().catch(() => {});
      throw new Error('TB_ATTACHMENT_DOWNLOAD_REJECTED');
    }
    if (Number(declaredLength) > limit) {
      await response.body?.cancel().catch(() => {});
      throw new Error('TB_ATTACHMENT_TOO_LARGE');
    }
  }
  if (!response.body) return new Blob();

  const reader = response.body.getReader();
  const chunks: ArrayBuffer[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel().catch(() => {});
        throw new Error('TB_ATTACHMENT_TOO_LARGE');
      }
      const chunk = new Uint8Array(value.byteLength);
      chunk.set(value);
      chunks.push(chunk.buffer);
    }
  } finally {
    reader.releaseLock();
  }
  return new Blob(chunks);
}

export async function detectImageMime(blob: Blob): Promise<string | null> {
  const bytes = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
  const startsWith = (signature: readonly number[], offset = 0) =>
    signature.every((value, index) => bytes[offset + index] === value);
  if (startsWith([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (startsWith([0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (startsWith([0x47, 0x49, 0x46, 0x38, 0x37, 0x61])) return 'image/gif';
  if (startsWith([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])) return 'image/gif';
  if (startsWith([0x52, 0x49, 0x46, 0x46]) && startsWith([0x57, 0x45, 0x42, 0x50], 8)) {
    return 'image/webp';
  }
  return null;
}

export default function TeambitionComments({
  teamId,
  taskId,
  comments,
  unavailable,
}: {
  teamId: string;
  taskId: string;
  comments: TeambitionIssueComment[];
  unavailable: boolean;
}) {
  const { i18n } = useTranslation();
  const zh = i18n.language.startsWith('zh');
  const w = (cn: string, en: string) => (zh ? cn : en);
  const scopeKey = JSON.stringify([teamId, taskId]);
  const scopeRef = useRef<CommentScope | null>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const [selected, setSelected] = useState<PreviewSelection | null>(null);
  const [pending, setPending] = useState<PendingAction | null>(null);
  const [previewFailed, setPreviewFailed] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});

  useEffect(() => {
    const current: CommentScope = {
      controller: new AbortController(),
      objectUrls: new Set(),
      revokeTimers: new Set(),
    };
    scopeRef.current = current;
    setSelected(null);
    setPending(null);
    setPreviewFailed(false);
    setErrors({});
    returnFocusRef.current = null;
    return () => {
      current.controller.abort();
      for (const timer of current.revokeTimers) window.clearTimeout(timer);
      current.revokeTimers.clear();
      for (const url of current.objectUrls) URL.revokeObjectURL(url);
      current.objectUrls.clear();
      if (scopeRef.current === current) scopeRef.current = null;
    };
  }, [scopeKey]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (selected && !dialog.open) dialog.showModal();
    if (!selected && dialog.open) dialog.close();
  }, [selected]);

  function errorText(error: unknown): string {
    const code = error instanceof Error ? error.message : '';
    const text = ERROR_TEXT[code];
    if (text) return text[zh ? 0 : 1];
    return w(
      '附件读取失败，请刷新详情或稍后重试。',
      'The attachment could not be read. Refresh the details or try again later.',
    );
  }

  function clearError(key: string) {
    setErrors((current) => {
      if (!(key in current)) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
  }

  function setFileError(key: string, error: unknown) {
    setErrors((current) => ({ ...current, [key]: errorText(error) }));
  }

  function validatedPath(commentId: string, file: TeambitionCommentFile): string {
    const path = safeTeambitionCommentAttachmentUrl(
      file.download_url,
      { taskId, commentId, fileId: file.id },
      window.location.origin,
    );
    if (!path) throw new Error('TB_ATTACHMENT_URL_INVALID');
    return path;
  }

  function isCurrentScope(current: CommentScope): boolean {
    return scopeRef.current === current && !current.controller.signal.aborted;
  }

  function saveBlob(blob: Blob, name: string) {
    const current = scopeRef.current;
    if (!current || current.controller.signal.aborted) return;
    const url = URL.createObjectURL(blob);
    current.objectUrls.add(url);
    const anchor = document.createElement('a');
    anchor.download = name;
    anchor.href = url;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    const timer = window.setTimeout(() => {
      current.revokeTimers.delete(timer);
      if (current.objectUrls.delete(url)) URL.revokeObjectURL(url);
    }, 1000);
    current.revokeTimers.add(timer);
  }

  async function openPreview(
    event: MouseEvent<HTMLButtonElement>,
    commentId: string,
    file: TeambitionCommentFile,
  ) {
    const current = scopeRef.current;
    const key = `${commentId}:${file.id}`;
    if (!current || pending) return;
    returnFocusRef.current = event.currentTarget;
    clearError(key);
    setPending({ key, action: 'preview' });
    try {
      const path = validatedPath(commentId, file);
      const blob = await fetchProtectedAttachment(path, current.controller.signal);
      if (!isCurrentScope(current)) return;
      const mime = await detectImageMime(blob);
      if (!isCurrentScope(current)) return;
      if (!mime) throw new Error('TB_ATTACHMENT_NOT_IMAGE');
      const typedBlob = blob.slice(0, blob.size, mime);
      const url = URL.createObjectURL(typedBlob);
      current.objectUrls.add(url);
      setPreviewFailed(false);
      setSelected({ key, name: fileName(file), url, blob: typedBlob });
    } catch (error) {
      if (isCurrentScope(current)) setFileError(key, error);
    } finally {
      if (isCurrentScope(current)) setPending(null);
    }
  }

  async function download(commentId: string, file: TeambitionCommentFile) {
    const current = scopeRef.current;
    const key = `${commentId}:${file.id}`;
    if (!current || pending) return;
    clearError(key);
    setPending({ key, action: 'download' });
    try {
      const path = validatedPath(commentId, file);
      const blob = await fetchProtectedAttachment(path, current.controller.signal);
      if (!isCurrentScope(current)) return;
      saveBlob(blob, fileName(file));
    } catch (error) {
      if (isCurrentScope(current)) setFileError(key, error);
    } finally {
      if (isCurrentScope(current)) setPending(null);
    }
  }

  function clearPreview() {
    if (selected) {
      scopeRef.current?.objectUrls.delete(selected.url);
      URL.revokeObjectURL(selected.url);
    }
    setSelected(null);
    setPreviewFailed(false);
    returnFocusRef.current?.focus();
    returnFocusRef.current = null;
  }

  function closePreview() {
    dialogRef.current?.close();
    clearPreview();
  }

  return (
    <section className="tb-execution-section tb-comments">
      <div className="tb-execution-section-heading">
        <h3>
          <MessageSquare size={17} /> {w('TB 评论', 'Teambition comments')}
        </h3>
        <span>{comments.length}</span>
      </div>
      {unavailable && (
        <Alert type="warning">
          {w(
            '暂时无法完整读取 TB 评论，当前列表可能不完整。本地 Agent 执行记录不受影响，请点击上方刷新重试。',
            'Teambition comments could not be read completely, so this list may be incomplete. Local Agent execution records are unaffected. Refresh the details to retry.',
          )}
        </Alert>
      )}
      {!unavailable && comments.length === 0 && (
        <p className="tb-execution-empty">{w('暂无 TB 评论。', 'No Teambition comments yet.')}</p>
      )}
      <div className="tb-comment-list">
        {comments.map((comment) => (
          <article className="tb-comment" key={comment.id} data-comment-id={comment.id}>
            <header className="tb-comment-head">
              <span>
                {w('TB 用户', 'Teambition user')} {comment.author_id || w('未知', 'unknown')}
              </span>
              <time dateTime={comment.created_at}>
                {new Date(comment.created_at).toLocaleString(zh ? 'zh-CN' : 'en-US')}
              </time>
            </header>
            {comment.body && (
              <div className="issue-markdown tb-comment-body">
                <TaskDescriptionBody taskId={taskId} body={comment.body} />
              </div>
            )}
            {comment.files.length > 0 && (
              <ul className="tb-comment-files" aria-label={w('评论附件', 'Comment attachments')}>
                {comment.files.map((file) => {
                  const key = `${comment.id}:${file.id}`;
                  const mime = imageMime(file);
                  const metadataMissing =
                    file.name === undefined ||
                    file.size === undefined ||
                    file.mime_type === undefined;
                  const canPreview = mime !== null || file.mime_type === undefined;
                  const meta = [
                    file.size === undefined ? '' : formatSize(file.size),
                    metadataMissing
                      ? w(
                          '文件信息不完整，可刷新详情重试',
                          'File metadata is incomplete. Refresh the details to retry.',
                        )
                      : file.mime_type,
                  ]
                    .filter(Boolean)
                    .join(' · ');
                  return (
                    <li className="tb-comment-file" key={file.id}>
                      {mime ? <ImageIcon size={18} /> : <FileIcon size={18} />}
                      <div className="tb-comment-file-info">
                        <span className="tb-comment-file-name">{fileName(file)}</span>
                        <span className="tb-comment-file-meta">{meta}</span>
                      </div>
                      <div className="tb-comment-file-actions">
                        {canPreview && (
                          <button
                            className="ta-btn tb-comment-icon-btn"
                            type="button"
                            disabled={pending !== null}
                            aria-busy={pending?.key === key && pending.action === 'preview'}
                            title={w(`预览 ${fileName(file)}`, `Preview ${fileName(file)}`)}
                            aria-label={w(`预览 ${fileName(file)}`, `Preview ${fileName(file)}`)}
                            onClick={(event) => void openPreview(event, comment.id, file)}
                          >
                            <Eye size={16} />
                          </button>
                        )}
                        <button
                          className="ta-btn tb-comment-icon-btn"
                          type="button"
                          disabled={pending !== null}
                          aria-busy={pending?.key === key && pending.action === 'download'}
                          title={w(`下载 ${fileName(file)}`, `Download ${fileName(file)}`)}
                          aria-label={w(`下载 ${fileName(file)}`, `Download ${fileName(file)}`)}
                          onClick={() => void download(comment.id, file)}
                        >
                          <Download size={16} />
                        </button>
                      </div>
                      {errors[key] && (
                        <p className="tb-comment-file-error" role="alert">
                          {errors[key]}
                        </p>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </article>
        ))}
      </div>

      <dialog
        ref={dialogRef}
        className="ta-dialog tb-comment-preview-dialog"
        aria-label={selected?.name}
        onClose={clearPreview}
      >
        <div className="ta-dialog-head">
          <span className="ta-name">{selected?.name}</span>
          {selected && (
            <button
              className="ta-btn tb-comment-icon-btn"
              type="button"
              title={w(`下载 ${selected.name}`, `Download ${selected.name}`)}
              aria-label={w(`下载 ${selected.name}`, `Download ${selected.name}`)}
              onClick={() => saveBlob(selected.blob, selected.name)}
            >
              <Download size={16} />
            </button>
          )}
          <button
            className="ta-btn tb-comment-icon-btn"
            type="button"
            title={w('关闭预览', 'Close preview')}
            aria-label={w('关闭预览', 'Close preview')}
            onClick={closePreview}
          >
            <X size={16} />
          </button>
        </div>
        {selected && (
          <div className="tb-comment-preview-body">
            {previewFailed ? (
              <Alert type="warning">
                {w(
                  '图片无法预览，可以使用上方下载按钮保存后查看。',
                  'The image cannot be previewed. Download it with the button above to inspect it.',
                )}
              </Alert>
            ) : (
              <img
                key={selected.key}
                className="ta-lightbox-img"
                src={selected.url}
                alt={selected.name}
                onError={() => setPreviewFailed(true)}
              />
            )}
          </div>
        )}
      </dialog>
    </section>
  );
}
