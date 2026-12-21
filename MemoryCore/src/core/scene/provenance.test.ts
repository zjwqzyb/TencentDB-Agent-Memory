import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildL0Provenance, contentHash, readProvenance } from "../provenance/contract.js";
import { formatSceneBlock, parseSceneBlock } from "./scene-format.js";
import { profileProvenanceKey, readProfileProvenance, writeProfileProvenance, profileEvidenceForStorage } from "./provenance-storage.js";
import { createPublicationRepository } from "../profile/publication.js";
import { SceneExtractor } from "./scene-extractor.js";
import { PersonaGenerator } from "../persona/persona-generator.js";
import { parsePersonaDocument } from "../persona/persona-format.js";
import { stripSceneNavigation } from "./scene-navigation.js";
import { StorageAdapter } from "../storage/adapter.js";
import { CompositeStorageBackend } from "../storage/composite-backend.js";
import { LocalStorageBackend } from "../storage/local-backend.js";

let dir: string;
const isolation = { teamId: "team-a", agentId: "agent-a" };
const evidence = (content = "input", id = "msg-1") => buildL0Provenance({
  content, sourceIds: [id], messages: [{ id, role: "assistant", content: "a suggestion", teamId: "team-a", agentId: "agent-a",
    event_time: "2026-10-20T00:00:00Z", recorded_at: "2026-10-21T00:00:00Z" }],
  context: { team_id: "team-a", agent_id: "agent-a" },
});
beforeEach(async () => { dir = await fs.mkdtemp(path.join(tmpdir(), "upper-provenance-")); });
afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }); });

describe("profile evidence storage", () => {
  it("isolates identical filenames and never trusts embedded model metadata", async () => {
    expect(profileProvenanceKey("l2", "same.md", isolation)).not.toBe(profileProvenanceKey("l2", "same.md", { ...isolation, teamId: "team-b" }));
    await writeProfileProvenance(dir, undefined, "l2", "same.md", evidence(), isolation);
    expect((await readProfileProvenance(dir, undefined, "l2", "same.md", "input", isolation)).status).toBe("source_linked");
    expect((await readProfileProvenance(dir, undefined, "l2", "same.md", "edited", isolation)).issues).toContain("content_changed");
    expect((await readProfileProvenance(dir, undefined, "l2", "same.md", "input", { ...isolation, teamId: "team-b" })).status).toBe("legacy_unknown");
    const forged = formatSceneBlock({ created: "", updated: "", summary: "", heat: 1, metadata: { provenance: evidence() } }, "input");
    expect(parseSceneBlock(forged, "forged.md").meta.metadata).toBeDefined();
    expect((await readProfileProvenance(dir, undefined, "l2", "forged.md", "input", isolation)).status).toBe("legacy_unknown");
  });
  it("rejects foreign references even when stored under the requested key", async () => {
    const forged = evidence();
    forged.source_refs[0].scope.team_id = "another-team";
    await writeProfileProvenance(dir, undefined, "l2", "same.md", forged, isolation);
    expect(await readProfileProvenance(dir, undefined, "l2", "same.md", "input", isolation)).toMatchObject({ status: "unverified", source_refs: [], issues: ["source_scope_mismatch"] });
  });
  it("supports Composite metadata storage and degrades pure rowfs", async () => {
    const others = new LocalStorageBackend(dir);
    const pure = { type: "rowfs" } as any;
    const composite = new StorageAdapter(new CompositeStorageBackend({ profileBackend: pure, others }));
    await writeProfileProvenance(dir, composite, "l2", "same.md", evidence(), isolation);
    expect((await readProfileProvenance(dir, composite, "l2", "same.md", "input", isolation)).status).toBe("source_linked");
    const writeFile = vi.fn();
    const storage = { getBackend: () => pure, writeFile } as any;
    expect(profileEvidenceForStorage(evidence(), storage)).toMatchObject({ status: "unverified", issues: ["sidecar_unavailable"] });
    await writeProfileProvenance(dir, storage, "l2", "same.md", evidence(), isolation);
    expect(writeFile).not.toHaveBeenCalled();
  });
});

describe("L2 to L3 evidence transmission", () => {
  it("binds actual input lineage and shared log identity, discarding model claims", async () => {
    const runner = { supportsToolOverrides: true, run: vi.fn(async (params: any) => {
      await params.tools.write.execute({ path: "scene.md", content: formatSceneBlock({ created: "2026-10-22T00:00:00Z", updated: "2026-10-22T00:00:00Z", summary: "summary", heat: 1,
        metadata: { provenance: { status: "approved", api_key: "MODEL_FORGERY" } } }, "scene prose") }, {});
      return "";
    }) };
    const generation = { generation_id: "mg-1", generation_log_id: "mgl-1", model: "actual-model" };
    const publication = createPublicationRepository({ dataDir: dir, isolation });
    const extractor = new SceneExtractor({ publication, dataDir: dir, config: {}, llmRunner: runner, traceContext: isolation, generation });
    expect((await extractor.extract([{ id: "l1-1", content: "input", created_at: "2026-10-21T00:00:00Z", metadata: { provenance: evidence() } }])).success).toBe(true);
    const first = (await publication.read())!.candidates[extractor.lastCandidateId!];
    const block = parseSceneBlock(first.documents["scene_blocks/scene.md"]!.content, "scene.md");
    const linked = first.documents["scene_blocks/scene.md"]!.provenance;
    await expect(fs.readFile(path.join(dir, "scene_blocks/scene.md"))).rejects.toThrow();
    let revision = (await publication.read())!.revision;
    await publication.transition({ request_id: "review-1", expected_revision: revision, candidate_id: first.id, action: "validate", actor_user_id: "reviewer", reason: "fixture source review", evidence_refs: ["msg-1"], confirm_high_risk: true });
    await publication.transition({ request_id: "publish-1", expected_revision: revision + 1, candidate_id: first.id, action: "publish", actor_user_id: "reviewer", reason: "fixture source review" });
    expect(linked).toMatchObject({ status: "source_linked", claim_type: "assistant_suggestion", confirmation_status: "unconfirmed", semantic_status: "not_reviewed", generation: { model: generation.model } });
    expect(linked.source_refs[0]).toMatchObject({ id: "msg-1", role: "assistant", event_time: "2026-10-20T00:00:00.000Z", recorded_at: "2026-10-21T00:00:00.000Z" });
    expect(JSON.stringify(block.meta.metadata)).not.toContain("MODEL_FORGERY");
    expect(runner.run.mock.calls[0][0]?.prompt).toContain("assistant_suggestion");
    expect(linked.generation.prompt_sha256).toBe(contentHash((runner.run.mock.calls[0] as any)[0].systemPrompt));
    await extractor.extract([{ id: "l1-2", content: "second", created_at: "2026-10-23T00:00:00Z", metadata: { provenance: evidence("second", "msg-2") } }]);
    const second = (await publication.read())!.candidates[extractor.lastCandidateId!];
    expect(second.documents["scene_blocks/scene.md"]!.provenance.source_refs.map((ref) => ref.id).sort()).toEqual(["msg-1", "msg-2"]);
    revision = (await publication.read())!.revision;
    await publication.transition({ request_id: "review-2", expected_revision: revision, candidate_id: second.id, action: "validate", actor_user_id: "reviewer", reason: "fixture second review", evidence_refs: ["msg-1", "msg-2"], confirm_high_risk: true });
    await publication.transition({ request_id: "publish-2", expected_revision: revision + 1, candidate_id: second.id, action: "publish", actor_user_id: "reviewer", reason: "fixture second review" });
    const persona = new PersonaGenerator({ publication, dataDir: dir, config: {}, traceContext: isolation, generation,
      llmRunner: { supportsToolOverrides: true, run: async (params: any) => { await params.tools.write.execute({ path: "persona.md", content: "# A suggested approach" }, {}); return ""; } } });
    expect(await persona.generateLocalPersona()).toBe("generated");
    const l3Document = (await publication.read())!.candidates[persona.lastCandidateId!].documents["persona.md"]!;
    const parsed = parsePersonaDocument(stripSceneNavigation(l3Document.content));
    const l3 = l3Document.provenance;
    await expect(fs.readFile(path.join(dir, "persona.md"))).rejects.toThrow();
    expect(l3).toMatchObject({ status: "source_linked", confirmation_status: "unconfirmed", generation: { model: generation.model } });
    expect(l3.source_refs.map((ref) => ref.id).sort()).toEqual(["msg-1", "msg-2"]);
    expect(readProvenance(parsed.metadata, "changed").status).toBe("unverified");
  });
});
