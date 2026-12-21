// Preserve the package's relative module, worker and WASM URLs in dev and production.
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const target = fileURLToPath(new URL('../public/task-office/', import.meta.url));
await mkdir(target, { recursive: true });
const fallback = dirname(fileURLToPath(import.meta.resolve('@jose.espana/docstream')));
const textReader = join(target, 'text-0.1.3');
await mkdir(textReader, { recursive: true });
await cp(join(fallback, 'officeparser.browser.js'), join(textReader, 'reader.js'));
await cp(join(fallback, '../LICENSE'), join(textReader, 'LICENSE'));

const staging = await mkdtemp(join(target, '.prepare-'));
try {
  let version;
  for (const [name, entry] of [
    ['modern', '@silurus/ooxml/docx'],
    ['legacy', '@silurus/ooxml-legacy-office/doc'],
  ]) {
    const dist = dirname(fileURLToPath(import.meta.resolve(entry)));
    const root = dirname(dist);
    const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
    if (version && manifest.version !== version)
      throw new Error('Office viewer package versions must match');
    version = manifest.version;
    const output = join(staging, name);
    await cp(dist, output, {
      recursive: true,
      filter: (path) => !['types', 'node.mjs'].includes(basename(path)),
    });
    for (const notice of ['LICENSE', 'THIRD_PARTY_NOTICES.md'])
      await cp(join(root, notice), join(output, notice));
    // Legacy readers share a single exported module with the modern runtime. Keep
    // that reference resolvable in the browser without an import map or CDN.
    if (name === 'legacy') {
      for (const file of (await readdir(output)).filter(
        (f) => f.endsWith('.js') || f.endsWith('.mjs'),
      )) {
        const path = join(output, file);
        const code = await readFile(path, 'utf8');
        const rewritten = code.replaceAll(
          '"@silurus/ooxml/internal/companion"',
          '"../modern/internal-companion.mjs"',
        );
        if (rewritten !== code) await writeFile(path, rewritten);
      }
    }
  }
  try {
    await rename(staging, join(target, version));
  } catch (err) {
    if (!['ENOTEMPTY', 'EEXIST'].includes(err.code)) throw err;
  }
} finally {
  await rm(staging, { recursive: true, force: true });
}
