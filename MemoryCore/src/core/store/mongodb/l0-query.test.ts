import { describe, expect, it, vi } from "vitest";
import { MongoMemoryStore } from "./memory-store.js";

type Query = Record<string, unknown>;
type Doc = Record<string, unknown> & { _id: string };

function matches(doc: Doc, query: Query): boolean {
  if (query.$and !== undefined) {
    return (query.$and as Query[]).every((part) => matches(doc, part));
  }
  if (query.$or !== undefined) {
    return (query.$or as Query[]).some((part) => matches(doc, part));
  }
  for (const [key, expected] of Object.entries(query)) {
    if (key.startsWith("$")) continue;
    const actual = doc[key];
    if (typeof expected === "object" && expected !== null && "$lt" in expected) {
      if (!(actual < (expected as { $lt: unknown }).$lt)) return false;
    } else if (actual !== expected) {
      return false;
    }
  }
  return true;
}

describe("Mongo L0 recorded_at pagination", () => {
  it("keeps scope and session filters independent from the cursor condition", async () => {
    const docs: Doc[] = [
      {
        _id: "a",
        session_key: "session-a",
        session_id: "session-a",
        team_id: "team-a",
        user_id: "user-a",
        agent_id: "agent-a",
        task_id: "task-a",
        role: "user",
        message_text: "same scope session a",
        tokens: "",
        recorded_at: "2026-12-22T00:00:00.200Z",
        recorded_at_ms: 200,
        timestamp: 0,
      },
      {
        _id: "b",
        session_key: "session-b",
        session_id: "session-b",
        team_id: "team-a",
        user_id: "user-a",
        agent_id: "agent-a",
        task_id: "task-a",
        role: "assistant",
        message_text: "same scope session b",
        tokens: "",
        recorded_at: "2026-12-22T00:00:00.200Z",
        recorded_at_ms: 200,
        timestamp: 0,
      },
      {
        _id: "c",
        session_key: "session-c",
        session_id: "session-c",
        team_id: "team-a",
        user_id: "user-a",
        agent_id: "agent-a",
        task_id: "task-a",
        role: "assistant",
        message_text: "same scope cursor boundary",
        tokens: "",
        recorded_at: "2026-12-22T00:00:00.200Z",
        recorded_at_ms: 200,
        timestamp: 0,
      },
    ];
    const findQueries: Query[] = [];
    const collection = {
      countDocuments: vi.fn(async (query: Query) => docs.filter((doc) => matches(doc, query)).length),
      find: vi.fn((query: Query) => {
        findQueries.push(query);
        return {
          sort: vi.fn(() => ({
            skip: vi.fn(() => ({
              limit: vi.fn(() => ({
                toArray: async () => docs.filter((doc) => matches(doc, query)),
              })),
            })),
          })),
        };
      }),
    };
    const store = Object.assign(Object.create(MongoMemoryStore.prototype), {
      db: { collection: () => collection },
    }) as MongoMemoryStore;

    const result = await store.queryL0Paginated({
      teamId: "team-a",
      userId: "user-a",
      agentId: "agent-a",
      taskId: "task-a",
      sessionId: "session-a",
      timeBasis: "recorded_at",
      limit: 20,
      offset: 0,
      beforeRecordedAtMs: 200,
      beforeRecordId: "c",
    });

    expect(result.total).toBe(1);
    expect(result.rows.map((row) => row.record_id)).toEqual(["a"]);
    expect(findQueries).toHaveLength(1);
    expect(findQueries[0]?.$and).toHaveLength(2);
    const scopeQuery = (findQueries[0]?.$and as Query[])[0]!;
    expect(scopeQuery).toMatchObject({
      session_id: "session-a",
      team_id: "team-a",
      user_id: "user-a",
      agent_id: "agent-a",
      task_id: "task-a",
    });
    expect(Object.hasOwn(scopeQuery, "$or")).toBe(false);
    expect((findQueries[0]?.$and as Query[])[1]?.$or).toEqual([
      { recorded_at_ms: { $lt: 200 } },
      { recorded_at_ms: 200, _id: { $lt: "c" } },
    ]);
  });
});
