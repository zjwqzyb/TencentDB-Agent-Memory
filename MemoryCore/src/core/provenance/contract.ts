import { createHash } from "node:crypto";

/** Evidence describes historical claims. It never grants execution authority. */
export interface EvidenceScope {
  team_id: string | null;
  user_id: string | null;
  agent_id: string | null;
  session_id: string | null;
  task_id: string | null;
  project_id: string | null;
  version: string | null;
  applicability: string | null;
}

export interface GenerationRef {
  generation_id: string | null;
  generation_log_id: string | null;
  generation_log_key: string | null;
  memory_prompt_id: string | null;
  memory_prompt_version: number | null;
  memory_prompt_source: string | null;
  prompt_sha256: string | null;
  model: string | null;
  model_config_id: string | null;
  model_config_version: number | null;
  config_fingerprint: string | null;
}

export type ClaimType = "user_requirement" | "observed_fact" | "execution_result" | "assistant_suggestion"
  | "unverified_judgment" | "mixed" | "unknown";
export type EvidenceRole = "user" | "assistant" | "tool" | "system" | "document" | "unknown";
export interface SourceRef {
  layer: "l0" | "l1" | "l2" | "l3" | "document" | "skill" | "wiki";
  id: string;
  role: EvidenceRole;
  content_sha256: string | null;
  event_time: string | null;
  recorded_at: string | null;
  scope: EvidenceScope;
  relation: "evidence" | "background";
}

export interface EvidenceEnvelope {
  schema_version: 1;
  status: "source_linked" | "unverified" | "legacy_unknown";
  content_sha256: string | null;
  source_refs: SourceRef[];
  scope: EvidenceScope;
  claim_type: ClaimType;
  /** Deliberately no automatic path to human confirmation. */
  confirmation_status: "unconfirmed" | "legacy_unknown";
  evidence_level: "source_linked" | "derived" | "unknown";
  semantic_status: "not_reviewed";
  supersedes: string[];
  generation: GenerationRef;
  issues: string[];
}

export interface TrustedMessage {
  id: string;
  role: string;
  content: string;
  timestamp?: number;
  event_time?: string | null;
  recorded_at?: string | null;
  recordedAt?: string;
  recordedAtMs?: number;
  new_input?: boolean;
  teamId?: string;
  userId?: string;
  agentId?: string;
  sessionId?: string;
  taskId?: string;
}

const scopeKeys = ["team_id", "user_id", "agent_id", "session_id", "task_id", "project_id", "version", "applicability"] as const;
const generationKeys = ["generation_id", "generation_log_id", "generation_log_key", "memory_prompt_id", "memory_prompt_source", "prompt_sha256", "model", "model_config_id", "config_fingerprint"] as const;
const claimTypes: ClaimType[] = ["user_requirement", "observed_fact", "execution_result", "assistant_suggestion", "unverified_judgment", "mixed", "unknown"];
const roles: EvidenceRole[] = ["user", "assistant", "tool", "system", "document", "unknown"];
const layers: SourceRef["layer"][] = ["l0", "l1", "l2", "l3", "document", "skill", "wiki"];
const maxRefs = 4096;

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

function string(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 && value.length <= 1024 ? value : null;
}

/** No URLs, source text, authentication, or arbitrary model fields are copied. */
export function evidenceScope(value: unknown = {}): EvidenceScope {
  const raw = object(value);
  return Object.fromEntries(scopeKeys.map((key) => [key, string(raw[key])])) as unknown as EvidenceScope;
}

export function generationRef(value: unknown = {}): GenerationRef {
  const raw = object(value);
  const result = Object.fromEntries(generationKeys.map((key) => [key, string(raw[key])])) as unknown as GenerationRef;
  result.memory_prompt_version = typeof raw.memory_prompt_version === "number"
    && Number.isInteger(raw.memory_prompt_version) && raw.memory_prompt_version >= 0
    ? raw.memory_prompt_version : null;
  result.model_config_version = typeof raw.model_config_version === "number"
    && Number.isInteger(raw.model_config_version) && raw.model_config_version >= 0 ? raw.model_config_version : null;
  return result;
}

/** Select public configuration identity explicitly. Never serialize a credential. */
export function modelGenerationRef(snapshot: { configId: string; version: number; provider: string; protocol: string; modelId: string } | null | undefined): Partial<GenerationRef> {
  if (!snapshot) return {};
  const config = { id: snapshot.configId, version: snapshot.version, provider: snapshot.provider, protocol: snapshot.protocol, model: snapshot.modelId };
  return { model: snapshot.modelId, model_config_id: snapshot.configId, model_config_version: snapshot.version,
    config_fingerprint: contentHash(JSON.stringify(config)) };
}

export function contentHash(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

function time(value: unknown): string | null {
  const ms = typeof value === "number" ? value : typeof value === "string" && value ? Date.parse(value) : NaN;
  return Number.isFinite(ms) && ms > 0 && ms <= 8.64e15 ? new Date(ms).toISOString() : null;
}

function hash(value: unknown): string | null {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value) ? value : null;
}

export class ProvenanceValidationError extends Error {
  constructor(public readonly code: string) {
    super(`Invalid provenance: ${code}`);
    this.name = "ProvenanceValidationError";
  }
}

export function legacyProvenance(issue?: string): EvidenceEnvelope {
  return {
    schema_version: 1, status: "legacy_unknown", content_sha256: null,
    source_refs: [], scope: evidenceScope(), claim_type: "unknown",
    confirmation_status: "legacy_unknown", evidence_level: "unknown", semantic_status: "not_reviewed",
    supersedes: [], generation: generationRef(), issues: issue ? [issue] : [],
  };
}

function ids(value: unknown): string[] {
  return Array.isArray(value) ? [...new Set(value.filter((id): id is string => string(id) !== null))].slice(0, maxRefs) : [];
}

/** Validate only against the exact input slice already authorized by the caller. */
export function buildL0Provenance(params: {
  content: string;
  sourceIds: unknown;
  messages: TrustedMessage[];
  context: Partial<EvidenceScope>;
  generation?: Partial<GenerationRef>;
  proposal?: unknown;
}): EvidenceEnvelope {
  if (!Array.isArray(params.sourceIds) || params.sourceIds.length === 0 || params.sourceIds.length > maxRefs
      || params.sourceIds.some((id) => typeof id !== "string" || !string(id))) {
    throw new ProvenanceValidationError("missing_or_malformed_source_ids");
  }
  const scope = evidenceScope(params.context);
  const sources: SourceRef[] = [];
  for (const id of new Set(params.sourceIds as string[])) {
    const matches = params.messages.filter((message) => message.id === id);
    if (matches.length !== 1) throw new ProvenanceValidationError(matches.length ? "ambiguous_source_id" : "source_outside_input");
    const message = matches[0];
    const sourceScope = evidenceScope(scope);
    for (const [sourceKey, targetKey] of [["teamId", "team_id"], ["userId", "user_id"], ["agentId", "agent_id"], ["sessionId", "session_id"], ["taskId", "task_id"]] as const) {
      const own = string(message[sourceKey]);
      if (scope[targetKey] && own && own !== scope[targetKey]) throw new ProvenanceValidationError("source_scope_mismatch");
      if (own) sourceScope[targetKey] = own;
    }
    sources.push({
      layer: "l0", id, role: roles.includes(message.role as EvidenceRole) ? message.role as EvidenceRole : "unknown",
      content_sha256: contentHash(message.content),
      // An explicit null distinguishes unknown event time from a cursor fallback.
      event_time: message.event_time !== undefined ? time(message.event_time) : time(message.timestamp),
      recorded_at: time(message.recorded_at ?? message.recordedAt ?? message.recordedAtMs),
      scope: sourceScope, relation: message.new_input === false ? "background" : "evidence",
    });
  }
  if (!sources.some((ref) => ref.relation === "evidence")) throw new ProvenanceValidationError("background_only_sources");
  for (const key of ["team_id", "user_id", "agent_id"] as const) {
    if (new Set(sources.map((ref) => ref.scope[key]).filter(Boolean)).size > 1) {
      throw new ProvenanceValidationError("mixed_source_tenants");
    }
  }
  const proposal = object(params.proposal);
  const proposed = claimTypes.includes(proposal.claim_type as ClaimType) ? proposal.claim_type as ClaimType : "unknown";
  const evidenceRoles = new Set(sources.filter((ref) => ref.relation === "evidence").map((ref) => ref.role));
  let claimType: ClaimType = proposed;
  if (evidenceRoles.size > 1) claimType = "mixed";
  else if (evidenceRoles.has("assistant")) claimType = "assistant_suggestion";
  else if (evidenceRoles.has("tool")) claimType = "execution_result";
  else if (!evidenceRoles.has("user") || proposed === "assistant_suggestion" || proposed === "mixed" || proposed === "execution_result") claimType = "unverified_judgment";
  // Even a user statement is not necessarily a request, approval, or permanent policy.
  return {
    schema_version: 1, status: "source_linked", content_sha256: contentHash(params.content),
    source_refs: sources, scope, claim_type: claimType,
    confirmation_status: "unconfirmed", evidence_level: "source_linked", semantic_status: "not_reviewed",
    supersedes: [], generation: generationRef(params.generation), issues: [],
  };
}

function parseSource(value: unknown): SourceRef | null {
  const raw = object(value);
  if (!string(raw.id) || !layers.includes(raw.layer as SourceRef["layer"]) || !roles.includes(raw.role as EvidenceRole)
      || !["evidence", "background"].includes(raw.relation as string)) return null;
  return {
    layer: raw.layer as SourceRef["layer"], id: raw.id as string, role: raw.role as EvidenceRole,
    content_sha256: hash(raw.content_sha256), event_time: time(raw.event_time), recorded_at: time(raw.recorded_at),
    scope: evidenceScope(raw.scope), relation: raw.relation as SourceRef["relation"],
  };
}

/** Additive, idempotent compatibility projection. Never rewrites old evidence. */
export function readProvenance(metadata: unknown, content?: string): EvidenceEnvelope {
  const raw = object(object(metadata).provenance);
  if (raw.schema_version !== 1) return legacyProvenance(Object.keys(raw).length ? "unsupported_provenance" : undefined);
  if (!["source_linked", "unverified", "legacy_unknown"].includes(raw.status as string)
      || !Array.isArray(raw.source_refs) || raw.source_refs.length > maxRefs) return legacyProvenance("malformed_provenance");
  const sources = raw.source_refs.map(parseSource);
  if (sources.some((ref) => ref === null)) return legacyProvenance("malformed_source_refs");
  const result: EvidenceEnvelope = {
    schema_version: 1, status: raw.status as EvidenceEnvelope["status"], content_sha256: hash(raw.content_sha256),
    source_refs: sources as SourceRef[], scope: evidenceScope(raw.scope),
    claim_type: claimTypes.includes(raw.claim_type as ClaimType) ? raw.claim_type as ClaimType : "unknown",
    confirmation_status: raw.confirmation_status === "legacy_unknown" ? "legacy_unknown" : "unconfirmed",
    evidence_level: ["source_linked", "derived", "unknown"].includes(raw.evidence_level as string) ? raw.evidence_level as EvidenceEnvelope["evidence_level"] : "unknown",
    semantic_status: "not_reviewed", supersedes: ids(raw.supersedes), generation: generationRef(raw.generation),
    issues: ids(raw.issues),
  };
  if (result.status === "source_linked" && (!result.content_sha256
      || !result.source_refs.some((ref) => ref.relation === "evidence")
      || result.source_refs.some((ref) => !ref.content_sha256))) {
    result.status = "unverified";
    result.evidence_level = "unknown";
    result.issues.push("incomplete_source_binding");
  }
  for (const key of ["team_id", "agent_id"] as const) {
    const tenants = new Set([result.scope[key], ...result.source_refs.map((ref) => ref.scope[key])].filter(Boolean));
    if (tenants.size > 1) {
      result.status = "unverified";
      result.evidence_level = "unknown";
      result.issues.push("source_scope_mismatch");
    }
  }
  if (content !== undefined && result.content_sha256 && result.content_sha256 !== contentHash(content)) {
    result.status = "unverified";
    result.issues.push("content_changed");
  }
  result.issues = [...new Set(result.issues)];
  return result;
}

/** Inherited provenance covers candidate lineage, not sentence-level entailment. */
export function deriveProvenance(params: {
  content: string;
  inputs: EvidenceEnvelope[];
  generation?: Partial<GenerationRef>;
  supersedes?: string[];
}): EvidenceEnvelope {
  const inputs = params.inputs.map((value) => readProvenance({ provenance: value }));
  if (!inputs.length) return legacyProvenance("missing_lineage");
  // Team profiles may combine several users/sessions, but not other teams or agents.
  for (const key of ["team_id", "agent_id"] as const) {
    const values = inputs.flatMap((input) => [input.scope[key], ...input.source_refs.map((ref) => ref.scope[key])]).filter(Boolean);
    if (new Set(values).size > 1) throw new ProvenanceValidationError("mixed_source_tenants");
  }
  const sources = new Map<string, SourceRef>();
  for (const input of inputs) for (const ref of input.source_refs) {
    const key = JSON.stringify([ref.layer, ref.id, ref.scope, ref.content_sha256]);
    if (!sources.has(key)) sources.set(key, ref);
  }
  if (sources.size > maxRefs) throw new ProvenanceValidationError("too_many_inherited_sources");
  const scope = evidenceScope();
  for (const key of scopeKeys) {
    const values = new Set(inputs.map((input) => input.scope[key]));
    if (values.size === 1) scope[key] = inputs[0].scope[key];
  }
  const complete = inputs.every((input) => input.status === "source_linked") && sources.size > 0;
  const claims = new Set(inputs.map((input) => input.claim_type));
  return {
    schema_version: 1, status: complete ? "source_linked" : "unverified", content_sha256: contentHash(params.content),
    source_refs: [...sources.values()], scope, claim_type: claims.size === 1 ? inputs[0].claim_type : "mixed",
    confirmation_status: "unconfirmed", evidence_level: complete ? "derived" : "unknown", semantic_status: "not_reviewed",
    supersedes: ids(params.supersedes), generation: generationRef(params.generation),
    issues: [...new Set([...inputs.flatMap((input) => input.issues), ...(!complete ? ["incomplete_lineage"] : [])])],
  };
}

export function encodeMemoryMetadata(metadata: unknown, sourceIds?: string[]): Record<string, unknown> {
  const result = { ...object(metadata) };
  // metadata_json exists on every backend. Keep IDs there without a destructive DDL migration.
  if (sourceIds !== undefined) result.source_message_ids = ids(sourceIds);
  return result;
}

export function normalizeMemoryMetadata(metadata: unknown, content?: string): Record<string, unknown> {
  let parsed: unknown = metadata;
  if (typeof metadata === "string") {
    try { parsed = JSON.parse(metadata); } catch { parsed = {}; }
  }
  return { ...object(parsed), provenance: readProvenance(parsed, content) };
}

export function sourceMessageIds(metadata: unknown): string[] {
  const raw = object(metadata);
  const explicit = ids(raw.source_message_ids);
  return explicit.length ? explicit : [...new Set(readProvenance(raw).source_refs.filter((ref) => ref.layer === "l0").map((ref) => ref.id))];
}
