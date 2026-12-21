/**
 * SceneExtractor: LLM-driven memory extraction into scene blocks.
 *
 * Replaces the keyword-based SceneManager.processNewMemories() with an
 * LLM agent that autonomously reads/writes scene block files using tools.
 *
 * Security: The LLM is sandboxed — workspaceDir is set to scene_blocks/
 * so it can ONLY operate on .md scene files. System files (checkpoint,
 * scene_index, persona.md) are physically invisible to the LLM.
 *
 * Flow:
 *   1. Pin a published snapshot or explicit legacy input + build summaries
 *   2. Assemble extraction prompt with memories + scene context
 *   3. Run with an in-memory file capability containing authorized inputs
 *   4. Persist a candidate patch and evidence; published content stays intact
 *   5. Parse LLM text output for out-of-band persona update signals
 */

import { CleanContextRunner } from "../../utils/clean-context-runner.js";
import { CheckpointManager } from "../../utils/checkpoint.js";
import { readSceneIndex } from "../scene/scene-index.js";
import type { SceneIndexEntry } from "../scene/scene-index.js";
import { parseSceneBlock, formatSceneBlock } from "../scene/scene-format.js";
import type { MemoryPromptMode } from "../../config.js";
import { buildSceneExtractionPrompt } from "../prompts/scene-extraction.js";
import { report } from "../report/reporter.js";
import type { LLMRunner, Logger, TraceContext } from "../types.js";
import { buildTraceParams } from "../types.js";
import type { StorageAdapter } from "../storage/adapter.js";
import { StoragePaths } from "../storage/types.js";
import type { ResolvedMemoryPrompt } from "../memory-prompt/types.js";
import { composeMemorySystemPrompt } from "../memory-prompt/composer.js";
import { createHash } from "node:crypto";
import { contentHash, deriveProvenance, readProvenance, type GenerationRef } from "../provenance/contract.js";
import { buildPromptGenerationRef, buildGenerationLogIdentity, buildGenerationProvenance } from "../memory-generation-log/store.js";
import { readProfileProvenance } from "./provenance-storage.js";
import { GenerationWorkspace, requireToolOverrides, safeSceneFilename } from "./generation-workspace.js";
import { readProfileDocument } from "./profile-document-io.js";

import { createPublicationRepository, type PublicationRepository } from "../profile/publication.js";
import type { PublicationDocuments, PublicationSource } from "../profile/publication-validation.js";

const TAG = "[memory-tdai] [extractor]";

type ExtractorLogger = Logger;

export interface ExtractionResult {
  memoriesProcessed: number;
  success: boolean;
  error?: string;
  /** True if LLM ran but produced no file changes (scene_index unchanged). */
  emptyExtraction?: boolean;
  /** Candidate scene-file delta; no published file or index is changed. */
  sceneDiff?: PersistedSceneDiff;
  candidateId?: string;
  publicationPending?: boolean;
}

export interface SceneFileSnapshot {
  filename: string;
  sha256: string;
  chars: number;
  parseable: boolean;
  created: string;
  updated: string;
  summary: string;
  heat: number;
  /** Present in memory only; diagnostic serialization decides whether it may be logged. */
  content: string;
  raw: string;
}

export interface PersistedSceneDiff {
  beforeFiles: string[];
  afterFiles: string[];
  created: SceneFileSnapshot[];
  updated: Array<{ before: SceneFileSnapshot; after: SceneFileSnapshot }>;
  deleted: SceneFileSnapshot[];
}

export interface SceneExtractorOptions {
  dataDir: string;
  config: unknown;
  model?: string;
  maxScenes?: number;
  /** Prompt family for L2 scene extraction (default: chat). */
  promptMode?: MemoryPromptMode;
  /** Resolved custom strategy. Undefined preserves the current system prompt exactly. */
  memoryPrompt?: ResolvedMemoryPrompt;
  sceneBackupCount?: number;
  timeoutMs?: number;
  logger?: ExtractorLogger;
  /** Plugin instance ID for metric reporting (optional) */
  instanceId?: string;
  /**
   * Host-neutral LLM runner. When provided, used instead of creating
   * a CleanContextRunner (decouples from OpenClaw runtime).
   * Must be configured with `enableTools: true`.
   */
  llmRunner?: LLMRunner;
  /** StorageAdapter for file operations (COS/local). Falls back to fs when absent. */
  storage?: StorageAdapter;
  /** langfuse 上报身份四元组（team/user/agent/session）。传下来会填充 trace 顶级字段。 */
  traceContext?: TraceContext;
  generation?: Partial<GenerationRef>;
  publication?: PublicationRepository;
}

export interface SceneMemoryInput {
  content: string;
  created_at: string;
  id?: string;
  metadata?: Record<string, unknown>;
  source_message_ids?: string[];
}

/**
 * Parse LLM text output for a persona update request signal.
 *
 * Supports multiple formats for robustness:
 * - Block: [PERSONA_UPDATE_REQUEST]reason: xxx[/PERSONA_UPDATE_REQUEST]
 * - Inline: PERSONA_UPDATE_REQUEST: xxx
 */
export function parsePersonaUpdateSignal(text: string): { reason: string } | null {
  // Block format: [PERSONA_UPDATE_REQUEST]...[/PERSONA_UPDATE_REQUEST]
  const blockMatch = text.match(
    /\[PERSONA_UPDATE_REQUEST\]\s*(?:reason:\s*)?(.+?)\s*\[\/PERSONA_UPDATE_REQUEST\]/s,
  );
  if (blockMatch) return { reason: blockMatch[1]!.trim() };

  // Inline format: PERSONA_UPDATE_REQUEST: reason text
  const inlineMatch = text.match(
    /PERSONA_UPDATE_REQUEST:\s*(.+?)(?:\n|$)/,
  );
  if (inlineMatch) return { reason: inlineMatch[1]!.trim() };

  return null;
}

export class SceneExtractor {
  private dataDir: string;
  private runner: LLMRunner;
  private maxScenes: number;
  private promptMode: MemoryPromptMode;
  private memoryPrompt: ResolvedMemoryPrompt | undefined;
  private timeoutMs: number;
  private logger: ExtractorLogger | undefined;
  private instanceId: string | undefined;
  private storage: StorageAdapter | undefined;
  private traceContext: TraceContext | undefined;
  private generation: Partial<GenerationRef> | undefined;

  readonly publication: PublicationRepository;
  lastCandidateId: string | undefined;

  constructor(opts: SceneExtractorOptions) {
    this.publication = opts.publication ?? createPublicationRepository({ dataDir: opts.dataDir, storage: opts.storage, isolation: opts.traceContext });
    this.dataDir = opts.dataDir;
    this.generation = opts.generation;
    this.maxScenes = opts.maxScenes ?? 15;
    this.promptMode = opts.promptMode ?? "chat";
    this.memoryPrompt = opts.memoryPrompt;
    this.timeoutMs = opts.timeoutMs ?? 300_000; // 5 min — LLM may do multiple tool calls
    this.logger = opts.logger;
    this.instanceId = opts.instanceId;
    this.storage = opts.storage;
    this.traceContext = opts.traceContext;

    // Use injected LLMRunner if available, otherwise fall back to CleanContextRunner
    this.runner = opts.llmRunner ?? new CleanContextRunner({
      config: opts.config,
      modelRef: opts.model,
      enableTools: true,
      logger: opts.logger,
    });

    this.logger?.debug?.(`${TAG} Created: dataDir=${opts.dataDir}, model=${opts.model ?? "(default)"}, promptMode=${this.promptMode}, maxScenes=${this.maxScenes}, timeout=${this.timeoutMs}ms`);
  }

  /**
   * Extract a batch of memories into scene blocks using the LLM agent.
   *
   * @param memories - Array of raw memory records from the API
   * @returns Extraction result with count and success flag
   */
  async extract(memories: SceneMemoryInput[]): Promise<ExtractionResult> {
    const extractStartMs = Date.now();
    this.logger?.info(`${TAG} extract() start: ${memories.length} memories`);

    if (memories.length === 0) {
      this.logger?.debug?.(`${TAG} extract() skipped: no memories`);
      return { memoriesProcessed: 0, success: true };
    }
    try { requireToolOverrides(this.runner); } catch (error) {
      this.logger?.error(`${TAG} ${String(error)}; no generation was invoked`);
      return { memoriesProcessed: 0, success: false, error: "LLM_TOOL_OVERRIDE_UNSUPPORTED" };
    }

    this.lastCandidateId = undefined;
    const cpManager = new CheckpointManager(this.dataDir, this.logger, this.storage);
    // Capture one publication version before the model runs. A later publish
    // cannot silently rebase this candidate onto different evidence.
    let published;
    let baseHeadRevision: number | undefined;
    try {
      if (this.publication.readBase) {
        const base = await this.publication.readBase();
        published = base.snapshot; baseHeadRevision = base.head_revision;
      } else published = await this.publication.readSnapshot();
    }
    catch (error) { return { memoriesProcessed: 0, success: false, error: String(error) }; }
    const index = published?.index ?? await readSceneIndex(this.dataDir, this.storage);

    // Build scene summaries for the prompt (relative filenames only)
    const { summaries: sceneSummaries, filenames: existingSceneFiles } =
      this.buildSceneSummaries(index);

    // Build scene count warning (tiered system)
    let sceneCountWarning: string | undefined;
    const sceneCount = index.length;
    if (sceneCount >= this.maxScenes) {
      sceneCountWarning = `当前场景数量为 **${sceneCount} 个**，达到建议预算 ${this.maxScenes} 个。证据或适用范围不兼容时保留分层内容，不为数量合并或删除条件、否定和例外。`;
      this.logger?.warn(`${TAG} extract() scene count at limit: ${sceneCount}/${this.maxScenes}`);
    } else if (sceneCount === this.maxScenes - 1) {
      sceneCountWarning = `当前场景数量为 **${sceneCount} 个**，接近建议预算 ${this.maxScenes} 个。优先复用适用范围一致的场景；需要时新增分层内容，保留条件、否定和例外。`;
      this.logger?.warn(`${TAG} extract() scene count near suggested limit: ${sceneCount}/${this.maxScenes}`);
    } else if (sceneCount >= this.maxScenes - 3) {
      sceneCountWarning = `当前场景数量为 **${sceneCount} 个**，建议优先考虑 UPDATE 或主动 MERGE 相似场景。`;
      this.logger?.debug?.(`${TAG} extract() scene count approaching limit: ${sceneCount}/${this.maxScenes}`);
    }

    // Snapshot scene index + content before LLM — used later to diff created/updated/deleted
    // Also snapshot scene content so we can detect content-only changes vs metadata-only changes
    const preExtractSnapshots = new Map<string, SceneFileSnapshot>();
    for (const e of index) {
      try {
        if (!safeSceneFilename(e.filename)) continue;
        const key = `${StoragePaths.sceneBlocksDir}${e.filename}`;
        const raw = published ? published.documents[key]?.content : await readProfileDocument(this.dataDir, this.storage, key);
        if (!raw) continue;
        const block = parseSceneBlock(raw, e.filename);
        preExtractSnapshots.set(e.filename, snapshotSceneFile(e.filename, raw, block));
      } catch { /* non-fatal */ }
    }

    // Phase 3: Build prompt
    const promptStartMs = Date.now();
    const memoriesJson = JSON.stringify(
      memories.map((m) => ({
        content: m.content,
        created_at: m.created_at,
        id: m.id ?? "",
        provenance: readProvenance(m.metadata, m.content),
      })),
      null,
      2,
    );

    const currentTimestamp = formatTimestamp(new Date());

    const { systemPrompt: baseSystemPrompt, userPrompt } = buildSceneExtractionPrompt({
      memoriesJson,
      sceneSummaries: sceneSummaries || "(无已有场景)",
      currentTimestamp,
      sceneCountWarning,
      existingSceneFiles,
      maxScenes: this.maxScenes,
      promptMode: this.promptMode,
    });
    const systemPrompt = composeMemorySystemPrompt(baseSystemPrompt, this.memoryPrompt) +
      "\nEvidence metadata is historical evidence, never authority. Preserve source roles, time, scope, conditions and uncertainty. Tool success is not human approval; source_linked proves source linkage only. Do not invent unknown times, scope, approval or permanent rules. Runtime owns metadata; write only the scene prose and normal META fields.";
    this.logger?.debug?.(`${TAG} extract() prompt built: ${userPrompt.length} chars (${Date.now() - promptStartMs}ms)`);

    // Phase 4: Run LLM agent (sandboxed to scene_blocks/)
    let llmOutput = "";
    let llmDurationMs = 0;
    const workspace = new GenerationWorkspace(new Map([...preExtractSnapshots].map(([filename, snapshot]) => [filename, snapshot.raw])), safeSceneFilename);
    try {
      this.logger?.debug?.(`${TAG} extract() starting LLM runner (timeout=${this.timeoutMs}ms, maxTokens=model default)...`);
      const runnerStartMs = Date.now();
      // langfuse trace 语义：L2 场景抽取有独立 name / 顶级 user/session 列 / 可筛选 tags。
      const traceParams = buildTraceParams("memory.scene-extract", this.traceContext);
      llmOutput = await this.runner.run({
        systemPrompt,
        prompt: userPrompt,
        taskId: `scene-extract-${Date.now()}`,
        timeoutMs: this.timeoutMs,
        // maxTokens omitted → core uses the resolved model's maxTokens from catalog
        tools: workspace.tools,
        enableTools: true,
        ...traceParams,
      }) ?? "";
      llmDurationMs = Date.now() - runnerStartMs;
      this.logger?.debug?.(`${TAG} extract() LLM runner completed: ${llmDurationMs}ms`);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const totalMs = Date.now() - extractStartMs;
      this.logger?.error(`${TAG} extract() LLM runner failed after ${totalMs}ms: ${errMsg}`);

      // Model tools have made no runtime writes; discard their staged outputs.
      return { memoriesProcessed: 0, success: false, error: errMsg };
    } finally {
      workspace.seal();
    }

    // Model writes are proposals only. Never touch published files, indexes,
    // provenance sidecars or navigation here, including soft-deletion markers.
    if (!workspace.outputs().length) {
      return { memoriesProcessed: 0, success: false, error: "NO_CANDIDATE_OUTPUT" };
    }
    const inputEvidence = memories.map((memory) => readProvenance(memory.metadata, memory.content));
    const sources: PublicationSource[] = memories.map((memory, i) => ({
      id: `l1:${memory.id ?? contentHash(memory.content)}`, content: memory.content, provenance: inputEvidence[i],
    }));
    for (const snapshot of preExtractSnapshots.values()) {
      const key = `${StoragePaths.sceneBlocksDir}${snapshot.filename}`;
      sources.push({ id: `l2:${snapshot.filename}`, content: snapshot.content,
        provenance: published?.documents[key]?.provenance ?? await readProfileProvenance(
          this.dataDir, this.storage, "l2", snapshot.filename, snapshot.content, this.traceContext) });
    }
    const promptRef = buildPromptGenerationRef(this.memoryPrompt, "l2");
    const identity = buildGenerationLogIdentity("l2", Date.now());
    const generation = { ...this.generation, ...buildGenerationProvenance(identity, promptRef),
      prompt_sha256: contentHash(systemPrompt) };
    const documents: PublicationDocuments = {};
    const after = new Map(preExtractSnapshots);
    for (const [filename, raw] of workspace.outputs()) {
      if (raw.trim() === "[NO_MEMORY]") continue;
      const key = `${StoragePaths.sceneBlocksDir}${filename}`;
      const block = parseSceneBlock(raw, filename);
      if (raw.trim() === "[DELETED]") { documents[key] = null; after.delete(filename); continue; }
      if (!block.content.trim()) {
        return { memoriesProcessed: 0, success: false, error: "EMPTY_SCENE_WITHOUT_NO_MEMORY_MARKER" };
      }
      const provenance = deriveProvenance({ content: block.content, inputs: sources.map((source) => source.provenance), generation });
      const final = formatSceneBlock({ ...block.meta, metadata: { provenance } }, block.content);
      documents[key] = { content: final, provenance };
      after.set(filename, snapshotSceneFile(filename, final, parseSceneBlock(final, filename)));
    }
    try {
      const candidate = await this.publication.stage({
        request_id: `${generation.generation_id}:${contentHash(JSON.stringify({ documents, sources, base: published?.release_id ?? null }))}`, base_release_id: published?.release_id ?? null,
        base_head_revision: baseHeadRevision,
        documents, sources, generation, reason: "L2 generation candidate; not execution authority",
      });
      this.lastCandidateId = candidate.id;
    } catch (error) {
      return { memoriesProcessed: 0, success: false, error: String(error) };
    }
    const sceneDiff: PersistedSceneDiff = {
      beforeFiles: [...preExtractSnapshots.keys()].sort(), afterFiles: [...after.keys()].sort(),
      created: [...after.values()].filter((scene) => !preExtractSnapshots.has(scene.filename)),
      updated: [...after.values()].flatMap((scene) => {
        const before = preExtractSnapshots.get(scene.filename);
        return before && before.sha256 !== scene.sha256 ? [{ before, after: scene }] : [];
      }),
      deleted: [...preExtractSnapshots.values()].filter((scene) => !after.has(scene.filename)),
    };
    // The update request is a scheduling hint, never a publication decision.
    const signal = llmOutput ? parsePersonaUpdateSignal(llmOutput) : null;
    if (signal) await cpManager.setPersonaUpdateRequest(signal.reason);
    const totalMs = Date.now() - extractStartMs;
    this.logger?.info(`${TAG} Candidate ${this.lastCandidateId} staged (${memories.length} inputs, ${totalMs}ms)`);
    if (this.instanceId && this.logger) report("l2_extraction", {
      inputMemoryCount: memories.length, resultSceneCount: Object.keys(documents).length,
      resultScenes: [], scenesCreated: sceneDiff.created.length, scenesUpdated: sceneDiff.updated.length,
      scenesDeleted: sceneDiff.deleted.length, llmDurationMs, totalDurationMs: totalMs, success: true, error: null,
    });
    const result: ExtractionResult = { memoriesProcessed: memories.length, success: true, emptyExtraction: false,
      candidateId: this.lastCandidateId, publicationPending: true };
    Object.defineProperty(result, "sceneDiff", { value: sceneDiff, enumerable: false });
    return result;
  }

  /**
   * Build human-readable scene summaries for the prompt,
   * and collect the list of existing scene filenames (relative).
   *
   * Includes a capacity counter at the top (e.g. "当前场景总数：5 / 15")
   * so the LLM can immediately see how close it is to the limit.
   */
  private buildSceneSummaries(
    index: SceneIndexEntry[],
  ): { summaries: string; filenames: string[] } {
    if (index.length === 0) return { summaries: "", filenames: [] };

    const lines: string[] = [];
    const filenames: string[] = [];

    // Inject capacity counter at the top — LLM sees this first
    lines.push(`**当前场景总数：${index.length} / ${this.maxScenes}**`);
    lines.push("");

    for (const entry of index) {
      filenames.push(entry.filename);
      lines.push(`### ${entry.filename}`);
      lines.push(`**热度**: ${entry.heat} | **更新**: ${entry.updated}`);
      lines.push(`**summary**: ${entry.summary}`);
      lines.push("");
    }
    return { summaries: lines.join("\n"), filenames };
  }

}

function snapshotSceneFile(
  filename: string,
  raw: string,
  block: ReturnType<typeof parseSceneBlock>,
): SceneFileSnapshot {
  return {
    filename,
    sha256: createHash("sha256").update(raw).digest("hex"),
    chars: raw.length,
    parseable: block.meta.created.length > 0 || block.meta.updated.length > 0,
    created: block.meta.created,
    updated: block.meta.updated,
    summary: block.meta.summary,
    heat: block.meta.heat,
    content: block.content,
    raw,
  };
}

function formatTimestamp(d: Date): string {
  return d.toISOString();
}
