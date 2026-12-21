import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { strict as assert } from 'node:assert';
const [playwright, origin, evidenceFile, output] = process.argv.slice(2);
if (new URL(origin).hostname !== '127.0.0.1') throw new Error('Expected a loopback test fixture');
const { chromium } = await import(pathToFileURL(playwright));
const browser = await chromium.launch({ channel: 'chrome' });
const observed = [];
try {
  const page = await browser.newPage({ viewport: { width: 1540, height: 980 } });
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(origin + '/start');
  await page.getByRole('button', { name: 'Memhub', exact: true }).click();
  await page.getByRole('tab', { name: /历史双版本/ }).click();
  const review = page.getByTestId('code-graph-change-review');
  await review.getByText(/共 633 个文件/).waitFor();
  const proof = JSON.parse(readFileSync(evidenceFile, 'utf8'));
  for (const { file, sides } of proof.evidence) {
    const path = file.newPath || file.oldPath;
    const reset = page.waitForResponse((r) => r.url().endsWith('/reviews/compare'));
    await review.getByRole('button', { name: '比较版本' }).click();
    await reset;
    await review.getByText(/第 1 页/).waitFor();
    const files = review.getByRole('table', { name: '变更文件' });
    let row = files.getByRole('row').filter({ hasText: path });
    for (let i = 0; i < 7; i++) {
      await files.getByRole('button').first().waitFor();
      if (await row.count()) break;
      const next = review.getByRole('button', { name: '下一页' });
      if (i === 6) throw new Error(path + ' missing after seven pages');
      const network = page.waitForResponse((r) => r.url().endsWith('/reviews/compare'));
      await next.click();
      await network;
      await review.getByText(new RegExp('第 ' + (i + 2) + ' 页')).waitFor();
    }
    await row.getByRole('button', { name: '查看符号' }).click();
    const symbols = review.getByRole('table', { name: '文件内符号变更' });
    const line = sides[0].line;
    const symbol = symbols.getByRole('row').filter({ hasText: sides[0].path + ':' + line });
    await ((await symbol.count()) ? symbol : symbols.getByRole('row').nth(1))
      .first()
      .getByRole('button', { name: '查看源码与影响' })
      .click();
    const impactEvidence = [];
    for (const side of sides) {
      const panel = review
        .locator('section._codegraph-change-review-side')
        .filter({ hasText: side.commit.slice(0, 10) });
      await panel.locator('pre').first().waitFor();
      await panel.getByRole('heading', { name: '潜在影响' }).first().waitFor();
      const sites = panel.locator('._codegraph-change-review-evidence-list button:enabled');
      if (await sites.count()) {
        const sourceRequest = page.waitForResponse((r) => r.url().endsWith('/graph-source'));
        await sites.first().click();
        const response = await sourceRequest;
        const query = response.request().postDataJSON();
        const { data } = await response.json();
        assert.equal(query.commit, side.commit);
        assert.equal(data.state, 'ready');
        assert.equal(data.indexVersion, query.indexVersion);
        assert(data.source.startLine <= query.sourceLine && data.source.endLine >= query.sourceLine);
        await panel.locator('pre[aria-label="证据源码"]').waitFor();
        impactEvidence.push({ commit: query.commit, file: data.source.filePath, line: query.sourceLine });
      }
    }
    observed.push({ kind: file.kind, path, visibleSides: sides.map((s) => s.commit), impactEvidence });
    await review.getByRole('button', { name: '返回文件列表' }).click();
  }
  assert.deepEqual(errors, []);
  assert(observed.some((entry) => entry.impactEvidence.length > 0));
  writeFileSync(output, JSON.stringify({ browser: browser.version(), observed }, null, 2) + '\n');
} finally {
  await browser.close();
}
