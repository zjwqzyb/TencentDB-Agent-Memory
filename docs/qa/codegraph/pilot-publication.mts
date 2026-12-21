// Exercise the Knowledge API against a real, disposable pilot asset and metadata DB.
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createDb } from '../../../MemoryKnowledge/src/db/client.ts';
import { CodeGuideStore } from '../../../MemoryKnowledge/src/store/code-guides.ts';
import { codeGuideRoutes } from '../../../MemoryKnowledge/src/routes/code-guides.ts';

const [root, dbPath, output] = process.argv.slice(2);
const { raw } = createDb({ path: dbPath });
const asset = 'cg-memhub-local-pilot';
const service = 'service-pilot';
const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
const commit = git('rev-parse', 'HEAD');
const date = git('show', '-s', '--format=%cI');
raw.prepare(`INSERT OR IGNORE INTO knowledge_code_graph (code_graph_id, service_id, team_id, repo_url, branch, created_at, updated_at)
  VALUES(?, ?, 'team-pilot', 'local:memhub', 'feat/server_team', ?, ?)`).run(asset, service, date, date);
const row = { team_id: 'team-pilot', branch: 'feat/server_team', commit_hash: commit.slice(0,12), last_sync_at: date, status: 'ready', version: 1 };
const secondary = 'cg-secondary-local';
let secondaryExists = true;
const secondaryRow = { ...row };
const graphs = { getById: (s: string, a: string) => s !== service ? undefined : a === asset ? row : a === secondary && secondaryExists ? secondaryRow : undefined, dirFor: () => root };
const routes = codeGuideRoutes(graphs as Parameters<typeof codeGuideRoutes>[0], new CodeGuideStore(raw));
async function request(action: string, extra = {}, expected = 200) {
  const r = await routes.request('/' + action, { method: 'POST', headers: { 'x-tdai-service-id': service, 'Content-Type': 'application/json' },
    body: JSON.stringify({ code_graph_id: asset, id: 'memhub-l1-search', actor: 'pilot-editor', allowedSources: [asset], ...extra }) });
  const result = await r.json();
  assert.equal(r.status, expected, JSON.stringify(result));
  return result.data;
}
try {
  assert.equal((await request('list')).items.length, 0, 'use a fresh disposable metadata DB');
  const candidate = await request('generate', { revision: 0 });
  assert.equal(candidate.status, 'candidate');
  assert.equal(candidate.origin, 'curated_template');
  assert.equal((await request('list')).items.length, 0);
  const published = await request('publish', { revision: candidate.revision });
  assert.equal((await request('list')).items[0].revision, published.revision);
  assert.equal((await request('get')).observation.commit,commit);
  assert.equal((await request('get')).observation.events.length,3);
  await request('withdraw', { revision: candidate.revision }, 409);
  await request('list', { allowedSources: [] }, 403);
  assert.deepEqual(await request('feedback', { revision: published.revision, stepId: 'capacity', message: '核对能力不足分支的解释。' }), { recorded: true });
  row.version++;
  assert.deepEqual((await request('list')).items, []);
  assert.equal((await request('editor')).items[0].stale, true);
  row.version--;
  const withdrawn = await request('withdraw', { revision: published.revision });
  assert.equal((await request('list')).items.length, 0);
  const final = await request('publish', { revision: withdrawn.revision });
  const history = await request('history');
  assert.equal(history.items.length, 4);
  assert.equal(history.feedback[0].stepId, 'capacity');
  assert.equal(history.feedback[0].revision, published.revision);
  assert.equal((await request('list')).items[0].revision, final.revision);
  raw.prepare(`INSERT INTO knowledge_code_graph(code_graph_id,service_id,team_id,repo_url,branch,created_at,updated_at)
    VALUES(?,?,'team-pilot','local:secondary','feat/server_team',?,?)`).run(secondary,service,date,date);
  const second = await request('generate', { code_graph_id: secondary, id: 'other-source', query: 'recallL1Candidates', allowedSources: [secondary], revision: 0 });
  assert.equal(second.origin,'indexed_symbol_search');
  const { actor, sourceAssets, updatedAt, status, revision, origin, operation, ...document } = final;
  document.id = 'mixed-sources';
  document.steps[0].anchors.push({ ...second.steps[0].anchors[0], assetId: secondary, indexVersion: second.indexVersion, commit: second.commit });
  const mixed = await request('save', { id: document.id, revision: 0, document, allowedSources: [asset,secondary] });
  await request('publish', { id: mixed.id, revision: mixed.revision, allowedSources: [asset,secondary] });
  assert.equal((await request('list', { allowedSources: [asset,secondary] })).items.length, 2);
  assert.equal((await request('list')).items.length, 1);
  assert.deepEqual(new Set((await request('sources')).items), new Set([asset,secondary]));
  await request('history', { id: mixed.id }, 404);
  await request('get', { id: mixed.id }, 404);
  assert.equal((await request('get', { id: mixed.id, allowedSources:[asset,secondary] })).id, mixed.id);
  assert(!(await request('search', { query: 'L1' })).items.some((g:{id:string}) => g.id === mixed.id));
  secondaryRow.version++;
  assert.equal((await request('list', { allowedSources: [asset,secondary] })).items.length, 1);
  const stale = (await request('editor', { allowedSources: [asset,secondary] })).items.find((g: {id:string})=>g.id===mixed.id);
  assert.deepEqual(stale.staleReferences, [{ stepId: document.steps[0].id, anchor: document.steps[0].anchors.length - 1 }]);
  secondaryExists = false;
  assert(!(await request('editor', { allowedSources: [asset,secondary] })).items.some((g: {id:string}) => g.id === mixed.id));
  await request('history', { id: mixed.id, allowedSources: [asset,secondary] }, 404);
  await request('generate', { id: 'missing-query', query: 'no-such-symbol-pilot-2026', revision: 0 }, 409);
  assert.equal((await request('list')).items[0].revision, final.revision);
  const queue = await request('generate', { id:'memhub-build-queue', revision:0 });
  assert.equal(queue.origin,'curated_template');
  assert.equal((await request('publish', { id:queue.id, revision:queue.revision })).status,'published');
  writeFileSync(output, JSON.stringify({ asset, commit, published: final, verified: ['candidate isolation', 'published listing', 'stale write conflict', 'source authorization', 'versioned feedback', 'index expiration', 'withdrawal', 'republication and history', 'source deletion and revocation', 'mixed-source list and history filtering', 'per-anchor stale state', 'generation failure preserves published guide'] }, null, 2) + '\n');
} finally { raw.close(); }
