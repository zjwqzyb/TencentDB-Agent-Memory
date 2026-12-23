import { Hono } from "hono";
import { beforeEach, expect, it, vi } from "vitest";
import { registerChatMemoryRoutes } from "../src/panel/http/routes/chat-memory.js";
import type { PanelDeps } from "../src/panel/panel-deps.js";

const blockId = "chat_memory-team-a-agt-a";
const headers = {
  "Content-Type": "application/json",
  "X-Tdai-Service-Id": "instance-a",
  "X-Tdai-User-Key": "key-a",
};
const eventTime = "2026-12-01T00:00:00.000Z";
const recordedAt = "2026-12-22T08:00:00.000Z";
const l0Message = {
  id: "m1",
  role: "user",
  content: "recorded after the event",
  task_id: "task-a",
  session_id: "s1",
  timestamp: eventTime,
  recorded_at: recordedAt,
  event_time: eventTime,
};

let kernelCalls: Array<{ path: string; body: Record<string, unknown> }> = [];
let invoke: ReturnType<typeof vi.fn>;
let postEnvelope: ReturnType<typeof vi.fn>;
let currentPanel: { app: Hono };

beforeEach(() => {
  kernelCalls = [];
  invoke = vi.fn(async (action: string, body: Record<string, unknown>) => {
    if (action === "auth/verify") {
      return {
        code: 0,
        message: "ok",
        data: { valid: true, user: { user_id: "usr-a" } },
      };
    }
    if (action === "asset/get") {
      return {
        code: 0,
        message: "ok",
        data: {
          asset_id: blockId,
          team_id: "team-a",
          owner_user_id: "usr-a",
          asset_type: "chat_memory",
          visibility: "private",
          status: "active",
        },
      };
    }
    if (action === "issue/get") {
      return {
        code: 0,
        message: "ok",
        data: { task_id: body.task_id, team_id: "team-a" },
      };
    }
    if (action === "task-agent/list") {
      return {
        code: 0,
        message: "ok",
        data: { items: [{ agent_id: "agt-a" }], total: 1 },
      };
    }
    return { code: 0, message: "ok", data: {} };
  });

  postEnvelope = vi.fn(
    async (path: string, body: Record<string, unknown>) => {
      kernelCalls.push({ path, body });
      return {
        code: 0,
        message: "ok",
        request_id: "req-test",
        data: { messages: [l0Message], total: 1 },
      };
    },
  );

  const deps = {
    instanceRegistry: { resolve: (id: string) => ({ instance_id: id }) },
    metaKernel: { invoke },
    kernelHttp: { postEnvelope },
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  } as unknown as PanelDeps;
  const app = new Hono();
  registerChatMemoryRoutes(app, deps);
  currentPanel = { app };
});

async function request(
  app: Hono,
  body: Record<string, unknown>,
) {
  return app.request("/chat-memory/layer", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

function lastKernelCall() {
  return kernelCalls[kernelCalls.length - 1];
}

it("uses recorded_at basis, preserves scope and forwards a normalized composite cursor", async () => {
  const { app } = currentPanel;
  const response = await request(app, {
    block_id: blockId,
    layer: "L0",
    limit: 10,
    offset: 20,
    task_id: "task-a",
    time_start: "2026-12-22T00:00:00+08:00",
    time_end: "2026-12-22T10:00:00+08:00",
    before_ts: "2026-12-22T20:00:00+08:00",
    before_id: "m-previous",
  });

  expect(response.status).toBe(200);
  expect(kernelCalls).toHaveLength(1);
  expect(lastKernelCall()?.path).toBe("/v3/conversation/query");
  expect(lastKernelCall()?.body).toMatchObject({
    team_id: "team-a",
    agent_id: "agt-a",
    user_id: "usr-a",
    task_id: "task-a",
    time_basis: "recorded_at",
    time_start: "2026-12-21T16:00:00.000Z",
    time_end: "2026-12-22T02:00:00.000Z",
    before_ts: "2026-12-22T12:00:00.000Z",
    before_id: "m-previous",
    limit: 10,
    offset: 0,
  });
  expect(lastKernelCall()?.body).not.toHaveProperty("session_id");

  const data = (await response.json()).data;
  expect(data.items[0]).toMatchObject({
    id: "m1",
    body: "recorded after the event",
    created_at: recordedAt,
  });
});

it("keeps the legacy exclusive cursor and the tighter user time_end", async () => {
  const { app } = currentPanel;
  await request(app, {
    block_id: blockId,
    layer: "L0",
    offset: 20,
    before_ts: "2026-12-22T12:00:00.000Z",
    time_end: "2026-12-23T00:00:00.000Z",
  });
  expect(lastKernelCall()?.body).toMatchObject({
    time_basis: "recorded_at",
    time_end: "2026-12-22T11:59:59.999Z",
    offset: 0,
  });
  expect(lastKernelCall()?.body).not.toHaveProperty("before_ts");
  expect(lastKernelCall()?.body).not.toHaveProperty("before_id");

  await request(app, {
    block_id: blockId,
    layer: "L0",
    before_ts: "2026-12-22T12:00:00.000Z",
    time_end: "2026-12-22T10:00:00.000Z",
  });
  expect(lastKernelCall()?.body).toMatchObject({
    time_end: "2026-12-22T10:00:00.000Z",
    offset: 0,
  });
});

it("keeps pure offset requests unchanged", async () => {
  const { app } = currentPanel;
  await request(app, {
    block_id: blockId,
    layer: "L0",
    limit: 7,
    offset: 20,
    time_start: "2026-12-22T00:00:00Z",
    time_end: "2026-12-23T00:00:00Z",
  });

  expect(lastKernelCall()?.body).toMatchObject({
    time_basis: "recorded_at",
    time_start: "2026-12-22T00:00:00.000Z",
    time_end: "2026-12-23T00:00:00.000Z",
    limit: 7,
    offset: 20,
  });
  expect(lastKernelCall()?.body).not.toHaveProperty("before_ts");
  expect(lastKernelCall()?.body).not.toHaveProperty("before_id");
});

it("allows an empty tail page for a composite cursor while total remains the original window", async () => {
  const { app } = currentPanel;
  postEnvelope.mockResolvedValueOnce({
    code: 0,
    message: "ok",
    request_id: "req-tail",
    data: { messages: [], total: 2 },
  });

  const response = await request(app, {
    block_id: blockId,
    layer: "L0",
    offset: 0,
    time_start: "2026-12-22T00:00:00Z",
    time_end: "2026-12-23T00:00:00Z",
    before_ts: "2026-12-22T08:00:00.000Z",
    before_id: "m1",
  });

  expect(response.status).toBe(200);
  const data = (await response.json()).data;
  expect(data).toMatchObject({ items: [], total: 2 });
  const call = postEnvelope.mock.calls[postEnvelope.mock.calls.length - 1];
  expect(call?.[1]).toMatchObject({
    time_end: "2026-12-23T00:00:00.000Z",
    before_ts: "2026-12-22T08:00:00.000Z",
    before_id: "m1",
    offset: 0,
  });
});

it("keeps RANGE_TOO_LARGE detection for non-cursor requests", async () => {
  const { app } = currentPanel;
  postEnvelope.mockResolvedValueOnce({
    code: 0,
    message: "ok",
    request_id: "req-empty",
    data: { messages: [], total: 2 },
  });

  const response = await request(app, {
    block_id: blockId,
    layer: "L0",
    offset: 0,
  });

  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({
    code: 400,
    message: "RANGE_TOO_LARGE",
    data: null,
  });
});

it("passes an explicit Core RANGE_TOO_LARGE envelope through unchanged", async () => {
  const { app } = currentPanel;
  postEnvelope.mockResolvedValueOnce({
    code: 400,
    message: "RANGE_TOO_LARGE",
    request_id: "req-core-range",
    data: { total: 2 },
  });

  const response = await request(app, {
    block_id: blockId,
    layer: "L0",
    offset: 0,
    time_start: "2026-12-22T00:00:00Z",
    time_end: "2026-12-23T00:00:00Z",
  });

  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({
    code: 400,
    message: "RANGE_TOO_LARGE",
    request_id: "req-core-range",
    data: { total: 2 },
  });
});
