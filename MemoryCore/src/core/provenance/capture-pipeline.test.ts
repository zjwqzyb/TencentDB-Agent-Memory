import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { performAutoCapture } from "../hooks/auto-capture.js";
import { VectorStore } from "../store/sqlite/memory-store.js";
import { createL1Runner } from "../../utils/pipeline-factory.js";
import { normalizeMemoryMetadata, readProvenance } from "./contract.js";

let directory: string, store: VectorStore;
const logger = { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() };
const cfg = { extraction: { enableDedup: false, maxMemoriesPerSession: 5, promptMode: "code" }, embedding: {} } as any;
beforeEach(async () => { directory = await mkdtemp(path.join(tmpdir(), "capture-provenance-")); store = new VectorStore(":memory:", 0); store.init(); });
afterEach(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });

it("keeps one L0 identity and unknown event time through capture, SQLite and the actual L1 factory", async () => {
  const capture = await performAutoCapture({ messages: [{ role: "user", content: "Please inspect this project only for today's task." }],
    sessionKey: "channel", sessionId: "session", teamId: "team", userId: "user", agentId: "agent", taskId: "task",
    cfg, pluginDataDir: directory, vectorStore: store, logger });
  expect(capture.l0VectorsWritten).toBe(1);
  const captured = capture.filteredMessages[0];
  const row = store.queryL0ForL1("channel")[0];
  expect(row.record_id).toBe(captured.id); expect(row.timestamp).toBe(0);
  expect(row.recorded_at).toBe(captured.recorded_at);
  const runner = createL1Runner({ pluginDataDir: directory, cfg, openclawConfig: {}, vectorStore: store, embeddingService: undefined,
    logger, llmRunner: { run: async () => JSON.stringify([{ scene_name: "project", memories: [{ content: "This request is for this task only.", type: "work_task",
      source_message_ids: [captured.id], claim_type: "user_requirement" }] }]) } });
  expect((await runner({ sessionKey: "channel" })).storedCount).toBe(1);
  const result = store.queryL1Records({ teamId: "team", userId: "user", agentId: "agent" })[0];
  const envelope = readProvenance(normalizeMemoryMetadata(result.metadata_json), result.content);
  expect(envelope.source_refs[0]).toMatchObject({ id: captured.id, event_time: null, recorded_at: captured.recorded_at,
    scope: { team_id: "team", user_id: "user", agent_id: "agent", task_id: "task" } });
  const file = (await readdir(path.join(directory, "conversations")))[0];
  expect(JSON.parse((await readFile(path.join(directory, "conversations", file), "utf8")).trim()).id).toBe(row.record_id);
});
