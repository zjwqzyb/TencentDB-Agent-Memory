// Run with MemoryKnowledge/node_modules/.bin/tsx after indexing the clean checkout.
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { cpus, platform, release } from 'node:os';
import { structuredSdkInfo } from '../../../MemoryKnowledge/src/engines/code/bridge.ts';
import { queryStructured } from '../../../MemoryKnowledge/src/engines/code/structured.ts';
import { buildL1PilotGuide } from '../../../MemoryKnowledge/src/engines/code/l1-pilot-guide.ts';

const [projectRoot, output] = process.argv.slice(2);
const git = (...args: string[]) => execFileSync('git', ['-C', projectRoot, ...args], { encoding: 'utf8' }).trim();
const commit = git('rev-parse', 'HEAD');
assert.equal(commit, 'f1438191e3f0f92736f71f7aca6f09903af5ff4d');
const sdk = await structuredSdkInfo(projectRoot);
const ctx = { assetId: 'cg-memhub-local-pilot', projectRoot, databasePath: sdk.databasePath, sdkVersion: sdk.version, version: 1, commit, indexedAt: git('show', '-s', '--format=%cI'), branch: git('branch', '--show-current') };
const guide = buildL1PilotGuide(ctx);
assert.ok(guide, 'every cited file must match the curated SHA256');
const { indexVersion } = guide;
const locations = guide.steps.flatMap(step => step.anchors.map(anchor => {
  const result = queryStructured(ctx, 'graph-source', { nodeId: anchor.nodeId, indexVersion, sourceLine: anchor.line });
  assert.equal(result.state, 'ready');
  assert.equal(result.source?.filePath, anchor.filePath);
  const text = result.source!.content.split('\n')[anchor.line - result.source!.startLine]?.trim();
  assert.ok(text);
  return { step: step.id, ...anchor, text };
}));
const calls = [];
for (const [from, to, line] of [[0, 1, 1222], [1, 3, 135]]) {
  const caller = guide.steps[from].anchors[0];
  const callee = guide.steps[to].anchors[0];
  const graph = queryStructured(ctx, 'graph', { nodeId: caller.nodeId, indexVersion, mode: 'calls', direction: 'out' });
  const edge = graph.edges.find(e => e.target === callee.nodeId && e.source === caller.nodeId && e.evidence.some(site => site.filePath === caller.filePath && site.line === line));
  assert.ok(edge);
  calls.push(edge);
}
writeFileSync(output, JSON.stringify({ checkedBy: 'Codex', capturedAt: new Date().toISOString(), environment: [platform(), release(), cpus()[0].model, process.version], sdkVersion: sdk.version, commit, asset: ctx.assetId, indexVersion, locations, calls }, null, 2) + '\n');
