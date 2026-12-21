import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { finalizeProfileGeneration } from "./finalize-profile.js";
import { buildL0Provenance, contentHash } from "./contract.js";
import { readProfileProvenance, writeProfileProvenance } from "../scene/provenance-storage.js";
import { parseSceneBlock, formatSceneBlock } from "../scene/scene-format.js";
import { formatPersonaDocument, parsePersonaDocument } from "../persona/persona-format.js";
import { stripSceneNavigation } from "../scene/scene-navigation.js";
import { buildGenerationLogIdentity, buildGenerationProvenance, MemoryGenerationLogStore } from "../memory-generation-log/store.js";
import { LocalStorageBackend } from "../storage/local-backend.js";
import { StorageAdapter } from "../storage/adapter.js";

let dir: string;
const isolation = { teamId: "team", agentId: "agent" };
const body = "Historical suggestion";
beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), "finalize-evidence-")); await mkdir(path.join(dir, "scene_blocks")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });
const evidence = () => buildL0Provenance({ content: body, sourceIds: ["l0"], messages: [{ id: "l0", role: "assistant", content: body }],
  context: { team_id: "team", agent_id: "agent" }, generation: { prompt_sha256: contentHash("actual system prompt"), model: "actual-model" } });

it.each(["l2", "l3"] as const)("finalizes %s after completion and keeps the actual prompt hash and navigation", async (layer) => {
  const filename = layer === "l2" ? "scene.md" : "persona.md";
  const key = layer === "l2" ? "scene_blocks/scene.md" : filename;
  const input = evidence();
  const nav = "\n\n---\n## 🗺️ Scene Navigation (Scene Index)\nA navigation entry";
  await writeFile(path.join(dir, key), layer === "l2"
    ? formatSceneBlock({ created: "", updated: "", heat: 1, summary: "", metadata: { provenance: input } }, body)
    : formatPersonaDocument(body, { provenance: input }) + nav);
  await writeProfileProvenance(dir, undefined, layer, filename, input, isolation);
  const finishedAt = Date.parse("2026-11-05T02:00:01Z");
  const identity = buildGenerationLogIdentity(layer, finishedAt);
  const prompt = { memory_prompt_id: "builtin:" + layer, version: 1, source: "system" as const, prompt_sha256: "" };
  const ref = buildGenerationProvenance(identity, prompt);
  expect(await finalizeProfileGeneration({ dataDir: dir, isolation, layer, filename, generation: ref })).toBe(input.generation.prompt_sha256);
  const finalized = await readProfileProvenance(dir, undefined, layer, filename, body, isolation);
  expect(finalized.generation).toMatchObject({ ...ref, prompt_sha256: input.generation.prompt_sha256, model: "actual-model" });
  const raw = await readFile(path.join(dir, key), "utf8");
  const parsed = layer === "l2" ? parseSceneBlock(raw, filename).meta.metadata : parsePersonaDocument(stripSceneNavigation(raw)).metadata;
  expect(parsed?.provenance).toEqual(finalized);
  if (layer === "l3") expect(raw).toContain(nav);
  const store = new MemoryGenerationLogStore(new StorageAdapter(new LocalStorageBackend(dir)), "fixture");
  await store.write({ schema_version: 1, log_id: identity.logId, generation_id: identity.generationId, instance_id: "fixture", layer,
    status: "succeeded", prompt, input_refs: [], output_refs: [], started_at_ms: finishedAt - 5000, finished_at_ms: finishedAt, latency_ms: 5000 }, identity.key);
  expect((await store.list({ startTimeMs: finishedAt - 1000, endTimeMs: finishedAt + 1000, limit: 5 })).items[0].log_id).toBe(identity.logId);
});

it("does not authenticate an embedded-only envelope without a runtime sidecar", async () => {
  await writeFile(path.join(dir, "scene_blocks/scene.md"), formatSceneBlock({ created: "", updated: "", heat: 1, summary: "", metadata: { provenance: evidence() } }, body));
  expect(await finalizeProfileGeneration({ dataDir: dir, isolation, layer: "l2", filename: "scene.md", generation: { generation_id: "fake" } })).toBeNull();
  expect((await readProfileProvenance(dir, undefined, "l2", "scene.md", body, isolation)).status).toBe("legacy_unknown");
});
