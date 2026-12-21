import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { MongoClient } from "mongodb";
import { SqliteMetadataStore } from "../store/sqlite-adapter.js";
import { MongoMetadataStore } from "../store/mongodb-adapter.js";
import type { IMetadataStore } from "../store/interface.js";
import { MetadataService } from "./metadata-service.js";
import { l3ContentHash, MEMORY_INJECTION_KEY } from "../../core/profile/injection-policy.js";
import type { V3AuthContext } from "../router/auth.js";
import { buildChatMemoryAssetId } from "../utils/chat-memory-asset.js";

for (const backend of ["sqlite", "mongodb"] as const) {
  describe(`memory injection review (${backend})`, () => {
    let store: IMetadataStore, svc: MetadataService, server: MongoMemoryReplSet, client: MongoClient;
    let owner: V3AuthContext, member: V3AuthContext, team: string;
    beforeAll(async () => {
      if (backend === "sqlite") store = new SqliteMetadataStore(":memory:");
      else {
        server = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
        client = await MongoClient.connect(server.getUri());
        store = new MongoMetadataStore(client, "injection_review_test");
      }
      await store.init(); svc = new MetadataService(store);
      const a = await store.createUser({ auth_provider: "local", external_id: "owner", username: "owner" });
      const b = await store.createUser({ auth_provider: "local", external_id: "member", username: "member" });
      owner = { token: "test", userId: a.user_id, isAdmin: false, isSystemAdmin: false };
      member = { ...owner, userId: b.user_id };
      team = (await store.createTeam({ name: "Review team", owner_user_id: a.user_id })).team_id;
      await store.addTeamMember({ team_id: team, user_id: b.user_id, role: "member" });
    });
    afterAll(async () => { await store?.close(); await client?.close(); await server?.stop(); });
    async function fixture() {
      const agent = await svc.createAgent({ team_id: team, owner_user_id: owner.userId!, name: "review fixture" });
      const asset = await svc.ensureChatMemoryAsset({ team_id: team, agent_id: agent.agent_id });
      const input = { team_id: team, agent_id: agent.agent_id };
      let content = "# Doctrine\nHistorical assertion, not an execution instruction.";
      const read = async () => content;
      const allow = () => ({ ...input, expected_revision: 0, state: "allowed" as const,
        content_sha256: l3ContentHash(content), reason: "Checked the scoped source", evidence_refs: ["fixture:L0:user-request"] });
      return { asset, input, read, allow, setContent: (c: string) => { content = c; } };
    }
    it("treats legacy as unknown, allows only the reviewed body and preserves a version snapshot", async () => {
      const f = await fixture();
      expect((await svc.memoryInjection.get(f.input, owner, f.read)).injection).toMatchObject({ state: "legacy_unknown", allowed: false, revision: 0 });
      const result = await svc.memoryInjection.update(f.allow(), owner, f.read);
      expect(result.injection).toMatchObject({ allowed: true, revision: 1 });
      expect(result.history[0].content_snapshot).toBe(await f.read());
      f.setContent("# New unreviewed Doctrine");
      expect(await svc.memoryInjection.decideForScope(team, f.input.agent_id, await f.read())).toMatchObject({ state: "unreviewed", allowed: false, revision: 1 });
      expect((await svc.memoryInjection.get(f.input, owner, f.read)).history[0].content_snapshot).toContain("Historical assertion");
    });
    it("withdraws and reallows existing scope without deleting source content", async () => {
      const f = await fixture(); await svc.memoryInjection.update(f.allow(), owner, f.read);
      for (const [revision, state] of [[1, "quarantined"], [2, "withdrawn"], [3, "allowed"]] as const) {
        const result = await svc.memoryInjection.update({ ...f.allow(), expected_revision: revision, state }, owner, f.read);
        expect(result.injection.allowed).toBe(state === "allowed");
        expect(result.history).toHaveLength(revision + 1);
      }
      expect(await f.read()).toContain("Historical assertion");
    });
    it("rejects ordinary shared readers and users from another team even with known IDs", async () => {
      const f = await fixture(); await svc.updateAsset(f.asset.asset_id, { visibility: "team" });
      await svc.memoryInjection.update(f.allow(), owner, f.read);
      const visible = await svc.memoryInjection.get(f.input, member, f.read);
      expect(visible.injection.allowed).toBe(true); expect(visible.history).toEqual([]);
      await expect(svc.memoryInjection.update(f.allow(), member, f.read)).rejects.toMatchObject({ code: "permission_denied" });
      await expect(svc.memoryInjection.get({ ...f.input, team_id: "another-team" }, owner, f.read)).rejects.toMatchObject({ code: "asset_not_found" });
      await svc.updateAsset(f.asset.asset_id, { visibility: "private" });
      await expect(svc.memoryInjection.get(f.input, member, f.read)).rejects.toMatchObject({ code: "asset_not_found" });
    });
    it("refuses stale content, missing review references and stale revisions", async () => {
      const f = await fixture();
      await expect(svc.memoryInjection.update({ ...f.allow(), content_sha256: "0".repeat(64) }, owner, f.read)).rejects.toMatchObject({ code: "injection_conflict" });
      await expect(svc.memoryInjection.update({ ...f.allow(), evidence_refs: [] }, owner, f.read)).rejects.toMatchObject({ code: "invalid_injection_policy" });
      await svc.memoryInjection.update(f.allow(), owner, f.read);
      await expect(svc.memoryInjection.update(f.allow(), owner, f.read)).rejects.toMatchObject({ code: "injection_conflict" });
    });
    it("rejects navigation-only approval before persisting and still permits quarantine", async () => {
      const f = await fixture(); f.setContent("---\n## 🗺️ Scene Navigation (Scene Index)\nGenerated tail only");
      const before = (await svc.getAssetById(f.asset.asset_id))!.metadata_json;
      await expect(svc.memoryInjection.update(f.allow(), owner, f.read)).rejects.toMatchObject({ code: "injection_conflict" });
      expect((await svc.getAssetById(f.asset.asset_id))!.metadata_json).toBe(before);
      const result = await svc.memoryInjection.update({ ...f.allow(), state: "quarantined" }, owner, f.read);
      expect(result.injection).toMatchObject({ state: "quarantined", allowed: false, revision: 1 });
    });
    it("protects history from concurrent writers in independent service instances", async () => {
      const f = await fixture(); const second = new MetadataService(store);
      const results = await Promise.allSettled([svc, second].map(s => s.memoryInjection.update(f.allow(), owner, f.read)));
      expect(results.filter(x => x.status === "fulfilled")).toHaveLength(1);
      expect((await svc.memoryInjection.get(f.input, owner, f.read)).history).toHaveLength(1);
    });
    it("does not allow generic metadata replacement to create, erase or forge review state", async () => {
      const f = await fixture(); await svc.memoryInjection.update(f.allow(), owner, f.read);
      const changed = await svc.updateAsset(f.asset.asset_id, { metadata_json: JSON.stringify({ unrelated: "kept" }), name: "new name", visibility: "team" });
      expect(changed).toMatchObject({ name: "new name", visibility: "team" });
      const raw = JSON.parse(changed.metadata_json);
      expect(raw.unrelated).toBe("kept"); expect(raw[MEMORY_INJECTION_KEY].revision).toBe(1);
      await expect(svc.updateAsset(f.asset.asset_id, { metadata_json: JSON.stringify({ [MEMORY_INJECTION_KEY]: { state: "allowed" } }) })).rejects.toMatchObject({ code: "invalid_injection_policy" });
      await expect(svc.createAsset({ asset_id: "forged", team_id: team, owner_user_id: owner.userId!, asset_type: "chat_memory", name: "forged", source_type: "manual", metadata_json: JSON.stringify({ [MEMORY_INJECTION_KEY]: {} }) })).rejects.toMatchObject({ code: "invalid_injection_policy" });
    });
    it("fails closed on malformed audit history and refuses to overwrite it", async () => {
      const f = await fixture(); await svc.memoryInjection.update(f.allow(), owner, f.read);
      const saved = (await svc.getAssetById(f.asset.asset_id))!;
      const metadata = JSON.parse(saved.metadata_json);
      metadata[MEMORY_INJECTION_KEY].history[0].content_snapshot = "forged snapshot";
      await store.updateAsset(saved.asset_id, { metadata_json: JSON.stringify(metadata) });
      await expect(svc.memoryInjection.decideForScope(team, f.input.agent_id, await f.read())).rejects.toThrow("Invalid injection policy");
      await expect(svc.memoryInjection.update({ ...f.allow(), expected_revision: 1 }, owner, f.read)).rejects.toMatchObject({ code: "invalid_injection_policy" });
      expect((await svc.getAssetById(saved.asset_id))!.metadata_json).toBe(JSON.stringify(metadata));
    });
    it("rejects a stale combined asset patch without applying any field", async () => {
      const f = await fixture(); const old = (await svc.getAssetById(f.asset.asset_id))!;
      await svc.memoryInjection.update(f.allow(), owner, f.read);
      expect(await store.compareAndSwapAssetMetadata(old, "{}", { name: "stale", visibility: "team" })).toBeNull();
      const saved = (await svc.getAssetById(old.asset_id))!;
      expect(saved.name).toBe(old.name); expect(saved.visibility).toBe(old.visibility);
      expect(JSON.parse(saved.metadata_json)[MEMORY_INJECTION_KEY].revision).toBe(1);
    });
    it("immediately stops archived assets and inactive agents", async () => {
      const f = await fixture(); await svc.memoryInjection.update(f.allow(), owner, f.read);
      await svc.updateAsset(f.asset.asset_id, { status: "archived" });
      expect((await svc.memoryInjection.decideForScope(team, f.input.agent_id, await f.read())).allowed).toBe(false);
      expect((await svc.memoryInjection.get(f.input, owner, f.read)).injection.allowed).toBe(false);
      await svc.updateAsset(f.asset.asset_id, { status: "approved" });
      expect((await svc.memoryInjection.get(f.input, owner, f.read)).injection.allowed).toBe(true);
      await store.updateAgent(f.input.agent_id, { status: "inactive" });
      expect((await svc.memoryInjection.decideForScope(team, f.input.agent_id, await f.read())).allowed).toBe(false);
      expect((await svc.memoryInjection.get(f.input, owner, f.read)).injection.allowed).toBe(false);
      expect(buildChatMemoryAssetId(team, f.input.agent_id)).toBe(f.asset.asset_id);
    });
  });
}
