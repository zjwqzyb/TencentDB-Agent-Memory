import { createHash } from "node:crypto";
import type { MemoryRecord, ExtractedMemory } from "./l1-writer.js";
import type { L1RecordRow, IsolationFilter } from "../store/types.js";
import { DEFAULT_ISOLATION_ID } from "../store/isolation.js";
import { encodeMemoryMetadata, normalizeMemoryMetadata, readProvenance, sourceMessageIds } from "../provenance/contract.js";

/** Stable serialization for persisted identities, never model-provided revisions. */
export function canonicalL1(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalL1).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value).filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${JSON.stringify(k)}:${canonicalL1(v)}`).join(",")}}`;
  return JSON.stringify(value ?? null);
}
export function l1Hash(value: unknown): string {
  return createHash("sha256").update(canonicalL1(value)).digest("hex");
}
export function l1BusinessMetadata(metadata: Record<string, unknown>): Record<string, unknown> {
  const { provenance: _evidence, source_message_ids: _sources, l1_commit: _commit, l1_conflict: _conflict, ...business } = metadata;
  return business;
}
export function l1Scope(record: Pick<MemoryRecord, "teamId" | "userId" | "agentId" | "sessionId" | "taskId" | "sessionKey">): Required<IsolationFilter> {
  return { teamId: record.teamId || DEFAULT_ISOLATION_ID, userId: record.userId || DEFAULT_ISOLATION_ID,
    agentId: record.agentId || DEFAULT_ISOLATION_ID, sessionId: record.sessionId || DEFAULT_ISOLATION_ID,
    taskId: record.taskId || "", sessionKey: record.sessionKey };
}
export function l1RecordFromRow(row: L1RecordRow): MemoryRecord {
  const metadata = normalizeMemoryMetadata(row.metadata_json, row.content);
  return { id: row.record_id, content: row.content, type: row.type as MemoryRecord["type"], priority: row.priority,
    scene_name: row.scene_name, source_message_ids: sourceMessageIds(metadata), metadata,
    timestamps: [...new Set([row.timestamp_str, row.timestamp_start, row.timestamp_end].filter(Boolean))],
    createdAt: row.created_time, updatedAt: row.updated_time, version: row.version ?? 0,
    sessionKey: row.session_key, sessionId: row.session_id, teamId: row.team_id, userId: row.user_id,
    agentId: row.agent_id, taskId: row.task_id };
}
/** Uses only fields retained by all store adapters, including arbitrary metadata. */
export function l1RevisionToken(record: MemoryRecord): string {
  return l1Hash({ id: record.id, content: record.content, type: record.type, priority: record.priority,
    scene_name: record.scene_name, scope: l1Scope(record), version: record.version ?? 0,
    createdAt: record.createdAt, updatedAt: record.updatedAt,
    metadata: encodeMemoryMetadata(normalizeMemoryMetadata(record.metadata, record.content), record.source_message_ids) });
}
export function sameL1CommitRecord(a: MemoryRecord, b: MemoryRecord): boolean {
  const op = (a.metadata.l1_commit as { operation_id?: unknown } | undefined)?.operation_id;
  return typeof op === "string" && op.length === 64
    && op === (b.metadata.l1_commit as { operation_id?: unknown } | undefined)?.operation_id
    && a.id === b.id && a.content === b.content && a.type === b.type && a.priority === b.priority
    && a.scene_name === b.scene_name && canonicalL1(l1Scope(a)) === canonicalL1(l1Scope(b))
    && canonicalL1([...new Set(a.source_message_ids)].sort()) === canonicalL1([...new Set(b.source_message_ids)].sort());
}
/** A replay identity is independent of generation IDs, capture time and model order. */
export function l1InputIdentity(memory: ExtractedMemory, scope: IsolationFilter): string {
  const provenance = readProvenance(memory.metadata, memory.content);
  return l1Hash({ scope, content: memory.content, type: memory.type, scene_name: memory.scene_name,
    metadata: l1BusinessMetadata(memory.metadata),
    source_ids: [...new Set(memory.source_message_ids)].sort(),
    refs: provenance.source_refs.map(({ recorded_at: _collected, ...ref }) => ref).sort((a, b) => canonicalL1(a).localeCompare(canonicalL1(b))),
    claim_type: provenance.claim_type, confirmation_status: provenance.confirmation_status,
    applicability: provenance.scope });
}
export interface L1CommitJournal {
  schema_version: 1;
  operation_id: string;
  state: "prepared" | "committed" | "conflict";
  record: MemoryRecord;
  previous_records: MemoryRecord[];
  expected_targets: Array<{ id: string; token: string }>;
  filter: IsolationFilter;
  recorded_at: string;
  reason?: string;
}
export class L1CommitError extends Error {
  constructor(public readonly code: string, public readonly operationId?: string) {
    super(`L1 commit incomplete: ${code}`);
    this.name = "L1CommitError";
  }
}
