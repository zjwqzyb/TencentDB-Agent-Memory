import { Hono } from "hono";
import { beforeEach, expect, it, vi } from "vitest";
import { registerChatMemoryRoutes } from "../src/panel/http/routes/chat-memory.js";
import {
  PanelTeambitionError,
  type TeambitionTaskSourceSnapshot,
} from "../src/panel/teambition/contracts.js";
import type { PanelDeps } from "../src/panel/panel-deps.js";

const teamId = "team-a";
const agentId = "agt-a";
const blockId = `chat_memory-${teamId}-${agentId}`;
const tbTaskId = `task-tb-${"a".repeat(32)}`;
const headers = {
  "Content-Type": "application/json",
  "X-Tdai-Service-Id": "instance-a",
  "X-Tdai-User-Key": "key-a",
};

const l0Rows = [
  {
    id: "m1",
    role: "user",
    content: "task one alpha",
    task_id: "task-local-1",
    session_id: "s1",
    timestamp: "2026-12-18T00:00:00.000Z",
  },
  {
    id: "m2",
    role: "assistant",
    content: "task two beta",
    task_id: "task-local-2",
    session_id: "s2",
    timestamp: "2026-12-18T00:01:00.000Z",
  },
];
const l1Rows = [
  {
    id: "a1",
    record_id: "a1",
    type: "work_fact",
    content: "fact one alpha",
    task_id: "task-local-1",
    created_at: "2026-12-18T00:00:00.000Z",
  },
  {
    id: "a2",
    record_id: "a2",
    type: "work_fact",
    content: "fact two beta",
    task_id: "task-local-2",
    created_at: "2026-12-18T00:01:00.000Z",
  },
];

let kernelCalls: Array<{ path: string; body: Record<string, unknown> }> = [];
let taskTeams: Record<string, string> = {};
let taskAgents: Record<string, string[]> = {};
let tbLinks: Set<string> = new Set();
let tbTraceEnabled = false;
let agentOwners: Record<string, string> = {};
let users: Record<string, string> = {};
let teambitionStatus: Record<string, unknown> = {
  configured: false,
  connected: false,
};
let teambitionTaskSource: TeambitionTaskSourceSnapshot = {
  taskSource: "native",
  projectId: null,
  allowedProjectIds: [],
};
let teambitionProjectId = "tb-project";

function buildMemorySessionBindings() {
  const records = new Map<string, Record<string, unknown>>();
  const key = (input: Record<string, unknown>) =>
    JSON.stringify([
      input.instance_id ?? input.instanceId,
      input.team_id ?? input.teamId,
      input.user_id ?? input.userId,
      input.agent_id ?? input.agentId,
      input.session_id ?? input.sessionId,
    ]);
  return {
    get: (input: Record<string, unknown>) =>
      records.get(key(input)) ? { ...records.get(key(input))! } : null,
    save: async (input: Record<string, unknown>) => {
      const record = { ...input, version: 1 };
      records.set(key(input), record);
      return record;
    },
  };
}

beforeEach(() => {
  kernelCalls = [];
  taskTeams = { "task-local-1": teamId, "task-local-2": teamId, "task-other-team": "team-b" };
  taskAgents = { "task-local-1": [agentId], "task-local-2": ["agt-b"] };
  tbLinks = new Set([`${tbTaskId}|${agentId}`]);
  tbTraceEnabled = false;
  teambitionStatus = { configured: false, connected: false };
  teambitionTaskSource = {
    taskSource: "native",
    projectId: null,
    allowedProjectIds: [],
  };
  teambitionProjectId = "tb-project";
  agentOwners = { "agt-a": "usr-a", "agt-b": "usr-b" };
  users = { "key-a": "usr-a", "key-b": "usr-b" };
});

function buildPanel() {
  const invoke = vi.fn(async (action: string, body: Record<string, unknown>) => {
    if (action === "auth/verify") {
      const userId = users[String(body.user_key)];
      return userId
        ? { code: 0, message: "ok", data: { valid: true, user: { user_id: userId } } }
        : { code: 401, message: "invalid user key", data: null };
    }
    if (action === "agent/get") {
      const owner = agentOwners[String(body.agent_id)];
      return owner
        ? {
            code: 0,
            message: "ok",
            data: {
              agent_id: body.agent_id,
              team_id: teamId,
              owner_user_id: owner,
              status: "active",
            },
          }
        : { code: 404, message: "agent not found", data: null };
    }
    if (action === "issue/get") {
      const taskTeam = taskTeams[String(body.task_id)];
      return taskTeam
        ? {
            code: 0,
            message: "ok",
            data: { task_id: body.task_id, team_id: taskTeam },
          }
        : { code: 404, message: "task not found", data: null };
    }
    if (action === "task-agent/list") {
      const agents = taskAgents[String(body.task_id)] ?? [];
      return {
        code: 0,
        message: "ok",
        data: { items: agents.map((id) => ({ agent_id: id })), total: agents.length },
      };
    }
    if (action === "asset/get") {
      return {
        code: 0,
        message: "ok",
        data: {
          asset_id: blockId,
          team_id: teamId,
          owner_user_id: "usr-a",
          visibility: "private",
          asset_type: "chat_memory",
        },
      };
    }
    if (action === "team-member/get") {
      return { code: 0, message: "ok", data: { status: "active" } };
    }
    throw new Error("unexpected meta action: " + action);
  });

  const postEnvelope = vi.fn(
    async (path: string, body: Record<string, unknown>) => {
      kernelCalls.push({ path, body });
      const envelope = (data: unknown) => ({
        code: 0,
        message: "ok",
        request_id: "req-test",
        data,
      });
      if (path === "/v3/conversation/add") {
        const messages = Array.isArray(body.messages) ? body.messages : [];
        return envelope({
          accepted_ids: messages.map((_, index) => `accepted-${index}`),
        });
      }
      if (path === "/v3/conversation/query") {
        const rows = l0Rows.filter(
          (row) => !body.task_id || row.task_id === body.task_id,
        );
        return envelope({ messages: rows, total: rows.length });
      }
      if (path === "/v3/conversation/search") {
        const rows = l0Rows.filter(
          (row) =>
            (!body.task_id || row.task_id === body.task_id) &&
            row.content.includes(String(body.query)),
        );
        return envelope({ messages: rows.map((row) => ({ ...row, score: 1 })) });
      }
      if (path === "/v3/atomic/query") {
        const rows = l1Rows.filter(
          (row) => !body.task_id || row.task_id === body.task_id,
        );
        return envelope({ items: rows, total: rows.length });
      }
      if (path === "/v3/atomic/search") {
        const rows = l1Rows.filter(
          (row) =>
            (!body.task_id || row.task_id === body.task_id) &&
            row.content.includes(String(body.query)),
        );
        return envelope({ items: rows.map((row) => ({ ...row, score: 1 })) });
      }
      if (path === "/v3/scenario/ls") {
        return envelope({ entries: [], total: 0 });
      }
      throw new Error("unexpected kernel path: " + path);
    },
  );

  const trace = vi.fn(
    async (
      caller: { instanceId: string; userKey: string; teamId: string },
      input: { agentId: string; taskId: string },
    ) => {
      if (!tbLinks.has(`${input.taskId}|${input.agentId}`)) {
        throw new PanelTeambitionError("TB_AGENT_NOT_BOUND", 403);
      }
      return {
        task_id: input.taskId,
        team_id: caller.teamId,
        external: { project_id: teambitionProjectId },
        trace_source: "local",
        teambition_enabled: tbTraceEnabled,
      };
    },
  );

  const status = vi.fn(async () => ({ ...teambitionStatus }));
  const currentTaskSource = vi.fn(async () => ({ ...teambitionTaskSource }));
  const memorySessionBindings = buildMemorySessionBindings();

  const deps = {
    instanceRegistry: { resolve: (id: string) => ({ instance_id: id }) },
    metaKernel: { invoke },
    kernelHttp: { postEnvelope },
    userIdResolver: { warm: vi.fn() },
    teambition: { collaboration: { trace }, status, currentTaskSource },
    memorySessionBindings,
    config: { auth: { sessionSecure: true } },
  } as unknown as PanelDeps;
  const app = new Hono();
  registerChatMemoryRoutes(app, deps);
  return { app, invoke, postEnvelope, trace, status, currentTaskSource, memorySessionBindings };
}

function post(
  app: Hono,
  path: string,
  body: Record<string, unknown>,
  userKey = "key-a",
) {
  return app.request(path, {
    method: "POST",
    headers: { ...headers, "X-Tdai-User-Key": userKey },
    body: JSON.stringify(body),
  });
}

it("imports L0 with task_id after checking the local task link", async () => {
  const { app } = buildPanel();
  const response = await post(app, "/chat-memory/import", {
    team_id: teamId,
    agent_id: agentId,
    task_id: "task-local-1",
    session_id: "s1",
    messages: [{ role: "user", content: "hello" }],
  });
  expect(response.status).toBe(200);
  const call = kernelCalls.find((item) => item.path === "/v3/conversation/add");
  expect(call?.body).toMatchObject({
    team_id: teamId,
    agent_id: agentId,
    task_id: "task-local-1",
    session_id: "s1",
  });
});

it("rejects a task from another team before writing memory", async () => {
  const { app } = buildPanel();
  const response = await post(app, "/chat-memory/import", {
    team_id: teamId,
    agent_id: agentId,
    task_id: "task-other-team",
    session_id: "s1",
    messages: [{ role: "user", content: "hello" }],
  });
  expect(response.status).toBe(404);
  expect(kernelCalls).toHaveLength(0);
});

it("rejects a local task that is not linked to the Agent", async () => {
  const { app } = buildPanel();
  const response = await post(app, "/chat-memory/import", {
    team_id: teamId,
    agent_id: agentId,
    task_id: "task-local-2",
    session_id: "s1",
    messages: [{ role: "user", content: "hello" }],
  });
  expect(response.status).toBe(403);
  expect(kernelCalls).toHaveLength(0);
});

it("rejects importing into another user's Agent", async () => {
  const { app } = buildPanel();
  const response = await post(app, "/chat-memory/import", {
    team_id: teamId,
    agent_id: agentId,
    task_id: "task-local-1",
    session_id: "s1",
    messages: [{ role: "user", content: "hello" }],
  }, "key-b");
  expect(response.status).toBe(403);
  expect(kernelCalls).toHaveLength(0);
});

it("authorizes a Teambition task through the local binding trace", async () => {
  const { app, trace, status, currentTaskSource } = buildPanel();
  tbTraceEnabled = false;
  teambitionTaskSource = {
    taskSource: "teambition",
    projectId: teambitionProjectId,
    allowedProjectIds: [teambitionProjectId],
    associationGeneration: 1,
    configurationRevision: 1,
  };
  const bound = await post(app, "/chat-memory/session/bind", {
    team_id: teamId,
    agent_id: agentId,
    task_id: tbTaskId,
    session_id: "binding-s1",
  });
  expect(bound.status).toBe(200);
  expect(await bound.json()).toMatchObject({
    data: { bound: true, task_source: "teambition", project_id: teambitionProjectId },
  });
  const response = await post(app, "/chat-memory/import", {
    team_id: teamId,
    agent_id: agentId,
    task_id: tbTaskId,
    association_generation: 999,
    binding_session_id: "binding-s1",
    session_id: "s1",
    messages: [{ role: "user", content: "hello" }],
  });
  expect(response.status).toBe(200);
  expect(trace).toHaveBeenCalledWith(
    { instanceId: "instance-a", userKey: "key-a", teamId },
    { agentId, taskId: tbTaskId },
  );
  expect(status).not.toHaveBeenCalled();
  expect(currentTaskSource).toHaveBeenCalledWith({
    instanceId: "instance-a",
    userKey: "key-a",
    teamId,
  });
  expect(
    kernelCalls.find((item) => item.path === "/v3/conversation/add")?.body,
  ).toMatchObject({ task_id: tbTaskId });
});

it("allows a deployment-configured team when no default project is exposed", async () => {
  const { app } = buildPanel();
  teambitionTaskSource = {
    taskSource: "teambition",
    projectId: null,
    allowedProjectIds: [teambitionProjectId],
  };
  const bound = await post(app, "/chat-memory/session/bind", {
    team_id: teamId,
    agent_id: agentId,
    task_id: tbTaskId,
    session_id: "binding-s1",
  });
  expect(bound.status).toBe(200);
  expect(await bound.json()).toMatchObject({
    data: { bound: true, task_source: "teambition", project_id: teambitionProjectId },
  });

  const response = await post(app, "/chat-memory/import", {
    team_id: teamId,
    agent_id: agentId,
    task_id: tbTaskId,
    session_id: "s1",
    messages: [{ role: "user", content: "hello" }],
  });
  expect(response.status).toBe(200);
  expect(
    kernelCalls.find((item) => item.path === "/v3/conversation/add")?.body,
  ).toMatchObject({ task_id: tbTaskId });
});

it("allows a selected allowed project and rejects it after removal", async () => {
  const { app } = buildPanel();
  teambitionProjectId = "tb-project-b";
  teambitionTaskSource = {
    taskSource: "teambition",
    projectId: "tb-project-a",
    allowedProjectIds: ["tb-project-a", "tb-project-b"],
    associationGeneration: 1,
    configurationRevision: 1,
  };
  const bound = await post(app, "/chat-memory/session/bind", {
    team_id: teamId,
    agent_id: agentId,
    task_id: tbTaskId,
    session_id: "binding-s1",
  });
  expect(bound.status).toBe(200);
  expect(await bound.json()).toMatchObject({
    data: { project_id: "tb-project-b" },
  });

  const response = await post(app, "/chat-memory/import", {
    team_id: teamId,
    agent_id: agentId,
    task_id: tbTaskId,
    binding_session_id: "binding-s1",
    session_id: "s1",
    messages: [{ role: "user", content: "hello" }],
  });
  expect(response.status).toBe(200);

  teambitionTaskSource = {
    ...teambitionTaskSource,
    allowedProjectIds: ["tb-project-a"],
  };
  const drifted = await post(app, "/chat-memory/import", {
    team_id: teamId,
    agent_id: agentId,
    task_id: tbTaskId,
    binding_session_id: "binding-s1",
    session_id: "s2",
    messages: [{ role: "user", content: "hello again" }],
  });
  expect(drifted.status).toBe(403);
  expect((await drifted.json()).message).toBe("TB_CROSS_PROJECT");
  expect(
    kernelCalls.filter((item) => item.path === "/v3/conversation/add"),
  ).toHaveLength(1);
});

it("keeps legacy Teambition imports working when no generation is exposed", async () => {
  const { app } = buildPanel();
  teambitionTaskSource = {
    taskSource: "teambition",
    projectId: teambitionProjectId,
    allowedProjectIds: [teambitionProjectId],
  };
  const response = await post(app, "/chat-memory/import", {
    team_id: teamId,
    agent_id: agentId,
    task_id: tbTaskId,
    session_id: "s1",
    messages: [{ role: "user", content: "hello" }],
  });
  expect(response.status).toBe(200);
  expect(
    kernelCalls.find((item) => item.path === "/v3/conversation/add")?.body,
  ).toMatchObject({ task_id: tbTaskId });
});

it("rejects an old client without a server binding when a generation is exposed", async () => {
  const { app } = buildPanel();
  teambitionTaskSource = {
    taskSource: "teambition",
    projectId: teambitionProjectId,
    allowedProjectIds: [teambitionProjectId],
    associationGeneration: 1,
    configurationRevision: 1,
  };
  const response = await post(app, "/chat-memory/import", {
    team_id: teamId,
    agent_id: agentId,
    task_id: tbTaskId,
    association_generation: 1,
    session_id: "s1",
    messages: [{ role: "user", content: "hello" }],
  });
  expect(response.status).toBe(409);
  expect((await response.json()).message).toBe("TB_ASSOCIATION_GENERATION_CHANGED");
  expect(kernelCalls).toHaveLength(0);
});

it("rejects an old Teambition generation before writing memory", async () => {
  const { app } = buildPanel();
  teambitionTaskSource = {
    taskSource: "teambition",
    projectId: teambitionProjectId,
    allowedProjectIds: [teambitionProjectId],
    associationGeneration: 1,
    configurationRevision: 1,
  };
  const bound = await post(app, "/chat-memory/session/bind", {
    team_id: teamId,
    agent_id: agentId,
    task_id: tbTaskId,
    session_id: "binding-s1",
  });
  expect(bound.status).toBe(200);
  teambitionTaskSource = {
    taskSource: "teambition",
    projectId: teambitionProjectId,
    allowedProjectIds: [teambitionProjectId],
    associationGeneration: 3,
    configurationRevision: 3,
  };
  const response = await post(app, "/chat-memory/import", {
    team_id: teamId,
    agent_id: agentId,
    task_id: tbTaskId,
    association_generation: 3,
    binding_session_id: "binding-s1",
    session_id: "s1",
    messages: [{ role: "user", content: "hello" }],
  });
  expect(response.status).toBe(409);
  expect((await response.json()).message).toBe("TB_ASSOCIATION_GENERATION_CHANGED");
  expect(kernelCalls).toHaveLength(0);
});

it("rejects a local task after the team switches to Teambition", async () => {
  const { app } = buildPanel();
  teambitionTaskSource = {
    taskSource: "native",
    projectId: null,
    allowedProjectIds: [],
    associationGeneration: 1,
    configurationRevision: 1,
  };
  const bound = await post(app, "/chat-memory/session/bind", {
    team_id: teamId,
    agent_id: agentId,
    task_id: "task-local-1",
    session_id: "binding-s1",
  });
  expect(bound.status).toBe(200);
  teambitionTaskSource = {
    taskSource: "teambition",
    projectId: teambitionProjectId,
    allowedProjectIds: [teambitionProjectId],
    associationGeneration: 1,
    configurationRevision: 1,
  };
  const response = await post(app, "/chat-memory/import", {
    team_id: teamId,
    agent_id: agentId,
    task_id: "task-local-1",
    association_generation: 1,
    binding_session_id: "binding-s1",
    session_id: "s1",
    messages: [{ role: "user", content: "hello" }],
  });
  expect(response.status).toBe(409);
  expect((await response.json()).message).toBe("TB_TASK_SOURCE_CHANGED");
  expect(kernelCalls).toHaveLength(0);
});

it("rejects an old native binding after disconnect exposes a generation", async () => {
  const { app } = buildPanel();
  teambitionTaskSource = {
    taskSource: "native",
    projectId: null,
    allowedProjectIds: [],
    associationGeneration: 1,
    configurationRevision: 1,
  };
  const bound = await post(app, "/chat-memory/session/bind", {
    team_id: teamId,
    agent_id: agentId,
    task_id: "task-local-1",
    session_id: "binding-s1",
  });
  expect(bound.status).toBe(200);
  teambitionTaskSource = {
    taskSource: "native",
    projectId: null,
    allowedProjectIds: [],
    associationGeneration: 4,
    configurationRevision: 4,
  };
  const response = await post(app, "/chat-memory/import", {
    team_id: teamId,
    agent_id: agentId,
    task_id: "task-local-1",
    association_generation: 4,
    binding_session_id: "binding-s1",
    session_id: "s1",
    messages: [{ role: "user", content: "hello" }],
  });
  expect(response.status).toBe(409);
  expect((await response.json()).message).toBe("TB_ASSOCIATION_GENERATION_CHANGED");
  expect(kernelCalls).toHaveLength(0);
});

it("rejects a Teambition task from another project", async () => {
  const { app } = buildPanel();
  teambitionTaskSource = {
    taskSource: "teambition",
    projectId: "tb-project-b",
    allowedProjectIds: ["tb-project-b"],
    associationGeneration: 1,
    configurationRevision: 1,
  };
  const response = await post(app, "/chat-memory/import", {
    team_id: teamId,
    agent_id: agentId,
    task_id: tbTaskId,
    association_generation: 1,
    session_id: "s1",
    messages: [{ role: "user", content: "hello" }],
  });
  expect(response.status).toBe(403);
  expect((await response.json()).message).toBe("TB_CROSS_PROJECT");
  expect(kernelCalls).toHaveLength(0);
});

it("rejects a Teambition task not linked to the caller's Agent", async () => {
  const { app } = buildPanel();
  teambitionTaskSource = {
    taskSource: "teambition",
    projectId: teambitionProjectId,
    allowedProjectIds: [teambitionProjectId],
  };
  tbLinks = new Set();
  const response = await post(app, "/chat-memory/import", {
    team_id: teamId,
    agent_id: agentId,
    task_id: tbTaskId,
    session_id: "s1",
    messages: [{ role: "user", content: "hello" }],
  });
  expect(response.status).toBe(403);
  expect(kernelCalls).toHaveLength(0);
});

it("rejects a malformed task_id", async () => {
  const { app } = buildPanel();
  const response = await post(app, "/chat-memory/import", {
    team_id: teamId,
    agent_id: agentId,
    task_id: "bad task",
    session_id: "s1",
    messages: [{ role: "user", content: "hello" }],
  });
  expect(response.status).toBe(400);
  expect(kernelCalls).toHaveLength(0);
});

it("scopes L0 and L1 layer reads by task_id and returns it for traceability", async () => {
  const { app } = buildPanel();
  const l0 = await post(app, "/chat-memory/layer", {
    block_id: blockId,
    layer: "L0",
    task_id: "task-local-1",
  });
  expect(l0.status).toBe(200);
  expect(
    kernelCalls.find((item) => item.path === "/v3/conversation/query")?.body,
  ).toMatchObject({ task_id: "task-local-1" });
  const l0Data = (await l0.json()).data;
  expect(l0Data.items).toHaveLength(1);
  expect(l0Data.items[0]).toMatchObject({
    task_id: "task-local-1",
    body: "task one alpha",
  });

  const l1 = await post(app, "/chat-memory/layer", {
    block_id: blockId,
    layer: "L1",
    task_id: "task-local-1",
  });
  expect(l1.status).toBe(200);
  expect(
    kernelCalls.find((item) => item.path === "/v3/atomic/query")?.body,
  ).toMatchObject({ task_id: "task-local-1" });
  const l1Data = (await l1.json()).data;
  expect(l1Data.items[0]).toMatchObject({
    task_id: "task-local-1",
    body: "fact one alpha",
  });
});

it("keeps L2 reads agent-scoped while still authorizing the task_id", async () => {
  const { app } = buildPanel();
  const response = await post(app, "/chat-memory/layer", {
    block_id: blockId,
    layer: "L2",
    task_id: "task-local-1",
  });
  expect(response.status).toBe(200);
  expect(
    kernelCalls.find((item) => item.path === "/v3/scenario/ls")?.body,
  ).not.toHaveProperty("task_id");
});

it("scopes L0 and L1 search by task_id and returns task_id on each hit", async () => {
  const { app } = buildPanel();
  const l0 = await post(app, "/chat-memory/search", {
    block_id: blockId,
    layer: "L0",
    query: "alpha",
    task_id: "task-local-1",
  });
  expect(l0.status).toBe(200);
  expect(
    kernelCalls.find((item) => item.path === "/v3/conversation/search")?.body,
  ).toMatchObject({ task_id: "task-local-1" });
  expect((await l0.json()).data.items[0]).toMatchObject({
    task_id: "task-local-1",
    body: "task one alpha",
  });

  const l1 = await post(app, "/chat-memory/search", {
    block_id: blockId,
    layer: "L1",
    query: "alpha",
    task_id: "task-local-1",
  });
  expect(l1.status).toBe(200);
  expect(
    kernelCalls.find((item) => item.path === "/v3/atomic/search")?.body,
  ).toMatchObject({ task_id: "task-local-1" });
  expect((await l1.json()).data.items[0]).toMatchObject({
    task_id: "task-local-1",
    body: "fact one alpha",
  });
});

it("rejects a layer/search task that is not linked to the block Agent", async () => {
  const { app } = buildPanel();
  const response = await post(app, "/chat-memory/search", {
    block_id: blockId,
    layer: "L0",
    query: "alpha",
    task_id: "task-local-2",
  });
  expect(response.status).toBe(403);
  expect(kernelCalls).toHaveLength(0);
});

it("keeps the standalone path unchanged when no task_id is supplied", async () => {
  const { app } = buildPanel();
  const imported = await post(app, "/chat-memory/import", {
    team_id: teamId,
    agent_id: agentId,
    session_id: "s1",
    messages: [{ role: "user", content: "hello" }],
  });
  expect(imported.status).toBe(200);
  expect(
    kernelCalls.find((item) => item.path === "/v3/conversation/add")?.body,
  ).not.toHaveProperty("task_id");

  const searched = await post(app, "/chat-memory/search", {
    block_id: blockId,
    layer: "L0",
    query: "task",
  });
  expect(searched.status).toBe(200);
  expect(
    kernelCalls.find((item) => item.path === "/v3/conversation/search")?.body,
  ).not.toHaveProperty("task_id");
  expect((await searched.json()).data.items).toHaveLength(2);
});
