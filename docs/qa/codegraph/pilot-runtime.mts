// Execute the fixed checkout's search code with deterministic storage responses.
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [root, output] = process.argv.slice(2);
const commit = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
assert.equal(commit, 'f1438191e3f0f92736f71f7aca6f09903af5ff4d');
const { executeMemorySearch } = await import(pathToFileURL(join(root, 'MemoryCore/src/core/tools/memory-search.ts')).href);
const cases = [];
for (const condition of ['matching', 'no-hits', 'no-capability']) {
  let calls = 0;
  const scope = { teamId: 'sample-team', agentId: 'sample-agent' };
  const available = condition !== 'no-capability';
  const store = {
    getCapabilities: () => ({ nativeBm25Search: available }),
    isFtsAvailable: () => available,
    async searchL1Fts(query: string, limit: number, filter: object) {
      calls++;
      assert.equal(query, 'test'); assert.equal(limit, 3); assert.deepEqual(filter, scope);
      return condition === 'matching' ? ['other', 'fact', 'fact'].map((type, i) => ({ record_id: String(i), type, scene_name: 'pilot' })) : [];
    },
  };
  const result = await executeMemorySearch({ query: 'test', type: 'fact', limit: 1, vectorStore: store, filter: scope });
  assert.equal(calls, available ? 1 : 0);
  assert.equal(result.strategy, available ? 'fts' : 'none');
  assert.equal(result.total, condition === 'matching' ? 1 : 0);
  assert.equal(Boolean(result.message), !available);
  if (result.total) assert.equal(result.results[0].id, '1');
  cases.push({ condition, storageCalls: calls, strategy: result.strategy, total: result.total, message: result.message });
}
writeFileSync(output, JSON.stringify({ commit, coverage: 'single local execution per case, real executeMemorySearch and recallL1Candidates, controlled store', cases }, null, 2) + '\n');
