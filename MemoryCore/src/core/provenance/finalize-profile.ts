import fs from "node:fs/promises";
import path from "node:path";
import type { StorageAdapter } from "../storage/adapter.js";
import type { ProfileIsolation } from "../profile/profile-scope.js";
import { parseSceneBlock, formatSceneBlock } from "../scene/scene-format.js";
import { parsePersonaDocument, formatPersonaDocument } from "../persona/persona-format.js";
import { stripSceneNavigation } from "../scene/scene-navigation.js";
import { readProfileProvenance, writeProfileProvenance } from "../scene/provenance-storage.js";
import { generationRef, type GenerationRef } from "./contract.js";

/** Bind the completed run identity before profile sync. The log key uses finish time. */
export async function finalizeProfileGeneration(params: {
  dataDir: string;
  storage?: StorageAdapter;
  isolation?: ProfileIsolation;
  layer: "l2" | "l3";
  filename: string;
  generation: Partial<GenerationRef>;
}): Promise<string | null> {
  const { dataDir, storage, isolation, layer, filename } = params;
  const key = layer === "l2" ? `scene_blocks/${filename}` : filename;
  const raw = storage ? await storage.readFile(key) : await fs.readFile(path.join(dataDir, key), "utf8");
  if (raw === null) return null;
  const scene = layer === "l2" ? parseSceneBlock(raw, filename) : undefined;
  const persona = layer === "l3" ? parsePersonaDocument(stripSceneNavigation(raw)) : undefined;
  const body = scene?.content ?? persona!.content.trim();
  const evidence = await readProfileProvenance(dataDir, storage, layer, filename, body, isolation);
  // Absence/failure of the runtime sidecar must not authenticate embedded model metadata.
  if (!evidence.content_sha256) return null;
  const promptHash = evidence.generation.prompt_sha256;
  evidence.generation = generationRef({ ...evidence.generation, ...params.generation, prompt_sha256: promptHash });
  let output: string;
  if (scene) output = formatSceneBlock({ ...scene.meta, metadata: { ...scene.meta.metadata, provenance: evidence } }, scene.content);
  else {
    const canonical = stripSceneNavigation(raw);
    const nav = raw.slice(canonical.length);
    output = formatPersonaDocument(body, { provenance: evidence }) + nav;
  }
  if (storage) await storage.writeFile(key, output);
  else await fs.writeFile(path.join(dataDir, key), output, "utf8");
  await writeProfileProvenance(dataDir, storage, layer, filename, evidence, isolation);
  return promptHash;
}
