import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VectorStore } from "../store/sqlite/memory-store.js";
import type { IMemoryStore } from "../store/types.js";
import { TcvdbMemoryStore } from "../store/tcvdb/memory-store.js";
import { buildL0Provenance, readProvenance } from "../provenance/contract.js";
import { StorageAdapter } from "../storage/adapter.js";
import { LocalStorageBackend } from "../storage/local-backend.js";
import { writeMemory, type ExtractedMemory } from "./l1-writer.js";
import { readAllMemoryRecords, readMemoryRecords } from "./l1-reader.js";
import { l1RevisionToken } from "./l1-commit.js";
import { extractL1Memories } from "./l1-extractor.js";
import { createL1Runner } from "../../utils/pipeline-factory.js";
import { CheckpointManager } from "../../utils/checkpoint.js";
import { performAutoCapture } from "../hooks/auto-capture.js";

vi.mock("../report/reporter.js", () => ({ report: vi.fn() }));
vi.mock("../report/kafka-metric-producer.js", () => ({ metricProducer: { send: vi.fn() } }));
vi.mock("../report/metric-tracking-l1-latency.js", () => ({ reportL1LatencyMetrics: vi.fn() }));
const owner = { teamId: "team", userId: "user", agentId: "agent", sessionId: "session", taskId: "task", sessionKey: "channel" };
const text = "仅版本3采用此验证流程，紧急修复除外。";
function memory(id = "source", event = "2026-11-01T00:00:00Z", content = text, scope = owner): ExtractedMemory {
  return { content, type: "work_method", priority: 60, scene_name: "验证", source_message_ids: [id],
    metadata: { provenance: buildL0Provenance({ content, sourceIds: [id],
      messages: [{ id, role: "user", content, event_time: event, recorded_at: "2026-11-05T10:00:00Z", new_input: true, ...scope }],
      context: { team_id: scope.teamId, user_id: scope.userId, agent_id: scope.agentId, session_id: scope.sessionId, task_id: scope.taskId,
        project_id: "project", version: "v3", applicability: "review-workflow" },
      proposal: { claim_type: "user_requirement" } }) } };
}
let baseDir: string;
let storage: StorageAdapter;
beforeEach(async () => { baseDir = await mkdtemp(join(tmpdir(), "l1-commit-")); storage = new StorageAdapter(new LocalStorageBackend(baseDir)); });
afterEach(async () => { vi.restoreAllMocks(); await rm(baseDir, { recursive: true, force: true }); });
function write(input = memory(), extra: Partial<Parameters<typeof writeMemory>[0]> = {}) {
  return writeMemory({ memory: input, baseDir, storage, ...owner,
    decision: { record_id: "proposal-id", action: "store", target_ids: [] }, ...extra });
}

describe("L1 durable commit and replay", () => {
  it("uses stable input identity across model record IDs and generation retries", async () => {
    const first = await write();
    const second = await write(memory(), { decision: { record_id: "another-model-id", action: "store", target_ids: [] } });
    expect(second).toEqual(first);
    const active = await readMemoryRecords(owner.sessionKey, baseDir, undefined, storage);
    expect(active).toHaveLength(1);
    const archive = await storage.readFile(`records/${first!.createdAt.slice(0, 10)}.jsonl`);
    expect(archive!.trim().split("\n")).toHaveLength(1);
  });
  it("preserves different task and session scopes for identical prose", async () => {
    const a = await write();
    const b = await write(memory("source", undefined, text, { ...owner, taskId: "other-task" }), { taskId: "other-task" });
    const c = await write(memory("source", undefined, text, { ...owner, sessionId: "other-session" }), { sessionId: "other-session" });
    expect(new Set([a!.id, b!.id, c!.id]).size).toBe(3);
    expect(await readAllMemoryRecords(baseDir, undefined, storage)).toHaveLength(3);
  });
  it("serializes local concurrent replay and keeps one archive line", async () => {
    const results = await Promise.all(Array.from({ length: 5 }, () => write()));
    expect(new Set(results.map((r) => r!.id)).size).toBe(1);
    expect(await readMemoryRecords(owner.sessionKey, baseDir, undefined, storage)).toHaveLength(1);
    expect(await readdir(join(baseDir, ".metadata"))).not.toContain("l1-commit.lock");
  });
  it("keeps the old visible record when preparing the replacement archive fails", async () => {
    const old = await write(memory("old"));
    vi.spyOn(storage, "appendFile").mockRejectedValueOnce(new Error("disk full"));
    await expect(write(memory("new"), { decision: { record_id: "next", action: "merge", target_ids: [old!.id], merged_content: text } })).rejects.toThrow("disk full");
    expect((await readAllMemoryRecords(baseDir, undefined, storage)).map((r) => r.id)).toEqual([old!.id]);
    const recovered = await write(memory("new"), { decision: { record_id: "retry", action: "merge", target_ids: [old!.id], merged_content: text } });
    expect(recovered!.source_message_ids.sort()).toEqual(["new", "old"]);
    expect((await readAllMemoryRecords(baseDir, undefined, storage)).map((r) => r.id)).toEqual([recovered!.id]);
    const raw = await readFile(join(baseDir, "records", `${old!.createdAt.slice(0, 10)}.jsonl`), "utf8");
    expect(raw).toContain(old!.id);
  });
  it("does not delete predecessors on a backend without atomic replacement", async () => {
    const old = await write(memory("old"));
    const deleteL1Batch = vi.fn();
    const queryL1Records = vi.fn(async () => [{ record_id: old!.id, content: old!.content, type: old!.type, priority: old!.priority,
      scene_name: old!.scene_name, session_key: owner.sessionKey, session_id: owner.sessionId, team_id: owner.teamId,
      user_id: owner.userId, agent_id: owner.agentId, task_id: owner.taskId, version: old!.version,
      metadata_json: JSON.stringify(old!.metadata), timestamp_str: old!.timestamps[0], timestamp_start: old!.timestamps[0],
      timestamp_end: old!.timestamps[0], created_time: old!.createdAt, updated_time: old!.updatedAt }]);
    const backend = { queryL1Records, deleteL1Batch, upsertL1: vi.fn(async () => true) } as unknown as IMemoryStore;
    await expect(write(memory("new"), { vectorStore: backend, decision: { record_id: "next", action: "merge", target_ids: [old!.id], merged_content: text } })).rejects.toThrow("atomic_replacement_unsupported");
    expect(deleteL1Batch).not.toHaveBeenCalled();
    expect(backend.upsertL1).not.toHaveBeenCalled();
  });
  it("leaves a prepared claim invisible when the backend write returns false", async () => {
    const backend = { queryL1Records: async () => [], upsertL1: async () => false } as unknown as IMemoryStore;
    await expect(write(memory(), { vectorStore: backend })).rejects.toThrow("upsert_not_acknowledged");
    expect(await readAllMemoryRecords(baseDir, undefined, storage)).toEqual([]);
  });
  it("propagates real SQLite snapshot failure before creating a replacement", async () => {
    const store = new VectorStore(join(baseDir, "read-failure.db"), 0); store.init();
    try {
      const old = await write(memory("old"), { vectorStore: store });
      const fail = vi.spyOn(store.getRawDb(), "prepare").mockImplementationOnce(() => { throw new Error("snapshot unavailable"); });
      await expect(write(memory("new"), { vectorStore: store,
        decision: { record_id: "new", action: "merge", target_ids: [old!.id], merged_content: text } })).rejects.toThrow("target_read_failed");
      fail.mockRestore();
      expect(store.countL1()).toBe(1);
      expect((await readAllMemoryRecords(baseDir, undefined, storage)).map((r) => r.id)).toEqual([old!.id]);
    } finally { store.close(); }
  });
  it("keeps legacy tolerant queries while strict TCVDB mutation reads propagate failures", async () => {
    const store = Object.assign(Object.create(TcvdbMemoryStore.prototype), { _ensureInit: async () => {}, degraded: false,
      l1Collection: "fixture", client: { query: async () => { throw new Error("query unavailable"); } } }) as TcvdbMemoryStore;
    expect(await store.queryL1Records({ recordIds: ["target"] })).toEqual([]);
    await expect(store.queryL1Records({ recordIds: ["target"], strict: true })).rejects.toThrow("query unavailable");
  });
  it("recovers a commit acknowledged by SQLite when the archive receipt initially fails", async () => {
    const store = new VectorStore(join(baseDir, "memory.db"), 0); store.init();
    try {
      const original = storage.writeFile.bind(storage);
      let fail = true;
      vi.spyOn(storage, "writeFile").mockImplementation(async (key, content) => {
        if (fail && key.includes("l1-commits") && JSON.parse(String(content)).state === "committed") { fail = false; throw new Error("receipt failed"); }
        return original(key, content);
      });
      await expect(write(memory(), { vectorStore: store })).rejects.toThrow("receipt failed");
      expect(store.countL1()).toBe(1);
      expect(await readAllMemoryRecords(baseDir, undefined, storage)).toEqual([]);
      const retried = await write(memory(), { vectorStore: store });
      expect(store.countL1()).toBe(1);
      expect(await readAllMemoryRecords(baseDir, undefined, storage)).toHaveLength(1);
      expect(l1RevisionToken(retried!)).toBeTruthy();
    } finally { store.close(); }
  });
  it("reports extraction failure instead of advancing with a successful write count", async () => {
    vi.spyOn(storage, "appendFile").mockRejectedValue(new Error("archive unavailable"));
    const runner = { run: async () => JSON.stringify([{ scene_name: "验证", message_ids: ["s"], memories: [{ content: text,
      type: "work_method", priority: 60, source_message_ids: ["s"], metadata: {} }] }]) };
    const result = await extractL1Memories({ baseDir, storage, config: {}, ...owner,
      messages: [{ id: "s", role: "user", content: text, timestamp: Date.parse("2026-11-01T00:00:00Z"), ...owner }],
      options: { llmRunner: runner, enableDedup: false, promptMode: "code" } });
    expect(result.success).toBe(false);
    expect(result.storedCount).toBe(0);
    expect(result.writeFailures).toHaveLength(1);
  });
  it("ignores invented merged event times and priority escalation", async () => {
    const old = await write(memory("old"));
    const merged = await write(memory("new"), { decision: { action: "merge", record_id: "m", target_ids: [old!.id],
      merged_content: text, merged_priority: 99, merged_timestamps: ["2099-01-01T00:00:00Z"] } });
    expect(merged!.timestamps).toEqual(["2026-11-01T00:00:00.000Z"]);
    expect(merged!.priority).toBeLessThanOrEqual(60);
    expect(readProvenance(merged!.metadata).confirmation_status).toBe("unconfirmed");
  });
  it("keeps the real pipeline cursor on archive failure and succeeds once on retry", async () => {
    const store = new VectorStore(join(baseDir, "pipeline.db"), 0); store.init();
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const cfg = { extraction: { enableDedup: false, maxMemoriesPerSession: 5, promptMode: "code" }, embedding: {} } as any;
    try {
      const capture = await performAutoCapture({ messages: [{ role: "user", content: text }], ...owner,
        cfg, pluginDataDir: baseDir, vectorStore: store, storage, logger });
      const captured = capture.filteredMessages[0];
      const runner = createL1Runner({ pluginDataDir: baseDir, cfg, openclawConfig: {}, vectorStore: store,
        storage, logger, llmRunner: { run: async () => JSON.stringify([{ scene_name: "验证", memories: [{ content: text,
          type: "work_method", source_message_ids: [captured.id], claim_type: "user_requirement" }] }]) } });
      const checkpoint = new CheckpointManager(baseDir, logger, storage);
      const before = checkpoint.getRunnerState(await checkpoint.read(), owner.sessionKey).last_l1_cursor;
      const append = storage.appendFile.bind(storage);
      vi.spyOn(storage, "appendFile").mockRejectedValueOnce(new Error("archive unavailable"));
      await expect(runner({ sessionKey: owner.sessionKey })).rejects.toThrow("checkpoint retained");
      expect(checkpoint.getRunnerState(await checkpoint.read(), owner.sessionKey).last_l1_cursor).toBe(before);
      expect(store.countL1()).toBe(0);
      vi.mocked(storage.appendFile).mockImplementation(append);
      expect((await runner({ sessionKey: owner.sessionKey })).storedCount).toBe(1);
      expect(store.countL1()).toBe(1);
      expect(checkpoint.getRunnerState(await checkpoint.read(), owner.sessionKey).last_l1_cursor).toBeGreaterThan(before);
      expect((await runner({ sessionKey: owner.sessionKey })).storedCount).toBe(0);
    } finally { store.close(); }
  });
  it("merges identical facts across an explicit same-owner session list only", async () => {
    const store = new VectorStore(join(baseDir, "shared.db"), 0); store.init();
    const other = { ...owner, sessionId: "other-session", sessionKey: "other-channel" };
    try {
      const old = await write(memory("old", undefined, text, other), { ...other, vectorStore: store });
      const result = await write(memory("new"), { vectorStore: store, sharedSessions: [other],
        decision: { record_id: "m", action: "merge", target_ids: [old!.id], merged_content: text } });
      expect(result!.source_message_ids.sort()).toEqual(["new", "old"]);
      expect(store.countL1()).toBe(1);
      expect(readProvenance(result!.metadata).supersedes).toEqual([old!.id]);
      expect(await readAllMemoryRecords(baseDir, undefined, storage)).toHaveLength(1);
    } finally { store.close(); }
  });
  it.each([false, true])("rechecks sharing authorization on a prepared retry (SQLite=%s)", async (sqlite) => {
    const store = sqlite ? new VectorStore(join(baseDir, "retry-authorization.db"), 0) : undefined;
    store?.init();
    const other = { ...owner, sessionId: "other-session", sessionKey: "other-channel" };
    try {
      const old = await write(memory("old", undefined, text, other), { ...other, vectorStore: store });
      const decision = { record_id: "m", action: "merge" as const, target_ids: [old!.id], merged_content: text };
      vi.spyOn(storage, "appendFile").mockRejectedValueOnce(new Error("archive interruption"));
      await expect(write(memory("new"), { vectorStore: store, sharedSessions: [other], decision })).rejects.toThrow("archive interruption");
      await expect(write(memory("new"), { vectorStore: store, decision })).rejects.toThrow("retry_scope_not_authorized");
      expect((await readAllMemoryRecords(baseDir, undefined, storage)).map((r) => r.id)).toEqual([old!.id]);
      if (store) expect(store.queryL1Records().map((r) => r.record_id)).toEqual([old!.id]);
      const recovered = await write(memory("new"), { vectorStore: store, sharedSessions: [other], decision });
      expect(recovered!.source_message_ids.sort()).toEqual(["new", "old"]);
      expect(await readAllMemoryRecords(baseDir, undefined, storage)).toHaveLength(1);
    } finally { store?.close(); }
  });
  it("recovers a partially appended JSONL line without hiding the recovered record", async () => {
    const original = storage.appendFile.bind(storage);
    vi.spyOn(storage, "appendFile").mockImplementationOnce(async (key, content) => {
      await original(key, content.slice(0, 120));
      throw new Error("partial append");
    });
    await expect(write()).rejects.toThrow("partial append");
    const recovered = await write();
    expect(recovered).toBeTruthy();
    expect((await readAllMemoryRecords(baseDir, undefined, storage)).map((r) => r.id)).toEqual([recovered!.id]);
  });
  it("accumulates three authorized sessions without discarding earlier source scope", async () => {
    const store = new VectorStore(join(baseDir, "three-sessions.db"), 0); store.init();
    const second = { ...owner, sessionId: "session-2", sessionKey: "channel-2" };
    const third = { ...owner, sessionId: "session-3", sessionKey: "channel-3" };
    try {
      const first = await write(memory("first"), { vectorStore: store });
      const next = await write(memory("second", undefined, text, second), { ...second, vectorStore: store, sharedSessions: [owner],
        decision: { record_id: "m2", action: "merge", target_ids: [first!.id], merged_content: text } });
      const last = await write(memory("third", undefined, text, third), { ...third, vectorStore: store, sharedSessions: [owner, second],
        decision: { record_id: "m3", action: "merge", target_ids: [next!.id], merged_content: text } });
      expect(store.countL1()).toBe(1);
      expect(last!.source_message_ids.sort()).toEqual(["first", "second", "third"]);
      expect(readProvenance(last!.metadata).source_refs.map((r) => r.scope.session_id).sort()).toEqual(["session", "session-2", "session-3"]);
      expect(await readAllMemoryRecords(baseDir, undefined, storage)).toHaveLength(1);
    } finally { store.close(); }
  });
  it("refuses an aggregate whose earlier source session is absent from the shared inventory", async () => {
    const store = new VectorStore(join(baseDir, "unauthorized-lineage.db"), 0); store.init();
    const second = { ...owner, sessionId: "session-2", sessionKey: "channel-2" };
    const third = { ...owner, sessionId: "session-3", sessionKey: "channel-3" };
    try {
      const first = await write(memory("first"), { vectorStore: store });
      const next = await write(memory("second", undefined, text, second), { ...second, vectorStore: store, sharedSessions: [owner],
        decision: { record_id: "m2", action: "merge", target_ids: [first!.id], merged_content: text } });
      const last = await write(memory("third", undefined, text, third), { ...third, vectorStore: store, sharedSessions: [second],
        decision: { record_id: "m3", action: "merge", target_ids: [next!.id], merged_content: text } });
      expect(store.countL1()).toBe(2);
      expect(last!.source_message_ids).toEqual(["third"]);
      expect(last!.metadata.l1_conflict).toMatchObject({ status: "unresolved" });
    } finally { store.close(); }
  });
  it.each(["document_version", "activity_start_time"])("preserves distinct %s during an attempted real-store skip", async (field) => {
    const store = new VectorStore(join(baseDir, "business-metadata.db"), 0); store.init();
    try {
      const a = memory("same"), b = memory("same");
      a.metadata = { ...a.metadata, [field]: "2026-11-01" };
      b.metadata = { ...b.metadata, [field]: "2026-11-02" };
      if (field === "activity_start_time") a.type = b.type = "episodic";
      const first = await write(a, { vectorStore: store });
      const next = await write(b, { vectorStore: store,
        decision: { action: "skip", record_id: "skip", target_ids: [first!.id] } });
      expect(store.countL1()).toBe(2);
      expect(next!.metadata[field]).toBe("2026-11-02");
      expect(next!.metadata.l1_conflict).toMatchObject({ status: "unresolved" });
    } finally { store.close(); }
  });
  it("keeps literal duplicates separate when their project/version/applicability is unknown", async () => {
    const store = new VectorStore(join(baseDir, "unknown-scope.db"), 0); store.init();
    const a = memory("old"), b = memory("new");
    for (const item of [a, b]) {
      const p = readProvenance(item.metadata, item.content);
      p.scope.project_id = p.scope.version = p.scope.applicability = null;
      for (const ref of p.source_refs) ref.scope.project_id = ref.scope.version = ref.scope.applicability = null;
      item.metadata = { ...item.metadata, provenance: p };
    }
    try {
      const first = await write(a, { vectorStore: store });
      const next = await write(b, { vectorStore: store,
        decision: { action: "merge", record_id: "m", target_ids: [first!.id], merged_content: text } });
      expect(store.countL1()).toBe(2);
      expect(next!.metadata.l1_conflict).toMatchObject({ status: "unresolved" });
    } finally { store.close(); }
  });
  it("recovers a torn completed receipt using its untouched prepared archive", async () => {
    const original = storage.writeFile.bind(storage);
    vi.spyOn(storage, "writeFile").mockImplementationOnce(original).mockImplementationOnce(async (key, content) => {
      await original(key, String(content).slice(0, 100));
      throw new Error("receipt torn");
    });
    await expect(write()).rejects.toThrow("receipt torn");
    expect(await readAllMemoryRecords(baseDir, undefined, storage)).toEqual([]);
    const recovered = await write();
    expect((await readAllMemoryRecords(baseDir, undefined, storage)).map((r) => r.id)).toEqual([recovered!.id]);
  });
  it("retains distinct applicability metadata instead of mistaking it for a replay", async () => {
    const first = memory(); first.metadata = { ...first.metadata, document_version: "v1" };
    const second = memory(); second.metadata = { ...second.metadata, document_version: "v2" };
    const a = await write(first), b = await write(second);
    expect(a!.id).not.toBe(b!.id);
    expect((await readAllMemoryRecords(baseDir, undefined, storage)).map((r) => r.metadata.document_version).sort()).toEqual(["v1", "v2"]);
  });
  it("keeps lifecycle stages and a late older event distinct in real SQLite and archives", async () => {
    const store = new VectorStore(join(baseDir, "lifecycle.db"), 0); store.init();
    const stages = ["规划完成", "实施完成", "验证完成", "发布完成"];
    try {
      let prior = await write(memory("stage-0", "2026-11-01T00:00:00Z", stages[0]), { vectorStore: store });
      for (let i = 1; i < stages.length; i++) {
        const next = await write(memory(`stage-${i}`, `2026-11-0${i + 1}T00:00:00Z`, stages[i]), { vectorStore: store,
          decision: { action: "update", record_id: "model-update", target_ids: [prior!.id],
            merged_content: `规划、实施、验证和发布均完成` } });
        expect(next!.content).toBe(stages[i]);
        expect(next!.metadata.l1_conflict).toMatchObject({ status: "unresolved" });
        prior = next;
      }
      const late = await write(memory("old-arrival", "2026-10-01T00:00:00Z", "功能尚未完成"), { vectorStore: store,
        decision: { action: "update", record_id: "late", target_ids: [prior!.id], merged_content: "功能尚未完成" } });
      expect(late!.metadata.l1_conflict).toMatchObject({ status: "unresolved" });
      expect(store.countL1()).toBe(5);
      expect(store.queryL1Records().map((r) => r.content).sort()).toEqual([...stages, "功能尚未完成"].sort());
      expect(await readAllMemoryRecords(baseDir, undefined, storage)).toHaveLength(5);
      expect(late!.timestamps).toEqual(["2026-10-01T00:00:00.000Z"]);
    } finally { store.close(); }
  });
});
