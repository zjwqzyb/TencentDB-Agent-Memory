/** Wiki wire adapter for the v1 evidence envelope. No source text or credentials. */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import type { LlmClient } from "./llm.js";
import { buildPage, parseFrontmatter } from "./frontmatter.js";
import { resolveWikiContentPath } from "./safe-path.js";

type Json = Record<string, unknown>;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const scope = () => ({ team_id: null, user_id: null, agent_id: null, session_id: null, task_id: null, project_id: null, version: null, applicability: null });
const object = (value: unknown): Json => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Json : {};
export const wikiGenerationRef = (llm?: LlmClient, promptHash?: string) => ({
  generation_id: null, generation_log_id: null, generation_log_key: null,
  memory_prompt_id: promptHash ? "wiki:ingest-v2" : null,
  memory_prompt_version: promptHash ? 1 : null, memory_prompt_source: promptHash ? "system" : null,
  prompt_sha256: promptHash ?? null, model: llm?.config?.model ?? null,
  config_fingerprint: llm?.config?.modelConfig?.fingerprint ?? null,
  model_config_id: llm?.config?.modelConfig?.configId ?? null,
  model_config_version: llm?.config?.modelConfig?.version ?? null,
});

export function unknownWikiEvidence(issue = "missing_lineage"): Json {
  return {
    schema_version: 1, status: "legacy_unknown", content_sha256: null, source_refs: [], scope: scope(),
    claim_type: "unknown", confirmation_status: "legacy_unknown", evidence_level: "unknown",
    semantic_status: "not_reviewed", supersedes: [], generation: wikiGenerationRef(), issues: [issue],
  };
}

/** Only a file inside THIS Wiki's raw inventory can become a document reference. */
export function documentEvidence(projectPath: string, sourceFilename: string, llm?: LlmClient, promptHash?: string): Json {
  return readDocumentSnapshot(projectPath, sourceFilename, llm, promptHash).evidence;
}

/** One immutable read supplies both the model's input and its reference hash. */
export function readDocumentSnapshot(projectPath: string, sourceFilename: string, llm?: LlmClient, promptHash?: string): { sourceText: string; evidence: Json } {
  const rawRoot = resolve(projectPath, "raw/sources");
  const root = existsSync(rawRoot) ? realpathSync(rawRoot) : rawRoot;
  if (existsSync(rawRoot) && !root.startsWith(`${realpathSync(projectPath)}/`)) throw new Error("Source inventory escapes Wiki root");
  const full = resolve(root, sourceFilename);
  const inside = (file: string) => file.startsWith(`${root}/`);
  if (!inside(full)) throw new Error("Source escapes Wiki inventory");
  if (!existsSync(full)) return { sourceText: "", evidence: unknownWikiEvidence("source_not_in_inventory") };
  if (!inside(realpathSync(full))) throw new Error("Source symlink escapes Wiki inventory");
  if (!resolveWikiContentPath(projectPath, `raw/sources/${sourceFilename}`)) throw new Error("Source symlink escapes Wiki inventory");
  const source = readFileSync(full, "utf8");
  return { sourceText: source, evidence: {
    ...unknownWikiEvidence(), status: "source_linked", content_sha256: hash(source),
    source_refs: [{ layer: "document", id: `raw/sources/${relative(root, full).replace(/\\/g, "/")}`,
      role: "document", content_sha256: hash(source), event_time: null, recorded_at: null,
      scope: scope(), relation: "evidence" }],
    confirmation_status: "unconfirmed", evidence_level: "source_linked", generation: wikiGenerationRef(llm, promptHash), issues: [],
  } };
}

/** All inputs here come from code-owned sidecars or the current raw file. */
export function deriveWikiEvidence(body: string, inputs: Json[], llm?: LlmClient): Json {
  const refs = new Map<string, unknown>();
  for (const input of inputs) for (const ref of Array.isArray(input.source_refs) ? input.source_refs : []) {
    refs.set(JSON.stringify(ref), ref);
  }
  const complete = inputs.length > 0 && inputs.every((input) => input.status === "source_linked") && refs.size > 0;
  const latestGeneration = object(inputs.at(-1)?.generation);
  return {
    ...unknownWikiEvidence(), content_sha256: hash(body.trim()), status: complete ? "source_linked" : "unverified",
    source_refs: [...refs.values()], confirmation_status: "unconfirmed", evidence_level: complete ? "derived" : "unknown",
    generation: { ...wikiGenerationRef(llm), ...latestGeneration },
    issues: [...new Set(inputs.flatMap((input) => Array.isArray(input.issues) ? input.issues : []).concat(complete ? [] : ["incomplete_lineage"]))],
  };
}

function sidecarPath(projectPath: string, relPath: string): string {
  return join(projectPath, "_provenance", `${hash(relPath)}.json`);
}

export function readWikiEvidence(projectPath: string, relPath: string, body: string): Json {
  try {
    const result = object(object(JSON.parse(readFileSync(sidecarPath(projectPath, relPath), "utf8"))).provenance);
    if (result.schema_version !== 1) return unknownWikiEvidence("unsupported_provenance");
    const issues = new Set(Array.isArray(result.issues) ? result.issues.filter((issue): issue is string => typeof issue === "string") : []);
    if (result.content_sha256 !== hash(body.trim())) issues.add("content_changed");
    for (const source of Array.isArray(result.source_refs) ? result.source_refs.map(object) : []) {
      if (source.layer !== "document") continue;
      if (typeof source.id !== "string" || !source.id.startsWith("raw/sources/")) { issues.add("source_outside_inventory"); continue; }
      const file = resolveWikiContentPath(projectPath, source.id);
      if (!file) { issues.add("source_missing_or_inaccessible"); continue; }
      if (hash(readFileSync(file, "utf8")) !== source.content_sha256) issues.add("source_changed");
    }
    if (issues.has("content_changed") || issues.has("source_outside_inventory") || issues.has("source_missing_or_inaccessible") || issues.has("source_changed")) return {
      ...result, status: "unverified", confirmation_status: "unconfirmed", semantic_status: "not_reviewed",
      evidence_level: "unknown", issues: [...issues],
    };
    return { ...result, confirmation_status: "unconfirmed", semantic_status: "not_reviewed" };
  } catch { return unknownWikiEvidence(); }
}

export function writeWikiEvidence(projectPath: string, relPath: string, provenance: Json): void {
  const file = sidecarPath(projectPath, relPath);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ provenance }), "utf8");
}

export function withWikiEvidence(content: string, provenance: Json): string {
  const { frontmatter, body } = parseFrontmatter(content);
  // Discard model-written metadata entirely. It is never evidence.
  const sources = provenance.status === "source_linked" && Array.isArray(provenance.source_refs)
    ? provenance.source_refs.map(object).filter((ref) => ref.layer === "document" && ref.role === "document"
      && ref.relation === "evidence" && typeof ref.id === "string" && ref.id.startsWith("raw/sources/")
      && !ref.id.split("/").includes("..") && /^[a-f0-9]{64}$/.test(String(ref.content_sha256)))
      .map((ref) => String(ref.id).slice("raw/sources/".length)) : [];
  return buildPage({ ...frontmatter, sources: [...new Set(sources)], metadata: { provenance } }, body);
}

/** Read projection only; never writes legacy/edited pages back to disk. */
export function projectWikiRead(projectPath: string, relPath: string, content: string): string {
  const { frontmatter, body } = parseFrontmatter(content);
  const projected = withWikiEvidence(content, readWikiEvidence(projectPath, relPath, body));
  return frontmatter.locked === true ? projected.replace(/^---\n/, "---\nlocked: true\n") : projected;
}

export function sourcePromptHash(systemPrompt: string): string { return hash(systemPrompt); }
