const WORKER_SRC = `
self.window = self;
self.onmessage = async (e) => {
  const { url, bytes } = e.data;
  try {
    importScripts(url);
    const doc = await officeParser.parseOffice(bytes);
    let text = String(doc.toText()).trim();
    const truncated = text.length > 200000;
    if (truncated) text = text.slice(0, 200000);
    self.postMessage({ text, truncated });
  } catch (err) {
    self.postMessage({ error: String(err && err.message ? err.message : err) });
  }
};`;

const OLE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];

export async function legacyText(file: Blob, signal: AbortSignal): Promise<string> {
  if (file.size > 20 * 1024 * 1024) throw new Error('File exceeds 20MiB limit');
  const head = new Uint8Array(await file.slice(0, 8).arrayBuffer());
  if (!OLE.every((b, i) => head[i] === b)) throw new Error('Not an OLE compound file');
  const buffer = await file.arrayBuffer();
  signal.throwIfAborted();
  const readerUrl = location.origin + '/task-office/text-0.1.3/reader.js';
  return new Promise<string>((resolve, reject) => {
    const blobUrl = URL.createObjectURL(new Blob([WORKER_SRC], { type: 'text/javascript' }));
    let worker: Worker | null = null;
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      if (worker) worker.terminate();
      URL.revokeObjectURL(blobUrl);
    };
    const finish = (ok: boolean, val: string) => {
      cleanup();
      ok ? resolve(val) : reject(new Error(val));
    };
    const onAbort = () => finish(false, 'Aborted');
    signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => finish(false, 'Parsing timed out after 12s'), 12000);
    try {
      worker = new Worker(blobUrl);
    } catch (err) {
      clearTimeout(timer);
      cleanup();
      reject(new Error(String(err)));
      return;
    }
    worker.onerror = (ev) => {
      clearTimeout(timer);
      finish(false, 'Worker init error: ' + ev.message);
    };
    worker.onmessage = (ev: MessageEvent) => {
      clearTimeout(timer);
      const d = ev.data;
      if (d.error) finish(false, d.error);
      else if (!d.text) finish(false, 'No text could be extracted');
      else finish(true, d.truncated ? d.text + '\n[truncated at 200000 chars]' : d.text);
    };
    worker.postMessage({ url: readerUrl, bytes: buffer }, [buffer]);
  });
}
