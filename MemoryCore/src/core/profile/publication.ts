import { contentHash, generationRef, readProvenance, type GenerationRef } from "../provenance/contract.js";
import type { StorageAdapter } from "../storage/adapter.js";
import type { IMemoryStore } from "../store/types.js";
import { parseSceneBlock } from "../scene/scene-format.js";
import { safeSceneFilename } from "../scene/generation-workspace.js";
import type { SceneIndexEntry } from "../scene/scene-index.js";
import { type ProfileIsolation } from "./profile-scope.js";
import { createPublicationStorage, PublicationError } from "./publication-storage.js";
import { validatePublicationDocuments, publicationBody, type PublicationSource, type PublicationDocument,
  type PublicationDocuments, type PublicationValidation } from "./publication-validation.js";

export { PublicationError } from "./publication-storage.js";
export type ProfilePublicationRepository = PublicationRepository;

export type { PublicationSource, PublicationDocument, PublicationDocuments, PublicationValidation } from "./publication-validation.js";

export interface PublicationSnapshot {
  release_id: string | null;
  documents: Record<string, PublicationDocument>;
  index: SceneIndexEntry[];
}
export type PublicationAction = "validate" | "publish" | "reject" | "withdraw" | "rollback";
export interface PublicationHistory {
  revision: number; request_id: string; candidate_id: string; action: "stage" | PublicationAction;
  actor_user_id: string | null; reason: string; evidence_refs: string[]; confirm_high_risk: boolean;
  at: string; release_id: string | null; validation_sha256: string | null;
}
export interface PublicationCandidate {
  id: string; request_id: string; base_release_id: string | null; base_head_revision: number;
  parent_candidate_id: string | null; actor_user_id: string | null;
  documents: PublicationDocuments; sources: PublicationSource[];
  /** Hash binds the immutable patch, sources, scope and generation identity. */
  content_sha256: string;
  generation: GenerationRef;
  state: "candidate" | "validated" | "published" | "rejected" | "superseded" | "withdrawn";
  validation: PublicationValidation; history: PublicationHistory[];
}
export interface PublicationRelease extends PublicationSnapshot {
  release_id: string;
  candidate_id: string; previous_release_id: string | null; rollback_of: string | null;
  content_sha256: string; created_at: string;
}
export interface PublicationState {
  schema_version: 1; revision: number; scope: string; active_release_id: string | null; audit_sha256: string;
  /** Distinguishes pending-only state from a withdrawn published profile. */
  has_published: boolean; head_revision: number;
  candidates: Record<string, PublicationCandidate>; releases: Record<string, PublicationRelease>;
  history: PublicationHistory[];
  requests: Record<string, { content_sha256: string; candidate_id: string; revision: number }>;
}
export interface StagePublicationInput {
  request_id: string; expected_revision?: number; base_release_id: string | null; documents: PublicationDocuments;
  base_head_revision?: number;
  parent_candidate_id?: string; actor_user_id?: string;
  sources: PublicationSource[]; generation?: Partial<GenerationRef>; reason?: string;
}
export interface TransitionPublicationInput {
  request_id: string; expected_revision: number; candidate_id: string; action: PublicationAction;
  actor_user_id: string; reason: string; evidence_refs?: string[]; confirm_high_risk?: boolean;
}
export interface PublicationRepository {
  read(): Promise<PublicationState | null>;
  stage(input: StagePublicationInput): Promise<PublicationCandidate>;
  transition(input: TransitionPublicationInput): Promise<PublicationState>;
  readSnapshot(): Promise<PublicationSnapshot | undefined>;
  readBase?(): Promise<{ snapshot: PublicationSnapshot | undefined; head_revision: number }>;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") return `{${Object.entries(value)
    .filter(([, v]) => v !== undefined).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, v]) => `${JSON.stringify(key)}:${canonical(v)}`).join(",")}}`;
  return JSON.stringify(value);
}
const digest = (value: unknown): string => contentHash(canonical(value));
const clone = <T>(value: T): T => structuredClone(value);
function assertId(value: unknown): asserts value is string {
  if (typeof value !== "string" || !value.trim() || value.length > 1024 || /[\u0000-\u001f]/.test(value)
    || ["__proto__", "prototype", "constructor"].includes(value)) throw new PublicationError("PUBLICATION_INVALID_ID");
}
function assertDocuments(documents: PublicationDocuments): void {
  if (!documents || typeof documents !== "object" || Array.isArray(documents)) throw new PublicationError("PUBLICATION_INVALID_DOCUMENTS");
  for (const [key, doc] of Object.entries(documents)) {
    if (key !== "persona.md" && !(key.startsWith("scene_blocks/") && safeSceneFilename(key.slice(13)))) throw new PublicationError("PUBLICATION_PATH_NOT_ALLOWED");
    if (doc !== null && (!doc || typeof doc.content !== "string" || !doc.provenance || typeof doc.provenance !== "object")) throw new PublicationError("PUBLICATION_INVALID_DOCUMENT");
  }
}
function indexOf(documents: Record<string, PublicationDocument>): SceneIndexEntry[] {
  return Object.entries(documents).filter(([key]) => key.startsWith("scene_blocks/")).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, doc]) => { const { meta } = parseSceneBlock(doc.content, key); return {
      filename: key.slice(13), summary: meta.summary, heat: meta.heat, created: meta.created, updated: meta.updated,
    }; });
}
function candidateHash(scope: string, candidate: Pick<PublicationCandidate, "id" | "request_id" | "base_release_id" | "documents" | "sources" | "generation" | "base_head_revision" | "parent_candidate_id" | "actor_user_id">): string {
  return digest({ scope, id: candidate.id, request_id: candidate.request_id, base_release_id: candidate.base_release_id,
    base_head_revision: candidate.base_head_revision, parent_candidate_id: candidate.parent_candidate_id, actor_user_id: candidate.actor_user_id,
    documents: candidate.documents, sources: candidate.sources, generation: candidate.generation });
}
function releaseHash(release: Pick<PublicationRelease, "documents" | "index">): string { return digest({ documents: release.documents, index: release.index }); }

function applyPatch(base: Record<string, PublicationDocument>, patch: PublicationDocuments): Record<string, PublicationDocument> {
  const documents = clone(base);
  for (const [key, doc] of Object.entries(patch)) {
    if (doc === null) delete documents[key]; else documents[key] = clone(doc);
  }
  return documents;
}

function assertEvidenceRefs(candidate: PublicationCandidate, refs: string[], rollbackReleases: string[] = []): void {
  const allowed = new Set([...rollbackReleases, ...candidate.sources.flatMap(source => [source.id, ...source.provenance.source_refs.map(ref => ref.id)])]);
  if (refs.some(ref => !allowed.has(ref))) throw new PublicationError("PUBLICATION_EVIDENCE_REF_OUTSIDE_SOURCE");
}

/** Reconstruct authority from the audit trail, never from a mutable state flag. */
function assertHistory(state: PublicationState, isolation?: ProfileIsolation): void {
  const corrupt = (): never => { throw new PublicationError("PUBLICATION_AUDIT_CORRUPT"); };
  if (state.history.length !== state.revision || Object.keys(state.requests).length !== state.revision) corrupt();
  const statuses = new Map<string, PublicationCandidate["state"]>();
  const releases = new Set<string>(); const requests = new Set<string>();
  let active: string | null = null; let hasPublished = false; let headRevision = 0;
  for (const [id, candidate] of Object.entries(state.candidates)) {
    if (!Array.isArray(candidate.sources) || !Array.isArray(candidate.history)) corrupt();
    const report = validatePublicationDocuments(candidate.documents, candidate.sources, isolation);
    if (digest(report) !== digest(candidate.validation)) throw new PublicationError("PUBLICATION_VALIDATION_CORRUPT");
    if (digest(candidate.history) !== digest(state.history.filter(entry => entry.candidate_id === id))) corrupt();
  }
  for (const [offset, event] of state.history.entries()) {
    if (!event || event.revision !== offset + 1 || requests.has(event.request_id)
      || !Object.hasOwn(state.candidates, event.candidate_id) || !Object.hasOwn(state.requests, event.request_id)
      || !Array.isArray(event.evidence_refs) || typeof event.confirm_high_risk !== "boolean"
      || typeof event.reason !== "string" || !Number.isFinite(Date.parse(event.at))) corrupt();
    assertId(event.request_id); event.evidence_refs.forEach(assertId);
    requests.add(event.request_id);
    const request = state.requests[event.request_id];
    if (request.revision !== event.revision || request.candidate_id !== event.candidate_id || !/^[a-f0-9]{64}$/.test(request.content_sha256)) corrupt();
    const candidate = state.candidates[event.candidate_id];
    assertEvidenceRefs(candidate, event.evidence_refs, event.action === "rollback"
      ? [...releases].filter(id => state.releases[id].candidate_id === candidate.id) : []);
    const before = statuses.get(candidate.id);
    const manualConfirmed = event.evidence_refs.length > 0 && event.confirm_high_risk;
    if (event.action === "stage") {
      if (before || candidate.request_id !== event.request_id || candidate.base_release_id !== active
        || candidate.base_head_revision !== headRevision || event.actor_user_id !== candidate.actor_user_id || event.release_id !== null
        || event.validation_sha256 !== null || candidate.id !== `candidate_${digest({ scope: state.scope, request_id: event.request_id })}`) corrupt();
      if (candidate.actor_user_id !== null) { assertId(candidate.actor_user_id); if (!event.reason.trim()) corrupt(); }
      if (candidate.parent_candidate_id !== null) {
        if (!candidate.actor_user_id || !statuses.has(candidate.parent_candidate_id)
          || digest(candidate.sources) !== digest(state.candidates[candidate.parent_candidate_id].sources)) corrupt();
      }
      statuses.set(candidate.id, "candidate");
      continue;
    }
    assertId(event.actor_user_id);
    if (!event.reason.trim() || !before) corrupt();
    if (event.action === "validate") {
      if (before !== "candidate" || candidate.validation.hard_failures.length
        || event.validation_sha256 !== digest(candidate.validation)
        || ((!candidate.validation.automatic || candidate.validation.requires_confirmation) && !manualConfirmed)) corrupt();
      statuses.set(candidate.id, "validated");
    } else if (event.action === "reject") {
      if (before !== "candidate" && before !== "validated") corrupt();
      statuses.set(candidate.id, "rejected");
    } else if (event.action === "withdraw") {
      if (!active || state.releases[active].candidate_id !== candidate.id || before !== "published") corrupt();
      statuses.set(candidate.id, "withdrawn"); active = null; headRevision = event.revision;
    } else if (event.action === "publish" || event.action === "rollback") {
      if (!event.release_id || !Object.hasOwn(state.releases, event.release_id) || releases.has(event.release_id)) corrupt();
      const release = state.releases[event.release_id!];
      if (release.candidate_id !== candidate.id || release.previous_release_id !== active
        || release.release_id !== `release_${digest({ scope: state.scope, request_id: event.request_id })}`) corrupt();
      let documents: Record<string, PublicationDocument>;
      if (event.action === "publish") {
        if (before !== "validated" || candidate.base_release_id !== active || candidate.base_head_revision !== headRevision || release.rollback_of !== null) corrupt();
        documents = applyPatch(active ? state.releases[active].documents : {}, candidate.documents);
      } else {
        if (!manualConfirmed || !["published", "superseded", "withdrawn"].includes(before ?? "")
          || !release.rollback_of || !releases.has(release.rollback_of)
          || state.releases[release.rollback_of].candidate_id !== candidate.id) corrupt();
        documents = state.releases[release.rollback_of!].documents;
      }
      if (digest(documents) !== digest(release.documents)) corrupt();
      if (active) statuses.set(state.releases[active].candidate_id, "superseded");
      statuses.set(candidate.id, "published"); releases.add(release.release_id); active = release.release_id;
      hasPublished = true; headRevision = event.revision;
    } else corrupt();
    if ((event.action !== "validate" && event.validation_sha256 !== null)
      || (!["publish", "rollback"].includes(event.action) && event.release_id !== null)) corrupt();
  }
  if (statuses.size !== Object.keys(state.candidates).length || releases.size !== Object.keys(state.releases).length
    || active !== state.active_release_id || headRevision !== state.head_revision || hasPublished !== state.has_published) corrupt();
  for (const [id, status] of statuses) if (state.candidates[id].state !== status) corrupt();
}

export function buildPublicationScope(isolation?: ProfileIsolation): string {
  return JSON.stringify(isolation ? ["profile-publication-v1", isolation.teamId ? "team" : "user",
    isolation.teamId || isolation.userId || null, isolation.agentId || null] : ["profile-publication-v1", "global"]);
}

export function createPublicationRepository(options: {
  dataDir: string; storage?: StorageAdapter; store?: IMemoryStore; isolation?: ProfileIsolation;
}): PublicationRepository {
  const isolation = clone(options.isolation);
  // Tagged JSON avoids delimiter collisions and team/user fallback aliasing.
  const scope = buildPublicationScope(isolation);
  const storage = createPublicationStorage({ ...options, scope });
  async function read(): Promise<PublicationState | null> {
    const raw = await storage.read();
    if (raw === null) return null;
    let state: PublicationState;
    try { state = JSON.parse(raw) as PublicationState; } catch { throw new PublicationError("PUBLICATION_INVALID_STATE"); }
    if (!state || state.audit_sha256 !== digest({ ...state, audit_sha256: undefined })) throw new PublicationError("PUBLICATION_STATE_CORRUPT");
    if (!state || state.schema_version !== 1 || state.scope !== scope || !Number.isSafeInteger(state.revision) || state.revision < 1
      || typeof state.has_published !== "boolean" || !state.candidates || !state.releases || !state.requests || !Array.isArray(state.history)
      || (state.active_release_id !== null && typeof state.active_release_id !== "string")) throw new PublicationError("PUBLICATION_INVALID_STATE");
    for (const [id, candidate] of Object.entries(state.candidates)) {
      assertId(id); assertDocuments(candidate.documents);
      if (candidate.id !== id || candidate.content_sha256 !== candidateHash(scope, candidate)) throw new PublicationError("PUBLICATION_CANDIDATE_CORRUPT");
    }
    for (const [id, release] of Object.entries(state.releases)) {
      assertDocuments(release.documents);
      if (release.release_id !== id || !state.candidates[release.candidate_id] || Object.values(release.documents).some(doc => doc === null)
        || digest(release.index) !== digest(indexOf(release.documents)) || release.content_sha256 !== releaseHash(release)) throw new PublicationError("PUBLICATION_RELEASE_CORRUPT");
    }
    if ((state.active_release_id !== null && (!state.has_published || !Object.hasOwn(state.releases, state.active_release_id)))
      || (!state.has_published && Object.keys(state.releases).length)) throw new PublicationError("PUBLICATION_INVALID_HEAD");
    try { assertHistory(state, isolation); }
    catch (error) {
      if (error instanceof PublicationError) throw error;
      throw new PublicationError("PUBLICATION_AUDIT_CORRUPT", { cause: error });
    }
    return state;
  }
  function initial(): PublicationState {
    return { schema_version: 1, revision: 0, scope, active_release_id: null, has_published: false, head_revision: 0, audit_sha256: "",
      candidates: {}, releases: {}, history: [], requests: {} };
  }
  function replay(state: PublicationState, requestId: string, hash: string): boolean {
    if (!Object.hasOwn(state.requests, requestId)) return false;
    if (state.requests[requestId].content_sha256 !== hash) throw new PublicationError("PUBLICATION_REQUEST_CONTENT_MISMATCH");
    return true;
  }
  async function save(state: PublicationState, expected: number): Promise<void> {
    state.audit_sha256 = digest({ ...state, audit_sha256: undefined });
    if (!await storage.compareAndSwap(expected, JSON.stringify(state))) throw new PublicationError("PUBLICATION_REVISION_CONFLICT");
  }
  function snapshotOf(state: PublicationState | null): PublicationSnapshot | undefined {
    if (!state?.has_published) return undefined;
    if (state.active_release_id === null) return { release_id: null, documents: {}, index: [] };
    const { release_id, documents, index } = state.releases[state.active_release_id];
    return { release_id, documents, index };
  }
  return {
    read,
    async readBase() {
      const state = await read();
      return { snapshot: snapshotOf(state), head_revision: state?.head_revision ?? 0 };
    },
    async readSnapshot() {
      return snapshotOf(await read());
    },
    async stage(input) {
      assertId(input.request_id);
      if (input.parent_candidate_id !== undefined) assertId(input.parent_candidate_id);
      if (input.actor_user_id !== undefined) assertId(input.actor_user_id);
      if (input.parent_candidate_id !== undefined || input.actor_user_id !== undefined) {
        if (!input.actor_user_id || !input.reason?.trim() || input.expected_revision === undefined) throw new PublicationError("PUBLICATION_REVISION_AUDIT_REQUIRED");
      }
      if (input.base_release_id !== null) assertId(input.base_release_id);
      assertDocuments(input.documents);
      if (!Array.isArray(input.sources)) throw new PublicationError("PUBLICATION_INVALID_SOURCES");
      if (input.expected_revision !== undefined && (!Number.isSafeInteger(input.expected_revision) || input.expected_revision < 0)) throw new PublicationError("PUBLICATION_INVALID_REVISION");
      if (input.base_head_revision !== undefined && (!Number.isSafeInteger(input.base_head_revision) || input.base_head_revision < 0)) throw new PublicationError("PUBLICATION_INVALID_REVISION");
      const documents: PublicationDocuments = Object.fromEntries(Object.entries(input.documents).map(([key, doc]) => [key,
        doc === null ? null : { content: doc.content, provenance: readProvenance({ provenance: doc.provenance }, publicationBody(key, doc.content)) }]));
      const sources = input.sources.map(source => {
        assertId(source.id);
        if (typeof source.content !== "string") throw new PublicationError("PUBLICATION_INVALID_SOURCE");
        return { id: source.id, content: source.content, provenance: readProvenance({ provenance: source.provenance }, source.content) };
      });
      const generation = generationRef(input.generation);
      const hash = digest({ action: "stage", scope, ...input, documents, sources, generation });
      const state = await read() ?? initial();
      if (replay(state, input.request_id, hash)) return clone(state.candidates[state.requests[input.request_id].candidate_id]);
      if (input.expected_revision !== undefined && input.expected_revision !== state.revision) throw new PublicationError("PUBLICATION_REVISION_CONFLICT");
      if (input.base_release_id !== state.active_release_id) throw new PublicationError("PUBLICATION_BASE_RELEASE_CONFLICT");
      if (input.base_head_revision !== undefined && input.base_head_revision !== state.head_revision) throw new PublicationError("PUBLICATION_BASE_RELEASE_CONFLICT");
      if (input.parent_candidate_id !== undefined) {
        if (!Object.hasOwn(state.candidates, input.parent_candidate_id)) throw new PublicationError("PUBLICATION_CANDIDATE_NOT_FOUND");
        if (digest(sources) !== digest(state.candidates[input.parent_candidate_id].sources)) throw new PublicationError("PUBLICATION_REVISION_SOURCES_CHANGED");
      }
      const revision = state.revision + 1;
      const id = `candidate_${digest({ scope, request_id: input.request_id })}`;
      const history: PublicationHistory = { revision, request_id: input.request_id, candidate_id: id, action: "stage",
        actor_user_id: input.actor_user_id ?? null, reason: input.reason ?? "", evidence_refs: [], confirm_high_risk: false, at: new Date().toISOString(), release_id: null, validation_sha256: null };
      const candidate: PublicationCandidate = { id, request_id: input.request_id, base_release_id: input.base_release_id,
        base_head_revision: state.head_revision, parent_candidate_id: input.parent_candidate_id ?? null, actor_user_id: input.actor_user_id ?? null,
        documents: clone(documents), sources: clone(sources), generation, state: "candidate",
        content_sha256: "", validation: validatePublicationDocuments(documents, sources, isolation), history: [history] };
      candidate.content_sha256 = candidateHash(scope, candidate);
      state.candidates[id] = candidate;
      state.requests[input.request_id] = { content_sha256: hash, candidate_id: id, revision };
      state.history.push(history); state.revision = revision;
      await save(state, revision - 1);
      return clone(candidate);
    },
    async transition(input) {
      assertId(input.request_id); assertId(input.candidate_id); assertId(input.actor_user_id);
      if (typeof input.reason !== "string" || !input.reason.trim()) throw new PublicationError("PUBLICATION_REASON_REQUIRED");
      if (!Number.isSafeInteger(input.expected_revision) || input.expected_revision < 1) throw new PublicationError("PUBLICATION_INVALID_REVISION");
      if (!["validate", "publish", "reject", "withdraw", "rollback"].includes(input.action)) throw new PublicationError("PUBLICATION_INVALID_ACTION");
      const refs = input.evidence_refs ?? [];
      if (!Array.isArray(refs)) throw new PublicationError("PUBLICATION_INVALID_EVIDENCE_REFS");
      refs.forEach(assertId);
      const hash = digest({ ...input, evidence_refs: refs, confirm_high_risk: input.confirm_high_risk === true, scope });
      const state = await read();
      if (!state) throw new PublicationError("PUBLICATION_CANDIDATE_NOT_FOUND");
      if (replay(state, input.request_id, hash)) return state;
      if (state.revision !== input.expected_revision) throw new PublicationError("PUBLICATION_REVISION_CONFLICT");
      if (!Object.hasOwn(state.candidates, input.candidate_id)) throw new PublicationError("PUBLICATION_CANDIDATE_NOT_FOUND");
      const candidate = state.candidates[input.candidate_id];
      assertEvidenceRefs(candidate, refs, input.action === "rollback"
        ? Object.values(state.releases).filter(release => release.candidate_id === candidate.id).map(release => release.release_id) : []);
      const previous = state.active_release_id;
      const revision = state.revision + 1;
      let releaseId: string | null = null;
      if (input.action === "validate") {
        if (candidate.state !== "candidate") throw new PublicationError("PUBLICATION_INVALID_TRANSITION");
        const validation = validatePublicationDocuments(candidate.documents, candidate.sources, isolation);
        if (validation.hard_failures.length) throw new PublicationError("PUBLICATION_HARD_VALIDATION_FAILURE");
        if ((!validation.automatic || validation.requires_confirmation) && (!refs.length || input.confirm_high_risk !== true)) throw new PublicationError("PUBLICATION_MANUAL_CONFIRMATION_REQUIRED");
        candidate.validation = validation; candidate.state = "validated";
      } else if (input.action === "reject") {
        if (!["candidate", "validated"].includes(candidate.state)) throw new PublicationError("PUBLICATION_INVALID_TRANSITION");
        candidate.state = "rejected";
      } else if (input.action === "withdraw") {
        if (!previous || state.releases[previous].candidate_id !== candidate.id || candidate.state !== "published") throw new PublicationError("PUBLICATION_INVALID_TRANSITION");
        candidate.state = "withdrawn"; state.active_release_id = null;
      } else {
        let documents: Record<string, PublicationDocument>;
        let rollbackOf: string | null = null;
        if (input.action === "publish") {
          if (candidate.state !== "validated") throw new PublicationError("PUBLICATION_INVALID_TRANSITION");
          if (candidate.base_release_id !== previous || candidate.base_head_revision !== state.head_revision) throw new PublicationError("PUBLICATION_BASE_RELEASE_CONFLICT");
          if (candidate.validation.hard_failures.length) throw new PublicationError("PUBLICATION_HARD_VALIDATION_FAILURE");
          documents = applyPatch(previous ? state.releases[previous].documents : {}, candidate.documents);
        } else {
          if (!refs.length || input.confirm_high_risk !== true) throw new PublicationError("PUBLICATION_MANUAL_CONFIRMATION_REQUIRED");
          const old = Object.values(state.releases).reverse().find(release => release.candidate_id === candidate.id);
          if (!old || !["published", "superseded", "withdrawn"].includes(candidate.state)) throw new PublicationError("PUBLICATION_ROLLBACK_TARGET_NOT_PUBLISHED");
          documents = clone(old.documents); rollbackOf = old.release_id;
        }
        if (previous) state.candidates[state.releases[previous].candidate_id].state = "superseded";
        releaseId = `release_${digest({ scope, request_id: input.request_id })}`;
        const release: PublicationRelease = { release_id: releaseId, candidate_id: candidate.id,
          previous_release_id: previous, rollback_of: rollbackOf, documents, index: indexOf(documents),
          created_at: new Date().toISOString(), content_sha256: "" };
        release.content_sha256 = releaseHash(release); state.releases[releaseId] = release;
        state.active_release_id = releaseId; state.has_published = true; candidate.state = "published";
      }
      const history: PublicationHistory = { revision, request_id: input.request_id, candidate_id: candidate.id,
        action: input.action, actor_user_id: input.actor_user_id, reason: input.reason, evidence_refs: [...refs],
        confirm_high_risk: input.confirm_high_risk === true, at: new Date().toISOString(), release_id: releaseId,
        validation_sha256: input.action === "validate" ? digest(candidate.validation) : null };
      state.history.push(history); candidate.history.push(history); state.revision = revision;
      if (["publish", "withdraw", "rollback"].includes(input.action)) state.head_revision = revision;
      state.requests[input.request_id] = { content_sha256: hash, candidate_id: candidate.id, revision };
      await save(state, revision - 1);
      return state;
    },
  };
}
