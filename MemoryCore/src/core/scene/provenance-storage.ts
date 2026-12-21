import fs from "node:fs/promises";
import path from "node:path";
import { contentHash, legacyProvenance, readProvenance, type EvidenceEnvelope } from "../provenance/contract.js";
import type { StorageAdapter } from "../storage/adapter.js";
import { buildProfileIsolationScope, type ProfileIsolation } from "../profile/profile-scope.js";
import { CompositeStorageBackend } from "../storage/composite-backend.js";

function pureRowfs(storage?: StorageAdapter): boolean {
  const backend = storage?.getBackend();
  return backend?.type === "rowfs" && !(backend instanceof CompositeStorageBackend);
}

/** Outside the L2 tool sandbox; never read evidence from LLM-authored Markdown. */
export function profileProvenanceKey(layer: "l2" | "l3", filename: string, isolation?: ProfileIsolation): string {
  return `.metadata/provenance/${contentHash(buildProfileIsolationScope(isolation))}/${layer}/${contentHash(filename)}.json`;
}

export async function readProfileProvenance(
  dataDir: string, storage: StorageAdapter | undefined, layer: "l2" | "l3", filename: string, content: string, isolation?: ProfileIsolation,
): Promise<EvidenceEnvelope> {
  const key = profileProvenanceKey(layer, filename, isolation);
  let metadata: unknown;
  try {
    const raw = storage ? await storage.readFile(key) : await fs.readFile(path.join(dataDir, key), "utf8");
    metadata = raw ? JSON.parse(raw) : {};
  } catch { metadata = {}; }
  const evidence = readProvenance(metadata, content);
  const scopes = [evidence.scope, ...evidence.source_refs.map((ref) => ref.scope)];
  const mismatch = scopes.some((scope) =>
    (isolation?.teamId && scope.team_id && scope.team_id !== isolation.teamId)
    || (isolation?.agentId && scope.agent_id && scope.agent_id !== isolation.agentId)
    || (!isolation?.teamId && isolation?.userId && scope.user_id && scope.user_id !== isolation.userId));
  if (mismatch) return { ...legacyProvenance("source_scope_mismatch"), status: "unverified" };
  return evidence;
}

export async function writeProfileProvenance(
  dataDir: string, storage: StorageAdapter | undefined, layer: "l2" | "l3", filename: string, provenance: EvidenceEnvelope, isolation?: ProfileIsolation,
): Promise<void> {
  // rowfs only accepts profile Markdown paths. Embedded evidence remains a
  // transport hint, not independently authenticated lineage on that backend.
  if (pureRowfs(storage)) return;
  const key = profileProvenanceKey(layer, filename, isolation);
  const raw = JSON.stringify({ provenance });
  if (storage) await storage.writeFile(key, raw);
  else {
    await fs.mkdir(path.dirname(path.join(dataDir, key)), { recursive: true });
    await fs.writeFile(path.join(dataDir, key), raw, "utf8");
  }
}

export function profileEvidenceForStorage(provenance: EvidenceEnvelope, storage?: StorageAdapter): EvidenceEnvelope {
  return pureRowfs(storage) ? {
    ...provenance, status: "unverified", evidence_level: "unknown",
    issues: [...new Set([...provenance.issues, "sidecar_unavailable"])],
  } : provenance;
}
