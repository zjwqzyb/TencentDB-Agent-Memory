import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { EvidenceEnvelope } from "../provenance/contract.js";
import type { SkillCore } from "./skill-core.js";
import { parseSkillFile, validateSkillFile } from "./skill-format.js";

export type SkillCandidateAction = "create" | "update" | "patch" | "files_write";
export type SkillCandidateStatus = "draft" | "validated" | "published" | "withdrawn";

export interface SkillCandidateInput {
  team_id: string;
  user_id: string;
  agent_id: string;
  task_id?: string;
  session_id?: string;
  action: SkillCandidateAction;
  name: string;
  skill_id?: string;
  version?: number;
  content?: string;
  payload?: Record<string, unknown>;
  evidence?: EvidenceEnvelope[];
  source_fingerprint?: string;
  execution?: { positive: "passed" | "failed" | "not_run"; negative: "passed" | "failed" | "not_run"; commands?: string[]; paths?: string[] };
}

export interface SkillCandidate {
  candidate_id: string;
  source_fingerprint: string;
  team_id: string;
  user_id: string;
  agent_id: string;
  task_id: string | null;
  session_id: string | null;
  action: SkillCandidateAction;
  name: string;
  skill_id: string | null;
  version: number | null;
  content: string | null;
  payload: Record<string, unknown>;
  evidence: EvidenceEnvelope[];
  execution: { positive: "passed" | "failed" | "not_run"; negative: "passed" | "failed" | "not_run"; commands: string[]; paths: string[] };
  status: SkillCandidateStatus;
  validation: { status: "passed" | "unknown"; issues: string[] };
  created_at: string;
  updated_at: string;
  actor_id: string;
  reviewer_id: string | null;
  review_reason: string | null;
  history: Array<{ status: SkillCandidateStatus; actor_id: string; reviewer_id: string | null; reason: string | null; at: string; content_sha256: string | null }>;
}

export interface SkillCandidateStoreOptions {
  team_id?: string;
  storage_path?: string;
  now?: () => number;
  id?: () => string;
}

export interface CandidateRetryOptions {
  max_attempts?: number;
  retryable?: (error: unknown) => boolean;
}

const retryableCandidateError = (error: unknown): boolean =>
  /ETIMEDOUT|ECONNRESET|EAI_AGAIN|timeout|temporar/i.test(error instanceof Error ? error.message : String(error));

export function stageSkillCandidateWithRetry(
  store: Pick<SkillCandidateStore, "stage">,
  input: SkillCandidateInput,
  options: CandidateRetryOptions = {},
): SkillCandidate {
  const maxAttempts = Math.max(1, options.max_attempts ?? 2);
  const isRetryable = options.retryable ?? retryableCandidateError;
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try { return store.stage(input); } catch (error) {
      lastError = error;
      if (attempt === maxAttempts || !isRetryable(error)) throw error;
    }
  }
  throw lastError;
}

/** Apply a validated candidate to the formal SkillCore behind an explicit gate. */
export async function publishSkillCandidate(
  store: SkillCandidateStore,
  candidateId: string,
  reviewer_id: string,
  reason: string,
  apply: (candidate: SkillCandidate) => Promise<void>,
): Promise<SkillCandidate> {
  const candidate = store.get(candidateId);
  if (!candidate || candidate.status !== "validated") throw new Error("SKILL_CANDIDATE_NOT_VALIDATED");
  await apply(candidate);
  return store.publish(candidateId, reviewer_id, reason);
}

/** Concrete bridge used by the service layer; the candidate store never writes SkillCore by itself. */
export async function publishSkillCandidateToCore(
  store: SkillCandidateStore,
  candidateId: string,
  reviewer_id: string,
  reason: string,
  core: SkillCore,
): Promise<SkillCandidate> {
  return publishSkillCandidate(store, candidateId, reviewer_id, reason, async (candidate) => {
    const ids = { user_id: reviewer_id, team_id: candidate.team_id, agent_id: candidate.agent_id, task_id: candidate.task_id ?? undefined };
    if (candidate.action === "create") {
      if (!candidate.content) throw new Error("SKILL_CANDIDATE_CONTENT_REQUIRED");
      await core.create({ ...ids, name: candidate.name, content: candidate.content });
      return;
    }
    if (candidate.action === "update") {
      if (!candidate.skill_id || candidate.version === null || !candidate.content) throw new Error("SKILL_CANDIDATE_TARGET_REQUIRED");
      await core.update({ ...ids, skill_id: candidate.skill_id, expected_version: candidate.version, content: candidate.content });
      return;
    }
    if (!candidate.skill_id || candidate.version === null) throw new Error("SKILL_CANDIDATE_TARGET_REQUIRED");
    if (candidate.action === "patch") {
      const payload = candidate.payload;
      await core.patch({ ...ids, skill_id: candidate.skill_id, expected_version: candidate.version,
        old_string: String(payload.old_string ?? ""), new_string: String(payload.new_string ?? ""), replace_all: payload.replace_all === true });
      return;
    }
    const payload = candidate.payload;
    await core.writeFiles({ ...ids, skill_id: candidate.skill_id, expected_version: candidate.version, files: [{
      path: String(payload.path ?? ""), content: String(payload.content ?? ""), encoding: payload.encoding === "base64" ? "base64" : "utf-8",
      mime_type: typeof payload.mime_type === "string" ? payload.mime_type : undefined, is_executable: payload.is_executable === true,
    }] });
  });
}

function stableFingerprint(input: SkillCandidateInput): string {
  const raw = JSON.stringify({
    team_id: input.team_id, action: input.action, name: input.name,
    skill_id: input.skill_id ?? null, version: input.version ?? null,
    content: input.content ?? null, payload: input.payload ?? null,
    execution: input.execution ?? null,
    source_fingerprint: input.source_fingerprint ?? null,
  });
  return createHash("sha256").update(raw).digest("hex");
}

function evidenceState(evidence: EvidenceEnvelope[], input?: Pick<SkillCandidateInput, "action" | "content" | "payload">): SkillCandidate["validation"] {
  const issues = new Set<string>();
  if (evidence.length === 0) issues.add("missing_evidence");
  for (const item of evidence) {
    if (item.status !== "source_linked" || item.source_refs.length === 0) issues.add("evidence_unknown");
    if (item.confirmation_status !== "unconfirmed") issues.add("confirmation_state_unknown");
    if (item.issues.length) for (const issue of item.issues) issues.add(issue);
  }
  if (input) {
    if (["create", "update", "patch"].includes(input.action)) {
      if (!input.content) issues.add("format_missing");
      else {
        try { validateSkillFile(parseSkillFile(input.content)); } catch { issues.add("format_invalid"); }
        const sections: Array<[string, RegExp]> = [
          ["trigger", /(trigger|触发|适用范围|when)/i],
          ["input", /(input|输入|前置)/i],
          ["steps", /(step|步骤|流程)/i],
          ["output", /(output|输出|结果)/i],
          ["failure", /(fail|失败|异常|回滚)/i],
        ];
        for (const [name, pattern] of sections) if (!pattern.test(input.content)) issues.add(`missing_skill_section:${name}`);
      }
    }
    if (input.action === "files_write") {
      const path = typeof input.payload?.path === "string" ? input.payload.path : "";
      if (!path || path.startsWith("/") || path.split(/[\\/]/).includes("..")) issues.add("resource_path_invalid");
    }
    if (!input.execution || input.execution.positive !== "passed" || input.execution.negative !== "passed") issues.add("execution_not_run_or_failed");
  }
  return issues.size ? { status: "unknown", issues: [...issues] } : { status: "passed", issues: [] };
}

export class SkillCandidateStore {
  private readonly rows = new Map<string, SkillCandidate>();
  private readonly byFingerprint = new Map<string, string>();
  private readonly teamId?: string;
  private readonly now: () => number;
  private readonly id: () => string;
  private readonly storagePath?: string;

  constructor(options: SkillCandidateStoreOptions = {}) {
    this.teamId = options.team_id;
    this.now = options.now ?? Date.now;
    this.id = options.id ?? randomUUID;
    this.storagePath = options.storage_path;
    this.load();
  }

  stage(input: SkillCandidateInput): SkillCandidate {
    this.assertTeam(input.team_id);
    for (const item of input.evidence ?? []) {
      const scopes = [item.scope, ...item.source_refs.map((ref) => ref.scope)];
      if (scopes.some((scope) => scope.team_id && scope.team_id !== input.team_id)) throw new Error("SKILL_CANDIDATE_EVIDENCE_SCOPE_MISMATCH");
    }
    const fingerprint = input.source_fingerprint ?? stableFingerprint(input);
    const existingId = this.byFingerprint.get(`${input.team_id}:${fingerprint}`);
    if (existingId) return structuredClone(this.rows.get(existingId)!);
    const now = new Date(this.now()).toISOString();
    const row: SkillCandidate = {
      candidate_id: `skc-${this.id()}`,
      source_fingerprint: fingerprint,
      team_id: input.team_id, user_id: input.user_id, agent_id: input.agent_id,
      task_id: input.task_id ?? null, session_id: input.session_id ?? null,
      action: input.action, name: input.name, skill_id: input.skill_id ?? null,
      version: input.version ?? null, content: input.content ?? null,
      payload: structuredClone(input.payload ?? {}), evidence: structuredClone(input.evidence ?? []),
      execution: { positive: input.execution?.positive ?? "not_run", negative: input.execution?.negative ?? "not_run",
        commands: [...(input.execution?.commands ?? [])], paths: [...(input.execution?.paths ?? [])] },
      status: "draft", validation: evidenceState(input.evidence ?? [], input),
      created_at: now, updated_at: now, actor_id: input.user_id,
      reviewer_id: null, review_reason: null,
      history: [{ status: "draft", actor_id: input.user_id, reviewer_id: null, reason: null, at: now,
        content_sha256: input.content ? createHash("sha256").update(input.content).digest("hex") : null }],
    };
    this.rows.set(row.candidate_id, row);
    this.byFingerprint.set(`${input.team_id}:${fingerprint}`, row.candidate_id);
    try { this.persist(); } catch (error) {
      this.rows.delete(row.candidate_id);
      this.byFingerprint.delete(`${input.team_id}:${fingerprint}`);
      throw error;
    }
    return structuredClone(row);
  }

  get(candidateId: string): SkillCandidate | undefined {
    const row = this.rows.get(candidateId);
    return row ? structuredClone(row) : undefined;
  }

  list(options: { team_id: string; status?: SkillCandidateStatus } ): SkillCandidate[] {
    this.assertTeam(options.team_id);
    return [...this.rows.values()].filter((row) => row.team_id === options.team_id && (!options.status || row.status === options.status))
      .map((row) => structuredClone(row));
  }

  validate(candidateId: string, reviewer_id: string, reason: string, execution?: SkillCandidateInput["execution"]): SkillCandidate {
    const row = this.require(candidateId);
    if (row.status === "withdrawn") throw new Error("SKILL_CANDIDATE_WITHDRAWN");
    if (row.status === "published") throw new Error("SKILL_CANDIDATE_ALREADY_PUBLISHED");
    const before = structuredClone(row);
    if (execution) row.execution = { positive: execution.positive, negative: execution.negative, commands: [...(execution.commands ?? [])], paths: [...(execution.paths ?? [])] };
    const now = new Date(this.now()).toISOString();
    row.validation = evidenceState(row.evidence, row);
    row.reviewer_id = reviewer_id;
    row.review_reason = reason;
    row.updated_at = now;
    if (row.validation.status === "passed") row.status = "validated";
    row.history.push({ status: row.status, actor_id: row.actor_id, reviewer_id, reason, at: now,
      content_sha256: row.content ? createHash("sha256").update(row.content).digest("hex") : null });
    try { this.persist(); } catch (error) { Object.assign(row, before); throw error; }
    return structuredClone(row);
  }

  publish(candidateId: string, reviewer_id: string, reason: string): SkillCandidate {
    const row = this.require(candidateId);
    if (row.status !== "validated") throw new Error("SKILL_CANDIDATE_NOT_VALIDATED");
    const before = structuredClone(row);
    row.status = "published";
    row.reviewer_id = reviewer_id;
    row.review_reason = reason;
    row.updated_at = new Date(this.now()).toISOString();
    row.history.push({ status: row.status, actor_id: row.actor_id, reviewer_id, reason, at: row.updated_at,
      content_sha256: row.content ? createHash("sha256").update(row.content).digest("hex") : null });
    try { this.persist(); } catch (error) { Object.assign(row, before); throw error; }
    return structuredClone(row);
  }

  withdraw(candidateId: string, actor_id: string, reason: string): SkillCandidate {
    const row = this.require(candidateId);
    const before = structuredClone(row);
    row.status = "withdrawn";
    row.reviewer_id = actor_id;
    row.review_reason = reason;
    row.updated_at = new Date(this.now()).toISOString();
    row.history.push({ status: row.status, actor_id, reviewer_id: actor_id, reason, at: row.updated_at,
      content_sha256: row.content ? createHash("sha256").update(row.content).digest("hex") : null });
    try { this.persist(); } catch (error) { Object.assign(row, before); throw error; }
    return structuredClone(row);
  }

  private require(candidateId: string): SkillCandidate {
    const row = this.rows.get(candidateId);
    if (!row) throw new Error("SKILL_CANDIDATE_NOT_FOUND");
    return row;
  }

  private assertTeam(teamId: string): void {
    if (this.teamId && this.teamId !== teamId) throw new Error("SKILL_CANDIDATE_TEAM_MISMATCH");
  }

  private load(): void {
    if (!this.storagePath) return;
    try {
      const rows = JSON.parse(readFileSync(this.storagePath, "utf8")) as SkillCandidate[];
      for (const row of rows) {
        this.rows.set(row.candidate_id, row);
        this.byFingerprint.set(`${row.team_id}:${row.source_fingerprint}`, row.candidate_id);
      }
    } catch { /* missing or corrupt draft file starts empty; formal skills remain untouched */ }
  }

  private persist(): void {
    if (!this.storagePath) return;
    mkdirSync(dirname(this.storagePath), { recursive: true });
    const tmp = `${this.storagePath}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify([...this.rows.values()]), "utf8");
    renameSync(tmp, this.storagePath);
  }
}
