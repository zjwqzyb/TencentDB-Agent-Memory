import type http from "node:http";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { handleV2Route, type V2RouterDeps } from "./v2-router.js";
import { VectorStore } from "../core/store/sqlite/memory-store.js";
import type { L0Record } from "../core/store/types.js";

const scope = {
  team_id: "team-a",
  user_id: "user-a",
  agent_id: "agent-a",
  task_id: "task-a",
  session_id: "session-a",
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

function insertL0(
  id: string,
  recordedAt: string,
  timestamp: number | null,
  overrides: Partial<L0Record> = {},
) {
  const record = {
    id,
    sessionKey: scope.session_id,
    sessionId: scope.session_id,
    teamId: scope.team_id,
    userId: scope.user_id,
    agentId: scope.agent_id,
    taskId: scope.task_id,
    role: "user",
    messageText: `message ${id}`,
    recordedAt,
    timestamp,
    ...overrides,
  } as L0Record;
  expect(store.upsertL0(record, undefined)).toBe(true);
  return record;
}

it("filters a complete Beijing day by recorded_at with inclusive boundaries", async () => {
  insertL0("before-day", "2026-12-21T15:59:59.999Z", 0);
  insertL0("day-start", "2026-12-21T16:00:00.000Z", 0);
  insertL0("day-end", "2026-12-22T15:59:59.999Z", 0);
  insertL0("after-day", "2026-12-22T16:00:00.000Z", 0);

  const response = await request("conversation/query", {
    ...scope,
    time_basis: "recorded_at",
    time_start: "2026-12-21T16:00:00.000Z",
    time_end: "2026-12-22T15:59:59.999Z",
    limit: 100,
  });

  expect(response.status).toBe(200);
  expect(response.data.total).toBe(2);
  expect(response.data.messages.map((message: any) => message.id)).toEqual([
    "day-end",
    "day-start",
  ]);
});

it("finds legacy rows with zero, null, or missing event time and preserves event_time", async () => {
  insertL0("legacy-zero", "2026-12-22T08:00:00.000Z", 0);
  insertL0("legacy-null", "2026-12-22T09:00:00.000Z", null);
  insertL0("event-different", "2026-12-22T10:00:00.000Z", Date.parse("2025-01-02T00:00:00Z"));

  const added = await request("conversation/add", {
    ...scope,
    session_id: scope.session_id,
    messages: [
      {
        role: "user",
        content: "message missing event time",
        recorded_at: "2026-12-22T11:00:00Z",
      },
    ],
  });
  expect(added.status).toBe(200);
  const missingEventId = added.data.accepted_ids[0] as string;

  const response = await request("conversation/query", {
    ...scope,
    time_basis: "recorded_at",
    time_start: "2026-12-21T16:00:00.000Z",
    time_end: "2026-12-22T15:59:59.999Z",
    limit: 100,
  });

  expect(response.status).toBe(200);
  expect(response.data.total).toBe(4);
  expect(response.data.messages.map((message: any) => message.id).sort()).toEqual(
    ["event-different", "legacy-null", "legacy-zero", missingEventId].sort(),
  );

  const eventDifferent = response.data.messages.find(
    (message: any) => message.id === "event-different",
  );
  expect(eventDifferent.recorded_at).toBe("2026-12-22T10:00:00.000Z");
  expect(eventDifferent.event_time).toBe("2025-01-02T00:00:00.000Z");
  for (const id of ["legacy-null", "legacy-zero", missingEventId]) {
    const message = response.data.messages.find((item: any) => item.id === id);
    expect(message.event_time).toBeNull();
  }
});

it("pages same-millisecond rows with a recorded_at and id cursor without duplicates", async () => {
  const sameMillisecond = "2026-12-22T12:00:00.000Z";
  for (const id of ["same-001", "same-002", "same-003", "same-004", "same-005"]) {
    insertL0(id, sameMillisecond, 0);
  }

  const window = {
    time_basis: "recorded_at",
    time_start: "2026-12-21T16:00:00.000Z",
    time_end: "2026-12-22T15:59:59.999Z",
    limit: 2,
  };

  let response = await request("conversation/query", { ...scope, ...window });
  expect(response.status).toBe(200);
  expect(response.data.total).toBe(5);

  const seen: string[] = [...response.data.messages.map((message: any) => message.id)];
  while (response.data.messages.length === 2) {
    const last = response.data.messages[1];
    expect(last.recorded_at).toBe(sameMillisecond);
    response = await request("conversation/query", {
      ...scope,
      ...window,
      before_ts: last.recorded_at,
      before_id: last.id,
    });
    expect(response.status).toBe(200);
    expect(response.data.total).toBe(5);
    seen.push(...response.data.messages.map((message: any) => message.id));
  }

  expect(seen).toHaveLength(5);
  expect(new Set(seen).size).toBe(5);
  expect([...new Set(seen)].sort()).toEqual(
    ["same-001", "same-002", "same-003", "same-004", "same-005"].sort(),
  );

  const offsetPage = await request("conversation/query", {
    ...scope,
    ...window,
    offset: 2,
    limit: 3,
  });
  expect(offsetPage.status).toBe(200);
  expect(offsetPage.data.total).toBe(5);
  expect(offsetPage.data.messages.map((message: any) => message.id)).toEqual([
    "same-003",
    "same-002",
    "same-001",
  ]);
});

it("keeps team, user, agent, task, and session scope during recorded_at filtering", async () => {
  const base = insertL0("base", "2026-12-22T12:00:00.000Z", 0);
  const variants = [
    {
      queryField: "team_id",
      queryValue: "team-b",
      recordOverrides: { teamId: "team-b" },
      id: "team-variant",
    },
    {
      queryField: "user_id",
      queryValue: "user-b",
      recordOverrides: { userId: "user-b" },
      id: "user-variant",
    },
    {
      queryField: "agent_id",
      queryValue: "agent-b",
      recordOverrides: { agentId: "agent-b" },
      id: "agent-variant",
    },
    {
      queryField: "task_id",
      queryValue: "task-b",
      recordOverrides: { taskId: "task-b" },
      id: "task-variant",
    },
    {
      queryField: "session_id",
      queryValue: "session-b",
      recordOverrides: { sessionId: "session-b", sessionKey: "session-b" },
      id: "session-variant",
    },
  ] as const;

  for (const variant of variants) {
    insertL0(variant.id, "2026-12-22T12:00:00.000Z", 0, {
      ...variant.recordOverrides,
    });
  }

  const baseResponse = await request("conversation/query", {
    ...scope,
    time_basis: "recorded_at",
    time_start: "2026-12-21T16:00:00.000Z",
    time_end: "2026-12-22T15:59:59.999Z",
    limit: 100,
  });
  expect(baseResponse.status).toBe(200);
  expect(baseResponse.data.messages.map((message: any) => message.id)).toEqual(["base"]);
  expect(base.teamId).toBe(scope.team_id);

  for (const variant of variants) {
    const response = await request("conversation/query", {
      ...scope,
      [variant.queryField]: variant.queryValue,
      time_basis: "recorded_at",
      time_start: "2026-12-21T16:00:00.000Z",
      time_end: "2026-12-22T15:59:59.999Z",
      limit: 100,
    });
    expect(response.status).toBe(200);
    expect(response.data.total).toBe(1);
    expect(response.data.messages.map((message: any) => message.id)).toEqual([variant.id]);
  }
});

it("keeps the legacy event-time default and offset pagination", async () => {
  insertL0("event-a", "2026-12-22T12:00:00.000Z", Date.parse("2026-12-10T01:00:00Z"));
  insertL0("event-b", "2026-12-22T12:00:00.000Z", Date.parse("2026-12-10T02:00:00Z"));
  insertL0("event-c", "2026-12-22T12:00:00.000Z", Date.parse("2026-12-10T03:00:00Z"));
  insertL0("recorded-only", "2026-12-10T02:30:00.000Z", 0);

  const legacyWindow = {
    time_start: "2026-12-10T00:00:00Z",
    time_end: "2026-12-10T23:59:59.999Z",
    limit: 2,
  };
  const firstPage = await request("conversation/query", { ...scope, ...legacyWindow });
  const secondPage = await request("conversation/query", {
    ...scope,
    ...legacyWindow,
    offset: 2,
  });

  expect(firstPage.status).toBe(200);
  expect(secondPage.status).toBe(200);
  expect(firstPage.data.total).toBe(3);
  expect(secondPage.data.total).toBe(3);
  expect(firstPage.data.messages.map((message: any) => message.id)).toEqual([
    "event-c",
    "event-b",
  ]);
  expect(secondPage.data.messages.map((message: any) => message.id)).toEqual(["event-a"]);

  const recordedBasis = await request("conversation/query", {
    ...scope,
    ...legacyWindow,
    time_basis: "recorded_at",
    limit: 100,
  });
  expect(recordedBasis.status).toBe(200);
  expect(recordedBasis.data.messages.map((message: any) => message.id)).toEqual([
    "recorded-only",
  ]);
});
