import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { VectorStore } from "../store/sqlite/memory-store.js";
import { TcvdbMemoryStore } from "../store/tcvdb/memory-store.js";
import { TcvdbClient } from "../store/tcvdb/client.js";
import { l1RecordToDoc, docToL1RecordRow, docToL1SearchResult } from "../store/mongodb/doc-mappers.js";
import { queryMemoryRecords } from "../record/l1-reader.js";
import type { MemoryRecord } from "../record/l1-writer.js";
import { buildL0Provenance, normalizeMemoryMetadata, readProvenance, sourceMessageIds } from "./contract.js";

const content = "来源记录应保留原始条件";
function record(id = "m-1"): MemoryRecord {
  return { id, content, type: "work_fact", priority: 50, scene_name: "source-contract",
    source_message_ids: ["msg-1"], metadata: { activity_start_time: "2026-10-01", provenance: buildL0Provenance({
      content, sourceIds: ["msg-1"], messages: [{ id: "msg-1", role: "user", content, timestamp: 1 }],
      context: { team_id: "team", agent_id: "agent" },
    }) }, timestamps: ["2026-11-05T00:00:00Z"], createdAt: "2026-11-05T00:00:00Z", updatedAt: "2026-11-05T00:00:00Z",
    sessionKey: "session", sessionId: "session", teamId: "team", userId: "user", agentId: "agent" };
}
afterEach(() => vi.restoreAllMocks());

describe("backend provenance serialization", () => {
  it("SQLite persists and reopens source IDs, evidence and business metadata", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "provenance-store-"));
    let store = new VectorStore(path.join(directory, "memory.db"), 0);
    try {
      store.init(); expect(store.isDegraded()).toBe(false);
      const original = record();
      expect(store.upsertL1(original, undefined)).toBe(true);
      store.close(); store = new VectorStore(path.join(directory, "memory.db"), 0); store.init();
      const records = await queryMemoryRecords(store, { teamId: "team", agentId: "agent" });
      expect(records).toHaveLength(1); expect(records[0].source_message_ids).toEqual(["msg-1"]);
      expect(records[0].metadata).toMatchObject(original.metadata);
      expect(await queryMemoryRecords(store, { teamId: "outside" })).toEqual([]);
      const hits = store.searchL1Fts("来源", 5, { teamId: "team", agentId: "agent" });
      expect(hits).toHaveLength(1);
      expect(readProvenance(normalizeMemoryMetadata(hits[0].metadata_json), content)).toEqual(readProvenance(original.metadata, content));
    } finally { store.close(); await rm(directory, { recursive: true, force: true }); }
  });

  it("Mongo serialization keeps identical source IDs and envelope across query/search row shapes", () => {
    const original = record();
    const doc = l1RecordToDoc(original);
    const row = docToL1RecordRow(JSON.parse(JSON.stringify(doc)));
    const search = docToL1SearchResult(doc, 0.7);
    for (const result of [row, search]) {
      const metadata = normalizeMemoryMetadata(result.metadata_json, result.content);
      expect(sourceMessageIds(metadata)).toEqual(original.source_message_ids);
      expect(readProvenance(metadata)).toEqual(readProvenance(original.metadata));
      expect(metadata.activity_start_time).toBe("2026-10-01");
    }
  });

  it("TCVDB single and batch adapters preserve evidence over their JSON wire contract", async () => {
    const docs = new Map<string, Record<string, unknown>>();
    vi.spyOn(TcvdbClient.prototype, "upsert").mockImplementation(async (_collection, incoming) => {
      for (const doc of incoming) docs.set(String(doc.id), JSON.parse(JSON.stringify(doc)));
      return incoming.length;
    });
    vi.spyOn(TcvdbClient.prototype, "query").mockImplementation(async (_collection, params: any) => ({
      documents: (params.documentIds as string[]).map((id) => docs.get(id)!).filter(Boolean),
    }));
    const store = new TcvdbMemoryStore({ url: "http://127.0.0.1:1", username: "fixture", apiKey: "fixture",
      database: "isolated", timeout: 100, embeddingEnabled: false, embeddingModel: "" });
    expect(await store.upsertL1(record())).toBe(true);
    expect(await store.upsertL1Batch([record("m-2")])).toBe(1);
    for (const id of ["m-1", "m-2"]) {
      const records = await queryMemoryRecords(store, { recordIds: [id] });
      expect(records[0].source_message_ids).toEqual(["msg-1"]);
      expect(records[0].metadata).toMatchObject(record().metadata);
    }
  });

  it("legacy metadata has the same idempotent unknown projection on every serialized backend", () => {
    for (const metadata of ["{}", "{\"activity_start_time\":\"2020-01-01\"}", "null", "[]", "invalid"]) {
      const first = normalizeMemoryMetadata(metadata, content);
      expect(readProvenance(first).status).toBe("legacy_unknown");
      expect(normalizeMemoryMetadata(JSON.stringify(first), content)).toEqual(first);
    }
  });
});
