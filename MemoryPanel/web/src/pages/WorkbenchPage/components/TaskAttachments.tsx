import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { authHeaders, fetchAttachment, uploadAttachment, type Att } from './task-attachment-api';
import { canPreviewDocument } from './task-preview-formats';
import { TaskDocumentPreview } from './TaskDocumentPreview';
import './task-attachments.css';

const MAX_SIZE = 20 * 1024 * 1024;
const IMAGE_RE = /\.(png|jpe?g|gif|webp)$/i;
const IMAGE_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
};

function mimeFor(name: string): string {
  const ext = (name.split('.').pop() ?? '').toLowerCase();
  return IMAGE_MIME[ext] ?? 'application/octet-stream';
}

function fmtSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1048576).toFixed(1)} MB`;
}

const Thumbnail: React.FC<{
  base: string;
  att: Att;
  errorTitle: string;
  onError: (msg: string) => void;
}> = ({ base, att, errorTitle, onError }) => {
  const [url, setUrl] = useState('');
  const [failed, setFailed] = useState(false);
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  useEffect(() => {
    setFailed(false);
    const ctl = new AbortController();
    let objUrl = '';
    (async () => {
      try {
        const blob = await fetchAttachment(base, att.id, ctl.signal);
        if (ctl.signal.aborted) return;
        objUrl = URL.createObjectURL(blob.slice(0, blob.size, mimeFor(att.name)));
        setUrl(objUrl);
      } catch (e) {
        if (!ctl.signal.aborted) {
          setFailed(true);
          onErrorRef.current(`${att.name}: load failed`);
        }
      }
    })();
    return () => {
      ctl.abort();
      if (objUrl) URL.revokeObjectURL(objUrl);
    };
  }, [base, att.id, att.name]);
  if (failed)
    return (
      <span className="ta-error" role="alert" title={errorTitle}>
        ⚠
      </span>
    );
  return url ? (
    <img className="ta-thumb" alt={att.name} src={url} />
  ) : (
    <span className="ta-hint" role="status">
      …
    </span>
  );
};

interface PreviewSel {
  blob: Blob;
  name: string;
  isImage: boolean;
}

const DialogBody: React.FC<{ sel: PreviewSel }> = ({ sel }) => {
  const [url, setUrl] = useState('');
  useEffect(() => {
    if (!sel.isImage) return;
    const u = URL.createObjectURL(sel.blob.slice(0, sel.blob.size, mimeFor(sel.name)));
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [sel]);
  if (sel.isImage) return <img className="ta-lightbox-img" alt={sel.name} src={url} />;
  return <TaskDocumentPreview file={sel.blob} name={sel.name} />;
};

export function TaskAttachments({
  taskId,
  readOnly = false,
}: {
  taskId: string;
  readOnly?: boolean;
}) {
  const { i18n } = useTranslation();
  const zh = i18n.language.startsWith('zh');
  const t = (en: string, cn: string) => (zh ? cn : en);
  const base = `/api/v1/task/${encodeURIComponent(taskId)}/attachments`;

  const [items, setItems] = useState<Att[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [uploading, setUploading] = useState(false);
  const [fileErrors, setFileErrors] = useState<string[]>([]);
  const [selected, setSelected] = useState<PreviewSel | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);

  const fileInput = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const previewBtnRef = useRef<HTMLElement | null>(null);
  const lifetime = useRef<AbortController | null>(null);

  useEffect(() => {
    const ctl = new AbortController();
    lifetime.current = ctl;
    return () => {
      ctl.abort();
      lifetime.current = null;
    };
  }, []);

  // list — local cancelled flag avoids StrictMode stale overwrite
  useEffect(() => {
    let cancelled = false;
    const ctl = new AbortController();
    setLoading(true);
    setError('');
    setItems([]);
    (async () => {
      try {
        const r = await fetch(base, {
          headers: authHeaders(),
          credentials: 'include',
          signal: ctl.signal,
        });
        if (!r.ok) throw new Error(String(r.status));
        const j = await r.json();
        if (j.code !== 0) throw new Error(String(j.code));
        if (!cancelled) setItems(j.data.items ?? []);
      } catch {
        if (!cancelled && !ctl.signal.aborted) setError(zh ? '加载失败' : 'Failed to load');
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
      ctl.abort();
    };
  }, [taskId, base, zh]);

  useEffect(() => {
    if (selected && dialogRef.current && !dialogRef.current.open) dialogRef.current.showModal();
  }, [selected]);

  const openPreview = async (e: React.MouseEvent, a: Att) => {
    e.preventDefault();
    if (previewLoading) return;
    previewBtnRef.current = e.currentTarget as HTMLElement;
    setPreviewLoading(true);
    const signal = lifetime.current?.signal;
    try {
      const blob = await fetchAttachment(base, a.id, signal ?? new AbortController().signal);
      if (signal?.aborted) return;
      setSelected({ blob, name: a.name, isImage: IMAGE_RE.test(a.name) });
    } catch {
      if (!signal?.aborted)
        setFileErrors((er) => [...er, `${a.name}: ${t('load failed', '加载失败')}`]);
    } finally {
      if (!signal?.aborted) setPreviewLoading(false);
    }
  };

  const download = async (a: Att) => {
    try {
      const signal = lifetime.current?.signal;
      const blob = await fetchAttachment(base, a.id, signal ?? new AbortController().signal);
      if (signal?.aborted) return;
      const url = URL.createObjectURL(blob);
      const el = document.createElement('a');
      el.download = a.name;
      el.href = url;
      document.body.appendChild(el);
      el.click();
      el.remove();
      URL.revokeObjectURL(url);
    } catch {
      if (!lifetime.current?.signal.aborted)
        setFileErrors((er) => [...er, `${a.name}: ${t('download failed', '下载失败')}`]);
    }
  };

  const upload = async (files: FileList | null) => {
    const snapshot = files ? Array.from(files) : [];
    if (!snapshot.length || loading || uploading) return;
    const signal = lifetime.current?.signal;
    setUploading(true);
    setFileErrors([]);
    try {
      for (const f of snapshot) {
        if (signal?.aborted) break;
        if (f.size > MAX_SIZE) {
          setFileErrors((e) => [...e, `${f.name}: ${t('exceeds 20 MiB', '超过 20 MiB')}`]);
          continue;
        }
        try {
          const att = await uploadAttachment(base, f, signal);
          if (signal?.aborted) break;
          setItems((prev) => [att, ...prev]);
        } catch {
          if (signal?.aborted) break;
          setFileErrors((e) => [...e, `${f.name}: ${t('upload failed', '上传失败')}`]);
        }
      }
    } finally {
      setUploading(false);
      if (fileInput.current) fileInput.current.value = '';
    }
  };

  const closeDialog = () => {
    setPreviewLoading(false);
    dialogRef.current?.close();
    setSelected(null);
    previewBtnRef.current?.focus();
  };

  return (
    <div className="ta-panel">
      <div className="ta-head">
        <span className="ta-title">
          {t('Attachments', '附件')}
          {!loading && !error && ` (${items.length})`}
        </span>
        {!readOnly && (
          <>
            <button
              className="ta-btn"
              type="button"
              disabled={uploading || loading}
              onClick={() => fileInput.current?.click()}
            >
              {uploading ? t('Uploading…', '上传中…') : t('Add files', '添加文件')}
            </button>
            <input
              ref={fileInput}
              type="file"
              multiple
              hidden
              onChange={(e) => upload(e.target.files)}
            />
          </>
        )}
      </div>

      {loading && (
        <div className="ta-hint" role="status">
          {t('Loading…', '加载中…')}
        </div>
      )}
      {error && (
        <div className="ta-error" role="alert">
          {error}
        </div>
      )}
      {fileErrors.map((m, i) => (
        <div key={i} className="ta-error" role="alert">
          {m}
        </div>
      ))}

      <ul className="ta-list">
        {items.map((a) => {
          const img = IMAGE_RE.test(a.name);
          const doc = !img && canPreviewDocument(a.name);
          return (
            <li key={a.id} className="ta-row">
              {img && (
                <button
                  type="button"
                  className="ta-thumb-btn"
                  title={a.name}
                  disabled={previewLoading}
                  onClick={(e) => openPreview(e, a)}
                >
                  <Thumbnail
                    base={base}
                    att={a}
                    errorTitle={t('load failed', '加载失败')}
                    onError={(msg) =>
                      setFileErrors((er) => [...er, `${msg} (${t('load failed', '加载失败')})`])
                    }
                  />
                </button>
              )}
              <div className="ta-info">
                <span className="ta-name">
                  {doc ? (
                    <a href="#" onClick={(e) => openPreview(e, a)} aria-disabled={previewLoading}>
                      {a.name}
                    </a>
                  ) : (
                    a.name
                  )}
                </span>
                <span className="ta-meta">
                  {fmtSize(a.size)} · {new Date(a.created_at).toLocaleString()}
                </span>
              </div>
              <button className="ta-btn" type="button" onClick={() => download(a)}>
                {t('Download', '下载')}
              </button>
            </li>
          );
        })}
      </ul>
      {!loading && !error && items.length === 0 && (
        <div className="ta-hint">{t('No attachments yet', '暂无附件')}</div>
      )}

      {previewLoading && (
        <div className="ta-hint" role="status">
          {t('Loading preview…', '加载预览…')}
        </div>
      )}

      <dialog
        ref={dialogRef}
        className="ta-dialog"
        aria-label={selected?.name}
        onClose={() => {
          setSelected(null);
          previewBtnRef.current?.focus();
        }}
      >
        <div className="ta-dialog-head">
          <span className="ta-name">{selected?.name}</span>
          <button className="ta-btn" type="button" onClick={closeDialog}>
            {t('Close', '关闭')}
          </button>
        </div>
        {selected && <DialogBody sel={selected} />}
      </dialog>
    </div>
  );
}
