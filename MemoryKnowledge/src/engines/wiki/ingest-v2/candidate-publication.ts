import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { resolveWikiContentPath } from "./safe-path.js";
import { writeWikiEvidence } from "./provenance.js";
import { rebuildIndexFile } from "./index-builder.js";
import { parseFrontmatter } from "./frontmatter.js";

export type WikiCandidateStatus = "draft" | "validated" | "published" | "withdrawn";
export interface WikiCandidateInput {
  wiki_id: string;
  team_id: string;
  source_filename: string;
  page_path: string;
  source_fingerprint: string;
  content: string;
  provenance: Record<string, unknown>;
  version?: string | null;
  actor_id: string;
}
export interface WikiCandidate {
  candidate_id: string;
  wiki_id: string;
  team_id: string;
  source_filename: string;
  page_path: string;
  source_fingerprint: string;
  content: string;
  provenance: Record<string, unknown>;
  version: string | null;
  status: WikiCandidateStatus;
  validation: { status: "passed" | "unknown"; issues: string[] };
  created_at: string;
  updated_at: string;
  actor_id: string;
  reviewer_id: string | null;
  review_reason: string | null;
  history: Array<{ status: WikiCandidateStatus; actor_id: string; reviewer_id: string | null; reason: string | null; at: string; content_sha256: string }>;
}

export interface WikiCandidateStoreOptions { team_id?: string; storage_path?: string; now?: () => number; id?: () => string; }

/** Apply a validated candidate to the formal Wiki writer only after explicit review. */
export async function publishWikiCandidate(
  store: WikiCandidateStore,
  candidateId: string,
  reviewer_id: string,
  reason: string,
  apply: (candidate: WikiCandidate) => Promise<void> | void,
): Promise<WikiCandidate> {
  const candidate = store.get(candidateId);
  if (!candidate || candidate.status !== "validated") throw new Error("WIKI_CANDIDATE_NOT_VALIDATED");
  await apply(candidate);
  return store.publish(candidateId, reviewer_id, reason);
}

/** Safe default formal writer for a reviewed candidate. Callers that need LLM merge can supply their own writer. */
export async function publishWikiCandidateToProject(
  store: WikiCandidateStore,
  candidateId: string,
  reviewer_id: string,
  reason: string,
  projectPath: string,
): Promise<WikiCandidate> {
  return publishWikiCandidate(store, candidateId, reviewer_id, reason, async (candidate) => {
    const file = resolveWikiContentPath(projectPath, candidate.page_path, true);
    if (!file) throw new Error("WIKI_CANDIDATE_PATH_INVALID");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, candidate.content, "utf8");
    writeWikiEvidence(projectPath, candidate.page_path, candidate.provenance);
    rebuildIndexFile(projectPath);
  });
}
function validation(provenance: Record<string, unknown>, content?: string): WikiCandidate["validation"] {
  const refs = Array.isArray(provenance.source_refs) ? provenance.source_refs : [];
  const issues = Array.isArray(provenance.issues) ? provenance.issues.filter((x): x is string => typeof x === "string") : [];
  if (provenance.status !== "source_linked" || refs.length === 0) issues.push("evidence_unknown");
  if (content !== undefined) {
    try { const parsed = parseFrontmatter(content); if (!parsed.hasFrontmatter || typeof parsed.frontmatter.type !== "string" || !parsed.frontmatter.type.trim()) issues.push("format_invalid"); }
    catch { issues.push("format_invalid"); }
  }
  return issues.length ? { status: "unknown", issues: [...new Set(issues)] } : { status: "passed", issues: [] };
}

export class WikiCandidateStore {
  private readonly rows = new Map<string, WikiCandidate>();
  private readonly fingerprints = new Map<string, string>();
  private readonly teamId?: string;
  private readonly now: () => number;
  private readonly id: () => string;
  private readonly storagePath?: string;
  constructor(options: WikiCandidateStoreOptions = {}) { this.teamId = options.team_id; this.now = options.now ?? Date.now; this.id = options.id ?? randomUUID; this.storagePath = options.storage_path; this.load(); }

  stage(input: WikiCandidateInput): WikiCandidate {
    this.assertTeam(input.team_id);
    if (!input.page_path.startsWith("wiki/") || input.page_path.startsWith("/") || input.page_path.split(/[\\/]/).includes("..")) throw new Error("WIKI_CANDIDATE_PATH_INVALID");
    if (input.source_filename.startsWith("/") || input.source_filename.split(/[\\/]/).includes("..")) throw new Error("WIKI_CANDIDATE_SOURCE_INVALID");
    const scopes = [input.provenance.scope, ...(Array.isArray(input.provenance.source_refs) ? input.provenance.source_refs.map((ref) => (ref as Record<string, unknown>).scope) : [])];
    if (scopes.some((scope) => scope && typeof scope === "object" && (scope as Record<string, unknown>).team_id && (scope as Record<string, unknown>).team_id !== input.team_id)) throw new Error("WIKI_CANDIDATE_EVIDENCE_SCOPE_MISMATCH");
    const fp = `${input.wiki_id}:${input.page_path}:${input.source_fingerprint}`;
    const previous = this.fingerprints.get(fp);
    if (previous) return structuredClone(this.rows.get(previous)!);
    const now = new Date(this.now()).toISOString();
    const row: WikiCandidate = { candidate_id: `wkc-${this.id()}`, wiki_id: input.wiki_id, team_id: input.team_id,
      source_filename: input.source_filename, page_path: input.page_path, source_fingerprint: input.source_fingerprint,
      content: input.content, provenance: structuredClone(input.provenance), version: input.version ?? null, status: "draft",
      validation: validation(input.provenance, input.content), created_at: now, updated_at: now, actor_id: input.actor_id, reviewer_id: null, review_reason: null, history: [] };
    row.history = [{ status: "draft", actor_id: input.actor_id, reviewer_id: null, reason: null, at: now,
      content_sha256: createHash("sha256").update(input.content).digest("hex") }];
    this.rows.set(row.candidate_id, row); this.fingerprints.set(fp, row.candidate_id); this.persist(); return structuredClone(row);
  }
  get(candidateId: string): WikiCandidate | undefined { const row = this.rows.get(candidateId); return row ? structuredClone(row) : undefined; }
  list(options: { team_id: string; wiki_id?: string; status?: WikiCandidateStatus }): WikiCandidate[] {
    this.assertTeam(options.team_id);
    return [...this.rows.values()].filter((row) => row.team_id === options.team_id && (!options.wiki_id || row.wiki_id === options.wiki_id) && (!options.status || row.status === options.status)).map((row) => structuredClone(row));
  }
  validate(candidateId: string, reviewer_id: string, reason: string): WikiCandidate {
    const row = this.require(candidateId); if (row.status === "withdrawn") throw new Error("WIKI_CANDIDATE_WITHDRAWN"); if (row.status === "published") throw new Error("WIKI_CANDIDATE_ALREADY_PUBLISHED"); const before = structuredClone(row); row.validation = validation(row.provenance, row.content); row.reviewer_id = reviewer_id; row.review_reason = reason; row.updated_at = new Date(this.now()).toISOString();
    if (row.validation.status === "passed") row.status = "validated";
    row.history.push({ status: row.status, actor_id: row.actor_id, reviewer_id, reason, at: row.updated_at, content_sha256: createHash("sha256").update(row.content).digest("hex") });
    try { this.persist(); } catch (error) { Object.assign(row, before); throw error; }
    return structuredClone(row);
  }
  publish(candidateId: string, reviewer_id: string, reason: string): WikiCandidate {
    const row = this.require(candidateId); if (row.status !== "validated") throw new Error("WIKI_CANDIDATE_NOT_VALIDATED"); const before = structuredClone(row);
    row.status = "published"; row.reviewer_id = reviewer_id; row.review_reason = reason; row.updated_at = new Date(this.now()).toISOString(); row.history.push({ status: row.status, actor_id: row.actor_id, reviewer_id, reason, at: row.updated_at, content_sha256: createHash("sha256").update(row.content).digest("hex") }); try { this.persist(); } catch (error) { Object.assign(row, before); throw error; } return structuredClone(row);
  }
  withdraw(candidateId: string, actor_id: string, reason: string): WikiCandidate {
    const row = this.require(candidateId); const before = structuredClone(row); row.status = "withdrawn"; row.reviewer_id = actor_id; row.review_reason = reason; row.updated_at = new Date(this.now()).toISOString(); row.history.push({ status: row.status, actor_id, reviewer_id: actor_id, reason, at: row.updated_at, content_sha256: createHash("sha256").update(row.content).digest("hex") }); try { this.persist(); } catch (error) { Object.assign(row, before); throw error; } return structuredClone(row);
  }
  isFormallyVisible(candidateId: string): boolean { return this.require(candidateId).status === "published"; }
  private require(id: string): WikiCandidate { const row = this.rows.get(id); if (!row) throw new Error("WIKI_CANDIDATE_NOT_FOUND"); return row; }
  private assertTeam(teamId: string): void { if (this.teamId && this.teamId !== teamId) throw new Error("WIKI_CANDIDATE_TEAM_MISMATCH"); }
  private load(): void {
    if (!this.storagePath) return;
    try {
      const rows = JSON.parse(readFileSync(this.storagePath, "utf8")) as WikiCandidate[];
      for (const row of rows) { this.rows.set(row.candidate_id, row); this.fingerprints.set(`${row.wiki_id}:${row.page_path}:${row.source_fingerprint}`, row.candidate_id); }
    } catch { /* missing or corrupt draft file starts empty */ }
  }
  private persist(): void {
    if (!this.storagePath) return;
    mkdirSync(dirname(this.storagePath), { recursive: true });
    const tmp = `${this.storagePath}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify([...this.rows.values()]), "utf8");
    renameSync(tmp, this.storagePath);
  }
}
