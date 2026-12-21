/**
 * Shared L1 candidate recall: text → top-K L1 hits.
 *
 * Used by memory_search (cross-session filter) and l1_dedup (session-scoped
 * filter). Callers own isolation / topK / query; this module only decides
 * native-hybrid vs FTS ∥ client-vector, then RRF-merges dual-path results.
 *
 * Native hybrid (TCVDB dense+sparse) is attempted before any client-embed
 * gate so NoopEmbeddingService does not block server-side search.
 */

import type { IMemoryStore, IsolationFilter, L1FtsResult, L1SearchResult } from "../store/types.js";
import { rowMatchesIsolation } from "../store/isolation.js";
import { readProvenance, type EvidenceEnvelope, type SourceRef } from "../provenance/contract.js";
import { buildFtsQuery } from "../store/tokenize.js";
import { hasClientEmbedding, type EmbeddingService } from "../store/embedding.js";
import type { Logger } from "../types.js";

const DEFAULT_TAG = "[memory-tdai][l1-candidate-recall]";

/** Standard RRF constant from the original RRF paper. */
const RRF_K = 60;

export type L1RecallStrategy = "hybrid" | "embedding" | "fts" | "none";

export interface RecallL1CandidatesParams {
  query: string;
  topK: number;
  vectorStore: IMemoryStore;
  embeddingService?: EmbeddingService;
  logger?: Logger;
  filter?: IsolationFilter;
  /** Precomputed query vector; skips embed() on the client-vector path. */
  queryEmbedding?: Float32Array;
  embeddingTimeoutMs?: number;
  /** Log prefix so search/dedup keep their existing tag in logs. */
  logTag?: string;
  /** Review-only escape hatch. Default recall never exposes candidate lifecycle states. */
  includeCandidates?: boolean;
  /** Injectable clock for deterministic expiry checks. */
  now?: Date | string;
}

export interface RecallL1CandidatesResult {
  hits: L1SearchResult[];
  strategy: L1RecallStrategy;
}

export interface L1RecallPolicy {
  includeCandidates?: boolean;
  filter?: IsolationFilter;
  now?: Date | string;
}

function metadataObject(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown> : {};
  } catch { return {}; }
}

function lifecycleStatus(meta: Record<string, unknown>): string | undefined {
  const publication = meta.publication && typeof meta.publication === "object"
    ? meta.publication as Record<string, unknown> : undefined;
  const value = meta.publication_status ?? meta.publication_state ?? meta.lifecycle_status
    ?? publication?.status ?? publication?.state;
  return typeof value === "string" ? value.toLowerCase() : undefined;
}

function expiry(meta: Record<string, unknown>): number | undefined {
  const publication = meta.publication && typeof meta.publication === "object"
    ? meta.publication as Record<string, unknown> : undefined;
  for (const value of [meta.expires_at, meta.expiry, meta.valid_until, meta.effective_until,
    publication?.expires_at, publication?.valid_until, publication?.effective_until]) {
    if (value === undefined || value === null || value === "") continue;
    const ms = typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : NaN;
    if (Number.isFinite(ms)) return ms;
  }
  return undefined;
}

function sourceKey(refs: SourceRef[]): string {
  return refs.filter((ref) => ref.relation === "evidence").map((ref) => `${ref.layer}:${ref.id}`)
    .sort().join("|");
}

function sameScope(value: string | null, expected: string | undefined): boolean {
  return expected === undefined || value === null || value === expected;
}

function evidenceScopeAllowed(hit: L1SearchResult, filter?: IsolationFilter): boolean {
  const provenance = readProvenance(metadataObject(hit.metadata_json), hit.content);
  // Legacy/unassigned rows have no tenant-bearing evidence to contradict the
  // caller. Keep them readable in standalone recall; fully attributed rows
  // still require the strict isolation check below.
  if (!provenance.source_refs.length && !hit.team_id && !hit.user_id && !hit.agent_id) return true;
  if (!rowMatchesIsolation(hit, filter)) return false;
  if (!provenance.source_refs.length) return true;
  for (const scope of [provenance.scope, ...provenance.source_refs.map((ref) => ref.scope)]) {
    if (!sameScope(scope.team_id, hit.team_id) || !sameScope(scope.agent_id, hit.agent_id)) return false;
    if (filter && (!sameScope(scope.team_id, filter.teamId) || !sameScope(scope.user_id, filter.userId)
      || !sameScope(scope.agent_id, filter.agentId) || !sameScope(scope.session_id, filter.sessionId)
      || !sameScope(scope.task_id, filter.taskId))) return false;
  }
  return true;
}

/** Filter lifecycle/expiry/scope and deduplicate records sharing the same evidence. */
export function filterL1RecallHits(hits: L1SearchResult[], policy: L1RecallPolicy = {}): L1SearchResult[] {
  const nowMs = policy.now === undefined ? Date.now() : typeof policy.now === "string"
    ? Date.parse(policy.now) : policy.now.getTime();
  const eligible = hits.filter((hit) => {
    const meta = metadataObject(hit.metadata_json);
    const status = lifecycleStatus(meta);
    if (!policy.includeCandidates && status && !["published", "active", "current"].includes(status)) return false;
    const expires = expiry(meta);
    if (expires !== undefined && (!Number.isFinite(nowMs) || expires <= nowMs)) return false;
    return evidenceScopeAllowed(hit, policy.filter);
  });
  const deduped = new Map<string, L1SearchResult>();
  for (const hit of eligible) {
    const provenance = readProvenance(metadataObject(hit.metadata_json), hit.content);
    const key = sourceKey(provenance.source_refs) || `record:${hit.record_id}`;
    const current = deduped.get(key);
    if (!current) { deduped.set(key, hit); continue; }
    const currentProv = readProvenance(metadataObject(current.metadata_json), current.content);
    const currentTime = Date.parse(current.timestamp_end || current.timestamp_start || "") || 0;
    const hitTime = Date.parse(hit.timestamp_end || hit.timestamp_start || "") || 0;
    const keepHit = (hit.version ?? 0) > (current.version ?? 0)
      || ((hit.version ?? 0) === (current.version ?? 0) && hitTime > currentTime)
      || ((hit.version ?? 0) === (current.version ?? 0) && hitTime === currentTime && hit.score > current.score);
    const mergedRefs = [...currentProv.source_refs, ...provenance.source_refs]
      .filter((ref, index, all) => all.findIndex((other) => JSON.stringify(other) === JSON.stringify(ref)) === index);
    const retained = keepHit ? hit : current;
    if (mergedRefs.length > 0) {
      const retainedProv = readProvenance(metadataObject(retained.metadata_json), retained.content);
      retained.metadata_json = JSON.stringify({ ...metadataObject(retained.metadata_json), provenance: {
        ...retainedProv, source_refs: mergedRefs,
      } satisfies EvidenceEnvelope });
    }
    deduped.set(key, retained);
  }
  return [...deduped.values()].sort((a, b) => {
    const score = b.score - a.score;
    if (score !== 0) return score;
    const time = (Date.parse(b.timestamp_end || b.timestamp_start || "") || 0)
      - (Date.parse(a.timestamp_end || a.timestamp_start || "") || 0);
    return time !== 0 ? time : (b.version ?? 0) - (a.version ?? 0);
  });
}

export async function recallL1Candidates(
  params: RecallL1CandidatesParams,
): Promise<RecallL1CandidatesResult> {
  const {
    query,
    topK,
    vectorStore,
    embeddingService,
    logger,
    filter,
    queryEmbedding,
    embeddingTimeoutMs,
  } = params;
  const tag = params.logTag ?? DEFAULT_TAG;
  const candidateTopK = Math.max(topK, topK * 3);

  if (!query || query.trim().length === 0 || topK <= 0) {
    return { hits: [], strategy: "none" };
  }

  try {
    if (vectorStore.getCapabilities?.().nativeBm25Search) {
      const results = filter
        ? await vectorStore.searchL1Fts(query, candidateTopK, filter)
        : await vectorStore.searchL1Fts(query, candidateTopK);
      const hits = filterL1RecallHits(results.map(toL1Hit), { filter, includeCandidates: params.includeCandidates, now: params.now });
      return { hits: hits.slice(0, topK), strategy: "fts" };
    }

    if (hasNativeL1Hybrid(vectorStore)) {
      logger?.debug?.(`${tag} [native-hybrid] Single-call hybrid search...`);
      const results = await vectorStore.searchL1Hybrid!(
        filter ? { query, topK: candidateTopK, filter } : { query, topK: candidateTopK },
      );
      const hits = filterL1RecallHits(results, { filter, includeCandidates: params.includeCandidates, now: params.now });
      return { hits: hits.slice(0, topK), strategy: "hybrid" };
    }

  const hasEmbedding = hasClientEmbedding(embeddingService);
  const hasFts = vectorStore.isFtsAvailable();

  if (!hasEmbedding && !hasFts) {
    return { hits: [], strategy: "none" };
  }

  const [ftsHits, vecHits] = await Promise.all([
    recallFts(query, candidateTopK, vectorStore, hasFts, filter, logger, tag),
    recallVector(
      query,
      candidateTopK,
      vectorStore,
      hasEmbedding ? embeddingService : undefined,
      filter,
      queryEmbedding,
      embeddingTimeoutMs,
      logger,
      tag,
    ),
  ]);

  const ftsOk = ftsHits.length > 0;
  const vecOk = vecHits.length > 0;
  let strategy: L1RecallStrategy;
  if (ftsOk && vecOk) {
    strategy = "hybrid";
  } else if (vecOk) {
    strategy = "embedding";
  } else if (ftsOk) {
    strategy = "fts";
  } else {
    logger?.debug?.(`${tag} Both search paths returned 0 results`);
    return { hits: [], strategy: hasEmbedding ? "embedding" : "fts" };
  }

  if (strategy === "hybrid") {
    const merged = rrfMergeL1Hits(ftsHits, vecHits);
    logger?.debug?.(
      `${tag} [hybrid] RRF merged: fts=${ftsHits.length}, vec=${vecHits.length} → ${merged.length} unique`,
    );
    return { hits: filterL1RecallHits(merged, { filter, includeCandidates: params.includeCandidates, now: params.now }).slice(0, topK), strategy };
  }

  return { hits: filterL1RecallHits(ftsOk ? ftsHits : vecHits, { filter, includeCandidates: params.includeCandidates, now: params.now }).slice(0, topK), strategy };
  } catch (err) {
    logger?.warn?.(`${tag} bounded recall failure: ${err instanceof Error ? err.message : String(err)}`);
    return { hits: [], strategy: "none" };
  }
}

function hasNativeL1Hybrid(store: IMemoryStore): boolean {
  return (
    typeof store.getCapabilities === "function" &&
    !!store.getCapabilities().nativeHybridSearch &&
    typeof store.searchL1Hybrid === "function"
  );
}

function toL1Hit(r: L1SearchResult | L1FtsResult): L1SearchResult {
  return {
    record_id: r.record_id,
    content: r.content,
    type: r.type,
    priority: r.priority,
    scene_name: r.scene_name,
    score: r.score,
    timestamp_str: r.timestamp_str,
    timestamp_start: r.timestamp_start,
    timestamp_end: r.timestamp_end,
    version: r.version ?? 0,
    session_key: r.session_key,
    session_id: r.session_id,
    team_id: r.team_id,
    task_id: r.task_id,
    user_id: r.user_id,
    agent_id: r.agent_id,
    metadata_json: r.metadata_json,
  };
}

function rrfMergeL1Hits(...lists: L1SearchResult[][]): L1SearchResult[] {
  const map = new Map<string, { item: L1SearchResult; rrfScore: number }>();

  for (const list of lists) {
    for (let rank = 0; rank < list.length; rank++) {
      const item = list[rank];
      const score = 1 / (RRF_K + rank + 1);
      const existing = map.get(item.record_id);
      if (existing) {
        existing.rrfScore += score;
      } else {
        map.set(item.record_id, { item, rrfScore: score });
      }
    }
  }

  return [...map.values()]
    .sort((a, b) => b.rrfScore - a.rrfScore)
    .map(({ item, rrfScore }) => ({ ...item, score: rrfScore }));
}

async function recallFts(
  query: string,
  topK: number,
  vectorStore: IMemoryStore,
  hasFts: boolean,
  filter: IsolationFilter | undefined,
  logger: Logger | undefined,
  tag: string,
): Promise<L1SearchResult[]> {
  if (!hasFts) return [];
  try {
    const ftsQuery = buildFtsQuery(query);
    if (!ftsQuery) {
      logger?.debug?.(`${tag} [hybrid-fts] No usable FTS tokens from query`);
      return [];
    }
    logger?.debug?.(`${tag} [hybrid-fts] FTS5 query: "${ftsQuery}"`);
    const ftsResults = filter
      ? await vectorStore.searchL1Fts(ftsQuery, topK, filter)
      : await vectorStore.searchL1Fts(ftsQuery, topK);
    logger?.debug?.(`${tag} [hybrid-fts] FTS5 returned ${ftsResults.length} candidates`);
    return ftsResults.map(toL1Hit);
  } catch (err) {
    logger?.warn?.(
      `${tag} [hybrid-fts] FTS5 search failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`,
    );
    return [];
  }
}

async function recallVector(
  query: string,
  topK: number,
  vectorStore: IMemoryStore,
  embeddingService: EmbeddingService | undefined,
  filter: IsolationFilter | undefined,
  queryEmbedding: Float32Array | undefined,
  embeddingTimeoutMs: number | undefined,
  logger: Logger | undefined,
  tag: string,
): Promise<L1SearchResult[]> {
  if (!hasClientEmbedding(embeddingService) && !(queryEmbedding && queryEmbedding.length > 0)) {
    return [];
  }
  try {
    let vec = queryEmbedding && queryEmbedding.length > 0 ? queryEmbedding : undefined;
    if (!vec) {
      logger?.debug?.(`${tag} [hybrid-vec] Generating query embedding...`);
      vec = embeddingTimeoutMs != null
        ? await embeddingService!.embed(query, { timeoutMs: embeddingTimeoutMs })
        : await embeddingService!.embed(query);
    }
    if (!vec || vec.length === 0) {
      logger?.debug?.(`${tag} [hybrid-vec] Empty query embedding, skipping vector path`);
      return [];
    }
    logger?.debug?.(
      `${tag} [hybrid-vec] Embedding OK, dims=${vec.length}, searching top-${topK}...`,
    );
    const vecResults = filter
      ? await vectorStore.searchL1Vector(vec, topK, query, filter)
      : await vectorStore.searchL1Vector(vec, topK, query);
    logger?.debug?.(`${tag} [hybrid-vec] Vector search returned ${vecResults.length} candidates`);
    return vecResults.map(toL1Hit);
  } catch (err) {
    logger?.warn?.(
      `${tag} [hybrid-vec] Embedding search failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`,
    );
    return [];
  }
}
