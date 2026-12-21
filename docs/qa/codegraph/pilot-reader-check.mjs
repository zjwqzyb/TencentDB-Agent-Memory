// Run against a compiled Web build served by pilot-reader-server.py.
import { writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { pathToFileURL } from 'node:url';

const [entry, origin, route, output] = process.argv.slice(2);
if (!['guide', 'search'].includes(route) || new URL(origin).hostname !== '127.0.0.1') {
  throw new Error('Expected Playwright module, loopback origin, guide|search, output JSON');
}

const { chromium } = await import(pathToFileURL(entry));
const browser = await chromium.launch({ channel: 'chrome' });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(10000);
  const now = () => page.evaluate(() => performance.now());
  const samples = [];
  const workspace = page.getByTestId('code-graph-workspace');
  const source = page.getByTestId('code-graph-source').locator('pre');
  const guideTitle = '一次 L1 记忆检索怎样返回结果？';
  for (let run = 0; run < 6; run++) {
    await page.goto(origin + '/start');
    const repo = page.getByRole('button', { name: 'Memhub', exact: true });
    await repo.waitFor();
    const start = await now();
    await repo.click();
    if (route === 'search') await page.getByRole('tab', { name: '关系图', exact: true }).click();
    const entryControl =
      route === 'guide'
        ? page.getByText(guideTitle, { exact: true }).first()
        : page.getByLabel('搜索符号', { exact: true });
    await entryControl.waitFor();
    const interactive = await now();
    if (route === 'search') {
      await entryControl.fill('handleAtomicSearch');
      await entryControl.press('Enter');
    }
    const target =
      route === 'guide'
        ? entryControl
        : workspace.getByRole('button', {
            name: /handleAtomicSearch function MemoryCore\/src\/gateway\/v2-router.ts/,
          });
    await target.waitFor();
    const clicked = await now();
    await target.click();
    await source.filter({ hasText: 'atomicSearchRequestSchema.safeParse' }).waitFor();
    const sourceReady = await now();
    await page.getByRole('button', { name: '关系列表', exact: true }).click();
    await page
      .getByTestId('code-graph-relations')
      .getByText('executeMemorySearch', { exact: true })
      .first()
      .waitFor();
    const graphReady = await now();
    const requests = await page.evaluate(
      ({ start, graphReady }) =>
        performance
          .getEntriesByType('resource')
          .filter(
            (r) =>
              r.startTime >= start &&
              r.responseEnd <= graphReady &&
              r.name.includes('/api/') &&
              r.name.includes('/code-graph/'),
          )
          .map((r) => ({
            route: new URL(r.name).pathname.split('/').slice(-2).join('/'),
            startMs: r.startTime,
            endMs: r.responseEnd,
            durationMs: r.duration,
          })),
      { start, graphReady },
    );
    const graphRequest = requests
      .filter((r) => r.route.endsWith('/graph') && r.startMs >= clicked)
      .at(-1);
    if (!graphRequest) throw new Error('Missing graph HTTP timing for the selected entry');
    let fullPathMs;
    if (route === 'guide') {
      const steps = page.getByTestId('code-graph-guide-panel');
      await steps.locator('#code-guide-step-1').click();
      await source.filter({ hasText: 'if (!hasEmbedding && !hasFts && !nativeHybrid)' }).waitFor();
      await steps.locator('#code-guide-step-2').click();
      await steps.getByText('原生混合检索', { exact: true }).click();
      await source.filter({ hasText: 'searchL1Hybrid' }).waitFor();
      await steps.locator('#code-guide-step-3').click();
      await source.filter({ hasText: 'hasEmbedding ? "embedding" : "fts"' }).waitFor();
      await steps.locator('#code-guide-step-4').click();
      await source.filter({ hasText: 'results.slice(0, limit)' }).waitFor();
      fullPathMs = (await now()) - start;
    }
    samples.push({
      run,
      firstInteractiveMs: interactive - start,
      clickToSourceMs: sourceReady - clicked,
      readerPathMs: graphReady - start,
      graphResponseToInteractiveMs: graphReady - graphRequest.endMs,
      fullPathMs,
      requests,
    });
  }
  writeFileSync(
    output,
    JSON.stringify(
      {
        browser: browser.version(),
        device: cpus()[0].model,
        viewport: '1440x900',
        route,
        method:
          'Local compiled app, real Knowledge and Panel via HTTP, fixture identity/catalog. New browser context for first run, then five navigations in that context. OS/server caches remain warm. Elapsed times include Playwright actions. Graph interaction measured when its downstream relation becomes visible after opening the list. HTTP durations include server and loopback transport; parallel requests overlap.',
        samples,
      },
      null,
      2,
    ) + '\n',
  );
} finally {
  await browser.close();
}
