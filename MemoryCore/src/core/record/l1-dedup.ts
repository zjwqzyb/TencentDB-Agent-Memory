/**
 * L1 Memory Conflict Detection (Batch Mode): decides how to handle multiple new
 * memories against existing records in a single LLM call.
 *
 * Candidate recall uses the same strategy as memory_search (native hybrid, else
 * FTS ∥ client-vector + RRF). Isolation stays session-scoped via IsolationFilter;
 * search's cross-session filter is not reused.
 *
 * If neither FTS, client embedding, nor native hybrid is available, conflict
 * detection is skipped — all memories go straight to store.
 *
 * Two-phase approach:
 * 1. Candidate search per new memory (fast, no LLM)
 * 2. Batch LLM judgment on all new memories + their candidate pools (single call)
 */

import type { MemoryPromptMode } from "../../config.js";
import type { ExtractedMemory, MemoryRecord, DedupDecision } from "./l1-writer.js";
import { formatBatchConflictPrompt, getConflictDetectionSystemPrompt } from "../prompts/l1-dedup.js";
import type { CandidateMatch } from "../prompts/l1-dedup.js";
import { CleanContextRunner } from "../../utils/clean-context-runner.js";
import { sanitizeJsonForParse } from "../../utils/sanitize.js";
import { rowMatchesIsolation, type IMemoryStore, type IsolationFilter } from "../store/types.js";
import { hasClientEmbedding, type EmbeddingService } from "../store/embedding.js";
import type { LLMRunner, Logger, TraceContext } from "../types.js";
import { buildTraceParams } from "../types.js";
import { recallL1Candidates } from "../tools/l1-candidate-recall.js";
import { queryMemoryRecords } from "./l1-reader.js";
import { readProvenance } from "../provenance/contract.js";
import { assessL1Merge } from "./l1-merge-policy.js";
import { l1RevisionToken, L1CommitError } from "./l1-commit.js";

const TAG = "[memory-tdai][l1-dedup]";

// ============================
// Core function (batch mode)
// ============================

/**
 * Batch conflict detection: compare all new memories against existing records
 * in a single LLM call.
 *
 * Candidate recall strategy:
 * 1. Native hybrid (TCVDB dense+sparse) when the store advertises it
 * 2. Otherwise FTS ∥ client-vector in parallel, RRF-merged (same as memory_search)
 * 3. Skip conflict detection entirely — all memories go straight to "store"
 *
 * Isolation is the caller's `filter` (production extraction is session-scoped).
 * Do not reuse search's cross-session isolation here.
 *
 * @param memories - Newly extracted memories (with record_id)
 * @param config - OpenClaw config (for LLM access)
 * @param logger - Optional logger
 * @param model - Optional model override
 * @param vectorStore - Optional vector store for candidate recall
 * @param embeddingService - Optional embedding service for computing query vectors
 * @param conflictRecallTopK - Top-K candidates to recall per new memory (default: 5)
 * @returns Array of dedup decisions, one per new memory
 */
export async function batchDedup(params: {
  memories: Array<ExtractedMemory & { record_id: string }>;
  config: unknown;
  logger?: Logger;
  model?: string;
  /** Prompt family for conflict detection (default: chat). */
  promptMode?: MemoryPromptMode;
  /** Vector store for cosine similarity candidate recall */
  vectorStore?: IMemoryStore;
  /** Embedding service for computing query vectors */
  embeddingService?: EmbeddingService;
  /** Top-K candidates per new memory (default: 5) */
  conflictRecallTopK?: number;
  /** Override embedding timeout for capture-path calls (milliseconds) */
  embeddingTimeoutMs?: number;
  /** Host-neutral LLM runner — when provided, used instead of CleanContextRunner. */
  llmRunner?: LLMRunner;
  /** Isolation filter applied to candidate recall so dedup never crosses tenants. */
  filter?: IsolationFilter;
  /** langfuse 上报身份四元组（team/user/agent/session），透传给 llmRunner。 */
  traceContext?: TraceContext;
}): Promise<DedupDecision[]> {
  const { memories, config, logger, model, promptMode = "chat", vectorStore, embeddingService, llmRunner, filter, traceContext } = params;
  const topK = params.conflictRecallTopK ?? 5;

  if (memories.length === 0) {
    return [];
  }

  const storeAll = () =>
    memories.map((m) => ({
      record_id: m.record_id,
      action: "store" as const,
      target_ids: [],
    }));

  // Determine what recall capabilities are available
  const hasVectorData = !!vectorStore && (await vectorStore.countL1()) > 0;
  const hasFts = vectorStore?.isFtsAvailable() ?? false;
  const nativeHybrid = !!(
    vectorStore &&
    typeof vectorStore.getCapabilities === "function" &&
    vectorStore.getCapabilities().nativeHybridSearch &&
    typeof vectorStore.searchL1Hybrid === "function"
  );

  // Fast path: no recall capability at all → skip dedup
  if (!hasVectorData && !hasFts && !nativeHybrid) {
    logger?.debug?.(`${TAG} No vector data and no FTS available, skipping conflict detection for ${memories.length} memories`);
    return storeAll();
  }

  // D8: a keyword-only backend (e.g. Mongo/mongot BM25) reports vectorSearch=false
  // via capabilities — don't waste embed calls on a store that cannot vector-search;
  // the shared recall helper then degrades to the FTS leg. `?? true` keeps legacy
  // stores that predate the capability surface on the vector path.
  const vectorCapable = (
    typeof vectorStore?.getCapabilities === "function"
      ? vectorStore.getCapabilities().vectorSearch
      : undefined
  ) ?? true;

  // Phase 1: Find candidates — unified hybrid recall (native-hybrid, else
  // FTS ∥ client-vector RRF via recallL1Candidates). A keyword-only store
  // (vectorCapable=false) or a Noop embedding service degrades to the FTS leg
  // inside the shared helper; vector failures are non-fatal there.
  logger?.debug?.(`${TAG} Using hybrid candidate recall (topK=${topK})`);
  const matches = await findCandidates(memories, vectorStore!, vectorCapable ? embeddingService : undefined, topK, logger, params.embeddingTimeoutMs, filter, hasVectorData);

  // Check if any memory has candidates
  const hasAnyCandidates = matches.some((m) => m.candidates.length > 0);

  if (!hasAnyCandidates) {
    logger?.debug?.(`${TAG} No similar records found for any memory, all will be stored`);
    return matches.map((match) => ({ record_id: match.newMemory.record_id, action: "store" as const, target_ids: [],
      ...(match.safetyIssue ? { safety_reason: match.safetyIssue, conflict: true } : {}) }));
  }

  // Phase 2: Batch LLM judgment
  return runLlmJudgment(matches, memories, config, logger, model, promptMode, llmRunner, traceContext);
}

/**
 * Phase 2: Run batch LLM judgment on candidate matches.
 */
async function runLlmJudgment(
  matches: CandidateMatch[],
  memories: Array<ExtractedMemory & { record_id: string }>,
  config: unknown,
  logger: Logger | undefined,
  model: string | undefined,
  promptMode: MemoryPromptMode,
  llmRunner?: LLMRunner,
  traceContext?: TraceContext,
): Promise<DedupDecision[]> {
  logger?.debug?.(`${TAG} Running batch conflict detection for ${memories.length} memories (promptMode=${promptMode})`);

  try {
    const userPrompt = formatBatchConflictPrompt(matches);
    const systemPrompt = getConflictDetectionSystemPrompt(promptMode);
    let result: string;

    // langfuse trace 语义：见 l1-extractor.ts 里的说明。dedup 是 L1 的子步骤，
    // 用独立 name 便于在 UI 上区分 "抽取阶段" vs "去重判定阶段"。
    const traceParams = buildTraceParams("memory.l1-dedup", traceContext);

    if (llmRunner) {
      // Use the host-neutral LLMRunner interface
      result = await llmRunner.run({
        prompt: userPrompt,
        systemPrompt,
        taskId: "l1-conflict-detection",
        timeoutMs: 180_000,
        ...traceParams,
      });
    } else {
      // Fallback: create CleanContextRunner (OpenClaw path)
      const runner = new CleanContextRunner({
        config,
        modelRef: model,
        enableTools: false,
        logger,
      });

      result = await runner.run({
        prompt: userPrompt,
        systemPrompt,
        taskId: "l1-conflict-detection",
        timeoutMs: 180_000,
        ...traceParams,
      });
    }

    const decisions = parseBatchResult(result, matches, logger);
    return decisions;
  } catch (err) {
    logger?.warn?.(
      `${TAG} Batch conflict detection failed, defaulting all to store: ${err instanceof Error ? err.message : String(err)}`,
    );
    return memories.map((m) => ({
      record_id: m.record_id,
      action: "store" as const,
      target_ids: [],
      safety_reason: "judgment_failed_keep_separate",
      conflict: true,
    }));
  }
}

// ============================
// Candidate recall
// ============================

/** Restore a complete snapshot for CAS; search hits lack created/updated timestamps. */
function matchesFilter(record: MemoryRecord, filter: IsolationFilter): boolean {
  return rowMatchesIsolation({ team_id: record.teamId, user_id: record.userId, agent_id: record.agentId,
    session_id: record.sessionId, task_id: record.taskId, session_key: record.sessionKey }, filter);
}

function recallFilter(memory: ExtractedMemory, filter: IsolationFilter | undefined): IsolationFilter | null {
  const scope = readProvenance(memory.metadata, memory.content).scope;
  if (!scope.team_id || !scope.user_id || !scope.agent_id || !scope.session_id) return null;
  // Dedup always narrows to the input session/task, even when writer sharing is authorized.
  // A caller that deliberately recalled an external session must still supply explicit candidates
  // to the writer and its whitelist; there is no automatic team-wide conflict scan.
  const result: IsolationFilter = { ...filter, teamId: scope.team_id, userId: scope.user_id,
    agentId: scope.agent_id, sessionId: scope.session_id, taskId: scope.task_id ?? "" };
  for (const field of ["teamId", "userId", "agentId", "sessionId", "taskId"] as const) {
    if (filter?.[field] !== undefined && filter[field] !== result[field]) return null;
  }
  return result;
}

/**
 * Hybrid candidate recall (aligned with memory_search):
 * batch-embed when a client embedder exists, then per-memory recallL1Candidates
 * (native hybrid, else FTS ∥ vector + RRF). Exclude self-batch IDs afterwards.
 */
async function findCandidates(
  memories: Array<ExtractedMemory & { record_id: string }>,
  vectorStore: IMemoryStore,
  embeddingService: EmbeddingService | undefined,
  topK: number,
  logger: Logger | undefined,
  embeddingTimeoutMs: number | undefined,
  filter: IsolationFilter | undefined,
  hasVectorData: boolean,
): Promise<CandidateMatch[]> {
  const newRecordIds = new Set(memories.map((m) => m.record_id));
  const nativeHybrid = !!(
    typeof vectorStore.getCapabilities === "function" &&
    vectorStore.getCapabilities().nativeHybridSearch &&
    typeof vectorStore.searchL1Hybrid === "function"
  );

  let queryEmbeddings: Float32Array[] | undefined;
  let vectorSvc = embeddingService;
  if (hasClientEmbedding(embeddingService) && !nativeHybrid) {
    if (hasVectorData) {
      try {
        queryEmbeddings = await embeddingService.embedBatch(
          memories.map((m) => m.content),
          embeddingTimeoutMs ? { timeoutMs: embeddingTimeoutMs } : undefined,
        );
      } catch (err) {
        logger?.warn?.(
          `${TAG} embedBatch failed (non-fatal, FTS may still run): ${err instanceof Error ? err.message : String(err)}`,
        );
        vectorSvc = undefined;
      }
    } else {
      vectorSvc = undefined;
    }
  }

  const recallTopK = topK + memories.length;
  const matches: CandidateMatch[] = [];

  for (let i = 0; i < memories.length; i++) {
    const mem = memories[i];
    const effectiveFilter = recallFilter(mem, filter);
    if (!effectiveFilter) { matches.push({ newMemory: mem, candidates: [], safetyIssue: "unknown_or_conflicting_recall_scope" }); continue; }
    const recalled = await recallL1Candidates({
      query: mem.content,
      topK: recallTopK,
      vectorStore,
      embeddingService: vectorSvc,
      logger,
      filter: effectiveFilter,
      queryEmbedding: queryEmbeddings?.[i],
      embeddingTimeoutMs,
      logTag: TAG,
    });

    const ids = [...new Set(recalled.hits.filter((r) => !newRecordIds.has(r.record_id)
      && rowMatchesIsolation(r, effectiveFilter)).map((r) => r.record_id))].slice(0, topK);
    const hydrated: MemoryRecord[] = [];
    try {
      for (let offset = 0; offset < ids.length; offset += 20) {
        hydrated.push(...await queryMemoryRecords(vectorStore, { ...effectiveFilter, strict: true, recordIds: ids.slice(offset, offset + 20) }, logger));
      }
    } catch (err) {
      logger?.warn?.(`${TAG} Candidate snapshot read failed; retaining all facts: ${err instanceof Error ? err.message : String(err)}`);
      throw new L1CommitError("candidate_snapshot_read_failed");
    }
    const candidates = ids.flatMap((id) => {
      const found = hydrated.filter((record) => record.id === id);
      return found.length === 1 && matchesFilter(found[0], effectiveFilter) ? found : [];
    });

    matches.push({ newMemory: mem, candidates });
  }

  // Separate recalls may observe different revisions of the same ID. Never render
  // one snapshot in the unified pool and authorize another under the same ID.
  const snapshots = new Map<string, string>();
  const ambiguous = new Set<string>();
  for (const match of matches) for (const candidate of match.candidates) {
    const token = l1RevisionToken(candidate);
    if (snapshots.has(candidate.id) && snapshots.get(candidate.id) !== token) ambiguous.add(candidate.id);
    snapshots.set(candidate.id, token);
  }
  for (const match of matches) {
    if (match.candidates.some((candidate) => ambiguous.has(candidate.id))) match.safetyIssue = "candidate_snapshot_changed";
    match.candidates = match.candidates.filter((candidate) => !ambiguous.has(candidate.id));
  }

  logger?.debug?.(
    `${TAG} Candidate recall: ${matches.map((m) => `${m.newMemory.record_id}→${m.candidates.length}`).join(", ")}`,
  );

  return matches;
}

// ============================
// Result parsing
// ============================

/** Validate a model proposal against each new memory's actual, authorized snapshot. */
export function parseBatchResult(
  raw: string,
  matches: CandidateMatch[],
  logger?: Logger,
): DedupDecision[] {
  const memories = matches.map((match) => match.newMemory);
  const fallback = (memory: typeof memories[number], reason: string): DedupDecision => ({
    record_id: memory.record_id, action: "store", target_ids: [], safety_reason: reason, conflict: true,
  });
  try {
    const stripped = raw.replace(/<think>[\s\S]*?<\/think>\s*/g, "");
    const cleaned = stripped.trim().replace(/^```(?:json)?\s*\n?/, "").replace(/\n?```\s*$/, "");
    const arrayMatch = cleaned.match(/\[[\s\S]*\]/);
    if (!arrayMatch) return memories.map((memory) => fallback(memory, "missing_decision_array"));
    const parsed: unknown = JSON.parse(sanitizeJsonForParse(arrayMatch[0]));
    if (!Array.isArray(parsed)) return memories.map((memory) => fallback(memory, "invalid_decision_array"));
    const proposals = new Map<string, Array<Record<string, unknown>>>();
    const legalIds = new Set(memories.map((memory) => memory.record_id));
    const consumers = new Map<string, Set<string>>();
    for (const item of parsed) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const proposal = item as Record<string, unknown>;
      if (typeof proposal.record_id !== "string" || !legalIds.has(proposal.record_id)) continue;
      const list = proposals.get(proposal.record_id) ?? [];
      list.push(proposal); proposals.set(proposal.record_id, list);
    }
    for (const [recordId, own] of proposals) {
      const match = matches.find((match) => match.newMemory.record_id === recordId)!;
      // Exact duplicate suppression does not depend on the model agreeing to dedup.
      if (own.length === 1 && own[0].action === "store" && !match.safetyIssue) {
        const exact = match.candidates.filter((target) => target.content === match.newMemory.content
          && assessL1Merge(match.newMemory, [target], { record_id: recordId, action: "merge", target_ids: [target.id] }).action !== "store");
        if (exact.length) own[0] = { record_id: recordId, action: "merge", target_ids: exact.map((target) => target.id),
          merged_content: match.newMemory.content };
      }
      const legalTargets = new Set(match.candidates.map((target) => target.id));
      for (const proposal of own) {
        if (["merge", "update", "skip"].includes(String(proposal.action)) && Array.isArray(proposal.target_ids)) {
          for (const id of proposal.target_ids) {
            if (typeof id !== "string" || !legalTargets.has(id)) continue;
            const owners = consumers.get(id) ?? new Set<string>();
            owners.add(recordId); consumers.set(id, owners);
          }
        }
      }
    }
    return matches.map(({ newMemory: memory, candidates, safetyIssue }) => {
      if (safetyIssue) return fallback(memory, safetyIssue);
      const own = proposals.get(memory.record_id) ?? [];
      if (memories.filter((item) => item.record_id === memory.record_id).length !== 1) return fallback(memory, "duplicate_input_record_id");
      if (own.length !== 1) return fallback(memory, own.length ? "duplicate_model_decision" : "missing_model_decision");
      const proposal = own[0];
      if (!["store", "update", "merge", "skip"].includes(String(proposal.action))) return fallback(memory, "invalid_model_action");
      if (proposal.target_ids !== undefined && (!Array.isArray(proposal.target_ids)
          || proposal.target_ids.some((id) => typeof id !== "string" || !id))) return fallback(memory, "malformed_target_ids");
      const targetIds = (proposal.target_ids ?? []) as string[];
      if (new Set(targetIds).size !== targetIds.length) return fallback(memory, "duplicate_target_ids");
      if (proposal.action === "store") return { record_id: memory.record_id, action: "store", target_ids: [],
        safety_reason: candidates.length ? "unresolved_candidate_conflict" : "new_information", conflict: candidates.length > 0 };
      const targets = targetIds.flatMap((id) => candidates.filter((candidate) => candidate.id === id));
      if (targets.length !== targetIds.length || targetIds.some((id) => candidates.filter((target) => target.id === id).length !== 1)) {
        return fallback(memory, "target_outside_own_candidates");
      }
      if (targetIds.some((id) => (consumers.get(id)?.size ?? 0) > 1)) return fallback(memory, "target_consumed_multiple_times");
      const decision: DedupDecision = {
        record_id: memory.record_id, action: proposal.action as DedupDecision["action"], target_ids: targetIds,
        merged_content: typeof proposal.merged_content === "string" ? proposal.merged_content : undefined,
      };
      const assessment = assessL1Merge(memory, targets, decision);
      if (assessment.action === "store") return fallback(memory, assessment.reason);
      // Runtime fields are derived from snapshots, never copied from model output.
      const sameBody = targets.every((target) => target.content === memory.content);
      return { ...decision, action: assessment.action, safety_reason: assessment.reason, conflict: assessment.conflict,
        expected_targets: targets.map((target) => ({ id: target.id, token: l1RevisionToken(target) })),
        merged_content: assessment.action === "skip" ? undefined : sameBody ? memory.content : decision.merged_content,
        merged_type: memory.type,
        // Preserve the incoming extraction's importance. Dedup cannot promote global authority (-1).
        merged_priority: memory.priority,
        merged_timestamps: [...new Set([memory, ...targets].flatMap((item) => readProvenance(item.metadata, item.content)
          .source_refs.filter((ref) => ref.relation === "evidence").map((ref) => ref.event_time).filter((time): time is string => !!time)))].sort(),
      };
    });
  } catch (err) {
    logger?.warn?.(`${TAG} Failed to parse conflict detection result: ${err instanceof Error ? err.message : String(err)}`);
    return memories.map((memory) => fallback(memory, "invalid_model_json"));
  }
}
