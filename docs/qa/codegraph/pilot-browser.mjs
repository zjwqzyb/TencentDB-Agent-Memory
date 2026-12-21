// Usage: node pilot-browser.mjs PLAYWRIGHT_ENTRY FIXTURE_JS OUTPUT [UI_ORIGIN]
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { cpus } from 'node:os';

const [entry, fixtureFile, output, origin = 'http://127.0.0.1:15173'] = process.argv.slice(2);
const { chromium } = await import(pathToFileURL(entry));
const browser = await chromium.launch({ channel: 'chrome' });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const setup = readFileSync(fixtureFile, 'utf8').replaceAll('http://127.0.0.1:15173', origin);
  page.on("pageerror", error => console.error(error.message));
  await (eval(setup))(page);
  const samples = [];
  for (let run = 0; run < 6; run++) {
    if (run) await page.reload();
    const asset = page.getByRole('button', { name: 'Live SDK CodeGraph', exact: true });
    await asset.waitFor();
    const start = performance.now();
    await asset.click();
    await page.getByRole('tab', { name: '关系图', exact: true }).click();
    const search = page.getByLabel('搜索符号', { exact: true });
    await search.waitFor();
    const firstInteractive = performance.now();
    await search.fill('handleAtomicSearch');
    await search.press('Enter');
    const symbol = page.getByRole('button', { name: /handleAtomicSearch function MemoryCore\/src\/gateway\/v2-router.ts/ });
    try { await symbol.waitFor({timeout: 10000}); }
    catch (error) { console.error(await page.getByTestId('code-graph-workspace').innerText()); throw error; }
    const selected = performance.now();
    await symbol.click();
    await page.getByTestId('code-graph-source').locator('pre').filter({ hasText: 'atomicSearchRequestSchema.safeParse' }).waitFor();
    const sourceVisible = performance.now();
    await page.getByRole('button', { name: '关系列表', exact: true }).click();
    await page.getByTestId('code-graph-relations').getByText('executeMemorySearch', { exact: true }).first().waitFor();
    samples.push({ run, firstInteractiveMs: firstInteractive - start, clickToSourceMs: sourceVisible - selected, readerPathMs: performance.now() - start });
  }
  writeFileSync(output, JSON.stringify({ browser: browser.version(), device: cpus()[0].model, viewport: '1440x900', method: 'First graph mount in a fresh browser context, then five reloads with a warm server and OS cache. Loopback HTTP with catalog and identity fixtures. Elapsed time includes Playwright actions. Reader path ends when the relation list exposes executeMemorySearch.', samples }, null, 2) + '\n');
} finally {
  await browser.close();
}
