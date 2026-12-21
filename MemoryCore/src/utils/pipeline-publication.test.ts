import fs from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseConfig } from "../config.js";
import { buildProfileL2Key, createL2Runner, createL3Runner, isL1SliceCommitted } from "./pipeline-factory.js";
import { CheckpointManager } from "./checkpoint.js";
import { VectorStore } from "../core/store/sqlite/memory-store.js";
import type { MemoryRecord, ProfileSyncRecord } from "../core/store/types.js";
import type { LLMRunParams, LLMRunner } from "../core/types.js";
import { buildProfileIsolationScope } from "../core/profile/profile-scope.js";
import { createPublicationRepository, type PublicationCandidate, type PublicationDocuments,
  type PublicationRepository } from "../core/profile/publication.js";
import { buildL0Provenance, contentHash } from "../core/provenance/contract.js";
import { formatSceneBlock, parseSceneBlock } from "../core/scene/scene-format.js";
import { formatPersonaDocument } from "../core/persona/persona-format.js";
import { syncSceneIndex } from "../core/scene/scene-index.js";
import { writeProfileProvenance } from "../core/scene/provenance-storage.js";
import { MemoryGenerationLogStore } from "../core/memory-generation-log/store.js";
import { StorageAdapter } from "../core/storage/adapter.js";
import { LocalStorageBackend } from "../core/storage/local-backend.js";

// The runner is fake; the factories, generation tools, publication CAS, SQLite,
// checkpoints and generation-log storage are real throughout these tests.
const owner = { teamId: "publication-team", userId: "publication-user", agentId: "publication-agent",
  sessionId: "publication-session", sessionKey: "publication-channel", taskId: "publication-task" };
const body = "仅项目甲采用此流程；紧急修复除外，尚未确认是否长期适用。";
const time = "2026-11-01T00:00:00.000Z";
const instanceId = "pipeline-publication-fixture";
const config = parseConfig({ persona: { promptMode: "code", triggerMode: "current", triggerEveryN: 50,
  model: "fake-publication-model" } });
const sceneMeta = { created: time, updated: time, summary: "", heat: 1 };
const directories: string[] = [];
const stores: VectorStore[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0)) await fs.rm(directory, { recursive: true, force: true });
});

function evidence(content = body, id = "message-input") {
  return buildL0Provenance({ content, sourceIds: [id], messages: [{ ...owner, id, role: "user", content,
    event_time: time, recorded_at: time }], context: { team_id: owner.teamId, user_id: owner.userId,
    agent_id: owner.agentId, session_id: owner.sessionId, task_id: owner.taskId },
  proposal: { claim_type: "observed_fact" } });
}

async function writeOutput(params: LLMRunParams, filename: string, content: string): Promise<void> {
  const write = params.tools?.write as { execute(input: { path: string; content: string }, context: unknown): Promise<string> };
  expect(JSON.parse(await write.execute({ path: filename, content }, { toolCallId: "fixture", messages: [] })))
    .toEqual({ success: true });
}

function model(filename: string, content: string, mode: "success" | "throw" | "missing" = "success") {
  return { supportsToolOverrides: true, run: vi.fn(async (params: LLMRunParams) => {
    expect(params.enableTools).toBe(true);
    expect(params.storage).toBeUndefined();
    expect(params.workspaceDir).toBeUndefined();
    if (mode !== "missing") await writeOutput(params, filename, content);
    if (mode === "throw") throw new Error("MODEL_FAILED_AFTER_IN_MEMORY_WRITE");
    return "";
  }) } satisfies LLMRunner;
}

async function fixture() {
  const dataDir = await fs.mkdtemp(path.join(tmpdir(), "pipeline-publication-"));
  directories.push(dataDir);
  const sqlite = new VectorStore(path.join(dataDir, "memory.db"), 0);
  stores.push(sqlite); sqlite.init();
  expect(sqlite.isDegraded()).toBe(false);
  // SQLite has no legacy profile-row writer. Add only the optional write hooks
  // to detect accidental sync-back; its publication CAS remains the real DB API.
  const store = Object.assign(sqlite, {
    syncProfiles: vi.fn(async (_rows: ProfileSyncRecord[]) => { throw new Error("UNEXPECTED_FORMAL_PROFILE_SYNC"); }),
    deleteProfiles: vi.fn(async (_ids: string[]) => { throw new Error("UNEXPECTED_FORMAL_PROFILE_DELETE"); }),
  });
  const scopedDir = path.join(dataDir, "profiles", encodeURIComponent(buildProfileIsolationScope(owner)));
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const repo = createPublicationRepository({ dataDir: scopedDir, store, isolation: owner });
  const checkpoint = new CheckpointManager(scopedDir, logger);
  const logs = new MemoryGenerationLogStore(new StorageAdapter(new LocalStorageBackend(dataDir)), instanceId);
  const options = { pluginDataDir: dataDir, cfg: config, openclawConfig: undefined, vectorStore: store, logger, instanceId };
  return { dataDir, scopedDir, store, repo, checkpoint, logs,
    runL2: (runner: LLMRunner) => createL2Runner({ ...options, llmRunner: runner })(buildProfileL2Key(owner)),
    // No execution context: this must discover database-only scopes itself.
    runL3: (runner?: LLMRunner) => createL3Runner({ ...options, llmRunner: runner })(),
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

function seedL1(f: Fixture, content = body) {
  const record: MemoryRecord = { ...owner, id: "l1-input", content, type: "work_fact", priority: 50,
    scene_name: "publication", source_message_ids: ["message-input"],
    metadata: { provenance: evidence(content) } as MemoryRecord["metadata"],
    timestamps: [time], createdAt: time, updatedAt: time, version: 1 };
  expect(f.store.upsertL1(record, undefined)).toBe(true);
}

async function reviewAndPublish(repo: PublicationRepository, candidate: PublicationCandidate) {
  expect(candidate.validation.hard_failures).toEqual([]);
  for (const action of ["validate", "publish"] as const) {
    await repo.transition({ request_id: `${candidate.id}:${action}`, candidate_id: candidate.id, action,
      expected_revision: (await repo.read())!.revision, actor_user_id: "fixture-reviewer",
      reason: "Fixture explicitly reviews the supplied evidence", evidence_refs: candidate.sources.map(source => source.id),
      confirm_high_risk: true });
  }
}

async function publishScene(f: Fixture, filename = "published.md", content = body) {
  const provenance = evidence(content, `message-${filename}`);
  const documents: PublicationDocuments = { [`scene_blocks/${filename}`]: {
    content: formatSceneBlock({ ...sceneMeta, summary: content }, content), provenance } };
  const candidate = await f.repo.stage({ request_id: `seed-${filename}`,
    base_release_id: (await f.repo.readSnapshot())?.release_id ?? null, documents,
    sources: [{ id: `l1:${filename}`, content, provenance }] });
  await reviewAndPublish(f.repo, candidate);
  return candidate;
}

async function seedLegacyProjection(f: Fixture) {
  const content = "历史场景保留原文。";
  await fs.mkdir(path.join(f.scopedDir, "scene_blocks"), { recursive: true });
  await fs.writeFile(path.join(f.scopedDir, "scene_blocks/legacy.md"), formatSceneBlock({ ...sceneMeta, summary: content }, content));
  await fs.writeFile(path.join(f.scopedDir, "persona.md"), formatPersonaDocument(content, {}));
  await writeProfileProvenance(f.scopedDir, undefined, "l2", "legacy.md", evidence(content), owner);
  await writeProfileProvenance(f.scopedDir, undefined, "l3", "persona.md", evidence(content), owner);
  await syncSceneIndex(f.scopedDir);
}

async function files(directory: string, prefix = ""): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  let entries;
  try { entries = await fs.readdir(directory, { withFileTypes: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return result; throw error; }
  for (const entry of entries) {
    const key = prefix + entry.name;
    if (entry.isDirectory()) Object.assign(result, await files(path.join(directory, entry.name), `${key}/`));
    else result[key] = await fs.readFile(path.join(directory, entry.name), "utf8");
  }
  return result;
}

async function formalFiles(f: Fixture) {
  const result = await files(f.scopedDir);
  delete result[".metadata/recall_checkpoint.json"];
  return result;
}

async function layerCandidates(f: Fixture, layer: "l2" | "l3") {
  return Object.values((await f.repo.read())?.candidates ?? {})
    .filter(candidate => candidate.generation.memory_prompt_id === `builtin:${layer}`);
}

async function expectCandidateLog(f: Fixture, candidate: PublicationCandidate, layer: "l2" | "l3", runner: ReturnType<typeof model>) {
  expect(candidate.generation.generation_log_key).toBeTruthy();
  const log = await f.logs.getByKey(candidate.generation.generation_log_key!);
  expect(log).toMatchObject({ generation_id: candidate.generation.generation_id,
    log_id: candidate.generation.generation_log_id, layer, status: "succeeded", instance_id: instanceId,
    output_refs: [{ layer, record_id: candidate.id }],
    prompt: { prompt_sha256: contentHash(runner.run.mock.calls[0][0].systemPrompt!) } });
  expect(log!.input_refs.map(ref => ref.record_id)).toEqual(candidate.sources.map(source => source.id));
}

async function prepare(layer: "l2" | "l3") {
  const f = await fixture();
  if (layer === "l2") { seedL1(f); await seedLegacyProjection(f); }
  else {
    await publishScene(f);
    await expect(fs.stat(path.join(f.dataDir, "profiles"))).rejects.toMatchObject({ code: "ENOENT" });
  }
  return f;
}

describe.each(["l2", "l3"] as const)("%s pipeline candidate integration with real SQLite", (layer) => {
  const filename = layer === "l2" ? "candidate.md" : "persona.md";
  const run = (f: Fixture, runner: LLMRunner) => layer === "l2" ? f.runL2(runner) : f.runL3(runner);

  it.each([body, "[NO_MEMORY]"])("durably stages %s and logs candidate output without publishing", async (output) => {
    const f = await prepare(layer);
    const beforeSnapshot = await f.repo.readSnapshot();
    const beforeFiles = await formalFiles(f);
    const beforeRows = f.store.queryL1Records({ strict: true });
    const beforeCheckpoint = await f.checkpoint.read();
    const runner = model(filename, output);
    const result = await run(f, runner);
    expect(runner.run).toHaveBeenCalledTimes(1);
    const candidates = await layerCandidates(f, layer);
    expect(candidates).toHaveLength(1);
    const candidate = candidates[0];
    expect(candidate.state).toBe("candidate");
    expect(candidate.base_release_id).toBe(beforeSnapshot?.release_id ?? null);
    if (output === "[NO_MEMORY]") expect(candidate.documents).toEqual({});
    else expect(candidate.documents[layer === "l2" ? "scene_blocks/candidate.md" : "persona.md"]!.content).toContain(body);
    expect(candidate.sources.find(source => source.id === (layer === "l2" ? "l1:l1-input" : "l2:published.md")))
      .toMatchObject({ content: body, provenance: { content_sha256: contentHash(body) } });
    await expectCandidateLog(f, candidate, layer, runner);
    expect(await f.repo.readSnapshot()).toEqual(beforeSnapshot);
    expect(await formalFiles(f)).toEqual(beforeFiles);
    expect(f.store.queryL1Records({ strict: true })).toEqual(beforeRows);
    expect(f.store.syncProfiles).not.toHaveBeenCalled();
    expect(f.store.deleteProfiles).not.toHaveBeenCalled();
    const afterCheckpoint = await f.checkpoint.read();
    if (layer === "l2") {
      expect(result).toMatchObject({ latestCursor: time });
      expect(afterCheckpoint.scenes_processed).toBe(beforeCheckpoint.scenes_processed + 1);
      expect(afterCheckpoint.memories_since_last_persona).toBe(beforeCheckpoint.memories_since_last_persona + 1);
    } else {
      expect(afterCheckpoint.last_persona_time).not.toBe("");
      expect(afterCheckpoint.memories_since_last_persona).toBe(0);
    }
  });

  it.each(["throw", "missing", "persist"] as const)("does not advance checkpoints or publish after %s failure", async (failure) => {
    const f = await prepare(layer);
    const beforeState = await f.repo.read();
    const beforeSnapshot = await f.repo.readSnapshot();
    const beforeFiles = await files(f.scopedDir);
    const beforeCheckpoint = await f.checkpoint.read();
    const beforeRows = f.store.queryL1Records({ strict: true });
    const runner = model(filename, body, failure === "persist" ? "success" : failure);
    if (failure === "persist") vi.spyOn(f.store, "compareAndSwapProfilePublication")
      .mockRejectedValueOnce(new Error("CANDIDATE_SQLITE_WRITE_FAILED"));
    await expect(run(f, runner)).rejects.toThrow();
    expect(runner.run).toHaveBeenCalledTimes(1);
    expect(await layerCandidates(f, layer)).toEqual([]);
    expect(await f.repo.read()).toEqual(beforeState);
    expect(await f.repo.readSnapshot()).toEqual(beforeSnapshot);
    expect(await f.checkpoint.read()).toEqual(beforeCheckpoint);
    expect(await files(f.scopedDir)).toEqual(beforeFiles);
    expect(f.store.queryL1Records({ strict: true })).toEqual(beforeRows);
    expect(f.store.syncProfiles).not.toHaveBeenCalled();
    expect(f.store.deleteProfiles).not.toHaveBeenCalled();
    expect(await files(path.join(f.dataDir, "instances"))).toEqual({});
  });
});

describe("L1 checkpoint commit fence", () => {
  it("keeps the checkpoint for a failed or partially written slice", () => {
    expect(isL1SliceCommitted({ success: false })).toBe(false);
    expect(isL1SliceCommitted({ success: true, writeFailures: [{ recordId: "r1", code: "WRITE_TIMEOUT" }] })).toBe(false);
  });

  it("allows a successful empty extraction to advance the checkpoint", () => {
    expect(isL1SliceCommitted({ success: true, writeFailures: [] })).toBe(true);
    expect(isL1SliceCommitted({ success: true })).toBe(true);
  });
});

describe("L3 published evidence scheduling", () => {
  it("regenerates after publication changes only a source_ref id while keeping the scene body unchanged", async () => {
    const f = await prepare("l3");
    const runner = model("persona.md", body);
    await f.runL3(runner);
    const first = (await layerCandidates(f, "l3"))[0];
    await reviewAndPublish(f.repo, first);
    const original = (await f.repo.readSnapshot())!;
    const originalScene = original.documents["scene_blocks/published.md"];
    const provenance = structuredClone(originalScene.provenance);
    const originalId = provenance.source_refs[0].id;
    provenance.source_refs[0].id = `${originalId}-relinked`;
    // Keep every evidence field except the physical source identity unchanged.
    expect(provenance).toEqual({ ...originalScene.provenance,
      source_refs: [{ ...originalScene.provenance.source_refs[0], id: `${originalId}-relinked` },
        ...originalScene.provenance.source_refs.slice(1)] });
    const relink = await f.repo.stage({ request_id: "relink-published-scene", base_release_id: original.release_id,
      documents: { "scene_blocks/published.md": { ...originalScene, provenance } },
      sources: [{ id: "l1:published.md", content: body, provenance }] });
    await reviewAndPublish(f.repo, relink);
    const published = (await f.repo.readSnapshot())!;
    expect(published.documents["scene_blocks/published.md"].content).toBe(originalScene.content);
    expect(published.documents["scene_blocks/published.md"].provenance.content_sha256)
      .toBe(originalScene.provenance.content_sha256);
    expect(published.documents["persona.md"]).toEqual(original.documents["persona.md"]);
    const beforeCheckpoint = await f.checkpoint.read();
    expect(beforeCheckpoint.request_persona_update).toBe(false);
    expect(beforeCheckpoint.memories_since_last_persona).toBe(0);

    await f.runL3(runner);
    expect(runner.run).toHaveBeenCalledTimes(2);
    const candidates = await layerCandidates(f, "l3");
    expect(candidates).toHaveLength(2);
    const next = candidates.find(candidate => candidate.id !== first.id)!;
    expect(next.base_release_id).toBe(published.release_id);
    expect(next.sources.find(source => source.id === "l2:published.md"))
      .toMatchObject({ content: body, provenance: { source_refs: [{ id: `${originalId}-relinked` }] } });
    expect(await f.repo.readSnapshot()).toEqual(published);
    expect(await formalFiles(f)).toEqual({});
    expect(f.store.syncProfiles).not.toHaveBeenCalled();
    expect(f.store.deleteProfiles).not.toHaveBeenCalled();
  });

  it("preserves a same-reason request and seven new memories arriving during generation for the next execution", async () => {
    const f = await prepare("l3");
    const reason = "same explicit update reason";
    await f.checkpoint.incrementMemoriesSincePersona(3);
    await f.checkpoint.setPersonaUpdateRequest(reason);
    const initial = await f.checkpoint.read();
    const published = await f.repo.readSnapshot();
    const runner = model("persona.md", body);
    const generate = runner.run.getMockImplementation()!;
    runner.run.mockImplementationOnce(async (params) => {
      // Exercise the real read/modify/write API while the first model run is
      // active. Equal request text must not make this newer request disappear.
      await f.checkpoint.setPersonaUpdateRequest(reason);
      await f.checkpoint.incrementMemoriesSincePersona(7);
      return generate(params);
    });

    await f.runL3(runner);
    expect(runner.run).toHaveBeenCalledTimes(1);
    const pending = await f.checkpoint.read();
    expect(pending).toMatchObject({ request_persona_update: true, persona_update_reason: reason,
      memories_since_last_persona: 7, total_memories_extracted: initial.total_memories_extracted + 7 });
    expect(pending.last_persona_time).not.toBe("");
    expect(await layerCandidates(f, "l3")).toHaveLength(1);
    expect(await f.repo.readSnapshot()).toEqual(published);

    await f.runL3(runner);
    expect(runner.run).toHaveBeenCalledTimes(2);
    expect(await layerCandidates(f, "l3")).toHaveLength(2);
    expect(await f.checkpoint.read()).toMatchObject({ request_persona_update: false, persona_update_reason: "",
      memories_since_last_persona: 0, total_memories_extracted: initial.total_memories_extracted + 7 });
    expect(await f.repo.readSnapshot()).toEqual(published);
    expect(await formalFiles(f)).toEqual({});
  });

  it("stages a manually reviewed persona deletion without a runner after publication removes the last scene", async () => {
    const f = await prepare("l3");
    const runner = model("persona.md", body);
    await f.runL3(runner);
    await reviewAndPublish(f.repo, (await layerCandidates(f, "l3"))[0]);
    const original = (await f.repo.readSnapshot())!;
    const scene = original.documents["scene_blocks/published.md"];
    const removal = await f.repo.stage({ request_id: "remove-last-scene", base_release_id: original.release_id,
      documents: { "scene_blocks/published.md": null },
      sources: [{ id: "l2:published.md", content: body, provenance: scene.provenance }] });
    await reviewAndPublish(f.repo, removal);
    const published = (await f.repo.readSnapshot())!;
    expect(published.index).toEqual([]);
    expect(published.documents["persona.md"]).toEqual(original.documents["persona.md"]);
    const before = (await f.repo.read())!;

    // No host config and no injected model: correcting orphaned published L3
    // must still create a reviewable proposal, never delete the active persona.
    await f.runL3();
    expect(runner.run).toHaveBeenCalledTimes(1);
    const after = (await f.repo.read())!;
    const added = Object.values(after.candidates).filter(candidate => !Object.hasOwn(before.candidates, candidate.id));
    expect(added).toHaveLength(1);
    const candidate = added[0];
    expect(candidate).toMatchObject({ state: "candidate", base_release_id: published.release_id,
      documents: { "persona.md": null }, generation: { memory_prompt_id: "runtime:l3-empty-inputs-v1" },
      validation: { automatic: false, requires_confirmation: true } });
    expect(candidate.documents).toEqual({ "persona.md": null });
    expect(candidate.sources.map(source => source.id)).toEqual(["l3:persona.md"]);
    expect(candidate.sources[0]).toMatchObject({ content: body,
      provenance: { content_sha256: original.documents["persona.md"].provenance.content_sha256 } });
    await expect(f.repo.transition({ request_id: "validate-orphan-without-review", expected_revision: after.revision,
      candidate_id: candidate.id, action: "validate", actor_user_id: "fixture-reviewer", reason: "No manual evidence supplied" }))
      .rejects.toMatchObject({ code: "PUBLICATION_MANUAL_CONFIRMATION_REQUIRED" });
    expect(await f.repo.readSnapshot()).toEqual(published);
    expect(await formalFiles(f)).toEqual({});
    expect(f.store.syncProfiles).not.toHaveBeenCalled();
    expect(f.store.deleteProfiles).not.toHaveBeenCalled();
  });

  it("does not consume a staged L2 candidate, including beside a published scene", async () => {
    const f = await fixture();
    const stagedBody = "未经审核的候选秘密，不允许作为长期记忆输入。";
    seedL1(f, stagedBody);
    await f.runL2(model("unreviewed.md", stagedBody));
    expect(await f.repo.readSnapshot()).toBeUndefined();
    const checkpoint = await f.checkpoint.read();
    const runner = model("persona.md", body);
    await f.runL3(runner);
    expect(runner.run).not.toHaveBeenCalled();
    expect(await f.checkpoint.read()).toEqual(checkpoint);
    expect(await layerCandidates(f, "l3")).toEqual([]);

    await publishScene(f);
    await f.runL3(runner);
    expect(runner.run).toHaveBeenCalledTimes(1);
    expect(runner.run.mock.calls[0][0].prompt).toContain(body);
    expect(runner.run.mock.calls[0][0].prompt).not.toContain(stagedBody);
    const candidate = (await layerCandidates(f, "l3"))[0];
    expect(candidate.sources.map(source => source.id)).toEqual(["l2:published.md"]);
    expect(await formalFiles(f)).toEqual({});
  });

  it("suppresses recovery scans for the same pending L3 candidate but honors an explicit request", async () => {
    const f = await prepare("l3");
    const runner = model("persona.md", body);
    await f.runL3(runner);
    const before = await f.repo.read();
    const checkpoint = await f.checkpoint.read();
    expect((await f.repo.readSnapshot())!.documents["persona.md"]).toBeUndefined();
    await f.runL3(runner);
    expect(runner.run).toHaveBeenCalledTimes(1);
    expect(await f.repo.read()).toEqual(before);
    expect(await f.checkpoint.read()).toEqual(checkpoint);
    await f.checkpoint.setPersonaUpdateRequest("explicit fixture review request");
    await f.runL3(runner);
    expect(runner.run).toHaveBeenCalledTimes(2);
    expect(await layerCandidates(f, "l3")).toHaveLength(2);
    expect(await formalFiles(f)).toEqual({});
  });

  it("does not regenerate on repeated scans after persona publication, and notices a late published scene", async () => {
    const f = await prepare("l3");
    const runner = model("persona.md", body);
    await f.runL3(runner);
    const first = (await layerCandidates(f, "l3"))[0];
    await reviewAndPublish(f.repo, first);
    const before = await f.repo.read();
    const checkpoint = await f.checkpoint.read();
    expect((await f.repo.readSnapshot())!.documents["persona.md"]).toBeTruthy();
    await f.runL3(runner);
    await f.runL3(runner);
    expect(runner.run).toHaveBeenCalledTimes(1);
    expect(await f.repo.read()).toEqual(before);
    expect(await f.checkpoint.read()).toEqual(checkpoint);

    const lateBody = "晚到发布的旧场景证据，需保留原适用范围。";
    await publishScene(f, "late.md", lateBody);
    const published = (await f.repo.readSnapshot())!;
    expect(Date.parse(parseSceneBlock(published.documents["scene_blocks/late.md"].content, "late.md").meta.updated))
      .toBeLessThan(Date.parse(checkpoint.last_persona_time));
    await f.runL3(runner);
    expect(runner.run).toHaveBeenCalledTimes(2);
    expect(runner.run.mock.calls[1][0].prompt).toContain(lateBody);
    const latest = (await layerCandidates(f, "l3")).find(candidate => candidate.id !== first.id)!;
    expect(latest.base_release_id).toBe(published.release_id);
    expect(latest.sources.find(source => source.id === "l2:late.md")).toMatchObject({ content: lateBody });
    expect(await f.repo.readSnapshot()).toEqual(published);
    expect(await formalFiles(f)).toEqual({});
    expect(f.store.syncProfiles).not.toHaveBeenCalled();
    expect(f.store.deleteProfiles).not.toHaveBeenCalled();
  });
});
