import type http from "node:http";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { handleV2Route, type V2RouterDeps } from "./v2-router.js";
import { VectorStore } from "../core/store/sqlite/memory-store.js";
import { buildL0Provenance } from "../core/provenance/contract.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { StorageAdapter, scopeProfileStorageView } from "../core/storage/adapter.js";
import { LocalStorageBackend } from "../core/storage/local-backend.js";
import { buildProfileIsolationScope } from "../core/profile/profile-scope.js";
import { formatSceneBlock } from "../core/scene/scene-format.js";
import { formatPersonaDocument } from "../core/persona/persona-format.js";
import { writeProfileProvenance } from "../core/scene/provenance-storage.js";

const scope = { team_id: "team-a", user_id: "user", agent_id: "agent", session_id: "session" };
const content = "仅本次执行检查，不代表长期批准";
let store: VectorStore;
let deps: V2RouterDeps;
beforeEach(() => {
  store = new VectorStore(":memory:", 0); store.init();
  deps = { getStore: () => store, getStorage: () => undefined, getEmbedding: () => undefined,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } };
});
afterEach(() => store.close());
async function request(endpoint: string, body: object = {}) {
  const req = { headers: { authorization: "Bearer fixture", "x-tdai-service-id": "fixture-instance" } } as unknown as http.IncomingMessage;
  let response: any;
  await handleV2Route(req, {} as http.ServerResponse, "/v3/" + endpoint, "POST", async <T>() => body as T,
    (_res, status, data) => { response = { status, ...data }; }, deps);
  return response;
}
function add(teamId = "team-a", id = "l1", taskId?: string) {
  const provenance = buildL0Provenance({ content, context: { ...scope, team_id: teamId }, sourceIds: ["source"],
    messages: [{ id: "source", role: "assistant", content: "private-source-text", timestamp: 1 }],
    generation: { generation_id: "g", memory_prompt_id: "p", memory_prompt_version: 2 } });
  store.upsertL1({ id, content, type: "work_fact", priority: 50, scene_name: "fixture", source_message_ids: ["source"],
    metadata: { provenance, private_raw: "unrelated-secret" }, timestamps: ["2026-11-05T00:00:00Z"],
    createdAt: "2026-11-05T00:00:00Z", updatedAt: "2026-11-05T00:00:00Z", sessionKey: "session", sessionId: "session",
    teamId, userId: "user", agentId: "agent", taskId }, undefined);
}

it("returns allowlisted evidence on authenticated scoped L1 queries and search", async () => {
  add(); add("team-outside", "other");
  for (const [endpoint, extra] of [["atomic/query", {}], ["atomic/search", { query: "检查" }]] as const) {
    const response = await request(endpoint, { ...scope, ...extra });
    expect(response.status).toBe(200); expect(response.data.items).toHaveLength(1);
    expect(response.data.items[0]).toMatchObject({ source_message_ids: ["source"], provenance: {
      claim_type: "assistant_suggestion", confirmation_status: "unconfirmed", semantic_status: "not_reviewed",
    } });
    expect(JSON.stringify(response)).not.toMatch(/private-source-text|unrelated-secret|team-outside/);
  }
});

it("invalidates edited content and ignores caller-provided fake provenance", async () => {
  add();
  const response = await request("atomic/update", { ...scope, id: "l1", content: "edited", provenance: { confirmation_status: "confirmed" } });
  expect(response.status).toBe(200);
  const after = await request("atomic/query", scope);
  expect(after.data.items[0]).toMatchObject({ content: "edited", source_message_ids: ["source"], provenance: {
    status: "unverified", confirmation_status: "unconfirmed", issues: ["content_changed"],
  } });
});

it("rejects a cross-team edit even when user and agent IDs match", async () => {
  add("team-outside", "other");
  const result = await request("atomic/update", { ...scope, id: "other", content: "stolen" });
  expect([403, 404]).toContain(result.status);
  expect(store.queryL1Records({ recordIds: ["other"] })[0].content).toBe(content);
});

it("edits the requested ID without borrowing a neighbor's evidence and honors task scope", async () => {
  add("team-a", "first", "task-a"); add("team-a", "second", "task-b");
  expect((await request("atomic/update", { ...scope, task_id: "task-a", id: "second", content: "forbidden" })).status).toBe(404);
  expect((await request("atomic/update", { ...scope, task_id: "task-b", id: "second", content: "correct edit" })).status).toBe(200);
  const rows = store.queryL1Records({ teamId: "team-a" });
  expect(rows.find((row) => row.record_id === "first")?.content).toBe(content);
  expect(rows.find((row) => row.record_id === "second")?.content).toBe("correct edit");
});

it("keeps missing event time unknown while separately exposing ingestion time", async () => {
  expect((await request("conversation/add", { ...scope, messages: [{ role: "user", content }] })).status).toBe(200);
  const response = await request("conversation/query", scope);
  expect(response.status).toBe(200);
  expect(response.data.messages[0].event_time).toBeNull();
  expect(response.data.messages[0].recorded_at).toMatch(/^2026-/);
});

it("preserves an imported event date independently of its recorded date", async () => {
  expect((await request("conversation/add", { ...scope, messages: [{ role: "assistant", content,
    timestamp: "2025-01-02T00:00:00Z", recorded_at: "2026-01-03T00:00:00Z" }] })).status).toBe(200);
  const response = await request("conversation/query", scope);
  expect(response.data.messages[0]).toMatchObject({ event_time: "2025-01-02T00:00:00.000Z", recorded_at: "2026-01-03T00:00:00.000Z" });
});

it("requires authentication and explicit isolation fields on provenance reads", async () => {
  expect((await request("atomic/query", {})).status).toBe(422);
  let status: number | undefined;
  await handleV2Route({ headers: {} } as http.IncomingMessage, {} as http.ServerResponse,
    "/v3/atomic/query", "POST", async <T>() => scope as T, (_res, value) => { status = value; }, deps);
  expect(status).toBe(401);
});

it.each(["l2", "l3"] as const)("exposes runtime-bound %s lineage and invalidates manual profile edits", async (layer) => {
  const directory = await mkdtemp(path.join(tmpdir(), "gateway-profile-evidence-"));
  try {
    const storage = new StorageAdapter(new LocalStorageBackend(directory));
    deps.getStorage = () => storage;
    const isolation = { teamId: scope.team_id, userId: scope.user_id, agentId: scope.agent_id };
    const scoped = scopeProfileStorageView(storage, `profiles/${encodeURIComponent(buildProfileIsolationScope(isolation))}/`, isolation);
    const filename = layer === "l2" ? "scene.md" : "persona.md";
    const key = layer === "l2" ? "scene_blocks/scene.md" : filename;
    const envelope = buildL0Provenance({ content, context: scope, sourceIds: ["l0"], messages: [{ id: "l0", role: "user", content, timestamp: 1 }] });
    await scoped.writeFile(key, layer === "l2"
      ? formatSceneBlock({ created: "", updated: "", heat: 1, summary: "", metadata: { provenance: envelope } }, content)
      : formatPersonaDocument(content, { provenance: envelope }));
    await writeProfileProvenance("", scoped, layer, filename, envelope, isolation);
    const endpoint = layer === "l2" ? "scenario/read" : "core/read";
    const body = { ...scope, path: filename };
    expect((await request(endpoint, body)).data.provenance).toMatchObject({ status: "source_linked", source_refs: [{ id: "l0" }] });
    await scoped.writeFile(key, "Manually edited without approved evidence");
    expect((await request(endpoint, body)).data.provenance).toMatchObject({ status: "unverified", issues: ["content_changed"] });
    const outside = await request(endpoint, { ...body, team_id: "outside" });
    expect(JSON.stringify(outside)).not.toContain("l0");
  } finally { await rm(directory, { recursive: true, force: true }); }
});
