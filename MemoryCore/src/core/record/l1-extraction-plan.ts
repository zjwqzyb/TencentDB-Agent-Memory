import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { ConversationMessage } from "../conversation/l0-recorder.js";
import { generationRef, type GenerationRef } from "../provenance/contract.js";
import type { MemoryGenerationLog } from "../memory-generation-log/types.js";
import type { StorageAdapter } from "../storage/adapter.js";
import { canonicalL1, l1Hash, L1CommitError } from "./l1-commit.js";

export interface L1PlanScene {
  scene_name: string;
  message_ids: string[];
  memories: Array<{ content: string; type: string; priority: number; source_message_ids: unknown;
    metadata: Record<string, unknown>; proposal?: unknown }>;
}
export type L1PlanEmptyReason = "llm_error" | "no_json" | "parse_fail" | "not_array" | "empty_scenes";
export interface L1PlanOutcome { scenes: L1PlanScene[]; emptyReason?: L1PlanEmptyReason }
export interface L1ExtractionPlanData {
  outcome: L1PlanOutcome;
  startedAtMs: number;
  finishedAtMs: number;
  generationIdentity: { generationId: string; logId: string; key: string };
  generationPrompt: MemoryGenerationLog["prompt"];
  generation: GenerationRef;
}

/** Every field is caller-owned. Never pass model output or a full config here. */
export interface L1ExtractionPlanInput {
  scope: { teamId: string; userId: string; agentId: string; sessionId: string; taskId: string; sessionKey: string };
  instanceId?: string;
  newMessages: ConversationMessage[];
  backgroundMessages: ConversationMessage[];
  systemPrompt: string;
  userPrompt: string;
  prompt: MemoryGenerationLog["prompt"];
  promptMode: string;
  model?: string;
  resolvedModel?: { provider?: string; model?: string };
  generation?: Partial<GenerationRef>;
  limits: { maxNewMessages: number; maxBgMessages: number; maxMemoriesPerSession: number;
    enableDedup: boolean; conflictRecallTopK?: number; embeddingTimeoutMs?: number };
}

export const L1_EXTRACTION_PLAN_ROOT = ".metadata/l1-extraction-plans/v1";
const hashPattern = /^[a-f0-9]{64}$/;
const projectMessage = (m: ConversationMessage) => ({ id: m.id, role: m.role, content: m.content,
  timestamp: m.timestamp, event_time: m.event_time, recorded_at: m.recorded_at, recordedAt: m.recordedAt,
  recordedAtMs: m.recordedAtMs, teamId: m.teamId, userId: m.userId, agentId: m.agentId, sessionId: m.sessionId, taskId: m.taskId });

export function l1ExtractionPlanKey(input: L1ExtractionPlanInput): string {
  const g = generationRef(input.generation);
  // Attempt/log IDs change on retry; the original attribution is saved in the
  // plan. Model/config/prompt identity changes intentionally isolate plans.
  const digest = l1Hash({ schema_version: 1, scope: input.scope, instanceId: input.instanceId,
    newMessages: input.newMessages.map(projectMessage), backgroundMessages: input.backgroundMessages.map(projectMessage),
    systemPromptHash: l1Hash(input.systemPrompt), userPromptHash: l1Hash(input.userPrompt), promptMode: input.promptMode,
    prompt: { memory_prompt_id: input.prompt.memory_prompt_id, version: input.prompt.version,
      source: input.prompt.source, prompt_sha256: input.prompt.prompt_sha256 },
    model: input.model, resolvedModel: input.resolvedModel ? { provider: input.resolvedModel.provider, model: input.resolvedModel.model } : undefined,
    generation: { model: g.model, model_config_id: g.model_config_id, model_config_version: g.model_config_version,
      config_fingerprint: g.config_fingerprint, memory_prompt_id: g.memory_prompt_id, memory_prompt_version: g.memory_prompt_version,
      memory_prompt_source: g.memory_prompt_source, prompt_sha256: g.prompt_sha256 },
    limits: { maxNewMessages: input.limits.maxNewMessages, maxBgMessages: input.limits.maxBgMessages,
      maxMemoriesPerSession: input.limits.maxMemoriesPerSession, enableDedup: input.limits.enableDedup,
      conflictRecallTopK: input.limits.conflictRecallTopK, embeddingTimeoutMs: input.limits.embeddingTimeoutMs },
  });
  return `${L1_EXTRACTION_PLAN_ROOT}/${digest}.json`;
}

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const string = (v: unknown): v is string => typeof v === "string";
const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every(string);
const fields = (v: Record<string, unknown>, allowed: string[]) => Object.keys(v).every((key) => allowed.includes(key));
function validData(v: unknown): v is L1ExtractionPlanData {
  if (!object(v) || !fields(v, ["outcome", "startedAtMs", "finishedAtMs", "generationIdentity", "generationPrompt", "generation"])
      || typeof v.startedAtMs !== "number" || !Number.isFinite(v.startedAtMs) || v.startedAtMs <= 0
      || typeof v.finishedAtMs !== "number" || !Number.isFinite(v.finishedAtMs) || v.finishedAtMs < v.startedAtMs
      || !object(v.generationIdentity) || !fields(v.generationIdentity, ["generationId", "logId", "key"])
      || ![v.generationIdentity.generationId, v.generationIdentity.logId, v.generationIdentity.key].every((s) => string(s) && !!s)
      || !object(v.generationPrompt) || !fields(v.generationPrompt, ["memory_prompt_id", "version", "source", "prompt_sha256"])
      || !string(v.generationPrompt.memory_prompt_id) || !v.generationPrompt.memory_prompt_id
      || !Number.isInteger(v.generationPrompt.version) || (v.generationPrompt.version as number) < 1
      || !["system", "instance", "team", "agent"].includes(String(v.generationPrompt.source))
      || !string(v.generationPrompt.prompt_sha256) || !hashPattern.test(v.generationPrompt.prompt_sha256)
      || !object(v.generation) || canonicalL1(v.generation) !== canonicalL1(generationRef(v.generation))) return false;
  const outcome = v.outcome;
  return object(outcome) && fields(outcome, ["scenes", "emptyReason"]) && Array.isArray(outcome.scenes)
    && (outcome.emptyReason === undefined || ["llm_error", "no_json", "parse_fail", "not_array", "empty_scenes"].includes(String(outcome.emptyReason)))
    && outcome.scenes.every((s) => object(s) && fields(s, ["scene_name", "message_ids", "memories"])
      && string(s.scene_name) && strings(s.message_ids) && Array.isArray(s.memories)
      && s.memories.every((m) => object(m) && fields(m, ["content", "type", "priority", "source_message_ids", "metadata", "proposal"])
        && string(m.content) && !!m.content && string(m.type) && typeof m.priority === "number" && Number.isFinite(m.priority)
        && object(m.metadata)));
}

interface Plan { schema_version: 1; key: string; checksum: string; data: L1ExtractionPlanData }
function parsePlan(raw: string, key: string): L1ExtractionPlanData {
  try {
    const plan: unknown = JSON.parse(raw);
    if (!object(plan) || !fields(plan, ["schema_version", "key", "checksum", "data"])
        || plan.schema_version !== 1 || plan.key !== key || !string(plan.checksum)
        || !hashPattern.test(plan.checksum) || plan.checksum !== l1Hash({ schema_version: 1, key, data: plan.data })
        || !validData(plan.data)) throw new Error("invalid plan");
    return plan.data;
  } catch { throw new L1CommitError("invalid_extraction_plan"); }
}

const inFlight = new Map<string, Promise<L1ExtractionPlanData>>();
const backendIds = new WeakMap<object, number>();
let nextBackendId = 0;
function storageIdentity(baseDir: string, storage: StorageAdapter): string {
  const backend = storage.getBackend();
  if (!backendIds.has(backend)) backendIds.set(backend, ++nextBackendId);
  return `${resolve(baseDir)}:${storage.type}:${backendIds.get(backend)}`;
}

/** Local locks have their own namespace, never the writer's commit lock.
 * Abandoned locks fail closed; there is no time-based lock stealing.
 * Remote callers MUST hold the existing pipeline lease over generation, plan
 * persistence and L1 writes: StorageAdapter has no conditional-create contract.
 * A plan is immutable and never caches dedup decisions or authority to replace.
 */
async function withPlanLock<T>(baseDir: string, key: string, local: boolean, callback: () => Promise<T>): Promise<T> {
  if (!local) return callback();
  await mkdir(baseDir, { recursive: true });
  let dir = await realpath(baseDir);
  for (const part of [".metadata", "l1-extraction-plans", "locks"]) {
    dir = join(dir, part);
    await mkdir(dir, { recursive: true });
    if ((await lstat(dir)).isSymbolicLink()) throw new L1CommitError("symlink_plan_lock_directory");
  }
  const lock = join(dir, `${key.split("/").pop()!}.lock`);
  let handle: Awaited<ReturnType<typeof open>>;
  try { handle = await open(lock, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") throw new L1CommitError("local_extraction_plan_lock_busy");
    throw err;
  }
  try {
    await handle.writeFile(JSON.stringify({ pid: process.pid, key, created_at: new Date().toISOString() }));
    return await callback();
  } finally { try { await handle.close(); } finally { await unlink(lock); } }
}

export async function loadOrCreateL1ExtractionPlan(params: {
  baseDir: string; storage: StorageAdapter; input: L1ExtractionPlanInput;
  create: (key: string) => Promise<L1ExtractionPlanData>;
}): Promise<L1ExtractionPlanData> {
  const { baseDir, storage, input, create } = params;
  const key = l1ExtractionPlanKey(input);
  const namespace = `${storageIdentity(baseDir, storage)}:${key}`;
  let pending = inFlight.get(namespace);
  if (!pending) {
    pending = withPlanLock(baseDir, key, storage.type === "local", async () => {
      const existing = await storage.readFile(key);
      // An empty/truncated object is an existing bad plan, never a cache miss.
      if (existing !== null) return parsePlan(existing, key);
      const data = await create(key);
      const normalized = JSON.parse(JSON.stringify(data)) as unknown;
      if (!validData(normalized)) throw new L1CommitError("invalid_extraction_plan_data");
      const plan: Plan = { schema_version: 1, key, data: normalized,
        checksum: l1Hash({ schema_version: 1, key, data: normalized }) };
      await storage.writeFile(key, JSON.stringify(plan));
      // Unknown or incomplete writes cannot authorize any L1 write.
      const persisted = await storage.readFile(key);
      if (persisted === null) throw new L1CommitError("extraction_plan_not_persisted");
      const checked = parsePlan(persisted, key);
      if (canonicalL1(checked) !== canonicalL1(normalized)) throw new L1CommitError("extraction_plan_changed");
      return checked;
    });
    inFlight.set(namespace, pending);
  }
  try { return structuredClone(await pending); }
  finally { if (inFlight.get(namespace) === pending) inFlight.delete(namespace); }
}
