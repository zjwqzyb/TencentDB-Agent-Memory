import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConversationMessage } from "../conversation/l0-recorder.js";
import { StorageAdapter, createScopedStorageAdapter } from "../storage/adapter.js";
import { LocalStorageBackend } from "../storage/local-backend.js";
import { VectorStore } from "../store/sqlite/memory-store.js";
import type { IMemoryStore } from "../store/types.js";
import { readProvenance } from "../provenance/contract.js";
import { extractL1Memories } from "./l1-extractor.js";
import { l1Hash } from "./l1-commit.js";
import { L1_EXTRACTION_PLAN_ROOT, l1ExtractionPlanKey, loadOrCreateL1ExtractionPlan,
  type L1ExtractionPlanInput } from "./l1-extraction-plan.js";

vi.mock("../report/reporter.js", () => ({ report: vi.fn() }));
vi.mock("../report/kafka-metric-producer.js", () => ({ metricProducer: { send: vi.fn() } }));
vi.mock("../report/metric-tracking-l1-latency.js", () => ({ reportL1LatencyMetrics: vi.fn() }));

const owner = { teamId: "team", userId: "user", agentId: "agent", taskId: "task", sessionId: "session", sessionKey: "channel" };
const source = "Review alpha's deployment checks and preserve the validated release evidence.";
const bodies = ["Alpha requires recorded deployment checks.", "Alpha retains validated release evidence."];
function messages(): ConversationMessage[] {
  return [{ id: "message", role: "user", content: source, timestamp: Date.parse("2026-11-01T00:00:00Z"),
    event_time: "2026-11-01T00:00:00Z", recorded_at: "2026-11-05T00:00:00Z", ...owner }];
}
function output(contents = bodies) {
  return JSON.stringify([{ scene_name: "alpha", message_ids: ["message"], memories: contents.map((content) => ({
    content, type: "work_method", priority: 70, source_message_ids: ["message"], claim_type: "user_requirement", metadata: {},
  })) }]);
}
function runner() {
  return { run: vi.fn(async () => output()).mockResolvedValueOnce(output()).mockResolvedValue(output(["A different paraphrase."])) };
}
let baseDir: string;
let storage: StorageAdapter;
beforeEach(async () => {
  baseDir = await mkdtemp(join(tmpdir(), "l1-plan-")); storage = new StorageAdapter(new LocalStorageBackend(baseDir));
});
afterEach(async () => { vi.restoreAllMocks(); await rm(baseDir, { recursive: true, force: true }); });
async function planKey() { return (await storage.readdir(`${L1_EXTRACTION_PLAN_ROOT}/`, ".json"))[0].key; }
function extract(llmRunner = runner(), vectorStore?: IMemoryStore, options = {}) {
  return extractL1Memories({ baseDir, storage, ...owner, messages: messages(), config: { apiKey: "must-not-persist-config-secret" },
    options: { enableDedup: false, promptMode: "code", llmRunner, vectorStore,
      generation: { model: "model-v1", model_config_id: "model-config", model_config_version: 1, config_fingerprint: "config-v1" }, ...options } });
}

describe("L1 extraction plans survive partial writes", () => {
  it("reuses the first parsed candidates and generation after real SQLite partial success without another LLM call", async () => {
    const store = new VectorStore(join(baseDir, "memory.db"), 0); store.init();
    try {
      const commit = store.commitL1Replacement.bind(store); let commits = 0;
      vi.spyOn(store, "commitL1Replacement").mockImplementation((input) => {
        if (++commits === 2) throw new Error("second commit unavailable");
        return commit(input);
      });
      const llm = runner();
      const first = await extract(llm, store);
      expect(first).toMatchObject({ success: false, storedCount: 1 }); expect(store.countL1()).toBe(1);
      const firstGeneration = readProvenance(first.records[0].metadata).generation;
      const persistedBefore = await storage.readFile(await planKey());
      expect(persistedBefore).not.toContain("must-not-persist-config-secret");
      const retry = await extract(llm, store, { generation: { model: "model-v1", model_config_id: "model-config",
        model_config_version: 1, config_fingerprint: "config-v1", generation_id: "different-retry-attempt" } });
      expect(retry.success).toBe(true);
      expect(llm.run).toHaveBeenCalledTimes(1);
      expect(store.countL1()).toBe(2);
      expect(store.queryL1Records().map((r) => r.content).sort()).toEqual([...bodies].sort());
      expect(retry.records.every((record) => readProvenance(record.metadata).generation.generation_id === firstGeneration.generation_id)).toBe(true);
      expect(await storage.readFile(await planKey())).toBe(persistedBefore);
    } finally { store.close(); }
  });
  it("writes no L1 journal, archive or SQLite row when plan persistence fails", async () => {
    const store = new VectorStore(join(baseDir, "memory.db"), 0); store.init();
    try {
      const write = storage.writeFile.bind(storage);
      vi.spyOn(storage, "writeFile").mockImplementation(async (key, value) => {
        if (key.startsWith(L1_EXTRACTION_PLAN_ROOT)) throw new Error("plan disk full");
        return write(key, value);
      });
      const append = vi.spyOn(storage, "appendFile"); const commit = vi.spyOn(store, "commitL1Replacement");
      expect(await extract(runner(), store)).toMatchObject({ success: false, storedCount: 0 });
      expect(append).not.toHaveBeenCalled(); expect(commit).not.toHaveBeenCalled(); expect(store.countL1()).toBe(0);
      expect(await storage.readdir(".metadata/l1-commits/", ".json")).toEqual([]);
    } finally { store.close(); }
  });
  it("reconciles a fully persisted plan after an unknown write result without regenerating", async () => {
    const write = storage.writeFile.bind(storage); let failed = false;
    vi.spyOn(storage, "writeFile").mockImplementation(async (key, value) => {
      await write(key, value);
      if (!failed && key.startsWith(L1_EXTRACTION_PLAN_ROOT)) { failed = true; throw new Error("unknown plan result"); }
    });
    const llm = runner(), append = vi.spyOn(storage, "appendFile");
    expect((await extract(llm)).success).toBe(false); expect(append).not.toHaveBeenCalled();
    expect((await extract(llm)).success).toBe(true); expect(llm.run).toHaveBeenCalledTimes(1);
  });
  it.each(["truncated", "empty", "schema", "key", "checksum", "shape"])("rejects an existing %s plan without LLM or L1 writes", async (kind) => {
    const write = storage.writeFile.bind(storage); let fail = true;
    vi.spyOn(storage, "writeFile").mockImplementation(async (key, value) => {
      await write(key, value);
      if (fail && key.startsWith(L1_EXTRACTION_PLAN_ROOT)) { fail = false; throw new Error("stop before first L1 write"); }
    });
    const llm = runner(); expect((await extract(llm)).success).toBe(false);
    const key = await planKey(), raw = (await storage.readFile(key))!;
    let bad: string;
    if (kind === "truncated") bad = raw.slice(0, raw.length / 2);
    else if (kind === "empty") bad = "";
    else {
      const plan = JSON.parse(raw);
      if (kind === "schema") plan.schema_version = 2;
      if (kind === "key") plan.key = `${L1_EXTRACTION_PLAN_ROOT}/${"0".repeat(64)}.json`;
      if (kind === "shape") plan.data.outcome.scenes = [{ scene_name: "alpha", memories: "broken", message_ids: [] }];
      plan.checksum = kind === "checksum" ? "0".repeat(64) : l1Hash({ schema_version: plan.schema_version, key: plan.key, data: plan.data });
      bad = JSON.stringify(plan);
    }
    await write(key, bad);
    const append = vi.spyOn(storage, "appendFile"), writeCount = vi.mocked(storage.writeFile).mock.calls.length;
    expect(await extract(llm)).toMatchObject({ success: false, storedCount: 0,
      writeFailures: [{ code: "invalid_extraction_plan" }] });
    expect(llm.run).toHaveBeenCalledTimes(1); expect(append).not.toHaveBeenCalled();
    expect(storage.writeFile).toHaveBeenCalledTimes(writeCount); expect(await storage.readFile(key)).toBe(bad);
  });
  it("does not turn strict candidate snapshot read errors into fallback store", async () => {
    const store = { countL1: () => 1, isFtsAvailable: () => true, getCapabilities: () => ({ nativeHybridSearch: true }),
      searchL1Hybrid: async () => [{ record_id: "old", content: "Existing candidate", score: 1,
        team_id: owner.teamId, user_id: owner.userId, agent_id: owner.agentId, session_id: owner.sessionId, task_id: owner.taskId }],
      queryL1Records: vi.fn(async () => { throw new Error("database read failed"); }), upsertL1: vi.fn(), commitL1Replacement: vi.fn(),
    } as unknown as IMemoryStore;
    const append = vi.spyOn(storage, "appendFile");
    const result = await extract(runner(), store, { enableDedup: true });
    expect(result).toMatchObject({ success: false, storedCount: 0 }); expect(result.writeFailures).toHaveLength(2);
    expect(result.writeFailures?.every((f) => f.code === "candidate_snapshot_read_failed")).toBe(true);
    expect(append).not.toHaveBeenCalled(); expect(store.commitL1Replacement).not.toHaveBeenCalled(); expect(store.upsertL1).not.toHaveBeenCalled();
  });
});

function identity(): L1ExtractionPlanInput {
  return { scope: owner, instanceId: "instance", newMessages: messages(), backgroundMessages: [{ ...messages()[0], id: "background" }],
    systemPrompt: "system prompt", userPrompt: "user prompt", prompt: { memory_prompt_id: "prompt", version: 1, source: "team", prompt_sha256: "a".repeat(64) },
    model: "provider/model", promptMode: "code", generation: { model_config_id: "config", model_config_version: 1, config_fingerprint: "config-hash" },
    limits: { maxNewMessages: 10, maxBgMessages: 5, maxMemoriesPerSession: 10, enableDedup: true } };
}
describe("L1 extraction plan identities and concurrent namespaces", () => {
  it("isolates complete trusted input scope, roles, body, times, ordering, prompt/config and limits", () => {
    const input = identity(), original = l1ExtractionPlanKey(input);
    const mutations: Array<(i: L1ExtractionPlanInput) => void> = [
      ...(["teamId", "userId", "agentId", "taskId", "sessionId", "sessionKey"] as const).map((key) => (i: L1ExtractionPlanInput) => { i.scope[key] = "other"; }),
      (i) => { i.instanceId = "other"; }, (i) => { i.systemPrompt += " changed"; }, (i) => { i.userPrompt += " changed"; },
      (i) => { i.prompt.version = 2; }, (i) => { i.prompt.memory_prompt_id = "other"; }, (i) => { i.promptMode = "chat"; },
      (i) => { i.model = "provider/other"; }, (i) => { i.generation!.model_config_id = "other"; },
      (i) => { i.generation!.model_config_version = 2; }, (i) => { i.generation!.config_fingerprint = "changed"; },
      (i) => { i.limits.maxNewMessages = 9; }, (i) => { i.limits.maxBgMessages = 4; }, (i) => { i.limits.maxMemoriesPerSession = 1; },
    ];
    for (const group of ["newMessages", "backgroundMessages"] as const) {
      for (const field of ["id", "content", "event_time", "recorded_at", "teamId", "userId", "agentId", "taskId", "sessionId"] as const)
        mutations.push((i) => { i[group][0][field] = "changed"; });
      mutations.push((i) => { i[group][0].role = "assistant"; });
      mutations.push((i) => { i[group][0].timestamp++; });
    }
    for (const mutate of mutations) { const copy = structuredClone(input); mutate(copy); expect(l1ExtractionPlanKey(copy)).not.toBe(original); }
    const attempt = structuredClone(input); attempt.generation!.generation_id = "new-attempt";
    expect(l1ExtractionPlanKey(attempt)).toBe(original);
  });
  it("reuses one plan generation for simultaneous calls on the same adapter", async () => {
    const llm = runner(), append = storage.appendFile.bind(storage);
    vi.spyOn(storage, "appendFile").mockImplementation(async (key, value) => {
      if (key.startsWith("records/")) throw new Error("stop writes"); return append(key, value);
    });
    await Promise.all([extract(llm), extract(llm), extract(llm)]);
    expect(llm.run).toHaveBeenCalledTimes(1);
    expect(await storage.readdir(`${L1_EXTRACTION_PLAN_ROOT}/`, ".json")).toHaveLength(1);
  });
  it("does not reuse inFlight candidates across scoped local storage adapters sharing baseDir", async () => {
    const input = identity(); const scopedA = createScopedStorageAdapter(storage, "a"), scopedB = createScopedStorageAdapter(storage, "b");
    let ready!: () => void, release!: () => void;
    const entered = new Promise<void>((r) => { ready = r; }), gate = new Promise<void>((r) => { release = r; });
    const createA = vi.fn(async () => { ready(); await gate; throw new Error("only namespace A"); });
    const first = loadOrCreateL1ExtractionPlan({ baseDir, storage: scopedA, input, create: createA });
    const expectedFailure = expect(first).rejects.toThrow("only namespace A"); await entered;
    const createB = vi.fn(async () => { throw new Error("only namespace B"); });
    await expect(loadOrCreateL1ExtractionPlan({ baseDir, storage: scopedB, input, create: createB }))
      .rejects.toThrow("local_extraction_plan_lock_busy");
    expect(createB).not.toHaveBeenCalled(); release(); await expectedFailure;
    await expect(loadOrCreateL1ExtractionPlan({ baseDir, storage: scopedB, input, create: createB })).rejects.toThrow("only namespace B");
    expect(createA).toHaveBeenCalledTimes(1); expect(createB).toHaveBeenCalledTimes(1);
  });
});
