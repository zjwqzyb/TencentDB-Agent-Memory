import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { buildL0Provenance, deriveProvenance, legacyProvenance, contentHash } from "../provenance/contract.js";
import { VectorStore } from "../store/sqlite/memory-store.js";
import type { IMemoryStore } from "../store/types.js";
import { formatSceneBlock } from "../scene/scene-format.js";
import { buildPublicationScope, createPublicationRepository, type PublicationRepository,
  type PublicationSource, type PublicationDocuments, type TransitionPublicationInput } from "./publication.js";

const isolation = { teamId: "team", agentId: "agent" };
const directories: string[] = []; const stores: VectorStore[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const store of stores.splice(0)) store.close(); for (const dir of directories.splice(0)) await fs.rm(dir, { recursive: true, force: true }); });
async function fixture(database = false) {
  const dataDir = await fs.mkdtemp(path.join(tmpdir(), "publication-")); directories.push(dataDir);
  const store = database ? new VectorStore(path.join(dataDir, "memory.db"), 0) : undefined;
  if (store) { stores.push(store); store.init(); expect(store.isDegraded()).toBe(false); }
  return { dataDir, store, repo: createPublicationRepository({ dataDir, store, isolation }) };
}
function source(content = "项目甲的负责人是李明。", team = "team", role = "user"): PublicationSource {
  return { id: "fact", content, provenance: buildL0Provenance({ content, sourceIds: ["message"],
    messages: [{ id: "message", role, content, teamId: team, agentId: "agent" }],
    context: { team_id: team, agent_id: "agent" }, proposal: { claim_type: "observed_fact" } }) };
}
function patch(input = source(), content = input.content, key = "persona.md"): PublicationDocuments {
  return { [key]: { content, provenance: deriveProvenance({ content, inputs: [input.provenance] }) } };
}
async function stage(repo: PublicationRepository, id = "stage", input = source(), documents = patch(input)) {
  return repo.stage({ request_id: id, base_release_id: (await repo.readSnapshot())?.release_id ?? null, documents, sources: [input] });
}
async function action(repo: PublicationRepository, candidate_id: string, command: TransitionPublicationInput["action"], request_id: string = command,
  overrides: Partial<TransitionPublicationInput> = {}) {
  return repo.transition({ request_id, candidate_id, action: command, expected_revision: (await repo.read())!.revision,
    actor_user_id: "owner", reason: "reviewed evidence", ...overrides });
}
async function publish(repo: PublicationRepository, id = "first", input = source(), documents = patch(input)) {
  const candidate = await stage(repo, `stage-${id}`, input, documents);
  await action(repo, candidate.id, "validate", `validate-${id}`);
  return action(repo, candidate.id, "publish", `publish-${id}`);
}

describe.each([false, true])("profile publication lifecycle (SQLite=%s)", database => {
  it("stages without changing published/legacy files and publishes the entire snapshot atomically", async () => {
    const { repo, dataDir } = await fixture(database);
    await fs.writeFile(path.join(dataDir, "persona.md"), "old reviewed legacy");
    await fs.mkdir(path.join(dataDir, "scene_blocks")); await fs.writeFile(path.join(dataDir, "scene_blocks", "legacy.md"), "unreviewed legacy");
    expect(await repo.read()).toBeNull(); expect(await repo.readSnapshot()).toBeUndefined();
    const input = source(); const scene = formatSceneBlock({ created: "", updated: "", heat: 1, summary: input.content }, input.content);
    const documents = { ...patch(input), "scene_blocks/a.md": { content: scene, provenance: input.provenance } };
    const candidate = await stage(repo, "stage", input, documents);
    expect(candidate.state).toBe("candidate"); expect(await repo.readSnapshot()).toBeUndefined();
    await expect(action(repo, candidate.id, "publish")).rejects.toMatchObject({ code: "PUBLICATION_INVALID_TRANSITION" });
    await action(repo, candidate.id, "validate");
    const published = await action(repo, candidate.id, "publish");
    expect(published.active_release_id).toBeTruthy();
    const snapshot = (await repo.readSnapshot())!;
    expect(Object.keys(snapshot.documents)).toEqual(["persona.md", "scene_blocks/a.md"]);
    expect(snapshot.index).toMatchObject([{ filename: "a.md", summary: input.content, heat: 1 }]);
    expect(await fs.readFile(path.join(dataDir, "persona.md"), "utf8")).toBe("old reviewed legacy");
    expect(snapshot.documents["persona.md"].provenance.confirmation_status).toBe("unconfirmed");
  });

  it("retains published documents across patches and removes documents and their index in the same CAS", async () => {
    const { repo } = await fixture(database); const input = source();
    await publish(repo, "scene", input, patch(input, input.content, "scene_blocks/a.md"));
    await publish(repo, "persona");
    expect(Object.keys((await repo.readSnapshot())!.documents)).toHaveLength(2);
    const candidate = await stage(repo, "delete", input, { "scene_blocks/a.md": null });
    await action(repo, candidate.id, "validate", "validate-delete", { evidence_refs: ["message"], confirm_high_risk: true });
    await action(repo, candidate.id, "publish", "publish-delete");
    expect((await repo.readSnapshot())!.index).toEqual([]);
    expect(Object.keys((await repo.readSnapshot())!.documents)).toEqual(["persona.md"]);
  });

  it("accepts explicit empty output and unknown evidence as pending, requiring manual review", async () => {
    const { repo } = await fixture(database);
    const candidate = await stage(repo, "no-memory", source(), {});
    expect(candidate.validation.automatic).toBe(false); expect(await repo.readSnapshot()).toBeUndefined();
    await expect(action(repo, candidate.id, "validate")).rejects.toMatchObject({ code: "PUBLICATION_MANUAL_CONFIRMATION_REQUIRED" });
    await action(repo, candidate.id, "reject");
    expect((await repo.read())!.candidates[candidate.id].state).toBe("rejected");
    const unknown = { id: "unknown", content: "待核验事实", provenance: legacyProvenance() };
    const next = await stage(repo, "unknown", unknown);
    await action(repo, next.id, "validate", "manual", { evidence_refs: ["unknown"], confirm_high_risk: true });
    expect((await repo.read())!.candidates[next.id].state).toBe("validated");
  });

  it("requires refs and explicit confirmation for high risk and never releases hard failures", async () => {
    const { repo } = await fixture(database);
    const high = await stage(repo, "high", source("团队必须审批后才执行命令。", "team", "assistant"));
    await expect(action(repo, high.id, "validate", "no-refs", { confirm_high_risk: true })).rejects.toMatchObject({ code: "PUBLICATION_MANUAL_CONFIRMATION_REQUIRED" });
    await expect(action(repo, high.id, "validate", "no-confirm", { evidence_refs: ["message"] })).rejects.toMatchObject({ code: "PUBLICATION_MANUAL_CONFIRMATION_REQUIRED" });
    await action(repo, high.id, "validate", "confirmed", { evidence_refs: ["message"], confirm_high_risk: true });
    const foreign = await stage(repo, "foreign", source("另一个团队的事实", "other"));
    await expect(action(repo, foreign.id, "validate", "foreign-validate", { evidence_refs: ["message"], confirm_high_risk: true })).rejects.toMatchObject({ code: "PUBLICATION_HARD_VALIDATION_FAILURE" });
    const input = source("超时为 300ms。"); const fabricated = await stage(repo, "literal", input, patch(input, "超时为 999ms。"));
    await expect(action(repo, fabricated.id, "validate", "literal-validate", { evidence_refs: ["message"], confirm_high_risk: true })).rejects.toMatchObject({ code: "PUBLICATION_HARD_VALIDATION_FAILURE" });
    expect(await repo.readSnapshot()).toBeUndefined();
  });

  it("uses CAS for manual revisions and base release identity for stale candidates", async () => {
    const { repo } = await fixture(database);
    const stale = await stage(repo, "stale");
    const revision = (await repo.read())!.revision;
    await stage(repo, "newer");
    await expect(repo.stage({ request_id: "revise", expected_revision: revision, base_release_id: null, sources: [source()], documents: patch() }))
      .rejects.toMatchObject({ code: "PUBLICATION_REVISION_CONFLICT" });
    const first = await publish(repo); await action(repo, stale.id, "validate", "validate-stale");
    await expect(action(repo, stale.id, "publish", "publish-stale")).rejects.toMatchObject({ code: "PUBLICATION_BASE_RELEASE_CONFLICT" });
    await expect(repo.stage({ request_id: "stale-base", base_release_id: null, sources: [source()], documents: patch() }))
      .rejects.toMatchObject({ code: "PUBLICATION_BASE_RELEASE_CONFLICT" });
    await action(repo, first.releases[first.active_release_id!].candidate_id, "withdraw");
    await expect(action(repo, stale.id, "publish", "publish-after-withdraw")).rejects.toMatchObject({ code: "PUBLICATION_BASE_RELEASE_CONFLICT" });
  });

  it("withdrawal never falls back; rollback is a new audited release with explicit confirmation", async () => {
    const { repo } = await fixture(database); const first = await publish(repo); const firstId = first.active_release_id!;
    const oldCandidate = first.releases[firstId].candidate_id;
    const second = await publish(repo, "second", source("项目乙的负责人是王华。"));
    await expect(action(repo, oldCandidate, "rollback")).rejects.toMatchObject({ code: "PUBLICATION_MANUAL_CONFIRMATION_REQUIRED" });
    await action(repo, second.releases[second.active_release_id!].candidate_id, "withdraw");
    expect(await repo.readSnapshot()).toEqual({ release_id: null, documents: {}, index: [] });
    await stage(repo, "pending-after-withdraw");
    expect(await repo.readSnapshot()).toEqual({ release_id: null, documents: {}, index: [] });
    const rolled = await action(repo, oldCandidate, "rollback", "confirmed-rollback", { evidence_refs: ["message"], confirm_high_risk: true });
    expect(rolled.active_release_id).not.toBe(firstId); expect(rolled.active_release_id).not.toBe(second.active_release_id);
    expect(rolled.releases[rolled.active_release_id!].rollback_of).toBe(firstId);
    expect((await repo.readSnapshot())!.documents["persona.md"].content).toBe(source().content);
    expect(Object.keys(rolled.releases)).toHaveLength(3);
  });

  it("binds request ids to content, action and actor; exact retries preserve the current head", async () => {
    const { repo } = await fixture(database);
    const input = { request_id: "stage", base_release_id: null, sources: [source()], documents: patch() };
    const candidate = await repo.stage(input); expect(await repo.stage(input)).toEqual(candidate);
    await expect(repo.stage({ ...input, documents: {} })).rejects.toMatchObject({ code: "PUBLICATION_REQUEST_CONTENT_MISMATCH" });
    await action(repo, candidate.id, "validate");
    const request: TransitionPublicationInput = { request_id: "publish", expected_revision: (await repo.read())!.revision,
      candidate_id: candidate.id, action: "publish", actor_user_id: "owner", reason: "evidence" };
    await repo.transition(request);
    await publish(repo, "next"); const current = await repo.read();
    expect(await repo.transition(request)).toEqual(current);
    await expect(repo.transition({ ...request, actor_user_id: "other" })).rejects.toMatchObject({ code: "PUBLICATION_REQUEST_CONTENT_MISMATCH" });
    await expect(repo.stage({ ...input, request_id: "publish" })).rejects.toMatchObject({ code: "PUBLICATION_REQUEST_CONTENT_MISMATCH" });
  });

  it("isolates profile scopes while preserving team-agent aggregation", async () => {
    const { repo, store, dataDir } = await fixture(database); await publish(repo);
    expect(await createPublicationRepository({ dataDir, store, isolation: { ...isolation, userId: "other", sessionId: "another" } }).readSnapshot()).toBeDefined();
    for (const other of [{ teamId: "other", agentId: "agent" }, { teamId: "team", agentId: "other" }, { userId: "team", agentId: "agent" }]) {
      expect(await createPublicationRepository({ dataDir, store, isolation: other }).readSnapshot()).toBeUndefined();
    }
    expect(buildPublicationScope({ teamId: "a|agent:b", agentId: "c" })).not.toBe(buildPublicationScope({ teamId: "a", agentId: "b|agent:c" }));
  });
});

describe("publication failure boundaries", () => {
  it("binds generation to the original head even if publish and withdraw restore a null release", async () => {
    const { repo } = await fixture(true);
    const baseline = await repo.readBase!();
    const state = await publish(repo);
    await action(repo, state.releases[state.active_release_id!].candidate_id, "withdraw");
    await expect(repo.stage({ request_id: "generation-before-head-change", base_release_id: null,
      base_head_revision: baseline.head_revision, sources: [source()], documents: patch() }))
      .rejects.toMatchObject({ code: "PUBLICATION_BASE_RELEASE_CONFLICT" });
    expect((await repo.readBase!()).head_revision).toBeGreaterThan(baseline.head_revision);
  });
  it("records revisions as new candidates, binding parent, actor, expected revision and unchanged sources", async () => {
    const { repo } = await fixture(true); const parent = await stage(repo);
    const input = { request_id: "revise", parent_candidate_id: parent.id, actor_user_id: "owner", reason: "remove unsupported inference",
      expected_revision: 1, base_release_id: null, documents: {}, sources: parent.sources };
    const revised = await repo.stage(input);
    expect(revised).toMatchObject({ parent_candidate_id: parent.id, actor_user_id: "owner", state: "candidate", documents: {} });
    expect(revised.history[0].actor_user_id).toBe("owner"); expect(await repo.stage(input)).toEqual(revised);
    expect((await repo.read())!.candidates[parent.id]).toEqual(parent);
    await expect(repo.stage({ ...input, actor_user_id: "someone-else" })).rejects.toMatchObject({ code: "PUBLICATION_REQUEST_CONTENT_MISMATCH" });
    await expect(repo.stage({ ...input, request_id: "stale-revise" })).rejects.toMatchObject({ code: "PUBLICATION_REVISION_CONFLICT" });
    await expect(repo.stage({ ...input, request_id: "missing-revision", expected_revision: undefined })).rejects.toMatchObject({ code: "PUBLICATION_REVISION_AUDIT_REQUIRED" });
    await expect(repo.stage({ ...input, request_id: "changed-source", expected_revision: 2, sources: [source("other source")] })).rejects.toMatchObject({ code: "PUBLICATION_REVISION_SOURCES_CHANGED" });
  });

  it("rejects fabricated review refs but accepts source snapshot ids with unknown lineage", async () => {
    const { repo } = await fixture(true); const candidate = await stage(repo, "source-ref", source("团队必须获得确认。"));
    await expect(action(repo, candidate.id, "validate", "fake", { evidence_refs: ["invented"], confirm_high_risk: true }))
      .rejects.toMatchObject({ code: "PUBLICATION_EVIDENCE_REF_OUTSIDE_SOURCE" });
    await action(repo, candidate.id, "validate", "real", { evidence_refs: ["fact"], confirm_high_risk: true });
    const unknown = { id: "unknown", content: "待核验事实", provenance: legacyProvenance() };
    const pending = await stage(repo, "unknown", unknown);
    await action(repo, pending.id, "validate", "unknown-review", { evidence_refs: ["unknown"], confirm_high_risk: true });
    expect((await repo.read())!.candidates[pending.id].sources[0].provenance.status).toBe("legacy_unknown");
  });

  it("retries an unknown successful commit without duplication or overriding newer state", async () => {
    const { repo, store } = await fixture(true); const input = { request_id: "stage", base_release_id: null, documents: patch(), sources: [source()] };
    const original = store!.compareAndSwapProfilePublication.bind(store);
    const failure = vi.spyOn(store!, "compareAndSwapProfilePublication").mockImplementationOnce(async (...args) => {
      await original(...args); throw new Error("lost durable acknowledgement");
    });
    await expect(repo.stage(input)).rejects.toMatchObject({ code: "PUBLICATION_STORAGE_UNAVAILABLE" }); failure.mockRestore();
    const candidate = await repo.stage(input);
    expect((await repo.read())!.revision).toBe(1); expect(candidate.request_id).toBe("stage");
    await action(repo, candidate.id, "validate");
    const request: TransitionPublicationInput = { request_id: "publish", expected_revision: 2, candidate_id: candidate.id,
      action: "publish", actor_user_id: "owner", reason: "review" };
    vi.spyOn(store!, "compareAndSwapProfilePublication").mockImplementationOnce(async (...args) => { await original(...args); throw new Error("lost receipt"); });
    await expect(repo.transition(request)).rejects.toMatchObject({ code: "PUBLICATION_STORAGE_UNAVAILABLE" });
    expect((await repo.transition(request)).revision).toBe(3); expect(Object.keys((await repo.read())!.releases)).toHaveLength(1);
  });

  it("storage rejection preserves the previous documents, provenance, index and audit", async () => {
    const { repo, store } = await fixture(true); await publish(repo); const old = await repo.readSnapshot();
    const candidate = await stage(repo, "second", source("项目乙的负责人是王华。")); await action(repo, candidate.id, "validate", "validate-second");
    const previous = await repo.read();
    const failure = vi.spyOn(store!, "compareAndSwapProfilePublication").mockRejectedValueOnce(new Error("disk error"));
    await expect(action(repo, candidate.id, "publish", "publish-second")).rejects.toMatchObject({ code: "PUBLICATION_STORAGE_UNAVAILABLE" }); failure.mockRestore();
    expect(await repo.read()).toEqual(previous); expect(await repo.readSnapshot()).toEqual(old);
    vi.spyOn(store!, "readProfilePublication").mockRejectedValueOnce(new Error("read error"));
    await expect(repo.readSnapshot()).rejects.toMatchObject({ code: "PUBLICATION_STORAGE_UNAVAILABLE" });
  });

  it.each(["state", "validation", "history", "review", "active", "release"])("rejects tampering with %s", async field => {
    const { repo, store } = await fixture(true); await publish(repo); const state = (await repo.read())!;
    const candidate = Object.values(state.candidates)[0];
    if (field === "state") candidate.state = "candidate";
    if (field === "validation") candidate.validation.automatic = false;
    if (field === "history") state.history.splice(1, 1);
    if (field === "review") { state.history[1].actor_user_id = null; candidate.history[1].actor_user_id = null; }
    if (field === "active") state.active_release_id = null;
    if (field === "release") state.releases[state.active_release_id!].documents["persona.md"].content = "forged";
    // An unkeyed checksum alone cannot establish review authority. Even after
    // the envelope checksum is rebuilt, semantic/audit inconsistencies reject.
    const sort = (value: unknown): unknown => Array.isArray(value) ? value.map(sort) : value && typeof value === "object"
      ? Object.fromEntries(Object.entries(value).filter(([key]) => key !== "audit_sha256").sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, item]) => [key, sort(item)])) : value;
    state.audit_sha256 = contentHash(JSON.stringify(sort(state)));
    store!.getRawDb().prepare("UPDATE profile_publications SET state_json=? WHERE scope=?").run(JSON.stringify(state), state.scope);
    await expect(repo.readSnapshot()).rejects.toThrow(/PUBLICATION_/);
  });

  it("rejects candidate promotion without validation proof", async () => {
    const { repo, store } = await fixture(true); const candidate = await stage(repo); const state = (await repo.read())!;
    state.candidates[candidate.id].state = "validated";
    store!.getRawDb().prepare("UPDATE profile_publications SET state_json=? WHERE scope=?").run(JSON.stringify(state), state.scope);
    await expect(repo.read()).rejects.toMatchObject({ code: "PUBLICATION_STATE_CORRUPT" });
  });

  it.each(["../persona.md", "scene_blocks/../outside.md", "scene_blocks/a/b.md", "scene_blocks/.hidden.md", "scene_blocks/a%2fb.md", "records/a.md"])("rejects disallowed path %s", async key => {
    const { repo } = await fixture(); await expect(stage(repo, "bad", source(), patch(source(), source().content, key))).rejects.toMatchObject({ code: "PUBLICATION_PATH_NOT_ALLOWED" });
  });

  it("unsupported storage never silently stores or reads another authority", async () => {
    const { dataDir } = await fixture();
    const repo = createPublicationRepository({ dataDir, store: {} as IMemoryStore, isolation });
    await expect(repo.read()).rejects.toMatchObject({ code: "PROFILE_PUBLICATION_CAS_UNSUPPORTED" });
    await expect(stage(repo)).rejects.toMatchObject({ code: "PROFILE_PUBLICATION_CAS_UNSUPPORTED" });
  });
});
