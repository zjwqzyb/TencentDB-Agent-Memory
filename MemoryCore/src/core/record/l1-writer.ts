/**
 * L1 Memory Writer: writes extracted memories to JSONL files.
 *
 * File naming: records/YYYY-MM-DD.jsonl (daily shards, all sessions merged).
 * Each record includes sessionKey for traceability.
 *
 * Write strategy:
 * - JSONL is the append-only persistent store (source of truth for backup/recovery).
 * - VectorStore (SQLite) is the primary retrieval engine.
 * - On update/merge, old records are deleted from VectorStore in real-time;
 *   JSONL is append-only and cleaned up periodically by memory-cleaner.
 *
 * Supports store (append), update, merge, and skip operations.
 *
 * v3: Aligned with Kenty's prompt output format — 3 memory types (persona/episodic/instruction),
 * numeric priority, scene_name, source_message_ids, metadata, timestamps.
 */

import crypto from "node:crypto";
import { DEFAULT_ISOLATION_ID, type IMemoryStore } from "../store/types.js";
import type { EmbeddingService } from "../store/embedding.js";
import type { StorageAdapter } from "../storage/adapter.js";
import { StoragePaths } from "../storage/types.js";
import type { Logger } from "../types.js";
import { deriveProvenance, encodeMemoryMetadata, legacyProvenance, normalizeMemoryMetadata, readProvenance, sourceMessageIds } from "../provenance/contract.js";
import { queryMemoryRecords, readMemoryRecords } from "./l1-reader.js";
import { l1Hash, l1InputIdentity, l1RevisionToken, l1Scope, sameL1CommitRecord, L1CommitError, type L1CommitJournal } from "./l1-commit.js";
import { commitStorage, commitJournalKey, readCommitJournal, writeCommitJournal, completeL1Commit, withL1CommitLock } from "./l1-commit-storage.js";
import { assessL1Merge } from "./l1-merge-policy.js";

// ============================
// Types
// ============================

/** L1 memory types: chat-mode legacy types + code/work-mode team memory types. */
export type MemoryType =
  | "persona"
  | "episodic"
  | "instruction"
  | "work_fact"
  | "work_task"
  | "work_method"
  | "work_artifact";

/** Metadata for episodic memories (activity time range) */
export interface EpisodicMetadata {
  [key: string]: unknown;
  activity_start_time?: string; // ISO 8601
  activity_end_time?: string; // ISO 8601
}

/**
 * A persisted memory record in L1 JSONL files.
 *
 * v3 changes from v2:
 * - `importance: "high"|"medium"|"low"` → `priority: number` (0-100, -1 for strict global instructions)
 * - Added `scene_name`, `source_message_ids`, `metadata`, `timestamps`
 * - Removed `keywords` (will be rebuilt from content for search)
 * - MemoryType reduced from 4 to 3 (removed "preference", folded into "persona")
 */
export interface MemoryRecord {
  /** Unique ID for dedup updates */
  id: string;
  /** Memory content */
  content: string;
  /** Memory type: persona / episodic / instruction */
  type: MemoryType;
  /** Priority score: 0-100 (higher = more important), -1 = strict global instruction */
  priority: number;
  /** Scene name this memory belongs to */
  scene_name: string;
  /** Source message IDs that contributed to this memory */
  source_message_ids: string[];
  /** Type-specific metadata (e.g., activity_start_time for episodic) */
  metadata: EpisodicMetadata | Record<string, never>;
  /** Timestamp trail: all timestamps related to this memory (for merge history tracking) */
  timestamps: string[];
  /** Creation timestamp (ISO) */
  createdAt: string;
  /** Last update timestamp (ISO) */
  updatedAt: string;
  /** Monotonic version. New memories start at 1; update/merge increments by 1. */
  version?: number;
  /** Source session key (conversation channel identifier) */
  sessionKey: string;
  /** Source session ID (single conversation instance identifier) */
  sessionId: string;
  /** Optional task dimension for L0/L1 filtering. */
  taskId?: string;
  /**
   * Three-dim tenancy isolation (new in this branch).
   *
   * `userId` / `agentId` are mandatory for new writes once gateway-level
   * isolation enforcement is on, but kept optional on the type to avoid
   * breaking pre-isolation call sites and tests during rollout. The SQLite
   * upsert defaults them to '' if missing; the migration script backfills
   * existing rows with `__legacy__`.
   *
   * See `docs/l0l3-tenant-isolation-design.md`.
   */
  teamId?: string;
  userId?: string;
  agentId?: string;
}

/**
 * A memory as extracted by LLM (before dedup / persistence).
 * Matches the output format of Kenty's extraction prompt.
 */
export interface ExtractedMemory {
  content: string;
  type: MemoryType;
  priority: number;
  source_message_ids: string[];
  metadata: EpisodicMetadata | Record<string, never>;
  /** Scene name this memory was extracted in */
  scene_name: string;
}

export type DedupAction = "store" | "update" | "merge" | "skip";

/**
 * v3 batch dedup decision — one per new memory, aligned with Kenty's conflict detection prompt.
 *
 * Key changes:
 * - `targetId` → `target_ids` (array, supports multi-target merge/update)
 * - Added `merged_type`, `merged_priority`, `merged_timestamps` for cross-type merge
 */
export interface DedupDecision {
  /** Which new memory this decision is about */
  record_id: string;
  action: DedupAction;
  /** IDs of existing records to replace/remove (for update/merge) */
  target_ids: string[];
  /** Merged/updated content text (for update/merge) */
  merged_content?: string;
  /** Best type after merge (for update/merge, may differ from original) */
  merged_type?: MemoryType;
  /** Priority after merge (for update/merge) */
  merged_priority?: number;
  /** Union of all related timestamps (for update/merge) */
  merged_timestamps?: string[];
  /** Runtime safety verdict. Never trusted when read directly from model JSON. */
  safety_reason?: string;
  conflict?: boolean;
  expected_targets?: Array<{ id: string; token: string }>;
}

const TAG = "[memory-tdai][l1-writer]";

// ============================
// Core functions
// ============================

/**
 * Generate a unique memory ID.
 */
export function generateMemoryId(): string {
  return `m_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
}

/**
 * Write a memory record according to the dedup decision.
 *
 * - store: append new record
 * - update: remove target records + append updated record
 * - merge: remove target records + append merged record
 * - skip: do nothing
 *
 * v3: supports multi-target removal for update/merge.
 * v3.1: optional VectorStore + EmbeddingService for dual-write (JSONL + vector).
 */
export interface WriteMemoryParams {
  memory: ExtractedMemory;
  decision: DedupDecision;
  baseDir: string;
  sessionKey: string;
  sessionId?: string;
  taskId?: string;
  teamId?: string;
  userId?: string;
  agentId?: string;
  logger?: Logger;
  vectorStore?: IMemoryStore;
  embeddingService?: EmbeddingService;
  storage?: StorageAdapter;
  /** Internal, explicitly authorized same-owner session inventory. Never derived from model output. */
  sharedSessions?: ReadonlyArray<{ sessionId: string; sessionKey: string }>;
}

export async function writeMemory(params: WriteMemoryParams): Promise<MemoryRecord | null> {
  return withL1CommitLock(params.baseDir, !params.vectorStore, async () => writeMemoryLocked(params));
}

async function writeMemoryLocked(params: WriteMemoryParams): Promise<MemoryRecord | null> {
  const { memory, baseDir, logger, vectorStore, embeddingService } = params;
  let decision = { ...params.decision };
  const scope = l1Scope({ ...params, sessionId: params.sessionId || DEFAULT_ISOLATION_ID });
  const adapter = commitStorage(baseDir, params.storage);
  if (!vectorStore && adapter.getBackend().type !== "local") throw new L1CommitError("file_only_backend_requires_atomic_commit");
  const operationId = l1InputIdentity(memory, scope);
  const incomingEvidence = readProvenance(memory.metadata, memory.content);
  for (const [field, key] of [["team_id", "teamId"], ["user_id", "userId"], ["agent_id", "agentId"],
    ["session_id", "sessionId"], ["task_id", "taskId"]] as const) {
    if (incomingEvidence.scope[field] && incomingEvidence.scope[field] !== scope[key]) {
      throw new L1CommitError("incoming_scope_mismatch", operationId);
    }
  }
  const journalKey = commitJournalKey(scope, operationId);
  let journal = await readCommitJournal(adapter, journalKey);
  const matchesOwner = (r: MemoryRecord) => {
    const s = l1Scope(r);
    return s.teamId === scope.teamId && s.userId === scope.userId && s.agentId === scope.agentId && s.taskId === scope.taskId
      && ((s.sessionId === scope.sessionId && s.sessionKey === scope.sessionKey)
        || params.sharedSessions?.some((v) => v.sessionId === s.sessionId && v.sessionKey === s.sessionKey));
  };
  if (journal && (journal.operation_id !== operationId || l1Hash(journal.filter) !== l1Hash(scope))) {
    throw new L1CommitError("journal_identity_mismatch", operationId);
  }
  if (journal?.state === "committed") return journal.record;
  // A confirmed CAS conflict made no backend changes. A fresh decision may safely replan.
  if (journal?.state === "conflict") journal = null;

  if (!journal) {
    const requested = [...new Set(decision.target_ids)];
    let previousRecords: MemoryRecord[] = [];
    let targetReadFailed = false;
    if (requested.length) {
      try {
        const existing = vectorStore
          ? await queryMemoryRecords(vectorStore, { strict: true, recordIds: requested, teamId: scope.teamId, userId: scope.userId,
              agentId: scope.agentId, taskId: scope.taskId, ...(params.sharedSessions?.length ? {} : { sessionId: scope.sessionId, sessionKey: scope.sessionKey }) }, logger)
          : params.sharedSessions?.length
            ? (await Promise.all([scope, ...params.sharedSessions].map((s) => readMemoryRecords(s.sessionKey, baseDir, logger, adapter, { strict: true })))).flat()
            : await readMemoryRecords(scope.sessionKey, baseDir, logger, adapter, { strict: true });
        previousRecords = existing.filter((row) => requested.includes(row.id) && matchesOwner(row));
      } catch (err) {
        targetReadFailed = true;
        logger?.warn?.(`${TAG} Scoped predecessor read failed; no replacement: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (targetReadFailed) throw new L1CommitError("target_read_failed", operationId);
    const complete = !targetReadFailed && requested.length === previousRecords.length;
    const expected = decision.expected_targets;
    if (expected && previousRecords.some((r) => expected.find((e) => e.id === r.id)?.token !== l1RevisionToken(r))) {
      throw new L1CommitError("candidate_revision_changed", operationId);
    }
    // Aggregated provenance has a null envelope session but retains each source's
    // session. Only a caller-supplied inventory may authorize that lineage.
    const sessionInventory = params.sharedSessions?.length
      ? new Set([scope.sessionId, ...params.sharedSessions.map((s) => s.sessionId)]) : undefined;
    const authorizedSessions = sessionInventory && [memory, ...previousRecords].every((item) =>
      readProvenance(item.metadata, item.content).source_refs.every((ref) =>
        ref.scope.team_id === scope.teamId && ref.scope.user_id === scope.userId
        && ref.scope.agent_id === scope.agentId && (ref.scope.task_id || "") === scope.taskId
        && !!ref.scope.session_id && sessionInventory.has(ref.scope.session_id)))
      ? sessionInventory : undefined;
    const assessed = assessL1Merge(memory, previousRecords, decision, { authorizedSessions });
    let conflict = !!decision.conflict || assessed.conflict;
    let reason = decision.safety_reason || assessed.reason;
    if (!complete && ["update", "merge", "skip"].includes(decision.action)) {
      conflict = true; reason = targetReadFailed ? "target_read_failed" : "missing_target_lineage";
      decision = { ...decision, action: "store" };
    } else decision = { ...decision, action: assessed.action };
    if (decision.action === "skip") return null;
    const replacing = decision.action === "merge" || decision.action === "update";
    const targets = replacing ? previousRecords : [];
    if (targets.length && vectorStore && !vectorStore.commitL1Replacement) {
      throw new L1CommitError("atomic_replacement_unsupported", operationId);
    }
    const now = new Date().toISOString();
    // Only a policy-approved decision may rewrite text. Unsafe decisions preserve the incoming claim verbatim.
    const content = memory.content;
    const { l1_commit: _untrustedCommit, l1_conflict: _untrustedConflict, ...businessMetadata } = memory.metadata;
    let metadata = normalizeMemoryMetadata(encodeMemoryMetadata(businessMetadata, memory.source_message_ids), memory.content);
    let sourceIds = sourceMessageIds(metadata);
    if (replacing) {
      const current = readProvenance(metadata, memory.content);
      sourceIds = [...new Set([...sourceIds, ...targets.flatMap((r) => r.source_message_ids)])].sort();
      metadata = encodeMemoryMetadata({ ...metadata, provenance: deriveProvenance({ content,
        inputs: [current, ...targets.map((r) => readProvenance(r.metadata, r.content))],
        generation: current.generation, supersedes: targets.map((r) => r.id) }) }, sourceIds);
    }
    if (conflict) {
      const provenance = readProvenance(metadata, content);
      provenance.status = "unverified";
      provenance.issues = [...new Set([...provenance.issues, reason || "unresolved_merge_conflict"])];
      metadata = { ...metadata, provenance, l1_conflict: { status: "unresolved", reason,
        target_ids: previousRecords.map((r) => r.id) } };
    }
    // Event history comes from validated source evidence, never model timestamps or commit time.
    const timestamps = [...new Set(readProvenance(metadata, content).source_refs.map((r) => r.event_time)
      .filter((t): t is string => !!t))].sort();
    const stableEventId = l1Hash({ scope, sources: sourceIds });
    metadata = { ...metadata, l1_commit: { operation_id: operationId, journal_key: journalKey, event_id: stableEventId,
      previous_ids: targets.map((r) => r.id), action: decision.action, safety_reason: reason } };
    const record: MemoryRecord = { id: `l1_${operationId}`, content,
      type: memory.type,
      priority: replacing ? Math.min(memory.priority, ...targets.map((r) => r.priority)) : memory.priority,
      scene_name: memory.scene_name, source_message_ids: sourceIds, metadata, timestamps,
      createdAt: now, updatedAt: now, version: targets.length ? Math.max(...targets.map((r) => r.version ?? 0)) + 1 : 1,
      ...scope };
    // Do not permit a model proposal to overwrite an existing identity by claiming its ID.
    if (targets.some((r) => r.id === record.id)) throw new L1CommitError("replacement_reuses_target_id", operationId);
    journal = { schema_version: 1, operation_id: operationId, state: "prepared", record,
      previous_records: targets, expected_targets: targets.map((r) => ({ id: r.id, token: l1RevisionToken(r) })),
      filter: scope, recorded_at: now };
    await writeCommitJournal(adapter, journalKey, journal);
  }
  // A prepared journal is recovery evidence, never a durable sharing grant.
  // Recheck today's explicit inventory even when this operation was prepared
  // with a broader inventory before its outcome became unknown.
  const retrySessions = new Set([scope.sessionId, ...(params.sharedSessions ?? []).map((s) => s.sessionId)]);
  if (journal.previous_records.some((prior) => !matchesOwner(prior)
    || readProvenance(prior.metadata, prior.content).source_refs.some((ref) =>
      ref.scope.team_id !== scope.teamId || ref.scope.user_id !== scope.userId || ref.scope.agent_id !== scope.agentId
      || (ref.scope.task_id || "") !== scope.taskId || !ref.scope.session_id || !retrySessions.has(ref.scope.session_id)))) {
    throw new L1CommitError("retry_scope_not_authorized", operationId);
  }
  let record = journal.record;
  // Archive must succeed before destructive changes. Prepared entries remain invisible to JSONL readers.
  const shardDate = record.createdAt.slice(0, 10);
  const recordKey = StoragePaths.record(shardDate);
  const archive = await adapter.readFile(recordKey) ?? "";
  const alreadyArchived = archive.split("\n").some((line) => {
    try { const r = JSON.parse(line) as MemoryRecord; return r.id === record.id && sameL1CommitRecord(r, record); }
    catch { return false; }
  });
  if (!alreadyArchived) await adapter.appendFile(recordKey, (archive && !archive.endsWith("\n") ? "\n" : "") + JSON.stringify(record) + "\n");
  try {
    if (vectorStore) {
      let embedding: Float32Array | undefined;
      if (embeddingService) {
        try { embedding = await embeddingService.embed(record.content); }
        catch { logger?.warn?.(`${TAG} Embedding unavailable; committing metadata and FTS only`); }
      }
      if (vectorStore.commitL1Replacement) {
        const filter = journal.previous_records.some((r) => r.sessionId !== record.sessionId || r.sessionKey !== record.sessionKey)
          ? { teamId: scope.teamId, userId: scope.userId, agentId: scope.agentId, taskId: scope.taskId }
          : scope;
        const result = await vectorStore.commitL1Replacement({ record, embedding, expectedTargets: journal.expected_targets, filter });
        if (result.status === "conflict") {
          journal = { ...journal, state: "conflict", reason: result.reason || "cas_conflict" };
          await writeCommitJournal(adapter, journalKey, journal);
          throw new L1CommitError(journal.reason!, operationId);
        }
        if (result.status === "already_committed") {
          const persisted = (await queryMemoryRecords(vectorStore, { strict: true, recordIds: [record.id], ...scope }))[0];
          if (!persisted || !sameL1CommitRecord(persisted, record)) throw new L1CommitError("commit_readback_mismatch", operationId);
          const preparedToken = l1RevisionToken(record);
          record = persisted;
          journal = { ...journal, record };
          if (l1RevisionToken(persisted) !== preparedToken) await adapter.appendFile(recordKey, JSON.stringify(record) + "\n");
        }
      } else {
        if (journal.expected_targets.length) throw new L1CommitError("atomic_replacement_unsupported", operationId);
        const existing = (await queryMemoryRecords(vectorStore, { strict: true, recordIds: [record.id], ...scope })).filter((r) => r.id === record.id);
        if (existing.length && !sameL1CommitRecord(existing[0], record)) throw new L1CommitError("record_identity_conflict", operationId);
        if (!existing.length && !await vectorStore.upsertL1(record, embedding)) throw new L1CommitError("upsert_not_acknowledged", operationId);
      }
    } else {
      const existing = params.sharedSessions?.length
        ? (await Promise.all([scope, ...params.sharedSessions].map((s) => readMemoryRecords(s.sessionKey, baseDir, logger, adapter, { strict: true })))).flat()
        : await readMemoryRecords(scope.sessionKey, baseDir, logger, adapter, { strict: true });
      if (journal.expected_targets.some((e) => !existing.some((r) => r.id === e.id && matchesOwner(r) && l1RevisionToken(r) === e.token))) {
        throw new L1CommitError("candidate_revision_changed", operationId);
      }
    }
  } catch (err) {
    if (err instanceof L1CommitError) throw err;
    throw new L1CommitError("backend_commit_failed", operationId);
  }
  // A receipt failure is a partial commit. Retrying resolves the identical persisted operation.
  await completeL1Commit(adapter, journalKey, journal);
  return record;
}

// ============================
// Helpers
// ============================

function formatLocalDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}
