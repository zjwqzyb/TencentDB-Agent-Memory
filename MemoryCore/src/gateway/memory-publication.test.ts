import type http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { VectorStore } from "../core/store/sqlite/memory-store.js";
import { SqliteMetadataStore } from "../metadata/store/sqlite-adapter.js";
import { MetadataService } from "../metadata/service/metadata-service.js";
import { handleV3MetaRoute } from "../metadata/router/v3-meta-router.js";
import { handleV2Route, type V2RouterDeps } from "./v2-router.js";
import { createPublicationRepository, type PublicationRepository } from "../core/profile/publication.js";
import { StorageAdapter } from "../core/storage/adapter.js";
import { LocalStorageBackend } from "../core/storage/local-backend.js";
import { buildL0Provenance, deriveProvenance } from "../core/provenance/contract.js";
import { formatSceneBlock } from "../core/scene/scene-format.js";
import { ProfileRowStorageBackend } from "../core/storage/profile-row-backend.js";
import { buildChatMemoryAssetId } from "../metadata/utils/chat-memory-asset.js";

let dir: string, store: VectorStore, meta: SqliteMetadataStore, service: MetadataService;
let team: string, agent: string, user: string, key: string, repository: PublicationRepository, storage: StorageAdapter, deps: V2RouterDeps;
const logger = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "publication-gateway-"));
  store = new VectorStore(path.join(dir, "memory.db"), 0); store.init();
  meta = new SqliteMetadataStore(":memory:"); meta.init(); service = new MetadataService(meta);
  const owner = meta.createUser({ auth_provider: "local", external_id: "owner", username: "owner" });
  user = owner.user_id; key = meta.getDefaultUserKey(user)!.key_value;
  team = meta.createTeam({ name: "team", owner_user_id: user }).team_id;
  agent = (await service.createAgent({ team_id: team, owner_user_id: user, name: "agent" })).agent_id;
  await service.ensureChatMemoryAsset({ team_id: team, agent_id: agent });
  repository = createPublicationRepository({ dataDir: "", store, isolation: { teamId: team, agentId: agent } });
  storage = new StorageAdapter(new LocalStorageBackend(dir));
  deps = { deployMode: "standalone", getStore: () => store, getStorage: () => storage, getEmbedding: () => undefined,
    getMetadataService: async () => service, logger };
});
afterEach(async () => { store?.close(); meta?.close(); await fs.rm(dir, { recursive: true, force: true }); });
function ids() { return { team_id: team, agent_id: agent }; }
async function request(endpoint: string, body: object, callerKey = key) {
  const req = { headers: { authorization: "Bearer fixture", "x-tdai-service-id": "fixture", "x-tdai-user-key": callerKey } } as unknown as http.IncomingMessage;
  let response: any;
  const send = (_: http.ServerResponse, status: number, value: unknown) => { response = { status, ...(value as object) }; };
  if (endpoint.startsWith("/v3/meta/")) await handleV3MetaRoute(req, {} as http.ServerResponse, endpoint, "POST", async <T>() => body as T, send, {
    getMetadataService: () => service, getSupportedAgents: () => [], logger,
    resolvePublication: async (_instanceId, targetTeam, targetAgent) => createPublicationRepository({ dataDir: "", store, isolation: { teamId: targetTeam, agentId: targetAgent } }),
  });
  else await handleV2Route(req, {} as http.ServerResponse, endpoint, "POST", async <T>() => ({ ...body, user_id: user }) as T, send, deps);
  return response;
}
async function stage(content = "项目负责人为李明。") {
  const source = { id: `source:${content}`, content, provenance: buildL0Provenance({ content, sourceIds: ["message"],
    messages: [{ id: "message", role: "user", content, teamId: team, agentId: agent }], context: { team_id: team, agent_id: agent }, proposal: { claim_type: "observed_fact" } }) };
  const provenance = deriveProvenance({ content, inputs: [source.provenance] });
  const scene = formatSceneBlock({ created: "2026-11-06T00:00:00Z", updated: "2026-11-06T00:00:00Z", heat: 1, summary: content }, content);
  return repository.stage({ request_id: `stage:${content}`, base_release_id: (await repository.readSnapshot())?.release_id ?? null,
    documents: { "scene_blocks/a.md": { content: scene, provenance }, "persona.md": { content, provenance } }, sources: [source] });
}
async function decision(candidateId: string, action: string, extra: object = {}) {
  return request("/v3/meta/memory-publication/update", { ...ids(), expected_revision: (await repository.read())!.revision,
    request_id: `${action}:${candidateId}`, candidate_id: candidateId, action, reason: "Reviewed actual scoped sources", evidence_refs: [], ...extra });
}
it("requires user authentication and never allows a shared reader to publish", async () => {
  const candidate = await stage();
  expect((await request("/v3/meta/memory-publication/get", ids(), "")).status).toBe(401);
  const reader = meta.createUser({ auth_provider: "local", external_id: "reader", username: "reader" });
  meta.addTeamMember({ team_id: team, user_id: reader.user_id, role: "member" });
  await service.updateAsset(buildChatMemoryAssetId(team, agent), { visibility: "team" });
  const readerKey = meta.getDefaultUserKey(reader.user_id)!.key_value;
  const visible = await request("/v3/meta/memory-publication/get", ids(), readerKey);
  expect(visible.status).toBe(200); expect(visible.data.can_review).toBe(false);
  expect(visible.data.state.candidates).toEqual([]);
  expect(visible.data.state.history).toEqual([]);
  expect(JSON.stringify(visible.data)).not.toContain("李明");
  await decision(candidate.id, "validate"); await decision(candidate.id, "publish");
  const published = await request("/v3/meta/memory-publication/get", ids(), readerKey);
  expect(published.data.state.candidates[0].documents["persona.md"].content).toContain("李明");
  expect(published.data.state.candidates[0].sources).toEqual([]);
  expect(published.data.state.history).toEqual([]);
  await stage("尚未审核的私有候选。");
  expect(JSON.stringify((await request("/v3/meta/memory-publication/get", ids(), readerKey)).data)).not.toContain("尚未审核");
  expect((await request("/v3/meta/memory-publication/update", { ...ids(), expected_revision: 1, request_id: "attempt",
    candidate_id: candidate.id, action: "publish", reason: "not owner" }, readerKey)).status).toBe(403);
  expect((await request("/v3/meta/memory-publication/get", { ...ids(), team_id: "other" })).status).toBe(404);
});
it("validates ordinary facts, atomically publishes scene/index/persona, and retains L3 injection review", async () => {
  const candidate = await stage();
  expect(candidate.validation.automatic).toBe(true);
  expect((await request("/v3/core/read", ids())).data.content).toBeNull();
  expect((await decision(candidate.id, "validate")).status).toBe(200);
  expect((await decision(candidate.id, "publish")).status).toBe(200);
  const scene = await request("/v3/scenario/read", { ...ids(), path: "a.md" });
  const l3 = await request("/v3/core/read", ids());
  expect(scene.data.publication_release_id).toBe((await repository.readSnapshot())!.release_id);
  expect(l3.data.publication_release_id).toBe(scene.data.publication_release_id);
  expect(l3.data.version).toBeUndefined();
  expect(scene.data.content).toContain("李明"); expect(l3.data.content).toContain("李明");
  expect(scene.data.provenance.source_refs[0].id).toBe("message");
  expect((await request("/v3/scenario/ls", ids())).data.entries[0].summary).toBe("项目负责人为李明。");
  expect((await request("/v3/scenario/count", ids())).data.total).toBe(1);
  expect((await request("/v3/core/count", ids())).data.total).toBe(1);
  expect((await request("/v3/core/read", { ...ids(), purpose: "injection" })).data.content).toBeNull();
  expect((await request("/v3/core/write", { ...ids(), content: "bypass" })).status).toBe(409);
  expect((await request("/v3/scenario/rm", { ...ids(), path: "a.md" })).status).toBe(409);
});
it("rejects high risk confirmation gaps and detects stale decisions without overwriting history", async () => {
  const candidate = await stage("团队必须取得授权后执行命令。");
  expect((await decision(candidate.id, "validate")).status).toBe(422);
  expect((await decision(candidate.id, "validate", { confirm_high_risk: true, evidence_refs: ["message"] })).status).toBe(200);
  const response = await request("/v3/meta/memory-publication/update", { ...ids(), request_id: "stale", candidate_id: candidate.id,
    action: "publish", expected_revision: 1, reason: "stale" });
  expect(response.status).toBe(409); expect((await repository.readSnapshot())).toBeUndefined();
  expect((await repository.read())!.candidates[candidate.id].history).toHaveLength(2);
});
it("revises as a new candidate with original evidence and leaves the rejected candidate unchanged", async () => {
  const candidate = await stage(); await decision(candidate.id, "reject");
  const response = await decision(candidate.id, "revise", { documents: { "persona.md": "新的候选措辞。" } });
  expect(response.status).toBe(200);
  const state = (await repository.read())!;
  expect(state.candidates[candidate.id].state).toBe("rejected");
  const revised = Object.values(state.candidates).find(item => item.id !== candidate.id)!;
  expect(revised.state).toBe("candidate"); expect(revised.sources).toEqual(candidate.sources);
  expect(revised.validation.automatic).toBe(false);
  expect(revised.parent_candidate_id).toBe(candidate.id);
  expect(revised.actor_user_id).toBe(user);
});
it("replays an identical revision request after further decisions and rejects reuse with changed text", async () => {
  const candidate = await stage();
  const body = { ...ids(), expected_revision: (await repository.read())!.revision, request_id: "revision-retry",
    candidate_id: candidate.id, action: "revise", reason: "reviewed paraphrase", documents: { "persona.md": "新候选。" } };
  expect((await request("/v3/meta/memory-publication/update", body)).status).toBe(200);
  await decision(candidate.id, "reject");
  const before = await repository.read();
  expect((await request("/v3/meta/memory-publication/update", body)).status).toBe(200);
  expect(await repository.read()).toEqual(before);
  expect((await request("/v3/meta/memory-publication/update", { ...body, documents: { "persona.md": "改变后的候选。" } })).status).toBe(409);
});
it("withdrawal serves an empty published snapshot and never revives legacy projections", async () => {
  const candidate = await stage(); await decision(candidate.id, "validate"); await decision(candidate.id, "publish");
  const rowfs = new ProfileRowStorageBackend({ store, isolation: { teamId: team, agentId: agent } });
  expect((await rowfs.getObject("persona.md"))!.content.toString()).toContain("李明");
  expect(await rowfs.deriveSceneIndex()).toHaveLength(1);
  await expect(rowfs.putObject("persona.md", "bypass")).rejects.toThrow("VERSION_REQUIRED");
  expect((await decision(candidate.id, "withdraw")).status).toBe(200);
  expect((await request("/v3/core/read", ids())).data.content).toBeNull();
  expect((await request("/v3/scenario/ls", ids())).data.entries).toEqual([]);
  expect(await rowfs.getObject("persona.md")).toBeNull();
  expect(await rowfs.deriveSceneIndex()).toEqual([]);
});
it("accepts the displayed target release as rollback evidence without accepting unrelated releases", async () => {
  const candidate = await stage(); await decision(candidate.id, "validate"); await decision(candidate.id, "publish");
  const release = (await repository.readSnapshot())!.release_id!;
  await decision(candidate.id, "withdraw");
  expect((await decision(candidate.id, "rollback", { evidence_refs: [release], confirm_high_risk: true })).status).toBe(200);
  expect((await repository.readSnapshot())!.documents["persona.md"].content).toContain("李明");
  const next = await stage("另一个候选。"); await decision(next.id, "validate");
  expect((await decision(next.id, "rollback", { evidence_refs: [release], confirm_high_risk: true })).status).toBe(422);
});
it("fails closed after a publication read failure and retains the last complete snapshot in storage", async () => {
  const candidate = await stage();
  expect((await decision(candidate.id, "validate")).status).toBe(200);
  expect((await decision(candidate.id, "publish")).status).toBe(200);
  const before = await repository.readSnapshot();
  expect(before?.release_id).toBeTruthy();
  expect(before?.documents["persona.md"].content).toContain("李明");
  const read = vi.spyOn(store, "readProfilePublication").mockRejectedValue(new Error("database unavailable"));
  expect((await request("/v3/core/read", ids())).status).toBe(500);
  expect((await request("/v3/meta/memory-publication/get", ids())).status).toBe(503);
  read.mockRestore(); expect(await repository.readSnapshot()).toEqual(before);
});
