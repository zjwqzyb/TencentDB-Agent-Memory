import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { canPreviewDocument, detectKind, MAX_TEXT_BYTES } from './task-preview-formats';

type OfficeViewer = {
  load(buf: ArrayBuffer): Promise<void>;
  fitWidth?(): Promise<void>;
  destroy(): void;
  pageCount?: number;
  goToPage?(i: number): void | Promise<void>;
  slideCount?: number;
  goToSlide?(i: number): void | Promise<void>;
  sheetNames?: string[];
  goToSheet?(i: number): void | Promise<void>;
};
type ViewerCtor = new (el: HTMLElement, options: Record<string, unknown>) => OfficeViewer;
type ViewerModule = { DocxViewer?: ViewerCtor; PptxViewer?: ViewerCtor; XlsxViewer?: ViewerCtor };
type LegacyModule = { legacyDoc?: unknown; legacyPpt?: unknown; legacyXls?: unknown };

const BASE = '/task-office/0.90.2';
type LegacyKey = 'legacyDoc' | 'legacyPpt' | 'legacyXls';
type Kind = ReturnType<typeof detectKind>;

function pickCtor(mod: ViewerModule, kind: 'docx' | 'pptx' | 'xlsx'): ViewerCtor {
  const Ctor = kind === 'docx' ? mod.DocxViewer : kind === 'pptx' ? mod.PptxViewer : mod.XlsxViewer;
  if (typeof Ctor !== 'function') throw new Error('viewer module missing constructor');
  return Ctor;
}

export function TaskDocumentPreview({ file, name }: { file: Blob; name: string }) {
  const { i18n } = useTranslation();
  const zh = i18n.language.startsWith('zh');
  const T = zh
    ? {
        loading: '加载中…',
        tooLarge: '文件过大，无法预览，请下载查看。',
        hint: '请下载查看。',
        navFail: '翻页失败，',
        prev: '上一页',
        next: '下一页',
        back: '返回上一页',
        plain: '正文预览（原排版请下载查看）',
      }
    : {
        loading: 'Loading…',
        tooLarge: 'File too large to preview, please download.',
        hint: 'please download.',
        navFail: 'Navigation failed, ',
        prev: 'Prev',
        next: 'Next',
        back: 'Go back',
        plain: 'Plain text preview (download for original layout)',
      };

  const [state, setState] = useState<{
    status: 'loading' | 'office' | 'markdown' | 'text' | 'error';
    count?: number;
    names?: string[];
    msg?: string;
  }>({ status: 'loading' });
  const [index, setIndex] = useState(0);
  const [text, setText] = useState('');
  const hostRef = useRef<HTMLDivElement>(null);
  const viewerRef = useRef<OfficeViewer | null>(null);
  const mountedRef = useRef(true);
  const TRef = useRef(T);
  TRef.current = T;

  const isOfficeKind = (k: Kind) =>
    k === 'docx' || k === 'pptx' || k === 'xlsx' || k === 'doc' || k === 'ppt' || k === 'xls';
  const office = isOfficeKind(detectKind(name));

  useEffect(() => {
    mountedRef.current = true;
    const kind = detectKind(name);
    let cancelled = false;
    const ctrl = new AbortController();
    let disposed = false;
    setIndex(0);
    setText('');

    const dispose = () => {
      if (disposed) return;
      disposed = true;
      try {
        viewerRef.current?.destroy();
      } catch {
        /* ignore */
      }
      viewerRef.current = null;
      if (hostRef.current) hostRef.current.innerHTML = '';
    };

    async function fallbackText() {
      const { legacyText } = await import('./legacy-text');
      const txt = await legacyText(file, ctrl.signal);
      if (cancelled) return;
      setText(txt);
      setState({ status: 'text' });
    }

    async function init() {
      if (!canPreviewDocument(name)) {
        setState({ status: 'error', msg: TRef.current.hint });
        return;
      }
      if (kind === 'markdown' || kind === 'text') {
        if (file.size > MAX_TEXT_BYTES) {
          setState({ status: 'error', msg: TRef.current.tooLarge });
          return;
        }
        const txt = await file.text();
        if (cancelled) return;
        setText(txt);
        setState({ status: kind === 'markdown' ? 'markdown' : 'text' });
        return;
      }
      const legacyKey: LegacyKey | undefined =
        kind === 'doc'
          ? 'legacyDoc'
          : kind === 'ppt'
            ? 'legacyPpt'
            : kind === 'xls'
              ? 'legacyXls'
              : undefined;
      const modern =
        kind === 'docx' || kind === 'doc'
          ? 'docx'
          : kind === 'pptx' || kind === 'ppt'
            ? 'pptx'
            : 'xlsx';
      const mod = (await import(
        /* @vite-ignore */ `${BASE}/modern/${modern}.mjs`
      )) as unknown as ViewerModule;
      const options: Record<string, unknown> = { cjkFallback: 'sc' };
      if (legacyKey) {
        try {
          const legacy = (await import(
            /* @vite-ignore */ `${BASE}/legacy/${kind}.mjs`
          )) as unknown as LegacyModule;
          if (legacy[legacyKey]) options[legacyKey] = legacy[legacyKey];
        } catch {
          /* fall through without legacy adapter */
        }
      }
      if (cancelled) return;
      const host = hostRef.current;
      if (!host) return;
      const Ctor = pickCtor(mod, modern);
      const el: HTMLElement = document.createElement(modern === 'xlsx' ? 'div' : 'canvas');
      el.style.cssText =
        modern === 'xlsx'
          ? 'height:70vh;overflow:auto;width:100%;margin:0 auto;'
          : 'max-width:100%;width:100%;height:auto;display:block;margin:0 auto;';
      host.appendChild(el);
      const viewer = new Ctor(el, options);
      viewerRef.current = viewer;
      const buf = await file.arrayBuffer();
      if (cancelled) {
        dispose();
        return;
      }
      await viewer.load(buf);
      if (!cancelled && modern !== 'xlsx') {
        await viewer.fitWidth?.();
      }
      if (cancelled) {
        dispose();
        return;
      }
      setState({
        status: 'office',
        count:
          modern === 'docx'
            ? (viewer.pageCount ?? 1)
            : modern === 'pptx'
              ? (viewer.slideCount ?? 1)
              : 0,
        names: modern === 'xlsx' ? (viewer.sheetNames ?? []) : undefined,
      });
    }

    init().catch((e: unknown) => {
      if (cancelled) {
        dispose();
        return;
      }
      const code = (e as { code?: string })?.code;
      if (legacyKeyFor(kind) && code === 'unsupported-content') {
        dispose();
        fallbackText().catch(() => {
          if (!cancelled) setState({ status: 'error', msg: TRef.current.hint });
        });
        return;
      }
      dispose();
      setState({ status: 'error', msg: TRef.current.hint });
    });

    function legacyKeyFor(k: Kind): boolean {
      return k === 'doc' || k === 'ppt' || k === 'xls';
    }

    return () => {
      cancelled = true;
      mountedRef.current = false;
      ctrl.abort();
      dispose();
    };
  }, [file, name]);

  async function nav(delta: number) {
    const v = viewerRef.current;
    if (!v || !state.count) return;
    const next = Math.min(Math.max(index + delta, 0), state.count - 1);
    if (next === index) return;
    const prev = index;
    try {
      if (v.goToPage) await v.goToPage(next);
      else if (v.goToSlide) await v.goToSlide(next);
      if (mountedRef.current) setIndex(next);
    } catch {
      if (!mountedRef.current) return;
      setState((s) => ({ ...s, msg: `${TRef.current.navFail}${TRef.current.hint}` }));
      try {
        if (v.goToPage) await v.goToPage(prev);
        else if (v.goToSlide) await v.goToSlide(prev);
      } catch {
        /* recovery failed; error already reported */
      }
    }
  }

  async function goSheet(i: number) {
    const v = viewerRef.current;
    if (!v?.goToSheet) return;
    const prev = index;
    try {
      await v.goToSheet(i);
      if (mountedRef.current) setIndex(i);
    } catch {
      if (!mountedRef.current) return;
      setState((s) => ({ ...s, msg: `${TRef.current.navFail}${TRef.current.hint}` }));
      try {
        await v.goToSheet(prev);
      } catch {
        /* ignore */
      }
    }
  }

  if (state.status === 'error') return <p role="alert">{state.msg ?? T.hint}</p>;

  if (state.status === 'markdown' || state.status === 'text') {
    if (state.status === 'text') {
      return (
        <div>
          {office && <p>{T.plain}</p>}
          <pre style={{ whiteSpace: 'pre-wrap', maxHeight: '70vh', overflow: 'auto' }}>{text}</pre>
        </div>
      );
    }
    const safeUrl = (u: string) => (/^(https?:\/\/|mailto:|#)/i.test(u) ? u : '');
    return (
      <div
        className="issue-markdown"
        style={{ maxHeight: '70vh', overflow: 'auto', padding: '12px' }}
      >
        {state.msg && <p role="alert">{state.msg}</p>}
        <ReactMarkdown
          remarkPlugins={[remarkGfm]}
          skipHtml
          components={{
            img: () => null,
            a: ({ href, children }) =>
              typeof href === 'string' && /^(https?:\/\/|mailto:|#)/i.test(href) ? (
                <a href={safeUrl(href)} target="_blank" rel="noopener noreferrer">
                  {children}
                </a>
              ) : (
                <span>{children}</span>
              ),
          }}
        >
          {text}
        </ReactMarkdown>
      </div>
    );
  }

  // Office: host div is ALWAYS rendered (including loading) so the ref is never lost.
  return (
    <div role="region" aria-label={name}>
      {state.status === 'loading' && <p role="status">{T.loading}</p>}
      {state.msg && <p role="alert">{state.msg}</p>}
      {state.status === 'office' && state.count ? (
        <div>
          <button
            type="button"
            className="ta-btn"
            onClick={() => {
              void nav(-1);
            }}
            disabled={index === 0}
          >
            {T.prev}
          </button>
          <span>
            {' '}
            {index + 1} / {state.count}{' '}
          </span>
          <button
            type="button"
            className="ta-btn"
            onClick={() => {
              void nav(1);
            }}
            disabled={index >= (state.count ?? 1) - 1}
          >
            {T.next}
          </button>
        </div>
      ) : null}
      <div ref={hostRef} style={{ width: '100%', display: 'flex', justifyContent: 'center' }} />
      {state.names && state.names.length > 1 ? (
        <select
          aria-label={zh ? '工作表' : 'Worksheet'}
          value={index}
          onChange={(e) => {
            void goSheet(Number(e.target.value));
          }}
        >
          {state.names.map((n, i) => (
            <option key={i} value={i}>
              {n}
            </option>
          ))}
        </select>
      ) : null}
    </div>
  );
}
