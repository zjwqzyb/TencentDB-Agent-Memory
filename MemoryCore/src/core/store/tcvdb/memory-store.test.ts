import { describe, expect, it, vi } from "vitest";
import { TcvdbMemoryStore } from "./memory-store.js";
import { L0QueryRangeTooLargeError, type L0PaginatedFilter } from "../types.js";

type FixtureDoc = {
  id: string;
  recorded_at_ms: number;
};

function doc(id: string, recordedAtMs: number): FixtureDoc {
  return { id, recorded_at_ms: recordedAtMs };
}

function docsForFilter(docs: FixtureDoc[], filter?: string): FixtureDoc[] {
  let result = docs;
  const equality = filter?.match(/recorded_at_ms = (\d+)/);
  if (equality) {
    const ms = Number(equality[1]);
    result = result.filter((item) => item.recorded_at_ms === ms);
  }
  const older = filter?.match(/recorded_at_ms < (\d+)/);
  if (older) {
    const ms = Number(older[1]);
    result = result.filter((item) => item.recorded_at_ms < ms);
  }
  return result;
}

function fixture(docs: FixtureDoc[], countOverride?: number) {
  const query = vi.fn(async (_collection: string, params: Record<string, unknown>) => {
    const matching = docsForFilter(docs, params.filter as string | undefined);
    const sorted = [...matching].sort((left, right) => right.recorded_at_ms - left.recorded_at_ms);
    const offset = Number(params.offset ?? 0);
    const limit = Number(params.limit ?? 0);
    return { documents: sorted.slice(offset, offset + limit) };
  });
  const count = vi.fn(async (_collection: string, filter?: string) =>
    countOverride ?? docsForFilter(docs, filter).length);

  const store = Object.assign(Object.create(TcvdbMemoryStore.prototype), {
    _ensureInit: async () => {},
    degraded: false,
    l0Collection: "l0_fixture",
    client: { query, count },
  }) as TcvdbMemoryStore;

  return { store, query, count };
}

const scope = {
  teamId: "team-a",
  userId: "user-a",
  agentId: "agent-a",
  taskId: "task-a",
};

describe("TCVDB L0 recorded_at pagination", () => {
  it("fetches a 50-message page with one sorted query and one count", async () => {
    const docs = Array.from({ length: 100 }, (_, index) =>
      doc(`id-${String(index).padStart(3, "0")}`, 1_000 + index));
    const { store, query, count } = fixture(docs);

    const result = await store.queryL0Paginated({
      ...scope,
      timeBasis: "recorded_at",
      limit: 50,
      offset: 0,
    });

    expect(result.total).toBe(100);
    expect(result.rows.map((row) => row.record_id)).toEqual(
      Array.from({ length: 50 }, (_, index) => `id-${String(99 - index).padStart(3, "0")}`),
    );
    expect(result.rows[0]).toMatchObject({ session_id: "", timestamp: 0 });
    expect(query).toHaveBeenCalledTimes(1);
    expect(count).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0]?.[1]?.limit).toBe(51);
  });

  it("uses one sorted query for a 100-message page with more than 100 candidates", async () => {
    const docs = Array.from({ length: 150 }, (_, index) =>
      doc(`id-${String(index).padStart(3, "0")}`, 2_000 + index));
    const { store, query, count } = fixture(docs);

    const result = await store.queryL0Paginated({
      ...scope,
      timeBasis: "recorded_at",
      limit: 100,
      offset: 0,
    });

    expect(result.total).toBe(150);
    expect(result.rows).toHaveLength(100);
    expect(result.rows[0]?.record_id).toBe("id-149");
    expect(result.rows[99]?.record_id).toBe("id-050");
    expect(query).toHaveBeenCalledTimes(1);
    expect(count).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0]?.[1]?.limit).toBe(101);
  });

  it("maps a missing event timestamp to zero only in recorded_at mode", async () => {
    const { store } = fixture([doc("missing-event", 1_000)]);

    const legacy = await store.queryL0Paginated({ ...scope, limit: 20, offset: 0 });
    const recordedAt = await store.queryL0Paginated({
      ...scope,
      timeBasis: "recorded_at",
      limit: 20,
      offset: 0,
    });

    expect(legacy.rows[0]?.timestamp).toBe(1_000);
    expect(recordedAt.rows[0]?.timestamp).toBe(0);
  });

  it("completes a same-millisecond boundary after a single 101-row query", async () => {
    const docs = Array.from({ length: 150 }, (_, index) =>
      doc(`id-${String(index).padStart(3, "0")}`, 2_000));
    const { store, query } = fixture(docs);

    const result = await store.queryL0Paginated({
      ...scope,
      timeBasis: "recorded_at",
      limit: 100,
      offset: 0,
    });

    expect(result.rows.map((row) => row.record_id)).toEqual(
      Array.from({ length: 100 }, (_, index) => `id-${String(149 - index).padStart(3, "0")}`),
    );
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[0]?.[1]?.limit).toBe(101);
    expect(query.mock.calls[1]?.[1]?.filter).toContain("recorded_at_ms = 2000");
  });

  it("continues a same-millisecond cursor without duplicates", async () => {
    const docs = [
      doc("a", 200),
      doc("b", 200),
      doc("c", 200),
      doc("d", 200),
      doc("e", 150),
      doc("f", 140),
      doc("g", 130),
    ];
    const first = fixture(docs);
    const firstResult = await first.store.queryL0Paginated({
      ...scope,
      timeBasis: "recorded_at",
      limit: 2,
      offset: 0,
      beforeRecordedAtMs: 200,
      beforeRecordId: "d",
    });
    expect(firstResult.total).toBe(7);
    expect(firstResult.rows.map((row) => row.record_id)).toEqual(["c", "b"]);

    const second = fixture(docs);
    const secondResult = await second.store.queryL0Paginated({
      ...scope,
      timeBasis: "recorded_at",
      limit: 2,
      offset: 0,
      beforeRecordedAtMs: 200,
      beforeRecordId: "b",
    });
    expect(secondResult.total).toBe(7);
    expect(secondResult.rows.map((row) => row.record_id)).toEqual(["a", "e"]);
    expect(new Set(secondResult.rows.map((row) => row.record_id)).size).toBe(2);
  });

  it("keeps composite cursor and non-zero offset aligned", async () => {
    const docs = [
      doc("a", 200),
      doc("b", 200),
      doc("c", 200),
      doc("d", 200),
      doc("e", 150),
      doc("f", 140),
      doc("g", 130),
      doc("h", 120),
      doc("i", 110),
    ];
    const { store, query, count } = fixture(docs);

    const result = await store.queryL0Paginated({
      ...scope,
      timeBasis: "recorded_at",
      limit: 2,
      offset: 4,
      beforeRecordedAtMs: 200,
      beforeRecordId: "d",
    });

    const expectedSequence = ["c", "b", "a", "e", "f", "g", "h", "i"];
    expect(result.rows.map((row) => row.record_id)).toEqual(expectedSequence.slice(4, 6));
    expect(result.total).toBe(9);
    expect(query).toHaveBeenCalledTimes(2);
    expect(count).toHaveBeenCalledTimes(1);
  });

  it("completes a truncated same-millisecond bucket before applying offset", async () => {
    const docs = Array.from({ length: 10 }, (_, index) =>
      doc(String.fromCharCode("a".charCodeAt(0) + index), 100));
    const { store, query } = fixture(docs);

    const result = await store.queryL0Paginated({
      ...scope,
      timeBasis: "recorded_at",
      limit: 3,
      offset: 2,
    });

    expect(result.rows.map((row) => row.record_id)).toEqual(["h", "g", "f"]);
    expect(query).toHaveBeenCalledTimes(2);
  });

  it("returns an explicit range error above the TCVDB sorted-query limit", async () => {
    const { store, query } = fixture([], 1001);
    const request: L0PaginatedFilter = {
      ...scope,
      timeBasis: "recorded_at",
      limit: 20,
      offset: 0,
    };

    let error: unknown;
    await store.queryL0Paginated(request).catch((err: unknown) => {
      error = err;
    });

    expect(error).toBeInstanceOf(L0QueryRangeTooLargeError);
    expect((error as L0QueryRangeTooLargeError).message).toBe("RANGE_TOO_LARGE");
    expect((error as L0QueryRangeTooLargeError).total).toBe(1001);
    expect(query).not.toHaveBeenCalled();
  });
});
