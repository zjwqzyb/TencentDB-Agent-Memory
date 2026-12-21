import fs from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PersonaGenerator } from "./persona-generator.js";
import { formatPersonaDocument, parsePersonaDocument } from "./persona-format.js";
import { formatSceneBlock } from "../scene/scene-format.js";
import { syncSceneIndex } from "../scene/scene-index.js";
import { writeProfileProvenance, profileProvenanceKey } from "../scene/provenance-storage.js";
import { stripSceneNavigation } from "../scene/scene-navigation.js";
import { buildL0Provenance, contentHash } from "../provenance/contract.js";
import { createPublicationRepository, type PublicationCandidate, type PublicationRepository,
  type PublicationSnapshot, type StagePublicationInput } from "../profile/publication.js";
import type { LLMRunParams, LLMRunner } from "../types.js";
import { StorageAdapter } from "../storage/adapter.js";
import { LocalStorageBackend } from "../storage/local-backend.js";

const isolation = { teamId: "team-a", agentId: "agent-a" };
const body = "仅在 project-a v1.2 使用 `mem:get-task`；不允许自动发布，除非有人工审核。";
const evidence = (content: string, id = "msg-1") => buildL0Provenance({
  content, sourceIds: [id], messages: [{ id, content, role: "user", teamId: "team-a", agentId: "agent-a",
    event_time: "2026-10-20T00:00:00Z", recorded_at: "2026-10-21T00:00:00Z" }],
  context: { team_id: "team-a", agent_id: "agent-a", project_id: "project-a", version: "v1.2" },
  proposal: { claim_type: "observed_fact" },
});
const meta = { created: "2026-11-01T00:00:00Z", updated: "2026-11-02T00:00:00Z", summary: "", heat: 1 };
const scene = (content = body) => formatSceneBlock(meta, content);
const index = [{ filename: "work.md", ...meta }];
const invoke = (tool: unknown, args: unknown) => (tool as any).execute(args, { toolCallId: "fixture", messages: [] });
const model = (output = body, run?: (params: LLMRunParams) => Promise<void>): LLMRunner => ({
  supportsToolOverrides: true,
  run: vi.fn(async (params: LLMRunParams) => {
    if (run) await run(params);
    await invoke(params.tools!.write, { path: "persona.md", content: output });
    return "";
  }),
});
function repository(snapshot?: PublicationSnapshot): PublicationRepository {
  return { readSnapshot: vi.fn(async () => snapshot),
    stage: vi.fn(async (_input: StagePublicationInput) => ({ id: "candidate-1" } as PublicationCandidate)),
    read: vi.fn(async () => null), transition: vi.fn(),
  };
}

let dir: string;
beforeEach(async () => { dir = await fs.mkdtemp(path.join(tmpdir(), "persona-publication-")); });
afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }); });
async function seed(): Promise<void> {
  await fs.mkdir(path.join(dir, "scene_blocks"));
  await fs.writeFile(path.join(dir, "scene_blocks/work.md"), scene());
  await writeProfileProvenance(dir, undefined, "l2", "work.md", evidence(body), isolation);
  await syncSceneIndex(dir);
}
const staged = (repo: PublicationRepository) => vi.mocked(repo.stage).mock.calls[0][0];

describe("persona candidate publication boundary", () => {
  it("uses the real local repository to stage without changing persona, sidecar or checkpoint", async () => {
    await seed();
    const oldBody = "existing historical suggestion";
    const old = formatPersonaDocument(oldBody, { provenance: evidence(oldBody, "msg-old") });
    await fs.writeFile(path.join(dir, "persona.md"), old);
    await writeProfileProvenance(dir, undefined, "l3", "persona.md", evidence(oldBody, "msg-old"), isolation);
    const cp = '{"total_processed":8,"last_persona_time":"2026-10-01T00:00:00Z"}';
    await fs.writeFile(path.join(dir, ".metadata/recall_checkpoint.json"), cp);
    const sidecar = path.join(dir, profileProvenanceKey("l3", "persona.md", isolation));
    const before = await fs.readFile(sidecar, "utf8");
    const generator = new PersonaGenerator({ dataDir: dir, config: {}, traceContext: isolation, llmRunner: model() });
    expect(await generator.generate()).toBe(true);
    const repo = createPublicationRepository({ dataDir: dir, isolation });
    const state = await repo.read();
    const candidate = state!.candidates[generator.lastCandidateId!];
    expect(candidate.state).toBe("candidate");
    expect(candidate.base_release_id).toBeNull();
    expect(candidate.sources.map(source => source.id)).toEqual(["l3:persona.md", "l2:work.md"]);
    expect(candidate.sources[1].content).toBe(body);
    expect(candidate.documents["persona.md"]!.content).toContain(body);
    expect(state!.active_release_id).toBeNull();
    expect(await repo.readSnapshot()).toBeUndefined();
    expect(await fs.readFile(path.join(dir, "persona.md"), "utf8")).toBe(old);
    expect(await fs.readFile(sidecar, "utf8")).toBe(before);
    expect(await fs.readFile(path.join(dir, ".metadata/recall_checkpoint.json"), "utf8")).toBe(cp);
    await expect(fs.stat(path.join(dir, ".backup"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("freezes the initial managed snapshot, using its prose and evidence instead of legacy files", async () => {
    await seed();
    await fs.writeFile(path.join(dir, "persona.md"), "LEGACY_SECRET");
    const snapshot: PublicationSnapshot = { release_id: "release-original", index,
      documents: { "scene_blocks/work.md": { content: scene(), provenance: evidence(body) },
        "persona.md": { content: formatPersonaDocument("published summary", {}), provenance: evidence("published summary", "msg-old") } } };
    const repo = repository(snapshot);
    const events: string[] = [];
    vi.mocked(repo.readSnapshot).mockImplementation(async () => { events.push("baseline"); return snapshot; });
    const runner = model(body, async (params) => {
      events.push("model"); snapshot.release_id = "release-new";
      expect(params.prompt).toContain("l2:work.md");
      expect(params.prompt).toContain("l3:persona.md");
      expect(params.prompt).not.toContain("LEGACY_SECRET");
      expect(await invoke(params.tools!.read, { path: "scene_blocks/work.md" })).toBe(body);
      expect(params.workspaceDir).toBeUndefined(); expect(params.storage).toBeUndefined();
    });
    const generator = new PersonaGenerator({ dataDir: dir, config: {}, publication: repo, llmRunner: runner });
    expect(await generator.generateLocalPersona()).toBe("generated");
    expect(events).toEqual(["baseline", "model"]);
    expect(staged(repo).base_release_id).toBe("release-original");
    expect(staged(repo).sources.map(source => source.content)).toEqual(["published summary", body]);
    expect(await fs.readFile(path.join(dir, "persona.md"), "utf8")).toBe("LEGACY_SECRET");
  });

  it("never falls back to legacy persona or scenes after withdrawal", async () => {
    await seed(); await fs.writeFile(path.join(dir, "persona.md"), "WITHDRAWN_LEGACY");
    const repo = repository({ release_id: null, documents: {}, index: [] });
    const runner = model();
    expect(await new PersonaGenerator({ dataDir: dir, config: {}, publication: repo, llmRunner: runner }).generateLocalPersona()).toBe("unchanged");
    expect(runner.run).not.toHaveBeenCalled(); expect(repo.stage).not.toHaveBeenCalled();
  });

  it("includes late-published scenes even when their updated time precedes the generation checkpoint", async () => {
    await seed();
    await fs.writeFile(path.join(dir, ".metadata/recall_checkpoint.json"), JSON.stringify({ last_persona_time: "2026-11-05T00:00:00Z" }));
    const repo = repository({ release_id: "release-late", index,
      documents: { "scene_blocks/work.md": { content: scene(), provenance: evidence(body) } } });
    expect(await new PersonaGenerator({ dataDir: dir, config: {}, publication: repo, llmRunner: model() }).generateLocalPersona()).toBe("generated");
    expect(staged(repo).sources.map(source => source.id)).toEqual(["l2:work.md"]);
  });

  it("binds the completion identity and actual prompt hash before stage", async () => {
    await seed();
    const repo = repository(); const runner = model();
    const generator = new PersonaGenerator({ dataDir: dir, config: {}, publication: repo, llmRunner: runner,
      traceContext: isolation, generation: { generation_id: "old-generation", generation_log_id: "old-log", model: "fixture-model" } });
    expect(await generator.generateLocalPersona("fixture-trigger")).toBe("generated");
    const input = staged(repo);
    expect(input.generation).toMatchObject({ model: "fixture-model", memory_prompt_id: "builtin:l3",
      prompt_sha256: contentHash(vi.mocked(runner.run).mock.calls[0][0].systemPrompt!) });
    expect(input.generation!.generation_id).toMatch(/^mg_/);
    expect(input.generation!.generation_log_id).toMatch(/^mgl_l3_succeeded_/);
    expect(input.generation!.generation_log_key).toContain("/layer=l3/");
    expect(input.generation!.generation_id).not.toBe("old-generation");
    expect(input.documents["persona.md"]!.provenance.generation).toEqual(input.generation);
    expect(input.reason).toBe("fixture-trigger");
    expect(generator.lastCandidateId).toBe("candidate-1");
  });

  it("does not trust model-authored approval or provenance metadata", async () => {
    await seed(); const repo = repository();
    const generator = new PersonaGenerator({ dataDir: dir, config: {}, publication: repo, traceContext: isolation,
      llmRunner: model(formatPersonaDocument(body, { provenance: { status: "approved", secret: "MODEL_FORGERY" } })) });
    expect(await generator.generateLocalPersona()).toBe("generated");
    const document = staged(repo).documents["persona.md"]!;
    expect(document.content).not.toContain("MODEL_FORGERY");
    expect(document.provenance).toMatchObject({ status: "source_linked", confirmation_status: "unconfirmed", semantic_status: "not_reviewed" });
    expect(parsePersonaDocument(stripSceneNavigation(document.content)).content.trim()).toBe(body);
  });

  it.each([undefined, "", "   "])("rejects missing or blank output %s without staging", async (output) => {
    await seed(); const repo = repository();
    const runner = { supportsToolOverrides: true, run: vi.fn(async (params: LLMRunParams) => {
      if (output !== undefined) await invoke(params.tools!.write, { path: "persona.md", content: output });
      return "only a textual answer";
    }) };
    expect(await new PersonaGenerator({ dataDir: dir, config: {}, publication: repo, llmRunner: runner }).generateLocalPersona()).toBe("failed");
    expect(repo.stage).not.toHaveBeenCalled();
  });

  it("stages an explicit NO_MEMORY as an empty proposal without deleting active persona", async () => {
    await seed(); await fs.writeFile(path.join(dir, "persona.md"), "keep old persona");
    const repo = repository();
    const generator = new PersonaGenerator({ dataDir: dir, config: {}, publication: repo, llmRunner: model("[NO_MEMORY]") });
    expect(await generator.generateLocalPersona()).toBe("generated");
    expect(staged(repo).documents).toEqual({});
    expect(staged(repo).sources).toHaveLength(2);
    expect(generator.lastCandidateId).toBe("candidate-1");
    expect(await fs.readFile(path.join(dir, "persona.md"), "utf8")).toBe("keep old persona");
  });

  it("persists an explicit empty proposal through the real local repository", async () => {
    await seed();
    const generator = new PersonaGenerator({ dataDir: dir, config: {}, traceContext: isolation, llmRunner: model("[NO_MEMORY]") });
    expect(await generator.generateLocalPersona()).toBe("generated");
    const state = await createPublicationRepository({ dataDir: dir, isolation }).read();
    expect(state!.candidates[generator.lastCandidateId!].documents).toEqual({});
    expect(state!.active_release_id).toBeNull();
    await expect(fs.readFile(path.join(dir, "persona.md"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("fails closed before invoking the model when publication snapshot reads fail", async () => {
    await seed(); const repo = repository(); const runner = model();
    vi.mocked(repo.readSnapshot).mockRejectedValue(new Error("PUBLICATION_INVALID_STATE"));
    expect(await new PersonaGenerator({ dataDir: dir, config: {}, publication: repo, llmRunner: runner }).generateLocalPersona()).toBe("failed");
    expect(runner.run).not.toHaveBeenCalled(); expect(repo.stage).not.toHaveBeenCalled();
  });

  it("rejects an unreadable existing persona rather than treating it as a first run", async () => {
    await seed(); const repo = repository(); const runner = model();
    await fs.mkdir(path.join(dir, "persona.md"));
    expect(await new PersonaGenerator({ dataDir: dir, config: {}, publication: repo, llmRunner: runner }).generateLocalPersona()).toBe("failed");
    expect(runner.run).not.toHaveBeenCalled(); expect(repo.stage).not.toHaveBeenCalled();
  });

  it("rejects a missing changed scene rather than silently consuming the other inputs", async () => {
    await seed(); await fs.unlink(path.join(dir, "scene_blocks/work.md"));
    const repo = repository(); const runner = model();
    expect(await new PersonaGenerator({ dataDir: dir, config: {}, publication: repo, llmRunner: runner }).generateLocalPersona()).toBe("failed");
    expect(runner.run).not.toHaveBeenCalled(); expect(repo.stage).not.toHaveBeenCalled();
  });

  it("preserves old files on stage/CAS failure and clears any previous candidate id", async () => {
    await seed(); await fs.writeFile(path.join(dir, "persona.md"), "keep old persona");
    const repo = repository();
    const generator = new PersonaGenerator({ dataDir: dir, config: {}, publication: repo, llmRunner: model() });
    expect(await generator.generateLocalPersona()).toBe("generated");
    vi.mocked(repo.stage).mockRejectedValueOnce(new Error("PUBLICATION_BASE_RELEASE_CONFLICT"));
    expect(await generator.generateLocalPersona()).toBe("failed");
    expect(generator.lastCandidateId).toBeUndefined();
    expect(await fs.readFile(path.join(dir, "persona.md"), "utf8")).toBe("keep old persona");
  });

  it("drops partial model output after a provider failure and seals late tool calls", async () => {
    await seed(); const repo = repository(); let params: LLMRunParams;
    const runner = { supportsToolOverrides: true, run: vi.fn(async (input: LLMRunParams) => {
      params = input; await invoke(input.tools!.write, { path: "persona.md", content: "partial" }); throw new Error("provider_failed");
    }) };
    expect(await new PersonaGenerator({ dataDir: dir, config: {}, publication: repo, llmRunner: runner }).generateLocalPersona()).toBe("failed");
    expect(JSON.parse(await invoke(params!.tools!.write, { path: "persona.md", content: "late" }))).toHaveProperty("error");
    expect(repo.stage).not.toHaveBeenCalled();
    await expect(fs.readFile(path.join(dir, "persona.md"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects storage-only backends without CAS before model invocation", async () => {
    await seed(); const runner = model();
    expect(await new PersonaGenerator({ dataDir: dir, config: {}, llmRunner: runner,
      storage: new StorageAdapter(new LocalStorageBackend(dir)) }).generateLocalPersona()).toBe("failed");
    expect(runner.run).not.toHaveBeenCalled();
  });

  it("retains the runner capability gate", async () => {
    const runner = { run: vi.fn(async () => "") }; const repo = repository();
    expect(await new PersonaGenerator({ dataDir: dir, config: {}, llmRunner: runner, publication: repo }).generateLocalPersona()).toBe("failed");
    expect(runner.run).not.toHaveBeenCalled(); expect(repo.stage).not.toHaveBeenCalled();
  });
});
