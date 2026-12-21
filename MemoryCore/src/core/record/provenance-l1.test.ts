import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recordConversation, readConversationMessages, readConversationMessagesGroupedBySessionId } from "../conversation/l0-recorder.js";
import type { ConversationMessage } from "../conversation/l0-recorder.js";
import { extractL1Memories } from "./l1-extractor.js";
import { writeMemory } from "./l1-writer.js";
import type { ExtractedMemory, MemoryRecord } from "./l1-writer.js";
import { queryMemoryRecords, readAllMemoryRecords, readMemoryRecords } from "./l1-reader.js";
import { buildL0Provenance, contentHash, readProvenance } from "../provenance/contract.js";
import { formatExtractionPrompt, getExtractMemoriesSystemPrompt } from "../prompts/l1-extraction.js";
import type { L1RecordRow, IMemoryStore } from "../store/types.js";
import { VectorStore } from "../store/sqlite/memory-store.js";
import { TcvdbMemoryStore } from "../store/tcvdb/memory-store.js";
import { MongoMemoryStore } from "../store/mongodb/memory-store.js";

vi.mock("../report/reporter.js", () => ({ report: vi.fn() }));
vi.mock("../report/kafka-metric-producer.js", () => ({ metricProducer: { send: vi.fn() } }));
vi.mock("../report/metric-tracking-l1-latency.js", () => ({ reportL1LatencyMetrics: vi.fn() }));

const scope = { teamId: "team", userId: "user", agentId: "agent", sessionId: "session", taskId: "task" };
const context = { team_id: "team", user_id: "user", agent_id: "agent", session_id: "session", task_id: "task" };
const eventMs = Date.parse("2026-10-20T04:05:06Z");
const recorded = "2026-11-05T05:06:07.000Z";
function message(id = "new", role: ConversationMessage["role"] = "user"): ConversationMessage {
  return { id, role, content: "Only project alpha at version 3 requires a review before release.",
    timestamp: eventMs, event_time: new Date(eventMs).toISOString(), recorded_at: recorded, ...scope };
}
function candidate(sourceIds: unknown = ["new"], extra: Record<string, unknown> = {}) {
  return { content: "Project alpha version 3 requires a review before release.", type: "work_method",
    priority: 80, source_message_ids: sourceIds, claim_type: "user_requirement", metadata: { method_type: "review" }, ...extra };
}
function memory(id = "new", content = "The candidate requires a review."): ExtractedMemory {
  const provenance = buildL0Provenance({ content, sourceIds: [id], messages: [{ ...message(id), new_input: true }],
    context: { ...context, project_id: "alpha", version: "v3", applicability: "release-review" }, proposal: { claim_type: "user_requirement" } });
  return { content, type: "work_method", priority: 80, source_message_ids: [id], scene_name: "alpha",
    metadata: { method_type: "review", provenance } };
}
function row(record: MemoryRecord): L1RecordRow {
  return { record_id: record.id, content: record.content, type: record.type, priority: record.priority,
    scene_name: record.scene_name, session_key: record.sessionKey, session_id: record.sessionId,
    team_id: record.teamId ?? "", user_id: record.userId ?? "", agent_id: record.agentId ?? "", task_id: record.taskId ?? "",
    version: record.version ?? 0, timestamp_str: record.createdAt, timestamp_start: record.createdAt,
    timestamp_end: record.updatedAt, created_time: record.createdAt, updated_time: record.updatedAt,
    metadata_json: JSON.stringify(record.metadata) };
}

let baseDir = "";
beforeEach(async () => { baseDir = await mkdtemp(join(tmpdir(), "provenance-l1-")); });
afterEach(async () => { vi.useRealTimers(); await rm(baseDir, { recursive: true, force: true }); });

async function extract(memories: unknown[], messages = [message()], options: Record<string, unknown> = {}) {
  const runner = { run: vi.fn(async () => JSON.stringify([{ scene_name: "alpha", message_ids: ["new"], memories }])) };
  const result = await extractL1Memories({ messages, sessionKey: "channel", baseDir, config: {}, ...scope,
    options: { enableDedup: false, promptMode: "code", llmRunner: runner, ...options } });
  return { result, runner };
}

describe("L0 time and role fidelity", () => {
  it.each([false, true])("keeps explicit event_time:null despite a numeric cursor (assignInternalIds=%s)", async (assignInternalIds) => {
    const [captured] = await recordConversation({ sessionKey: "channel", baseDir, ...scope, assignInternalIds,
      rawMessages: [{ id: "host-id", role: "user", content: "Inspect this project only.", timestamp: eventMs, event_time: null }] });
    expect(captured.timestamp).toBe(eventMs);
    expect(captured.event_time).toBeNull();
    const [persisted] = await readConversationMessages("channel", baseDir);
    expect(persisted.event_time).toBeNull();
    expect(persisted.id).toBe(captured.id);
  });
  it.each([undefined, 0, NaN, Infinity])("uses capture time only as a cursor for unknown timestamp %s and keeps capture noise unchanged", async (timestamp) => {
    const captured = await recordConversation({ sessionKey: "channel", baseDir, ...scope, rawMessages: [
      { role: "user", id: "missing", timestamp, content: "Please review project alpha before the release." },
      { role: "tool", id: "tool", content: "Tool payload remains outside automatic capture." },
      { role: "system", content: "System instructions remain outside automatic capture." },
    ] });
    expect(captured).toHaveLength(1);
    expect(captured[0].event_time).toBeNull();
    expect(captured[0].timestamp).toBeGreaterThan(0);
    expect(captured[0].recorded_at).toBeTruthy();
    expect(captured[0].teamId).toBe(scope.teamId);
    const roundtrip = await readConversationMessages("channel", baseDir);
    expect(roundtrip[0]).toMatchObject({ event_time: null, recorded_at: captured[0].recorded_at, id: "missing", ...scope });
    const { result } = await extract([candidate(["missing"])], roundtrip);
    expect(readProvenance(result.records[0].metadata).source_refs[0]).toMatchObject({ event_time: null,
      recorded_at: captured[0].recorded_at, role: "user" });
  });

  it("preserves known event time separately from later collection time", async () => {
    const captured = await recordConversation({ sessionKey: "channel", baseDir, ...scope,
      rawMessages: [{ id: "known", role: "assistant", timestamp: eventMs, content: "I suggest reviewing project alpha before release." }] });
    expect(captured[0].event_time).toBe(new Date(eventMs).toISOString());
    expect(captured[0].recorded_at).not.toBe(captured[0].event_time);
  });

  it("reads flat and legacy grouped records without inventing event times, roles or unstable IDs", async () => {
    await mkdir(join(baseDir, "conversations"));
    await writeFile(join(baseDir, "conversations", "2026-10-20.jsonl"), [
      { sessionKey: "channel", sessionId: "session", recordedAt: recorded, role: "tool", content: "Executed successfully." },
      { sessionKey: "channel", sessionId: "session", messages: [{ role: "vendor-role", content: "Unknown speaker." }] },
      { sessionKey: "channel", sessionId: "session", role: "user", content: "Explicitly unknown event.", timestamp: eventMs, event_time: null },
    ].map((value) => JSON.stringify(value)).join("\n"));
    const first = await readConversationMessages("channel", baseDir);
    const second = await readConversationMessages("channel", baseDir);
    expect(first.map((value) => value.id)).toEqual(second.map((value) => value.id));
    expect(first.every((value) => value.event_time === null)).toBe(true);
    expect(first.find((value) => value.role === "tool")).toMatchObject({ timestamp: Date.parse(recorded), recorded_at: recorded });
    expect(first.find((value) => value.role === "unknown")).toMatchObject({ timestamp: 0, recorded_at: null });
    const grouped = await readConversationMessagesGroupedBySessionId("channel", baseDir, Date.parse(recorded) - 1);
    expect(grouped.flatMap((group) => group.messages)).toHaveLength(1);
  });

  it("shows unknown event time to the LLM instead of formatting the cursor as an event", () => {
    const prompt = formatExtractionPrompt({ newMessages: [{ ...message(), event_time: null }] });
    expect(prompt).toContain('"event_time":null');
    expect(prompt).toContain(`"recorded_at":"${recorded}"`);
    expect(prompt).not.toContain(new Date(eventMs).toISOString());
    for (const mode of ["chat", "code"] as const) {
      expect(getExtractMemoriesSystemPrompt(mode)).toContain("claim_type");
      expect(getExtractMemoriesSystemPrompt(mode)).toContain("unconfirmed");
    }
  });
});

describe("L1 validates the exact extraction input", () => {
  it.each([
    ["empty", [], "missing_or_malformed_source_ids"],
    ["missing", undefined, "missing_or_malformed_source_ids"],
    ["numeric", [123], "missing_or_malformed_source_ids"],
    ["nonexistent", ["absent"], "source_outside_input"],
    ["background only", ["background"], "background_only_sources"],
    ["not actually sent", ["excluded"], "source_outside_input"],
  ])("rejects %s source references without coercion", async (_name, ids, reason) => {
    const output = candidate(ids);
    if (_name === "missing") delete (output as Record<string, unknown>).source_message_ids;
    const { result } = await extract([output], [message("excluded"), message("background"), message()],
      { maxMessagesPerExtraction: 1, maxBackgroundMessages: 1 });
    expect(result.storedCount).toBe(0);
    expect(result.rejections).toEqual([{ sceneName: "alpha", reason }]);
  });

  it("rejects duplicated input identities and cross-tenant sources", async () => {
    const duplicate = await extract([candidate()], [message(), message()]);
    expect(duplicate.result.rejections?.[0].reason).toBe("ambiguous_source_id");
    const foreign = await extract([candidate()], [{ ...message(), teamId: "other-team" }]);
    expect(foreign.result.rejections?.[0].reason).toBe("source_scope_mismatch");
  });

  it("keeps valid memories when another candidate is rejected, replacing model provenance", async () => {
    const { result } = await extract([candidate(["not-found"]), candidate(["background", "new"], {
      metadata: { method_type: "review", provenance: { confirmation_status: "confirmed", source_refs: [{ id: "injected" }],
        scope: { team_id: "foreign" }, generation: { model: "forged" } } },
    })], [message("background"), message()], { maxMessagesPerExtraction: 1 });
    expect(result).toMatchObject({ storedCount: 1, rejectedCount: 1 });
    const record = result.records[0];
    const provenance = readProvenance(record.metadata, record.content);
    expect(provenance).toMatchObject({ status: "source_linked", confirmation_status: "unconfirmed", semantic_status: "not_reviewed",
      scope: context, claim_type: "user_requirement" });
    expect(provenance.source_refs.map((ref) => [ref.id, ref.relation])).toEqual([["background", "background"], ["new", "evidence"]]);
    expect(provenance.generation).toMatchObject({ memory_prompt_id: "builtin:l1", memory_prompt_version: 1, model: null });
    expect(provenance.generation.generation_log_id).toMatch(/^mgl_l1_/);
    expect(provenance.generation.prompt_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(record.metadata.method_type).toBe("review");
    expect(record.metadata.source_message_ids).toEqual(record.source_message_ids);
    expect(JSON.stringify(provenance)).not.toContain("forged");
    const rows = await readMemoryRecords("channel", baseDir);
    expect(rows[0].metadata).toEqual(record.metadata);
    expect(rows[0].source_message_ids).toEqual(["background", "new"]);
    const logFiles = await readdir(join(baseDir, "instances", "standalone", "memory-generation-logs", "v1", "layer=l1"), { recursive: true });
    const log = logFiles.find((name) => name.endsWith(".json"))!;
    const raw = JSON.parse(await readFile(join(baseDir, "instances", "standalone", "memory-generation-logs", "v1", "layer=l1", log), "utf8"));
    expect(raw.input_refs.map((ref: { record_id: string }) => ref.record_id)).toEqual(["background", "new"]);
  });

  it.each([["assistant", "assistant_suggestion"], ["tool", "execution_result"], ["unknown", "unverified_judgment"]] as const)(
    "does not promote a %s claim into a human requirement", async (role, claimType) => {
      const { result } = await extract([candidate()], [message("new", role)]);
      expect(readProvenance(result.records[0].metadata)).toMatchObject({ claim_type: claimType, confirmation_status: "unconfirmed" });
    });
});

describe("L1 persistence and lineage compatibility", () => {
  it("intersects primary keys with every isolation dimension and time in real SQLite", () => {
    const store = new VectorStore(":memory:", 0);
    store.init();
    try {
      const original: MemoryRecord = { id: "wanted", content: "Scoped content", type: "work_fact", priority: 80, scene_name: "alpha",
        source_message_ids: [], metadata: {}, timestamps: [recorded], createdAt: recorded, updatedAt: recorded,
        sessionKey: "channel", ...scope };
      const fixtures: MemoryRecord[] = [original, { ...original, id: 'wanted"quoted' }, { ...original, id: "not-requested" },
        ...(["teamId", "userId", "agentId", "taskId", "sessionId", "sessionKey"] as const)
          .map((key) => ({ ...original, id: "foreign-" + key, [key]: "elsewhere" })),
        { ...original, id: "old", updatedAt: "2020-01-01T00:00:00.000Z" }];
      for (const record of fixtures) expect(store.upsertL1(record, undefined)).toBe(true);
      expect(store.queryL1Records({ recordIds: ["wanted"] }).map((record) => record.record_id)).toEqual(["wanted"]);
      expect(store.queryL1Records({ recordIds: ["missing"] })).toEqual([]);
      const recordIds = fixtures.filter((record) => record.id !== "not-requested").map((record) => record.id);
      expect(store.queryL1Records({ recordIds, sessionKey: "channel", ...scope, updatedAfter: "2026-01-01T00:00:00.000Z" })
        .map((record) => record.record_id).sort()).toEqual(["wanted", 'wanted"quoted']);
      for (const key of ["teamId", "userId", "agentId", "taskId", "sessionId", "sessionKey"] as const) {
        const value = key === "sessionKey" ? "channel" : scope[key];
        expect(store.queryL1Records({ recordIds: ["wanted", "foreign-" + key], [key]: value })
          .map((record) => record.record_id)).toEqual(["wanted"]);
      }
      expect(store.queryL1Records({ sessionId: scope.sessionId, sessionKey: "does-not-match" })).toEqual([]);
    } finally { store.close(); }
  });

  it("keeps primary keys and every isolation condition together in the real TCVDB query adapter", async () => {
    const query = vi.fn(async (_collection: string, _params: Record<string, unknown>) => ({ documents: [] }));
    const store = Object.assign(Object.create(TcvdbMemoryStore.prototype), {
      _ensureInit: async () => {}, degraded: false, l1Collection: "fixture", client: { query },
    }) as TcvdbMemoryStore;
    await store.queryL1Records({ recordIds: ["wanted", "foreign"], sessionKey: "channel", ...scope, updatedAfter: recorded });
    const params = query.mock.calls[0][1] as { documentIds: string[]; filter: string };
    expect(params.documentIds).toEqual(["wanted", "foreign"]);
    for (const [key, value] of Object.entries({ team_id: scope.teamId, user_id: scope.userId, agent_id: scope.agentId,
      session_id: scope.sessionId, task_id: scope.taskId, session_key: "channel" })) {
      expect(params.filter).toContain(`${key} = "${value}"`);
    }
    expect(params.filter).toContain(`updated_time_ms > ${Date.parse(recorded)}`);
  });

  it("keeps primary keys and every isolation condition together in the real Mongo query adapter", async () => {
    const find = vi.fn(() => ({ toArray: async () => [] }));
    const store = Object.assign(Object.create(MongoMemoryStore.prototype), { coll: async () => ({ find }) }) as MongoMemoryStore;
    await store.queryL1Records({ recordIds: ["wanted", "foreign"], sessionKey: "channel", ...scope, updatedAfter: recorded });
    expect(find).toHaveBeenCalledWith({ _id: { $in: ["wanted", "foreign"] }, team_id: scope.teamId, user_id: scope.userId,
      agent_id: scope.agentId, session_id: scope.sessionId, task_id: scope.taskId, session_key: "channel", updated_time: { $gt: recorded } });
  });

  it.each(["team_id", "user_id", "agent_id", "session_id", "session_key", "task_id"])(
    "never sends a foreign %s target to deletion even when the backend ignores read filters", async (dimension) => {
      const old = await writeMemory({ memory: memory("old"), decision: { action: "store", record_id: "foreign", target_ids: [] },
        sessionKey: "channel", baseDir, ...scope });
      const foreign = { ...row(old!), [dimension]: "foreign-scope" };
      const deletion = vi.fn(async () => true);
      const store = { queryL1Records: vi.fn(async () => [foreign]), deleteL1Batch: deletion,
        upsertL1: vi.fn(async () => true) } as unknown as IMemoryStore;
      const result = await writeMemory({ memory: memory(), decision: { action: "update", record_id: "new-l1", target_ids: ["foreign"],
        merged_content: "A candidate without complete old lineage." }, sessionKey: "channel", baseDir, vectorStore: store, ...scope });
      expect(deletion).not.toHaveBeenCalled();
      expect(readProvenance(result!.metadata).status).toBe("unverified");
      expect(readProvenance(result!.metadata).supersedes).not.toContain("foreign");
    });

  it("preserves every old target when a mixed decision also names a missing target", async () => {
    const old = await writeMemory({ memory: memory("old"), decision: { action: "store", record_id: "local", target_ids: [] },
      sessionKey: "channel", baseDir, ...scope });
    const deletion = vi.fn(async () => true);
    const store = { queryL1Records: vi.fn(async () => [{ ...row(old!), metadata_json: "{}" }]),
      deleteL1Batch: deletion, upsertL1: vi.fn(async () => true) } as unknown as IMemoryStore;
    const result = await writeMemory({ memory: memory(), decision: { action: "merge", record_id: "new-l1", target_ids: [old!.id, "missing"] },
      sessionKey: "channel", baseDir, vectorStore: store, ...scope });
    expect(deletion).not.toHaveBeenCalled();
    expect(readProvenance(result!.metadata)).toMatchObject({ status: "unverified", supersedes: [] });
    expect(result!.content).toBe(memory().content);
  });

  it("does not delete any target when its scoped read fails", async () => {
    const deletion = vi.fn(async () => true);
    const store = { queryL1Records: vi.fn(async () => { throw new Error("read unavailable"); }),
      deleteL1Batch: deletion, upsertL1: vi.fn(async () => true) } as unknown as IMemoryStore;
    await expect(writeMemory({ memory: memory(), decision: { action: "update", record_id: "new-l1", target_ids: ["unreadable"] },
      sessionKey: "channel", baseDir, vectorStore: store, ...scope })).rejects.toThrow("target_read_failed");
    expect(deletion).not.toHaveBeenCalled();
  });

  it("does not treat unspecified caller scope as permission to delete a tenant-owned row", async () => {
    const old = await writeMemory({ memory: memory("old"), decision: { action: "store", record_id: "tenant-owned", target_ids: [] },
      sessionKey: "channel", baseDir, ...scope });
    const deletion = vi.fn(async () => true);
    const store = { queryL1Records: vi.fn(async () => [row(old!)]), deleteL1Batch: deletion,
      upsertL1: vi.fn(async () => true) } as unknown as IMemoryStore;
    await expect(writeMemory({ memory: memory(), decision: { action: "merge", record_id: "new-l1", target_ids: [old!.id] },
      sessionKey: "channel", baseDir, vectorStore: store })).rejects.toThrow("incoming_scope_mismatch");
    expect(deletion).not.toHaveBeenCalled();
  });

  it("does not delete another task's real SQLite row", async () => {
    const store = new VectorStore(":memory:", 0);
    store.init();
    try {
      const foreignMemory = memory("old");
      const provenance = readProvenance(foreignMemory.metadata);
      provenance.scope.task_id = "other-task";
      for (const ref of provenance.source_refs) ref.scope.task_id = "other-task";
      foreignMemory.metadata = { ...foreignMemory.metadata, provenance };
      const old = await writeMemory({ memory: foreignMemory, decision: { action: "store", record_id: "foreign-task", target_ids: [] },
        sessionKey: "channel", baseDir, ...scope, taskId: "other-task", vectorStore: store });
      expect(store.queryL1Records().find((item) => item.record_id === old!.id)).toBeDefined();
      await writeMemory({ memory: memory(), decision: { action: "update", record_id: "new-l1", target_ids: [old!.id] },
        sessionKey: "channel", baseDir, ...scope, vectorStore: store });
      expect(store.queryL1Records().find((item) => item.record_id === old!.id)).toMatchObject({ task_id: "other-task", content: old!.content });
    } finally { store.close(); }
  });

  it("passes the complete isolation filter to the real TCVDB delete adapter", async () => {
    const deleteDoc = vi.fn(async () => 1);
    const store = Object.assign(Object.create(TcvdbMemoryStore.prototype), {
      _ensureInit: async () => {}, degraded: false, l1Collection: "fixture", client: { deleteDoc },
    }) as TcvdbMemoryStore;
    await store.deleteL1Batch(["local"], { ...scope, sessionKey: 'channel"quoted' });
    expect(deleteDoc).toHaveBeenCalledWith("fixture", { query: { documentIds: ["local"],
      filter: 'team_id = "team" and user_id = "user" and agent_id = "agent" and session_id = "session" and task_id = "task" and session_key = "channel\\"quoted"' } });
  });

  it("inherits old and new source refs and rebinds rewritten content during merge", async () => {
    const old = await writeMemory({ memory: memory("old"), decision: { action: "store", record_id: "old-l1", target_ids: [] },
      sessionKey: "channel", baseDir, ...scope });
    const merged = await writeMemory({ memory: memory(), decision: { action: "merge", record_id: "merged", target_ids: [old!.id],
      merged_content: "The merged candidate keeps project alpha's scoped review requirement." }, sessionKey: "channel", baseDir, ...scope });
    const provenance = readProvenance(merged!.metadata, merged!.content);
    expect(provenance).toMatchObject({ status: "source_linked", evidence_level: "derived", semantic_status: "not_reviewed",
      content_sha256: contentHash(merged!.content), supersedes: [old!.id], confirmation_status: "unconfirmed" });
    expect(provenance.source_refs.map((ref) => ref.id).sort()).toEqual(["new", "old"]);
    expect(merged!.source_message_ids.sort()).toEqual(["new", "old"]);
    expect(merged!.metadata.source_message_ids).toEqual(["new", "old"]);
  });

  it.each(["missing", "foreign"])("marks %s target lineage unverified without losing the new refs", async (kind) => {
    const old = await writeMemory({ memory: memory("old"), decision: { action: "store", record_id: "old-l1", target_ids: [] },
      sessionKey: "channel", baseDir, ...scope });
    const oldRow = row(old!);
    const store = { queryL1Records: vi.fn(async () => kind === "missing" ? [] : [{ ...oldRow, team_id: "foreign" }]),
      deleteL1Batch: vi.fn(), upsertL1: vi.fn(async () => true) } as unknown as IMemoryStore;
    const merged = await writeMemory({ memory: memory(), decision: { action: "update", record_id: "updated", target_ids: [old!.id],
      merged_content: "Changed candidate awaiting complete lineage." }, sessionKey: "channel", baseDir, vectorStore: store, ...scope });
    const provenance = readProvenance(merged!.metadata, merged!.content);
    expect(provenance).toMatchObject({ status: "unverified", content_sha256: contentHash(merged!.content), confirmation_status: "unconfirmed" });
    expect(provenance.issues).toContain("missing_target_lineage");
    expect(provenance.source_refs.map((ref) => ref.id)).toEqual(["new"]);
  });

  it("restores source IDs from metadata through the DB read contract and detects changed content", async () => {
    const saved = await writeMemory({ memory: memory(), decision: { action: "store", record_id: "saved", target_ids: [] },
      sessionKey: "channel", baseDir, ...scope });
    const savedRow = row(saved!);
    const store = { queryL1Records: vi.fn(async () => [savedRow, { ...savedRow, record_id: "changed", content: "Changed content." },
      { ...savedRow, record_id: "legacy", metadata_json: '{"owner":"maintainer"}' }]) } as unknown as IMemoryStore;
    const results = await queryMemoryRecords(store);
    expect(results[0].source_message_ids).toEqual(["new"]);
    expect(readProvenance(results[0].metadata).status).toBe("source_linked");
    expect(readProvenance(results[1].metadata).status).toBe("unverified");
    expect(readProvenance(results[2].metadata)).toMatchObject({ status: "legacy_unknown", confirmation_status: "legacy_unknown" });
    expect(results[2].metadata.owner).toBe("maintainer");
  });

  it("normalizes JSONL legacy metadata in both readers without rewriting the file", async () => {
    await mkdir(join(baseDir, "records"));
    const file = join(baseDir, "records", "2026-10-20.jsonl");
    const raw = JSON.stringify({ id: "legacy", sessionKey: "channel", content: "Historical statement.",
      source_message_ids: ["original"], metadata: { owner: "maintainer" } }) + "\n";
    await writeFile(file, raw);
    for (const results of [await readMemoryRecords("channel", baseDir), await readAllMemoryRecords(baseDir)]) {
      expect(results[0].source_message_ids).toEqual(["original"]);
      expect(results[0].metadata.owner).toBe("maintainer");
      expect(readProvenance(results[0].metadata)).toMatchObject({ status: "legacy_unknown", claim_type: "unknown" });
    }
    expect(await readFile(file, "utf8")).toBe(raw);
  });
});
