import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type http from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildL0Provenance, deriveProvenance, modelGenerationRef, readProvenance } from "./contract.js";
import { createL1Runner } from "../../utils/pipeline-factory.js";
import { executeConversationSearch } from "../tools/conversation-search.js";
import { handleV2Route } from "../../gateway/v2-router.js";
import { performAutoCapture } from "../hooks/auto-capture.js";
import { VectorStore } from "../store/sqlite/memory-store.js";
import type { IMemoryStore, L0Record } from "../store/types.js";
import type { MemoryTdaiConfig } from "../../config.js";

// Keep this review independent of the L1 implementation and in-progress higher layers.
const fixture = vi.hoisted(() => ({ groups: [] as unknown[], calls: [] as any[] }));
vi.mock("../record/l1-extractor.js", () => ({ extractL1Memories: vi.fn(async (params) => {
  fixture.calls.push(params);
  return { success: true, extractedCount: 0, storedCount: 0, records: [], sceneNames: [] };
}) }));
vi.mock("../conversation/l0-recorder.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../conversation/l0-recorder.js")>(),
  readConversationMessagesGroupedBySessionId: vi.fn(async () => fixture.groups),
}));
vi.mock("../scene/scene-extractor.js", () => ({ SceneExtractor: class {} }));
vi.mock("../persona/persona-generator.js", () => ({ PersonaGenerator: class {} }));
vi.mock("../persona/persona-trigger.js", () => ({ PersonaTrigger: class {} }));
vi.mock("../persona/jev-gate.js", () => ({ evaluateL3JevGate: vi.fn(), JEV_PROMPT_VERSION: "fixture", summarizeSceneDiff: vi.fn() }));
vi.mock("../persona/jev-diagnostics.js", () => ({ emitJevDiagnostic: vi.fn() }));
vi.mock("../scene/scene-format.js", () => ({ parseSceneBlock: vi.fn(), formatSceneBlock: vi.fn() }));
vi.mock("../persona/persona-format.js", () => ({ parsePersonaDocument: vi.fn(), formatPersonaDocument: vi.fn() }));
vi.mock("../scene/provenance-storage.js", () => ({ readProfileProvenance: vi.fn(), writeProfileProvenance: vi.fn() }));
vi.mock("../profile/profile-sync.js", () => ({ pullProfilesToLocal: vi.fn(), listLocalProfiles: vi.fn(), syncLocalProfilesToStore: vi.fn() }));
vi.mock("../store/factory.js", () => ({ createStoreBundle: vi.fn() }));
vi.mock("../report/reporter.js", () => ({ report: vi.fn() }));
vi.mock("../report/metric-tracking-recall.js", () => ({ reportRecallMetrics: vi.fn() }));

const logger = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
const recordedAt = "2026-11-05T05:00:00.000Z";
const scope = { teamId: "team-a", userId: "u-a", agentId: "a-a", taskId: "t-a", sessionId: "shared-session" };
function msg(id: string, tenant = scope) {
  return { id, role: "user", content: "Review this one project version only.", timestamp: Date.parse(recordedAt),
    event_time: null, recorded_at: recordedAt, recordedAtMs: Date.parse(recordedAt), ...tenant };
}
const build = (id: string, tenant = scope) => buildL0Provenance({ content: "Scoped claim", sourceIds: [id],
  messages: [msg(id, tenant)], context: {} });
let dataDir = "";
beforeEach(async () => { fixture.calls = []; fixture.groups = []; dataDir = await mkdtemp(join(tmpdir(), "provenance-review-")); });
afterEach(async () => { await rm(dataDir, { recursive: true, force: true }); });

describe("independent provenance review", () => {
  it("isolates capture cursors when different tenants use the same host session key", async () => {
    const store = new VectorStore(":memory:", 0);
    store.init();
    try {
      const counts = [];
      for (const tenant of ["a", "b"]) {
        const result = await performAutoCapture({ messages: [{ role: "user", timestamp: Date.parse(recordedAt), content: `Project for tenant ${tenant}.` }],
          sessionKey: "shared-channel", sessionId: `session-${tenant}`, teamId: `team-${tenant}`, userId: `user-${tenant}`,
          agentId: `agent-${tenant}`, taskId: `task-${tenant}`, pluginDataDir: dataDir, vectorStore: store,
          cfg: { extraction: {}, embedding: {} } as MemoryTdaiConfig, logger });
        counts.push(result.l0RecordedCount);
      }
      expect(counts).toEqual([1, 1]);
    } finally { store.close(); }
  });

  it("keeps capture IDs, time and tenant scope aligned with SQLite when hosts reuse an ID", async () => {
    const store = new VectorStore(":memory:", 0);
    store.init();
    try {
      const cfg = { extraction: {}, embedding: {} } as MemoryTdaiConfig;
      const captures = [];
      for (const tenant of ["a", "b"]) {
        captures.push(await performAutoCapture({ messages: [{ id: "host-reused-id", role: "user", content: "Review this project only." }],
          sessionKey: `channel-${tenant}`, sessionId: `session-${tenant}`, teamId: `team-${tenant}`, userId: `user-${tenant}`,
          agentId: `agent-${tenant}`, taskId: `task-${tenant}`, pluginDataDir: dataDir, vectorStore: store, cfg, logger }));
      }
      const rows = [store.queryL0ForL1("channel-a")[0], store.queryL0ForL1("channel-b")[0]];
      expect(rows.every(Boolean)).toBe(true);
      expect(new Set(rows.map((value) => value.record_id)).size).toBe(2);
      for (const [i, tenant] of ["a", "b"].entries()) {
        const captured = captures[i].filteredMessages[0];
        expect(captured.id).not.toBe("host-reused-id");
        expect(rows[i]).toMatchObject({ record_id: captured.id, timestamp: 0, recorded_at: captured.recorded_at,
          team_id: `team-${tenant}`, user_id: `user-${tenant}`, agent_id: `agent-${tenant}`, task_id: `task-${tenant}` });
        const runner = createL1Runner({ pluginDataDir: dataDir, cfg, openclawConfig: {}, vectorStore: store, embeddingService: undefined, logger });
        await runner({ sessionKey: `channel-${tenant}` });
        expect(fixture.calls[i]).toMatchObject({ teamId: `team-${tenant}`, userId: `user-${tenant}`, agentId: `agent-${tenant}` });
        expect(fixture.calls[i].messages[0]).toMatchObject({ id: captured.id, event_time: null,
          recordedAtMs: Date.parse(captured.recorded_at!) });
      }
      const files = await readdir(join(dataDir, "conversations"));
      const jsonl = (await Promise.all(files.map((file) => readFile(join(dataDir, "conversations", file), "utf8"))))
        .flatMap((content) => content.trim().split("\n").map((line) => JSON.parse(line)));
      expect(jsonl.map((value) => value.id).sort()).toEqual(rows.map((value) => value.record_id).sort());
    } finally { store.close(); }
  });

  it("keeps tenant groups distinct on JSONL fallback", async () => {
    const b = { teamId: "team-b", userId: "u-b", agentId: "a-b", taskId: "t-b", sessionId: scope.sessionId };
    fixture.groups = [{ sessionId: scope.sessionId, messages: [msg("a"), msg("b", b)] }];
    const runner = createL1Runner({ pluginDataDir: dataDir, cfg: { extraction: {}, embedding: {} } as MemoryTdaiConfig,
      openclawConfig: {}, vectorStore: undefined, embeddingService: undefined, logger });
    await runner({ sessionKey: "same-channel" });
    expect(fixture.calls.map((call) => [call.teamId, call.userId, call.agentId, call.taskId]))
      .toEqual([[scope.teamId, scope.userId, scope.agentId, scope.taskId], [b.teamId, b.userId, b.agentId, b.taskId]]);
    expect(fixture.calls.map((call) => call.messages.map((message: { id: string }) => message.id))).toEqual([["a"], ["b"]]);
  });

  it("carries recorded_at and explicit unknown event time through JSONL fallback", async () => {
    fixture.groups = [{ sessionId: scope.sessionId, messages: [msg("a")] }];
    const runner = createL1Runner({ pluginDataDir: dataDir, cfg: { extraction: {}, embedding: {} } as MemoryTdaiConfig,
      openclawConfig: {}, vectorStore: undefined, embeddingService: undefined, logger });
    await runner({ sessionKey: "same-channel" });
    expect(fixture.calls[0].messages[0]).toMatchObject({ event_time: null,
      recordedAtMs: Date.parse(recordedAt), ...scope });
  });

  it("rejects mixed L1 tenant inputs but allows profile aggregation of users in the same team and agent", () => {
    expect(() => buildL0Provenance({ content: "Mixed claim", context: {}, sourceIds: ["a", "b"],
      messages: [msg("a"), msg("b", { ...scope, userId: "u-b" })] })).toThrow(/mixed_source_tenants/);
    expect(() => deriveProvenance({ content: "Mixed tenant profile", inputs: [build("a"), build("b", { ...scope, teamId: "team-b" })] }))
      .toThrow(/mixed_source_tenants/);
    expect(deriveProvenance({ content: "Shared team profile", inputs: [build("a"), build("b", { ...scope, userId: "u-b" })] }))
      .toMatchObject({ status: "source_linked", confirmation_status: "unconfirmed", scope: { user_id: null } });
  });

  it("never reads or serializes credentials while recording model configuration identity", () => {
    const snapshot = { configId: "cfg", version: 2, provider: "custom", protocol: "openai-chat", modelId: "managed-model",
      get apiKey(): string { throw new Error("API key must not be touched"); },
      get baseUrl(): string { throw new Error("URL must not be touched"); } };
    const result = modelGenerationRef(snapshot);
    expect(result).toMatchObject({ model: "managed-model", model_config_id: "cfg", model_config_version: 2 });
    expect(result.config_fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(result)).not.toMatch(/apiKey|baseUrl/);
    expect(readProvenance({ provenance: { ...build("a"), generation: result } }).generation).toMatchObject(result);
  });

  it("forwards managed model identity independently of the deployment default", async () => {
    fixture.groups = [{ sessionId: scope.sessionId, messages: [msg("a")] }];
    const generation = modelGenerationRef({ configId: "cfg", version: 3, provider: "custom", protocol: "openai-chat", modelId: "actual-model" });
    const runner = createL1Runner({ pluginDataDir: dataDir, cfg: { extraction: { model: "old-model" }, embedding: {} } as MemoryTdaiConfig,
      openclawConfig: {}, vectorStore: undefined, embeddingService: undefined, generation, logger });
    await runner({ sessionKey: "same-channel" });
    expect(fixture.calls[0].options.generation).toEqual(generation);
  });
});

async function request(pathname: string, body: object, store: IMemoryStore) {
  const req = { headers: { authorization: "Bearer fixture", "x-tdai-service-id": "fixture" } } as unknown as http.IncomingMessage;
  let response: any;
  await handleV2Route(req, {} as http.ServerResponse, pathname, "POST", async <T>() => body as T,
    (_res, status, data) => { response = { status, ...(data as object) }; },
    { getStore: () => store, getStorage: () => undefined, getEmbedding: () => undefined, logger });
  return response;
}

describe("public evidence read compatibility", () => {
  it("retains an explicitly unknown event time across query -> historical reimport", async () => {
    const stored: L0Record[] = [];
    const store = { insertL0Batch: vi.fn(async (records) => { stored.push(...records); }),
      queryL0Paginated: vi.fn(async () => ({ total: 1, rows: [{ record_id: "original", session_id: scope.sessionId,
        team_id: scope.teamId, user_id: scope.userId, agent_id: scope.agentId, role: "user", message_text: "Review this project only.",
        recorded_at: recordedAt, timestamp: 0 }] })) } as unknown as IMemoryStore;
    const read = await request("/v2/conversation/query", { session_id: scope.sessionId }, store);
    expect(read.status).toBe(200);
    expect(read.data.messages[0].event_time).toBeNull();
    const imported = await request("/v2/conversation/add", { session_id: "reimport", messages: read.data.messages }, store);
    expect(imported.status).toBe(200);
    expect(stored[0].timestamp).toBe(0);
  });

  it("returns source scope on the native L0 search path", async () => {
    const source = { record_id: "original", session_key: scope.sessionId, session_id: scope.sessionId,
      team_id: scope.teamId, task_id: scope.taskId, user_id: scope.userId, agent_id: scope.agentId,
      role: "user", message_text: "Review this project only.", recorded_at: recordedAt, timestamp: 0, score: 1 };
    const store = { isFtsAvailable: () => true, getCapabilities: () => ({ nativeBm25Search: true }),
      searchL0Fts: vi.fn(async () => [source]) } as unknown as IMemoryStore;
    const result = await executeConversationSearch({ query: "project", limit: 1, vectorStore: store });
    expect(result.results[0]).toMatchObject({ session_id: scope.sessionId, user_id: scope.userId, agent_id: scope.agentId,
      team_id: scope.teamId, task_id: scope.taskId,
      event_time: null });
  });
});
