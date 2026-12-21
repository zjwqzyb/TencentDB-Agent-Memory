// Run with the same indexed checkout used for the L1 baseline.
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { structuredSdkInfo } from '../../../MemoryKnowledge/src/engines/code/bridge.ts';
import { queryStructured } from '../../../MemoryKnowledge/src/engines/code/structured.ts';
import { buildQueueGuide } from '../../../MemoryKnowledge/src/engines/code/build-queue-guide.ts';
import { buildL1PilotGuide } from '../../../MemoryKnowledge/src/engines/code/l1-pilot-guide.ts';

const [projectRoot, output] = process.argv.slice(2);
const git = (...args: string[]) => execFileSync('git', ['-C', projectRoot, ...args], { encoding: 'utf8' }).trim();
const commit = git('rev-parse', 'HEAD');
assert.equal(commit, 'f1438191e3f0f92736f71f7aca6f09903af5ff4d');
const sdk = await structuredSdkInfo(projectRoot);
const ctx = { assetId: 'cg-memhub-local-pilot', projectRoot, databasePath: sdk.databasePath,
  sdkVersion: sdk.version, version: 1, commit, indexedAt: git('show', '-s', '--format=%cI'), branch: git('branch', '--show-current') };
const queueGuide = buildQueueGuide(ctx);
const searchGuide = buildL1PilotGuide(ctx);
assert.ok(queueGuide && searchGuide);
const graphs = [queueGuide, searchGuide].map(guide => {
  const steps = guide.steps.map(step => ({
    id: step.id, title: step.title, anchors: step.anchors.map(a => {
      const ref = queryStructured(ctx, 'graph-source', { nodeId: a.nodeId, indexVersion: guide.indexVersion!, sourceLine: a.line });
      assert.equal(ref.state, 'ready');
      assert.equal(ref.source?.contentHash, a.contentHash);
      return { file: a.filePath, line: a.line, source: ref.source!.content.split('\n')[a.line - ref.source!.startLine].trim() };
    }),
  }));
  return { guide: guide.id, indexVersion: guide.indexVersion, steps, relations: guide.relations };
});
const { BuildQueue } = await import(pathToFileURL(join(projectRoot, 'MemoryKnowledge/src/store/build-queue.ts')).href);
const observed = [];
for (const first of ['A', 'B']) {
  const queue = new BuildQueue();
  const events: string[] = [];
  const gates = new Map<string, () => void>();
  for (const key of ['A', 'B']) {
    queue.enqueue(key, async () => {
      events.push(key + '1 started');
      await new Promise<void>(resolve => gates.set(key, resolve));
      events.push(key + '1 finished');
    });
    queue.enqueue(key, async () => { events.push(key + '2 started'); });
  }
  const second = first === 'A' ? 'B' : 'A';
  gates.get(first)!();
  await queue.onIdle(first);
  assert.equal(events.includes(second + '2 started'), false);
  gates.get(second)!();
  await queue.onIdle();
  for (const key of ['A', 'B']) assert.ok(events.indexOf(key + '1 finished') < events.indexOf(key + '2 started'));
  observed.push({ firstReleased: first, events });
}
writeFileSync(output, JSON.stringify({ commit, asset: ctx.assetId, sdk: sdk.version, graphs, observed,
  coverage: 'Static references cover these TypeScript functions. Two controlled executions use the actual BuildQueue and SerialQueue with local callbacks. They do not observe a real repository build. Java and JavaScript execution-order inference have not been verified.' }, null, 2) + '\n');
