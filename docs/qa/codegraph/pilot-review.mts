import { strict as assert } from 'node:assert';
import { writeFileSync } from 'node:fs';
import { codeReviewRoutes } from '../../../MemoryKnowledge/src/routes/code-review.ts';
import { createCodeGraphRoutes } from '../../../MemoryKnowledge/src/routes/code-graph.ts';

const [root, out] = process.argv.slice(2);
const before = '97f94654280b2932c35ba4806a491999ed244cc9';
const after = '99a1a2c251741658917e3fa700bf8e337ad15a5f';
const id = 'cg-review-pilot';
const service = {
  getById: (s:string,a:string) => s==='pilot' && a===id ? { team_id:'t',status:'ready',branch:'feat/server_team',commit_hash:after,version:2,last_sync_at:'fixture' } : undefined,
  dirFor:()=>root, historyDirFor:()=>root+'.history',
} as Parameters<typeof codeReviewRoutes>[0];
const review = codeReviewRoutes(service);
const graph = createCodeGraphRoutes({cgService:service,instancePool:{},publicBaseUrl:''} as Parameters<typeof createCodeGraphRoutes>[0]);
async function post(app:typeof review, action:string, data:object) {
  const response = await app.request('/'+action,{method:'POST',headers:{'content-type':'application/json','x-tdai-service-id':'pilot'},
    body:JSON.stringify({code_graph_id:id,...data})});
  assert.equal(response.status,200);
  return (await response.json()).data;
}
const versions = await post(review,'list',{});
assert(versions.items.some((s:any)=>s.commit===before) && versions.items.some((s:any)=>s.commit===after));
const partial = await post(review,'compare',{before,after:'0'.repeat(40)});
assert.equal(partial.state,'unavailable');
assert.equal(partial.available.before.commit,before);
assert.equal(partial.available.after,null);
const files = [];
let offset = 0;
do {
  const page = await post(review,'compare',{before,after,offset});
  assert.equal(page.state,'ready');files.push(...page.files);offset=page.nextOffset;
} while (offset !== null);
assert.equal(new Set(files.map(f=>JSON.stringify(f))).size,files.length);
const evidence = [];
for(const [kind,path] of [
  ['added','MemoryCore/scripts/bench-l0-mongo/metrics.ts'],['deleted','MemoryProxy/src/auxiliaryHandler.ts'],
  ['modified','MemoryCore/openclaw-plugin/src/format.ts'],['renamed','MemoryPanel/web/src/components/asset/AllocateAssetDialog.tsx'],
  ['uncertain','MemoryCore/src/core/store/sqlite/memory-store.ts'],
]){
  const file = files.find(f => f.kind===kind && [f.oldPath,f.newPath].includes(path));
  assert.ok(file,'missing file change '+path);
  const comparison = await post(review,'compare',{before,after,oldPath:file.oldPath,newPath:file.newPath});
  assert.equal(comparison.state,'ready');
  const symbol = comparison.changes.find((s:any)=>s.kind===kind) ?? comparison.changes[0];
  assert.ok(symbol);
  const sides = [];
  for (const side of [symbol.old,symbol.new].filter(Boolean)) {
    const q = {nodeId:side.nodeId,indexVersion:side.indexVersion,commit:side.commit};
    const source = await post(graph,'graph-source',q);
    assert.equal(source.state,'ready');assert.equal(source.source.filePath,side.filePath);
    const impact = await post(graph,'graph',{...q,mode:'impact',depth:2,limit:30});
    assert.equal(impact.commit,side.commit);
    assert(['empty','ready','unsupported'].includes(impact.state), JSON.stringify([kind, side.filePath, impact.state,impact.warnings]));
    sides.push({commit:side.commit,indexVersion:side.indexVersion,nodeId:side.nodeId,path:side.filePath,line:side.line,hash:source.source.contentHash,impactState:impact.state,impactWarnings:impact.warnings,impactPaths:impact.impactPaths?.slice(0,2)??[],truncated:impact.truncated});
  }
  evidence.push({file,symbolKind:symbol.kind,match:symbol.evidence,sides});
}
assert(evidence.some(item => item.sides.some(side => side.impactPaths.length > 0)));
writeFileSync(out,JSON.stringify({before,after,totalFiles:files.length,evidence},null,2)+'\n');
