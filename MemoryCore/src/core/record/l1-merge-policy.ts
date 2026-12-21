import type { DedupDecision, ExtractedMemory, MemoryRecord } from "./l1-writer.js";
import { readProvenance, type EvidenceEnvelope, type EvidenceScope } from "../provenance/contract.js";
import { canonicalL1, l1BusinessMetadata } from "./l1-commit.js";

export interface L1MergeAssessment {
  action: DedupDecision["action"];
  reason: string;
  conflict: boolean;
}

export interface L1MergeOptions {
  /** Supplied only after the writer validates every source against its explicit session whitelist. */
  authorizedSessions?: ReadonlySet<string>;
}

type Memory = ExtractedMemory | MemoryRecord;
const scopeColumns = { team_id: "teamId", user_id: "userId", agent_id: "agentId", session_id: "sessionId", task_id: "taskId" } as const;

/** A prompt projection, not an authority to confirm a claim. No arbitrary metadata is exposed. */
export function l1EvidenceDescriptor(memory: Memory) {
  const provenance = readProvenance(memory.metadata, memory.content);
  return {
    status: provenance.status,
    source_message_ids: [...memory.source_message_ids],
    source_refs: provenance.source_refs,
    scope: provenance.scope,
    claim_type: provenance.claim_type,
    confirmation_status: provenance.confirmation_status,
    evidence_level: provenance.evidence_level,
    semantic_status: provenance.semantic_status,
    supersedes: provenance.supersedes,
  };
}

function sourceIdentity(ref: EvidenceEnvelope["source_refs"][number]): string {
  return JSON.stringify([ref.layer, ref.id, ref.content_sha256, ref.role, ref.event_time, ref.recorded_at,
    ref.relation, ...Object.values(ref.scope)]);
}

function eventRange(provenance: EvidenceEnvelope): [number, number] | null {
  const refs = provenance.source_refs.filter((ref) => ref.relation === "evidence");
  // Never substitute creation, ingestion, timestamp trails, or model-produced times.
  if (!refs.length || refs.some((ref) => !ref.event_time)) return null;
  const times = refs.map((ref) => Date.parse(ref.event_time!));
  return times.every(Number.isFinite) ? [Math.min(...times), Math.max(...times)] : null;
}

function hasConsistentScope(memory: Memory, provenance: EvidenceEnvelope, authorizedSessions?: ReadonlySet<string>): boolean {
  if (!provenance.scope.team_id || !provenance.scope.user_id || !provenance.scope.agent_id) return false;
  const record = memory as Partial<MemoryRecord>;
  for (const [key, column] of Object.entries(scopeColumns) as Array<[keyof typeof scopeColumns, typeof scopeColumns[keyof typeof scopeColumns]]>) {
    if (key === "session_id") continue;
    if (column in record && (record[column] || null) !== provenance.scope[key]) return false;
    if (provenance.source_refs.some((ref) => ref.scope[key] !== provenance.scope[key])) return false;
  }
  const session = provenance.scope.session_id;
  if (authorizedSessions && provenance.source_refs.some((ref) => !ref.scope.session_id || !authorizedSessions.has(ref.scope.session_id))) return false;
  if (session) {
    if (authorizedSessions && !authorizedSessions.has(session)) return false;
    if ("sessionId" in record && record.sessionId !== session) return false;
    if (provenance.source_refs.some((ref) => ref.scope.session_id !== session)) return false;
  } else {
    // A derived aggregate has no single envelope session. Its physical owner must
    // still be a known source session; authorization never fabricates membership.
    if (!authorizedSessions || !record.sessionId || !authorizedSessions.has(record.sessionId)
        || !provenance.source_refs.some((ref) => ref.scope.session_id === record.sessionId)) return false;
  }
  for (const key of ["project_id", "version", "applicability"] as const) {
    if (provenance.source_refs.some((ref) => ref.scope[key] !== provenance.scope[key])) return false;
  }
  return true;
}

function sameScope(a: EvidenceScope, b: EvidenceScope, authorizedSessions?: ReadonlySet<string>): boolean {
  return (Object.keys(a) as Array<keyof EvidenceScope>).every((key) =>
    (key === "session_id" && authorizedSessions !== undefined) || a[key] === b[key]);
}

function roles(provenance: EvidenceEnvelope): string {
  return [...new Set(provenance.source_refs.filter((ref) => ref.relation === "evidence").map((ref) => ref.role))].sort().join(",");
}

/** A guard against collapsing well-known lifecycle stages; not a semantic classifier. */
function phases(content: string): string {
  const groups = [
    /规划|计划|方案|设计|\b(?:plan(?:ned|ning)?|design(?:ed)?)\b/i,
    /实施|实现|开发|编码|\b(?:implement(?:ed|ation)?|develop(?:ed|ment)?)\b/i,
    /验证|验收|测试|\b(?:verif(?:y|ied|ication)|test(?:ed|ing)?|validated)\b/i,
    /发布|部署|上线|\b(?:releas(?:e|ed)|deploy(?:ed|ment)?)\b/i,
    /功能完成|功能已完成|\bfeature\s+(?:is\s+)?complet(?:e|ed)\b/i,
  ];
  return groups.map((expression, i) => expression.test(content) ? i : -1).filter((i) => i >= 0).join(",");
}

const qualified = /不|未|无|否|仅|只|除|如果|若|前提|条件|例外|\b(?:not|no|never|unless|except|only|if|without|pending|unconfirmed)\b/i;
const coexist = (reason: string): L1MergeAssessment => ({ action: "store", reason, conflict: true });

/**
 * Deterministic destructive-action gate, reused after the writer reads actual targets.
 * Similarity and model prose do not establish event identity, confirmation, or authority.
 * Non-identical inputs are retained separately unless a strictly later, explicit,
 * input supersession relationship can be proved. This deliberately prefers unresolved coexistence
 * over a model's lossy paraphrase. The writer still owns CAS, source union and commit.
 */
export function assessL1Merge(
  memory: ExtractedMemory,
  targets: MemoryRecord[],
  decision: DedupDecision,
  options: L1MergeOptions = {},
): L1MergeAssessment {
  if (decision.action === "store") return { action: "store", reason: "new_information", conflict: false };
  const requested = decision.target_ids;
  if (!requested.length || new Set(requested).size !== requested.length || targets.length !== requested.length
      || new Set(targets.map((target) => target.id)).size !== targets.length
      || targets.some((target) => !requested.includes(target.id))) return coexist("invalid_or_missing_targets");

  const incoming = readProvenance(memory.metadata, memory.content);
  const previous = targets.map((target) => readProvenance(target.metadata, target.content));
  if ([incoming, ...previous].some((p) => p.status !== "source_linked")) return coexist("unverified_lineage");
  const { authorizedSessions } = options;
  if (!hasConsistentScope(memory, incoming, authorizedSessions)
      || targets.some((target, i) => !hasConsistentScope(target, previous[i], authorizedSessions))) return coexist("unknown_or_inconsistent_scope");
  if (previous.some((p) => !sameScope(incoming.scope, p.scope, authorizedSessions))) return coexist("scope_mismatch");
  // A source ID identifies immutable evidence. Collection time may vary across
  // imports, but conflicting text, role or event time must never be collapsed by
  // the source-union map's key.
  const evidenceById = new Map<string, string>();
  for (const ref of [incoming, ...previous].flatMap((p) => p.source_refs)) {
    const key = canonicalL1({ layer: ref.layer, id: ref.id, scope: ref.scope });
    const value = canonicalL1({ hash: ref.content_sha256, role: ref.role, event_time: ref.event_time, relation: ref.relation });
    if (evidenceById.has(key) && evidenceById.get(key) !== value) return coexist("source_evidence_mismatch");
    evidenceById.set(key, value);
  }
  if (incoming.claim_type === "unknown" || incoming.claim_type === "unverified_judgment"
      || [incoming, ...previous].some((p) => roles(p).split(",").includes("unknown"))) return coexist("unknown_claim_authority");
  if (previous.some((p) => p.claim_type !== incoming.claim_type || roles(p) !== roles(incoming)
      || p.confirmation_status !== incoming.confirmation_status)) return coexist("claim_authority_mismatch");
  if (targets.some((target) => target.type !== memory.type || target.scene_name !== memory.scene_name)) return coexist("classification_mismatch");
  if (targets.some((target) => (target.priority === -1) !== (memory.priority === -1))) return coexist("priority_authority_mismatch");
  const business = canonicalL1(l1BusinessMetadata(memory.metadata));
  if (targets.some((target) => canonicalL1(l1BusinessMetadata(target.metadata)) !== business)) return coexist("business_metadata_mismatch");
  if ([memory, ...targets].some((item) => !item.content.trim())) return coexist("empty_content");
  const ranges = [incoming, ...previous].map(eventRange);
  if (ranges.some((range) => !range)) return coexist("unknown_event_time");

  const identical = targets.every((target) => target.content === memory.content);
  const unknownScope = [incoming, ...previous].some((p) =>
    (["project_id", "version", "applicability"] as const).some((key) => !p.scope[key]));
  if (identical) {
    // No source is discarded by skip. A new source requires a body-preserving merge.
    const existingRefs = new Set(previous.flatMap((p) => p.source_refs.map(sourceIdentity)));
    const existingIds = new Set(targets.flatMap((target) => target.source_message_ids));
    const incomingRefs = new Set(incoming.source_refs.map(sourceIdentity));
    const incomingIds = new Set(memory.source_message_ids);
    const covered = [...incomingRefs].every((ref) => existingRefs.has(ref)) && [...incomingIds].every((id) => existingIds.has(id));
    const exactEvidence = covered && incomingRefs.size === existingRefs.size && incomingIds.size === existingIds.size;
    if (targets.length === 1 && (unknownScope ? exactEvidence : covered)) return { action: "skip", reason: "exact_evidence_retry", conflict: false };
  }
  // Unknown values do not establish that distinct evidence describes the same
  // applicable fact. Only the strict, metadata-equal replay above may be skipped.
  if (unknownScope) return coexist("unknown_applicability_scope");
  if (identical) return { action: "merge", reason: "exact_body_source_union", conflict: false };
  if (decision.action === "skip") return coexist("nonidentical_skip_would_lose_information");
  const [incomingRange, ...oldRanges] = ranges as Array<[number, number]>;
  if (oldRanges.some((range) => incomingRange[0] <= range[1])) return coexist("older_or_overlapping_event_time");
  if ([memory, ...targets].some((item) => qualified.test(item.content))) return coexist("qualified_claims_require_separate_facts");
  if (targets.some((target) => phases(target.content) !== phases(memory.content))) return coexist("lifecycle_transition_requires_separate_facts");
  if (typeof decision.merged_content !== "string") return coexist("missing_merged_content");
  // Even literal concatenation can join contradictory unqualified facts (e.g. two
  // different limits). Only an explicit input supersession chain can authorize a
  // changed body; a model decision cannot manufacture that relationship.
  if (decision.action === "update" && decision.merged_content === memory.content
      && targets.every((target) => incoming.supersedes.includes(target.id))) {
    return { action: "update", reason: "explicit_later_supersession", conflict: false };
  }

  return coexist("unproved_or_lossy_model_rewrite");
}
