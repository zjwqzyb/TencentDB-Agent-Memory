import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { VectorStore } from "./sqlite/memory-store.js";
import { MongoMemoryStore } from "./mongodb/memory-store.js";
import { MongoServerError } from "mongodb";
import type { MongoClientPool } from "./mongodb/client-pool.js";
import { docToL1RecordRow, l1RecordToDoc } from "./mongodb/doc-mappers.js";
import { l1RecordFromRow, l1RevisionToken } from "../record/l1-commit.js";
import type { MemoryRecord, L1CommitRequest, IsolationFilter } from "./types.js";

const fullFilter: IsolationFilter = { teamId: "team", userId: "user", agentId: "agent", sessionId: "session", taskId: "task", sessionKey: "channel" };
const temporary: string[] = [];
const stores: VectorStore[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const store of stores.splice(0)) store.close();
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function memory(id: string, patch: Partial<MemoryRecord> = {}): MemoryRecord {
  return { id, content: `stable searchable evidence ${id}`, type: "work_fact", priority: 50, scene_name: "CAS",
    source_message_ids: ["source-1"], metadata: { l1_commit: { operation_id: "1".repeat(64) } },
    timestamps: ["2026-11-05T00:00:00Z"], createdAt: "2026-11-05T00:00:00Z", updatedAt: "2026-11-05T00:00:00Z",
    version: 1, teamId: "team", userId: "user", agentId: "agent", sessionId: "session", sessionKey: "channel", taskId: "task", ...patch };
}
function sqlite(dimensions = 0): { store: VectorStore; dbPath: string } {
  const dir = mkdtempSync(path.join(tmpdir(), "l1-cas-")); temporary.push(dir);
  const dbPath = path.join(dir, "memory.db");
  const store = new VectorStore(dbPath, dimensions); stores.push(store); store.init();
  expect(store.isDegraded()).toBe(false); expect(store.isFtsAvailable()).toBe(true);
  return { store, dbPath };
}
function request(record: MemoryRecord, old: MemoryRecord[] = []): L1CommitRequest {
  return { record, expectedTargets: old.map(r => ({ id: r.id, token: l1RevisionToken(r) })), filter: { ...fullFilter } };
}
function rows(store: VectorStore): MemoryRecord[] { return store.queryL1Records().map(l1RecordFromRow); }

describe("SQLite L1 replacement on real database", () => {
  it("commits metadata/FTS and all deletes atomically, reopens and retries idempotently", () => {
    const { store, dbPath } = sqlite(); const old = [memory("old-a"), memory("old-b")];
    old.forEach(r => expect(store.upsertL1(r, undefined)).toBe(true));
    const input = request(memory("new"), old);
    expect(store.commitL1Replacement(input)).toEqual({ status: "committed" });
    expect(rows(store).map(r => r.id)).toEqual(["new"]);
    expect(store.searchL1Fts("searchable", 10, fullFilter).map(r => r.record_id)).toEqual(["new"]);
    store.close();
    const reopened = new VectorStore(dbPath, 0); stores.push(reopened); reopened.init();
    expect(reopened.commitL1Replacement(input)).toEqual({ status: "already_committed" });
    expect(rows(reopened)).toHaveLength(1);
  });

  it("create-only never overwrites an existing different operation/content/sources", () => {
    const { store } = sqlite(); const original = memory("new");
    expect(store.commitL1Replacement(request(original)).status).toBe("committed");
    expect(store.commitL1Replacement(request(original)).status).toBe("already_committed");
    for (const changed of [memory("new", { content: "different" }), memory("new", { metadata: { l1_commit: { operation_id: "f".repeat(64) } } }), memory("new", { source_message_ids: ["outside"] })]) {
      expect(store.commitL1Replacement(request(changed)).status).toBe("conflict");
    }
    expect(rows(store)[0].content).toBe(original.content);
  });

  it("checks every target token, including metadata-only edits at the same version", () => {
    const { store } = sqlite(); const old = [memory("old-a"), memory("old-b")];
    old.forEach(r => store.upsertL1(r, undefined)); const input = request(memory("new"), old);
    store.upsertL1({ ...old[1], metadata: { ...old[1].metadata, changed: true } }, undefined);
    expect(store.commitL1Replacement(input)).toMatchObject({ status: "conflict" });
    expect(rows(store).map(r => r.id)).toEqual(["old-a", "old-b"]);
    expect(store.searchL1Fts("searchable", 10, fullFilter)).toHaveLength(2);
  });

  it.each(["teamId", "userId", "agentId", "sessionId", "taskId", "sessionKey"] as const)("rejects cross-%s target and new record", dimension => {
    const { store } = sqlite(); const old = memory("old"); store.upsertL1(old, undefined);
    const outside = memory("outside", { [dimension]: "outside" }); store.upsertL1(outside, undefined);
    expect(store.commitL1Replacement(request(memory("new"), [old, outside])).status).toBe("conflict");
    expect(store.commitL1Replacement(request(memory("new", { [dimension]: "outside" }), [old])).status).toBe("conflict");
    expect(rows(store)).toHaveLength(2);
  });

  it("allows explicit shared scope, requires tenant dimensions and rejects duplicate/self targets", () => {
    const { store } = sqlite(); const old = memory("old", { sessionId: "other-session", sessionKey: "other-channel" }); store.upsertL1(old, undefined);
    const input = request(memory("new"), [old]); delete input.filter.sessionId; delete input.filter.sessionKey;
    for (const invalid of [
      { ...input, filter: { ...input.filter, teamId: undefined } },
      { ...input, expectedTargets: [...input.expectedTargets, ...input.expectedTargets] },
      { ...input, record: { ...input.record, id: old.id } },
    ]) expect(store.commitL1Replacement(invalid).status).toBe("conflict");
    expect(store.commitL1Replacement(input).status).toBe("committed");
  });

  it("does not report already-committed if another target remains", () => {
    const { store } = sqlite(); const old = memory("old"), next = memory("new"); store.upsertL1(old, undefined); store.upsertL1(next, undefined);
    expect(store.commitL1Replacement(request(next, [old]))).toMatchObject({ status: "conflict", reason: "committed_targets_present" });
    expect(rows(store)).toHaveLength(2);
  });

  it("real SQL insertion failure preserves old searchable facts", () => {
    const { store } = sqlite(); const old = memory("old"); store.upsertL1(old, undefined);
    store.getRawDb().exec("CREATE TRIGGER fail_new BEFORE INSERT ON l1_records WHEN NEW.record_id = 'new' BEGIN SELECT RAISE(ABORT, 'injected insert failure'); END");
    expect(() => store.commitL1Replacement(request(memory("new"), [old]))).toThrow("injected insert failure");
    expect(rows(store).map(r => r.id)).toEqual(["old"]); expect(store.searchL1Fts("searchable", 10, fullFilter)).toHaveLength(1);
  });

  it("second deletion failure rolls back new metadata/FTS and first deletion", () => {
    const { store } = sqlite(); const old = [memory("old-a"), memory("old-b")]; old.forEach(r => store.upsertL1(r, undefined));
    store.getRawDb().exec("CREATE TRIGGER fail_delete BEFORE DELETE ON l1_records WHEN OLD.record_id = 'old-b' BEGIN SELECT RAISE(ABORT, 'injected delete failure'); END");
    expect(() => store.commitL1Replacement(request(memory("new"), old))).toThrow("injected delete failure");
    expect(rows(store).map(r => r.id)).toEqual(["old-a", "old-b"]); expect(store.searchL1Fts("searchable", 10, fullFilter)).toHaveLength(2);
    store.getRawDb().exec("DROP TRIGGER fail_delete"); expect(store.commitL1Replacement(request(memory("new"), old)).status).toBe("committed");
  });

  it.each(["stmtL1FtsInsert", "stmtL1FtsDelete"] as const)("%s failure rolls back metadata and vector writes", field => {
    const { store } = sqlite(3); const old = memory("old"); store.upsertL1(old, new Float32Array([1, 0, 0]));
    const internals = store as unknown as Record<typeof field, { run: (...args: unknown[]) => unknown }>;
    const spy = vi.spyOn(internals[field], "run").mockImplementation(() => { throw new Error("injected FTS failure"); });
    expect(() => store.commitL1Replacement({ ...request(memory("new"), [old]), embedding: new Float32Array([0, 1, 0]) })).toThrow("injected FTS failure");
    spy.mockRestore(); expect(rows(store).map(r => r.id)).toEqual(["old"]);
    expect(store.searchL1Fts("searchable", 10, fullFilter)).toHaveLength(1);
    expect(store.getRawDb().prepare("SELECT record_id FROM l1_vec").all()).toEqual([{ record_id: "old" }]);
  });

  it("vector insertion error rolls back metadata and retains old vector", () => {
    const { store } = sqlite(3); const old = memory("old"); store.upsertL1(old, new Float32Array([1, 0, 0]));
    expect(() => store.commitL1Replacement({ ...request(memory("new"), [old]), embedding: new Float32Array([1, 0]) })).toThrow();
    expect(rows(store).map(r => r.id)).toEqual(["old"]);
    expect(store.getRawDb().prepare("SELECT record_id FROM l1_vec").all()).toEqual([{ record_id: "old" }]);
  });

  it.each(["stmtL1FtsDelete", "stmtDeleteVec"] as const)("%s target-delete failure rolls back the inserted new indexes", field => {
    const { store } = sqlite(3); const old = memory("old"); store.upsertL1(old, new Float32Array([1, 0, 0]));
    const internals = store as unknown as Record<typeof field, { run: (...args: unknown[]) => unknown }>;
    const original = internals[field].run.bind(internals[field]);
    const spy = vi.spyOn(internals[field], "run").mockImplementation((...args) => {
      if (args[0] === old.id) throw new Error("injected target index delete failure");
      return original(...args);
    });
    expect(() => store.commitL1Replacement({ ...request(memory("new"), [old]), embedding: new Float32Array([0, 1, 0]) })).toThrow("injected target index delete failure");
    spy.mockRestore(); expect(rows(store).map(r => r.id)).toEqual(["old"]);
    expect(store.searchL1Fts("searchable", 10, fullFilter).map(r => r.record_id)).toEqual(["old"]);
    expect(store.getRawDb().prepare("SELECT record_id FROM l1_vec").all()).toEqual([{ record_id: "old" }]);
  });

  it("commits real vector replacement and handles typed-array offsets", () => {
    const { store } = sqlite(3); const old = memory("old"); store.upsertL1(old, new Float32Array([1, 0, 0]));
    const embedding = new Float32Array([99, 0, 1, 0, 99]).subarray(1, 4);
    expect(store.commitL1Replacement({ ...request(memory("new"), [old]), embedding }).status).toBe("committed");
    expect(store.getRawDb().prepare("SELECT record_id FROM l1_vec").all()).toEqual([{ record_id: "new" }]);
    expect(store.searchL1Vector(new Float32Array([0, 1, 0]), 5, undefined, fullFilter)[0]).toMatchObject({ record_id: "new", score: 1 });
  });

  it("unknown commit response retries the same record without duplicating writes", () => {
    const { store } = sqlite(); const old = memory("old"); store.upsertL1(old, undefined);
    const input = request(memory("new"), [old]); const db = store.getRawDb(); const exec = db.exec.bind(db);
    const spy = vi.spyOn(db, "exec").mockImplementation(sql => { exec(sql); if (sql === "COMMIT") throw new Error("lost response after commit"); });
    expect(() => store.commitL1Replacement(input)).toThrow("lost response after commit"); spy.mockRestore();
    const retried = { ...input, record: { ...input.record, updatedAt: "2026-11-06T00:00:00Z", metadata: { ...input.record.metadata, generation_attempt: "retry" } } };
    expect(store.commitL1Replacement(retried).status).toBe("already_committed");
    expect(rows(store)).toHaveLength(1); expect(rows(store)[0].updatedAt).toBe(input.record.updatedAt);
  });

  it("missing FTS capability fails closed before deleting targets", () => {
    const { store } = sqlite(); const old = memory("old"); store.upsertL1(old, undefined);
    Object.assign(store, { ftsAvailable: false });
    expect(() => store.commitL1Replacement(request(memory("new"), [old]))).toThrow("L1_COMMIT_FTS_UNAVAILABLE");
    expect(rows(store).map(r => r.id)).toEqual(["old"]);
  });

  it("legacy empty tenancy normalizes to the explicit default bucket", () => {
    const { store } = sqlite(); const old = memory("old"); store.upsertL1(old, undefined);
    store.getRawDb().prepare("UPDATE l1_records SET team_id = '', user_id = '', agent_id = '' WHERE record_id = 'old'").run();
    const legacy = rows(store)[0]; const next = memory("new", { teamId: "default", userId: "default", agentId: "default" });
    const input = request(next, [legacy]); Object.assign(input.filter, { teamId: "default", userId: "default", agentId: "default" });
    expect(store.commitL1Replacement(input).status).toBe("committed");
    expect(store.commitL1Replacement(input).status).toBe("already_committed");
  });

  it("two separate processes racing one revision produce one winner and no partial delete", async () => {
    const { store, dbPath } = sqlite(); const old = memory("old"); store.upsertL1(old, undefined);
    const workerScript = `import { VectorStore } from ${JSON.stringify(new URL("./sqlite/memory-store.ts", import.meta.url).href)};
      const store = new VectorStore(process.env.L1_TEST_DB, 0); store.init();
      process.on('message', () => { try { process.send(store.commitL1Replacement(JSON.parse(process.env.L1_TEST_INPUT))); }
        catch (e) { process.send({ error: String(e) }); } finally { store.close(); process.disconnect(); } }); process.send('ready');`;
    const children: ChildProcess[] = [];
    try {
      const launch = (id: string) => new Promise<{ child: ChildProcess; result: Promise<unknown> }>((resolve, reject) => {
        const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", workerScript], {
          cwd: process.cwd(), env: { ...process.env, L1_TEST_DB: dbPath, L1_TEST_INPUT: JSON.stringify(request(memory(id), [old])) }, stdio: ["ignore", "pipe", "pipe", "ipc"],
        }); children.push(child); let stderr = ""; child.stderr?.on("data", chunk => { stderr += String(chunk); });
        let receive!: (result: unknown) => void;
        const result = new Promise<unknown>((resolveResult, rejectResult) => { receive = resolveResult; child.on("error", rejectResult); child.on("exit", code => { if (code) rejectResult(new Error(stderr)); }); });
        child.on("message", message => { if (message === "ready") resolve({ child, result }); else receive(message); });
        child.on("error", reject); child.on("exit", code => { if (code) reject(new Error(stderr)); });
      });
      const workers = await Promise.all([launch("new-a"), launch("new-b")]); workers.forEach(w => w.child.send("go"));
      const results = await Promise.all(workers.map(w => w.result)) as Array<{ status: string }>;
      expect(results.map(r => r.status).sort()).toEqual(["committed", "conflict"]);
      expect(rows(store)).toHaveLength(1); expect(rows(store)[0].id).toMatch(/^new-/);
      expect(store.searchL1Fts("searchable", 10, fullFilter)).toHaveLength(1);
    } finally { children.forEach(child => child.kill()); }
  });
});

/** Adapter fixture only; no downloaded server or claim of a live Mongo transaction. */
function mongo(initial: MemoryRecord[] = []) {
  let docs = new Map(initial.map(r => { const doc = l1RecordToDoc(r); return [r.id, structuredClone(doc)]; })); let transactionDocs = docs;
  const session = { withTransaction: vi.fn(), endSession: vi.fn(async () => undefined) };
  const operations: Array<{ name: string; options: unknown }> = [];
  let deleteFailureId: string | undefined;
  let failure: "insert" | "delete" | "delete_count" | "transaction" | "unknown_commit" | undefined;
  const coll = {
    findOne: vi.fn(async (q, options) => { operations.push({ name: "read", options }); return transactionDocs.get(q._id) ?? null; }),
    insertOne: vi.fn(async (doc, options) => {
      operations.push({ name: "insert", options }); if (failure === "insert") throw new Error("injected insert failure");
      if (transactionDocs.has(doc._id)) throw new MongoServerError({ code: 11000, message: "duplicate" });
      transactionDocs.set(doc._id, structuredClone(doc)); return { acknowledged: true };
    }),
    deleteOne: vi.fn(async (q, options) => {
      operations.push({ name: "delete", options }); if (q._id === deleteFailureId) throw new Error("injected second delete failure");
      if (failure === "delete") throw new Error("injected delete failure");
      if (failure === "delete_count") return { deletedCount: 0 };
      return { deletedCount: transactionDocs.delete(q._id) ? 1 : 0 };
    }),
  };
  session.withTransaction.mockImplementation(async (callback: () => Promise<unknown>) => {
    if (failure === "transaction") throw new Error("transactions unsupported");
    transactionDocs = structuredClone(docs); const result = await callback(); docs = transactionDocs;
    if (failure === "unknown_commit") throw new Error("UnknownTransactionCommitResult"); return result;
  });
  const pool = { getClient: vi.fn(async () => ({ startSession: () => session })) };
  const store = new MongoMemoryStore({ pool: pool as unknown as MongoClientPool, mongoConfig: {
    endpoint: "mongodb://fixture.invalid", database: "isolated", user: "fixture", password: "fixture",
  } }); Object.assign(store, { db: { collection: () => coll } });
  return { store, session, coll, pool, operations, docs: () => [...docs.values()], failDeleteId: (id: string) => { deleteFailureId = id; }, fail: (value: typeof failure) => { failure = value; } };
}

describe("Mongo L1 transaction adapter contract", () => {
  it("uses pooled-client session with snapshot/majority and inserts before every delete", async () => {
    const old = [memory("old-a"), memory("old-b")], fixture = mongo(old); const input = request(memory("new"), old);
    expect(await fixture.store.commitL1Replacement(input)).toEqual({ status: "committed" });
    expect(fixture.session.withTransaction.mock.calls[0][1]).toEqual({ readConcern: { level: "snapshot" }, writeConcern: { w: "majority" }, readPreference: "primary" });
    expect(fixture.operations.every(op => (op.options as { session: unknown }).session === fixture.session)).toBe(true);
    expect(fixture.operations.filter(op => op.name !== "read").map(op => op.name)).toEqual(["insert", "delete", "delete"]);
    expect(fixture.docs().map(doc => doc._id)).toEqual(["new"]);
    expect(await fixture.store.commitL1Replacement(input)).toEqual({ status: "already_committed" }); expect(fixture.session.endSession).toHaveBeenCalledTimes(2);
  });

  it("checks metadata CAS and new-id conflicts before mutation", async () => {
    const old = memory("old"), fixture = mongo([old, memory("new")]);
    for (const input of [request(memory("new", { content: "different" }), [old]), request(memory("other"), [{ ...old, version: 2 }]), request(memory("other"), [{ ...old, metadata: { changed: true } }])]) {
      expect((await fixture.store.commitL1Replacement(input)).status).toBe("conflict");
    }
    expect(fixture.coll.insertOne).not.toHaveBeenCalled(); expect(fixture.coll.deleteOne).not.toHaveBeenCalled(); expect(fixture.docs()).toHaveLength(2);
  });

  it.each(["teamId", "userId", "agentId", "sessionId", "taskId", "sessionKey"] as const)("rejects cross-%s target and new record", async dimension => {
    const old = memory("old"), outside = memory("outside", { [dimension]: "outside" }), fixture = mongo([old, outside]);
    expect((await fixture.store.commitL1Replacement(request(memory("new"), [old, outside]))).status).toBe("conflict");
    expect((await fixture.store.commitL1Replacement(request(memory("new", { [dimension]: "outside" }), [old]))).status).toBe("conflict");
    expect(fixture.docs()).toHaveLength(2); expect(fixture.coll.insertOne).not.toHaveBeenCalled(); expect(fixture.coll.deleteOne).not.toHaveBeenCalled();
  });

  it("rejects duplicate/self targets and missing tenant scope without starting transaction", async () => {
    const old = memory("old"), fixture = mongo([old]); const input = request(memory("new"), [old]);
    for (const invalid of [{ ...input, expectedTargets: [...input.expectedTargets, ...input.expectedTargets] }, { ...input, record: { ...input.record, id: old.id } }, { ...input, filter: {} }]) {
      expect((await fixture.store.commitL1Replacement(invalid)).status).toBe("conflict");
    }
    expect(fixture.session.withTransaction).not.toHaveBeenCalled(); expect(fixture.docs()).toHaveLength(1);
  });

  it.each(["insert", "delete", "transaction"] as const)("propagates %s failure while preserving all old documents", async fail => {
    const old = memory("old"), fixture = mongo([old]); fixture.fail(fail);
    await expect(fixture.store.commitL1Replacement(request(memory("new"), [old]))).rejects.toThrow();
    expect(fixture.docs().map(doc => doc._id)).toEqual(["old"]); expect(fixture.session.endSession).toHaveBeenCalledOnce();
  });

  it("aborts partial insert on delete-count CAS mismatch", async () => {
    const old = memory("old"), fixture = mongo([old]); fixture.fail("delete_count");
    expect((await fixture.store.commitL1Replacement(request(memory("new"), [old]))).status).toBe("conflict");
    expect(fixture.docs().map(doc => doc._id)).toEqual(["old"]);
  });

  it("second deletion failure rolls back the new record and first old deletion", async () => {
    const old = [memory("old-a"), memory("old-b")], fixture = mongo(old); fixture.failDeleteId("old-b");
    await expect(fixture.store.commitL1Replacement(request(memory("new"), old))).rejects.toThrow("injected second delete failure");
    expect(fixture.docs().map(doc => doc._id)).toEqual(["old-a", "old-b"]);
  });

  it("create-only rejects differing op/body/sources and never mutates on exact replay", async () => {
    const next = memory("new"), fixture = mongo([next]);
    expect((await fixture.store.commitL1Replacement(request(next))).status).toBe("already_committed");
    for (const patch of [{ content: "changed" }, { source_message_ids: ["changed"] }, { metadata: { l1_commit: { operation_id: "f".repeat(64) } } }]) {
      expect((await fixture.store.commitL1Replacement(request({ ...next, ...patch }))).status).toBe("conflict");
    }
    expect(fixture.coll.insertOne).not.toHaveBeenCalled(); expect(fixture.coll.deleteOne).not.toHaveBeenCalled();
  });

  it("unknown commit result propagates; identical retry reconciles without a second insert", async () => {
    const old = memory("old"), fixture = mongo([old]); const input = request(memory("new"), [old]);
    fixture.fail("unknown_commit"); await expect(fixture.store.commitL1Replacement(input)).rejects.toThrow("UnknownTransactionCommitResult");
    fixture.fail(undefined); expect((await fixture.store.commitL1Replacement(input)).status).toBe("already_committed");
    expect(fixture.coll.insertOne).toHaveBeenCalledOnce(); expect(l1RecordFromRow(docToL1RecordRow(fixture.docs()[0])).content).toBe(input.record.content);
  });
});
