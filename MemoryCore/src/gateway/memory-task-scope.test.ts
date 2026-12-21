import type http from "node:http";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { handleV2Route, type V2RouterDeps } from "./v2-router.js";
import { VectorStore } from "../core/store/sqlite/memory-store.js";

const scope = {
  team_id: "team-a",
  user_id: "user",
  agent_id: "agent",
  session_id: "session",
};

let store: VectorStore;
let deps: V2RouterDeps;

beforeEach(() => {
  store = new VectorStore(":memory:", 0);
  store.init();
  deps = {
    getStore: () => store,
    getStorage: () => undefined,
    getEmbedding: () => undefined,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  };
});

afterEach(() => store.close());

async function request(endpoint: string, body: object = {}) {
  const req = {
    headers: {
      authorization: "Bearer fixture",
      "x-tdai-service-id": "fixture-instance",
    },
  } as unknown as http.IncomingMessage;
  let response: any;
  await handleV2Route(
    req,
    {} as http.ServerResponse,
    "/v3/" + endpoint,
    "POST",
    async <T>() => body as T,
    (_res, status, data) => {
      response = { status, ...data };
    },
    deps,
  );
  return response;
}

it("keeps task-scoped L0 association on add and filters query and search", async () => {
  expect(
    (
      await request("conversation/add", {
        ...scope,
        task_id: "task-tb-a",
        messages: [{ role: "user", content: "alpha task a" }],
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await request("conversation/add", {
        ...scope,
        task_id: "task-tb-b",
        messages: [{ role: "assistant", content: "beta task b" }],
      })
    ).status,
  ).toBe(200);

  const taskA = await request("conversation/query", {
    ...scope,
    task_id: "task-tb-a",
  });
  expect(taskA.status).toBe(200);
  expect(taskA.data.messages).toHaveLength(1);
  expect(taskA.data.messages[0]).toMatchObject({
    task_id: "task-tb-a",
    content: "alpha task a",
  });

  const all = await request("conversation/query", scope);
  expect(all.status).toBe(200);
  expect(all.data.messages).toHaveLength(2);

  const search = await request("conversation/search", {
    ...scope,
    query: "task",
    task_id: "task-tb-b",
  });
  expect(search.status).toBe(200);
  expect(search.data.messages).toHaveLength(1);
  expect(search.data.messages[0]).toMatchObject({
    task_id: "task-tb-b",
    content: "beta task b",
  });
});

it("filters atomic query and search by task_id", async () => {
  const base = {
    type: "work_fact",
    priority: 50,
    scene_name: "fixture",
    source_message_ids: ["source"],
    metadata: {},
    timestamps: ["2026-12-18T00:00:00Z"],
    createdAt: "2026-12-18T00:00:00Z",
    updatedAt: "2026-12-18T00:00:00Z",
    sessionKey: "session",
    sessionId: "session",
    teamId: scope.team_id,
    userId: scope.user_id,
    agentId: scope.agent_id,
  };
  store.upsertL1(
    { ...base, id: "l1-a", content: "alpha fact", taskId: "task-tb-a" },
    undefined,
  );
  store.upsertL1(
    { ...base, id: "l1-b", content: "beta fact", taskId: "task-tb-b" },
    undefined,
  );

  const taskA = await request("atomic/query", {
    ...scope,
    task_id: "task-tb-a",
  });
  expect(taskA.status).toBe(200);
  expect(taskA.data.items).toHaveLength(1);
  expect(taskA.data.items[0]).toMatchObject({
    task_id: "task-tb-a",
    content: "alpha fact",
  });

  const search = await request("atomic/search", {
    ...scope,
    query: "fact",
    task_id: "task-tb-b",
  });
  expect(search.status).toBe(200);
  expect(search.data.items).toHaveLength(1);
  expect(search.data.items[0]).toMatchObject({ task_id: "task-tb-b" });
});
