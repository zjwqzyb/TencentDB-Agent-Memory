import React, { useEffect, useRef, useState } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { useTranslation } from 'react-i18next';
import { uploadAttachment, fetchAttachment } from './task-attachment-api';

export interface PendingImage {
  token: string;
  file: File;
  uploaded?: string;
}

const MAX_BYTES = 20 * 1024 * 1024;
const ALLOWED = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

function attachmentBase(taskId: string): string {
  return `/api/v1/task/${encodeURIComponent(taskId)}/attachments`;
}

const ALLOWED_EXT = ['png', 'jpg', 'jpeg', 'gif', 'webp'];

function isAllowedImage(f: File): boolean {
  if (f.type) return ALLOWED.includes(f.type);
  const ext = f.name.split('.').pop()?.toLowerCase() || '';
  return ALLOWED_EXT.includes(ext);
}

function makeToken(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return (
    `pending-${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-` +
    `${hex.slice(16, 20)}-${hex.slice(20)}.img`
  );
}

function sanitizeAlt(name: string): string {
  let s = name.replace(/\.[^.]*$/, '');
  s = [...s]
    .filter((ch) => ch >= ' ' && ch !== '\u007f')
    .join('')
    .replace(/[[\]\\`*_]/g, '')
    .trim();
  return s || 'image';
}

function insertAtCursor(
  textarea: HTMLTextAreaElement,
  text: string,
  value: string,
  onChange: (s: string) => void,
) {
  const start = textarea.selectionStart ?? value.length;
  const end = textarea.selectionEnd ?? value.length;
  const next = value.slice(0, start) + text + value.slice(end);
  onChange(next);
  requestAnimationFrame(() => {
    textarea.focus();
    const pos = start + text.length;
    try {
      textarea.setSelectionRange(pos, pos);
    } catch {
      /* ignore */
    }
  });
}

export function TaskDescriptionEditor({
  value,
  onChange,
  pending,
  rows,
  placeholder,
  disabled,
}: {
  value: string;
  onChange: (s: string) => void;
  pending: React.MutableRefObject<PendingImage[]>;
  rows: number;
  placeholder?: string;
  disabled?: boolean;
}) {
  const { i18n } = useTranslation();
  const zh = i18n.language.startsWith('zh');
  const ref = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);

  const acceptFiles = (files: FileList | File[]) => {
    const ta = ref.current;
    if (!ta) return;
    const list = Array.from(files);
    for (const f of list) {
      if (!isAllowedImage(f)) {
        setError(
          zh
            ? `不支持的图片类型：${f.name}（仅限 PNG/JPEG/GIF/WebP）`
            : `Unsupported image type: ${f.name} (PNG/JPEG/GIF/WebP only)`,
        );
        return;
      }
      if (f.size > MAX_BYTES) {
        setError(
          zh ? `图片过大：${f.name}（上限 20MiB）` : `Image too large: ${f.name} (max 20MiB)`,
        );
        return;
      }
    }
    setError(null);
    let snippet = '';
    const added: PendingImage[] = [];
    for (const f of list) {
      const token = makeToken();
      added.push({ token, file: f });
      snippet += `![${sanitizeAlt(f.name)}](${token})`;
    }
    if (added.length > 0) {
      pending.current = [...pending.current, ...added];
      insertAtCursor(ta, snippet, value, onChange);
    }
  };

  const referencedPending = pending.current.filter((p) => value.includes(p.token));
  const thumbKey = referencedPending.map((p) => p.token).join('|');
  const [thumbs, setThumbs] = useState<{ token: string; url: string; name: string }[]>([]);
  useEffect(() => {
    const made = referencedPending.map((p) => ({
      token: p.token,
      name: p.file.name,
      url: URL.createObjectURL(p.file),
    }));
    setThumbs(made);
    return () => {
      for (const t of made) URL.revokeObjectURL(t.url);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [thumbKey]);

  const onPaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const files: File[] = [];
    for (const it of Array.from(items)) {
      if (it.kind === 'file' && ALLOWED.includes(it.type)) {
        const f = it.getAsFile();
        if (f) files.push(f);
      }
    }
    if (files.length > 0) {
      e.preventDefault();
      acceptFiles(files);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', padding: 0 }}>
      <label>
        <span>{zh ? '描述（Markdown）' : 'Description (Markdown)'}</span>
        <textarea
          ref={ref}
          value={value}
          rows={rows}
          placeholder={placeholder}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
          onPaste={onPaste}
        />
      </label>
      {thumbs.length > 0 && (
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 4 }}>
          {thumbs.map((t) => (
            <img
              key={t.token}
              src={t.url}
              alt={t.name}
              title={t.name}
              style={{ maxWidth: 96, maxHeight: 96, objectFit: 'cover' }}
            />
          ))}
        </div>
      )}
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 4 }}>
        <input
          ref={fileRef}
          type="file"
          accept="image/png,image/jpeg,image/gif,image/webp"
          multiple
          hidden
          onChange={(e) => {
            if (e.target.files) acceptFiles(e.target.files);
            e.target.value = '';
          }}
        />
        <button
          type="button"
          className="ta-btn"
          disabled={disabled}
          onClick={() => fileRef.current?.click()}
        >
          {zh ? '插入图片' : 'Insert image'}
        </button>
        {error && (
          <span role="alert" className="issue-error">
            {error}
          </span>
        )}
      </div>
    </div>
  );
}

function pendingTokenSet(pending: PendingImage[]): Set<string> {
  return new Set(pending.map((p) => p.token));
}

export function withoutPendingImages(text: string, pending: PendingImage[]): string {
  const tokens = pendingTokenSet(pending);
  if (tokens.size === 0) return text;
  return text.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (m, _alt, url) => {
    const clean = url.replace(/^<|>$/g, '');
    return tokens.has(clean) ? '' : m;
  });
}

export async function resolveTaskImages(
  taskId: string,
  text: string,
  pending: PendingImage[],
): Promise<string> {
  const tokens = pendingTokenSet(pending);
  const referenced = new Set<string>();
  for (const m of text.matchAll(/!\[[^\]]*\]\(([^)\s]+)\)/g)) {
    const url = m[1].replace(/^<|>$/g, '');
    if (tokens.has(url)) referenced.add(url);
  }
  let out = text;
  for (const p of pending) {
    if (!referenced.has(p.token)) continue;
    if (!p.uploaded) {
      const { id } = await uploadAttachment(attachmentBase(taskId), p.file);
      p.uploaded = `${attachmentBase(taskId)}/${id}`;
    }
    out = out.split(`](<${p.token}>)`).join(`](${p.uploaded})`);
    out = out.split(`](${p.token})`).join(`](${p.uploaded})`);
  }
  return out;
}

function AttachmentImage({ taskId, id, alt }: { taskId: string; id: string; alt?: string }) {
  const { i18n } = useTranslation();
  const zh = i18n.language.startsWith('zh');
  const [url, setUrl] = useState<string | null>(null);
  const [err, setErr] = useState(false);
  useEffect(() => {
    let revoked: string | null = null;
    let cancelled = false;
    const ctrl = new AbortController();
    setUrl(null);
    setErr(false);
    fetchAttachment(attachmentBase(taskId), id, ctrl.signal)
      .then((blob) => {
        if (cancelled) return;
        revoked = URL.createObjectURL(blob);
        setUrl(revoked);
      })
      .catch(() => {
        if (!cancelled) setErr(true);
      });
    return () => {
      cancelled = true;
      ctrl.abort();
      if (revoked) URL.revokeObjectURL(revoked);
    };
  }, [taskId, id]);
  if (url) {
    return (
      <img
        src={url}
        alt={alt || id}
        title={alt}
        loading="lazy"
        style={{ maxWidth: '100%', height: 'auto', display: 'block' }}
      />
    );
  }
  if (err) {
    return (
      <span
        role="img"
        aria-label={zh ? '图片加载失败' : 'Image failed to load'}
        style={{ color: '#c0392b', fontSize: '0.85em' }}
      >
        {zh
          ? `[图片加载失败${alt ? `：${alt}` : ''}]`
          : `[image failed to load${alt ? `: ${alt}` : ''}]`}
      </span>
    );
  }
  return (
    <span aria-label={zh ? '图片加载中' : 'Image loading'} style={{ opacity: 0.6 }}>
      {zh ? '[图片加载中…]' : '[loading image…]'}
    </span>
  );
}

const ATTACHMENT_PATH_RE = /^\/api\/v1\/task\/([^/]+)\/attachments\/([^/]+)$/;

function extractAttachmentId(taskId: string, src: string): string | null {
  try {
    const u = new URL(src, window.location.origin);
    if (u.origin !== window.location.origin) return null;
    const m = u.pathname.match(ATTACHMENT_PATH_RE);
    if (!m) return null;
    if (decodeURIComponent(m[1]) !== taskId) return null;
    if (!UUID_RE.test(m[2])) return null;
    return m[2];
  } catch {
    return null;
  }
}

export function TaskDescriptionBody({ taskId, body }: { taskId: string; body: string }) {
  const components = React.useMemo<Components>(
    () => ({
      img: ({ src, alt, title }) => {
        const s = typeof src === 'string' ? src : '';
        const id = extractAttachmentId(taskId, s);
        if (id) return <AttachmentImage taskId={taskId} id={id} alt={alt} />;
        if (s.startsWith('/api/') || /\/api\/v1\/task\//.test(s)) {
          return <span style={{ fontSize: '0.85em', opacity: 0.7 }}>{alt || '[image]'}</span>;
        }
        return (
          <img
            src={s}
            alt={alt || ''}
            title={title}
            loading="lazy"
            style={{ maxWidth: '100%', height: 'auto' }}
          />
        );
      },
    }),
    [taskId],
  );
  return (
    <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
      {body}
    </ReactMarkdown>
  );
}
