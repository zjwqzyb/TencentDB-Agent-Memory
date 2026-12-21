import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildL0Provenance } from "../provenance/contract.js";
import { StorageAdapter } from "../storage/adapter.js";
import { LocalStorageBackend } from "../storage/local-backend.js";
import { VectorStore } from "../store/sqlite/memory-store.js";
import { l1Hash, l1RevisionToken, l1Scope, type L1CommitJournal } from "./l1-commit.js";
import { commitJournalKey, completeL1Commit, readCommitJournal, writeCommitJournal } from "./l1-commit-storage.js";
import { queryMemoryRecords, readAllMemoryRecords, readMemoryRecords } from "./l1-reader.js";
import { writeMemory, type ExtractedMemory, type MemoryRecord, type WriteMemoryParams } from "./l1-writer.js";

const owner = { teamId: "team", userId: "user", agentId: "agent", taskId: "task", sessionId: "first-session", sessionKey: "first-channel" };
const text = "版本3仅使用此验证流程，紧急修复除外。";
function memory(id: string, scope = owner): ExtractedMemory {
  return { content: text, type: "work_method", priority: 60, scene_name: "验证", source_message_ids: [id],
    metadata: { provenance: buildL0Provenance({ content: text, sourceIds: [id],
      messages: [{ id, role: "user", content: text, event_time: "2026-11-01T00:00:00Z", recorded_at: "2026-11-05T10:00:00Z", ...scope }],
      context: { team_id: scope.teamId, user_id: scope.userId, agent_id: scope.agentId, task_id: scope.taskId,
        session_id: scope.sessionId, project_id: "project", version: "v3", applicability: "review-workflow" },
      proposal: { claim_type: "user_requirement" } }) } };
}
let baseDir: string;
let storage: StorageAdapter;
const stores: VectorStore[] = [];
beforeEach(async () => {
  baseDir = await mkdtemp(join(tmpdir(), "l1-projection-"));
  storage = new StorageAdapter(new LocalStorageBackend(baseDir));
});
afterEach(async () => {
  vi.restoreAllMocks();
  stores.splice(0).forEach((store) => store.close());
  await rm(baseDir, { recursive: true, force: true });
});
function sqlite() {
  const store = new VectorStore(join(baseDir, `memory-${stores.length}.db`), 0);
  store.init(); stores.push(store); return store;
}
function write(id: string, extra: Partial<WriteMemoryParams> = {}) {
  return writeMemory({ memory: memory(id), baseDir, storage, ...owner,
    decision: { record_id: id, action: "store", target_ids: [] }, ...extra });
}
const merge = (target: MemoryRecord): WriteMemoryParams["decision"] => ({
  record_id: "proposal", action: "merge", target_ids: [target.id], merged_content: text,
  expected_targets: [{ id: target.id, token: l1RevisionToken(target) }],
});
const keyOf = (record: MemoryRecord) => (record.metadata.l1_commit as { journal_key: string }).journal_key;
const receiptOf = (key: string) => key.replace(/\.json$/, ".committed.json");
function plan(id: string, previous: MemoryRecord[] = [], scope = owner): L1CommitJournal {
  const operation = l1Hash({ id, scope });
  const filter = l1Scope(scope);
  const key = commitJournalKey(filter, operation);
  const record: MemoryRecord = { ...memory(id, scope), ...scope, id: `fixture-${id}`, version: previous.length + 1,
    timestamps: ["2026-11-01T00:00:00.000Z"], createdAt: "2026-11-06T00:00:00.000Z", updatedAt: "2026-11-06T00:00:00.000Z",
    metadata: { ...memory(id, scope).metadata, l1_commit: { operation_id: operation, journal_key: key } } };
  return { schema_version: 1, operation_id: operation, state: "prepared", record, previous_records: previous,
    expected_targets: previous.map((prior) => ({ id: prior.id, token: l1RevisionToken(prior) })), filter, recorded_at: record.createdAt };
}
async function prepare(journal: L1CommitJournal) {
  await writeCommitJournal(storage, keyOf(journal.record), journal);
  await storage.appendFile(`records/${journal.record.createdAt.slice(0, 10)}.jsonl`, JSON.stringify(journal.record) + "\n");
}

describe("L1 receipt lineage and global archive projection", () => {
  it("repairs B's lost receipt before committing C, then retries B without resurrecting A", async () => {
    const store = sqlite();
    const a = (await write("A", { vectorStore: store }))!;
    const original = storage.writeFile.bind(storage);
    const spy = vi.spyOn(storage, "writeFile").mockImplementation(async (key, content) => {
      if (key.endsWith(".committed.json")) throw new Error("B receipt unavailable");
      return original(key, content);
    });
    await expect(write("B", { vectorStore: store, decision: merge(a) })).rejects.toThrow("B receipt unavailable");
    spy.mockRestore();
    const [b] = await queryMemoryRecords(store, owner);
    expect(b.source_message_ids).toEqual(["A", "B"]);
    expect((await readAllMemoryRecords(baseDir, undefined, storage)).map((record) => record.id)).toEqual([a.id]);
    expect((await readCommitJournal(storage, keyOf(b)))!.state).toBe("prepared");
    const c = (await write("C", { vectorStore: store, decision: merge(b) }))!;
    expect((await readCommitJournal(storage, keyOf(b)))!.state).toBe("committed");
    expect(await write("B", { vectorStore: store, decision: merge(a) })).toEqual(b);
    expect((await queryMemoryRecords(store, owner)).map((record) => record.id)).toEqual([c.id]);
    expect((await readAllMemoryRecords(baseDir, undefined, storage)).map((record) => record.id)).toEqual([c.id]);
    expect(c.source_message_ids).toEqual(["A", "B", "C"]);
    expect(JSON.parse((await storage.readFile(keyOf(b)))!).state).toBe("prepared");
  });

  it("recovers an unknown SQLite COMMIT response through a later exact-revision replacement", async () => {
    const store = sqlite(); const a = (await write("A", { vectorStore: store }))!;
    const db = store.getRawDb(); const exec = db.exec.bind(db);
    const spy = vi.spyOn(db, "exec").mockImplementation((sql) => {
      exec(sql); if (sql === "COMMIT") throw new Error("lost commit response");
    });
    await expect(write("B", { vectorStore: store, decision: merge(a) })).rejects.toThrow("backend_commit_failed");
    spy.mockRestore();
    const [b] = await queryMemoryRecords(store, owner);
    const c = (await write("C", { vectorStore: store, decision: merge(b) }))!;
    await expect(write("B", { vectorStore: store, decision: merge(a) })).resolves.toMatchObject({ id: b.id });
    expect((await readAllMemoryRecords(baseDir, undefined, storage)).map((record) => record.id)).toEqual([c.id]);
    expect(store.countL1()).toBe(1);
  });

  it.each(["sqlite", "file"])("projects globally before filtering the retired session (%s)", async (mode) => {
    const store = mode === "sqlite" ? sqlite() : undefined;
    const second = { ...owner, sessionId: "second-session", sessionKey: "second-channel" };
    const a = (await write("A", { vectorStore: store }))!;
    const b = (await write("B", { ...second, memory: memory("B", second), vectorStore: store,
      sharedSessions: [owner], decision: merge(a) }))!;
    expect(b.source_message_ids).toEqual(["A", "B"]);
    expect(await readMemoryRecords(owner.sessionKey, baseDir, undefined, storage)).toEqual([]);
    expect((await readMemoryRecords(second.sessionKey, baseDir, undefined, storage)).map((record) => record.id)).toEqual([b.id]);
    expect((await readAllMemoryRecords(baseDir, undefined, storage)).map((record) => record.id)).toEqual([b.id]);
    expect((await readMemoryRecords(owner.sessionKey, baseDir))).toEqual([]);
    expect(await storage.readFile(`records/${a.createdAt.slice(0, 10)}.jsonl`)).toContain(a.id);
  });

  it("completes several prepared ancestors in order and retains every prepared object", async () => {
    const a = plan("A"), b = plan("B", [a.record]), c = plan("C", [b.record]);
    for (const journal of [a, b, c]) await prepare(journal);
    const spy = vi.spyOn(storage, "writeFile");
    await completeL1Commit(storage, keyOf(c.record), c);
    expect(spy.mock.calls.map(([key]) => key)).toEqual([a, b, c].map((journal) => receiptOf(keyOf(journal.record))));
    expect((await readAllMemoryRecords(baseDir, undefined, storage)).map((record) => record.id)).toEqual([c.record.id]);
    for (const journal of [a, b, c]) expect(JSON.parse((await storage.readFile(keyOf(journal.record)))!).state).toBe("prepared");
  });

  it("writes the root receipt even if an in-memory caller labels its journal committed", async () => {
    const journal = plan("root"); await prepare(journal);
    await completeL1Commit(storage, keyOf(journal.record), { ...journal, state: "committed" });
    expect((await readCommitJournal(storage, keyOf(journal.record)))!.state).toBe("committed");
  });

  it.each(["version", "updatedAt", "metadata"] as const)("rejects an ancestor whose %s differs at the same ID", async (field) => {
    const a = plan("A"); await prepare(a);
    const different = { ...a.record, [field]: field === "version" ? 99 : field === "updatedAt" ? "2026-11-07T00:00:00Z" : { ...a.record.metadata, changed: true } };
    const b = plan("B", [different]); await prepare(b);
    const spy = vi.spyOn(storage, "writeFile");
    await expect(completeL1Commit(storage, keyOf(b.record), b)).rejects.toThrow("ancestor_revision_mismatch");
    expect(spy).not.toHaveBeenCalled();
    expect((await readCommitJournal(storage, keyOf(a.record)))!.state).toBe("prepared");
  });

  it("validates all branches before promoting any pending ancestor", async () => {
    const a = plan("A"), missing = plan("missing"), b = plan("B", [a.record, missing.record]);
    await prepare(a); await prepare(b);
    const spy = vi.spyOn(storage, "writeFile");
    await expect(completeL1Commit(storage, keyOf(b.record), b)).rejects.toThrow("ancestor_journal_missing");
    expect(spy).not.toHaveBeenCalled();
  });

  it("repairs a torn ancestor receipt using the exact prepared snapshot and ignores unrelated preparations", async () => {
    const a = plan("A"), b = plan("B", [a.record]), unrelated = plan("unrelated");
    for (const journal of [a, b, unrelated]) await prepare(journal);
    await storage.writeFile(receiptOf(keyOf(a.record)), '{"schema_version":1,"state":"comm');
    await completeL1Commit(storage, keyOf(b.record), b);
    expect((await readCommitJournal(storage, keyOf(a.record)))!.state).toBe("committed");
    expect((await readCommitJournal(storage, keyOf(unrelated.record)))!.state).toBe("prepared");
    expect(await storage.readFile(receiptOf(keyOf(unrelated.record)))).toBeNull();
    expect((await readAllMemoryRecords(baseDir, undefined, storage)).map((record) => record.id)).toEqual([b.record.id]);
  });

  it("does not use a different committed ancestor revision to justify a prepared snapshot", async () => {
    const a = plan("A"), b = plan("B", [a.record]); await prepare(a); await prepare(b);
    const different = { ...a, record: { ...a.record, updatedAt: "2026-11-07T00:00:00Z" } };
    await writeCommitJournal(storage, keyOf(a.record), { ...different, state: "committed" });
    await expect(completeL1Commit(storage, keyOf(b.record), b)).rejects.toThrow("ancestor_revision_mismatch");
    expect(await storage.readFile(receiptOf(keyOf(b.record)))).toBeNull();
  });

  it.each(["token", "duplicate", "conflict", "scope"])("rejects invalid CAS lineage: %s", async (invalid) => {
    const a = plan("A", [], invalid === "scope" ? { ...owner, teamId: "outside" } : owner);
    if (invalid === "conflict") a.state = "conflict";
    await prepare(a);
    const b = plan("B", [a.record]);
    if (invalid === "token") b.expected_targets[0].token = "0".repeat(64);
    if (invalid === "duplicate") b.expected_targets.push(b.expected_targets[0]);
    const spy = vi.spyOn(storage, "writeFile");
    await expect(completeL1Commit(storage, keyOf(b.record), b)).rejects.toThrow(
      invalid === "token" ? "commit_target_revision_mismatch" : invalid === "duplicate" ? "invalid_commit_targets"
        : invalid === "scope" ? "commit_lineage_out_of_scope" : "commit_lineage_conflict");
    expect(spy).not.toHaveBeenCalled();
  });

  it("propagates ancestor receipt failure and safely resumes without publishing the descendant early", async () => {
    const a = plan("A"), b = plan("B", [a.record]); await prepare(a); await prepare(b);
    const spy = vi.spyOn(storage, "writeFile").mockRejectedValueOnce(new Error("ancestor receipt failed"));
    await expect(completeL1Commit(storage, keyOf(b.record), b)).rejects.toThrow("ancestor receipt failed");
    expect(await storage.readFile(receiptOf(keyOf(b.record)))).toBeNull();
    spy.mockRestore();
    await completeL1Commit(storage, keyOf(b.record), b);
    expect((await readAllMemoryRecords(baseDir, undefined, storage)).map((record) => record.id)).toEqual([b.record.id]);
  });

  it("does not suppress a different revision or another owner's matching legacy ID", async () => {
    const original = plan("legacy").record;
    const { l1_commit: _commit, ...legacyMetadata } = original.metadata;
    const old = { ...original, metadata: legacyMetadata };
    const edited = { ...old, version: 9, metadata: { ...legacyMetadata, corrected: true } };
    const other = { ...old, teamId: "other-team" };
    for (const record of [old, edited, other]) await storage.appendFile("records/2026-11-06.jsonl", JSON.stringify(record) + "\n");
    const b = plan("B", [old]); await prepare(b); await completeL1Commit(storage, keyOf(b.record), b);
    const visible = await readAllMemoryRecords(baseDir, undefined, storage);
    expect(visible.map((record) => [record.id, record.teamId, record.version])).toEqual(expect.arrayContaining([
      [edited.id, owner.teamId, 9], [other.id, "other-team", old.version], [b.record.id, owner.teamId, b.record.version],
    ]));
    expect(visible).toHaveLength(3);
  });
});

describe("strict L1 archive reads used before mutation", () => {
  it("accepts the initial missing records directory in strict mode", async () => {
    expect(await readAllMemoryRecords(baseDir, undefined, storage, { strict: true })).toEqual([]);
    expect(await readMemoryRecords(owner.sessionKey, baseDir, undefined, undefined, { strict: true })).toEqual([]);
  });

  it.each(["directory", "shard", "missing-shard", "receipt"])("propagates %s I/O failure and keeps the old valid fact", async (failure) => {
    const old = (await write("old"))!;
    const originalRead = storage.readFile.bind(storage);
    if (failure === "directory") {
      vi.spyOn(storage, "readdirNames").mockRejectedValue(Object.assign(new Error("archive denied"), { code: "EACCES" }));
    } else {
      vi.spyOn(storage, "readFile").mockImplementation(async (key) => {
        const fail = failure === "receipt" ? key === receiptOf(keyOf(old)) : key.startsWith("records/");
        if (fail) {
          if (failure === "missing-shard") return null;
          throw new Error("archive denied");
        }
        return originalRead(key);
      });
    }
    await expect(readAllMemoryRecords(baseDir, undefined, storage, { strict: true })).rejects.toThrow();
    await expect(readMemoryRecords(owner.sessionKey, baseDir, undefined, storage, { strict: true })).rejects.toThrow();
    await expect(write("incoming", { decision: merge(old) })).rejects.toThrow("target_read_failed");
    vi.restoreAllMocks();
    expect((await readAllMemoryRecords(baseDir, undefined, storage, { strict: true })).map((record) => record.id)).toEqual([old.id]);
    const archive = await storage.readFile(`records/${old.createdAt.slice(0, 10)}.jsonl`);
    expect(archive!.trim().split("\n")).toHaveLength(1);
  });

  it("refuses a file-only replacement when the second scoped read fails, then retries safely", async () => {
    const old = (await write("old"))!;
    const list = storage.readdirNames.bind(storage);
    let reads = 0;
    const spy = vi.spyOn(storage, "readdirNames").mockImplementation(async (...args) => {
      if (++reads === 2) throw Object.assign(new Error("commit archive unavailable"), { code: "EIO" });
      return list(...args);
    });
    await expect(write("incoming", { decision: merge(old) })).rejects.toThrow("backend_commit_failed");
    spy.mockRestore();
    expect((await readAllMemoryRecords(baseDir, undefined, storage, { strict: true })).map((record) => record.id)).toEqual([old.id]);
    const retried = (await write("incoming", { decision: merge(old) }))!;
    expect((await readAllMemoryRecords(baseDir, undefined, storage, { strict: true })).map((record) => record.id)).toEqual([retried.id]);
    expect(retried.source_message_ids).toEqual(["incoming", "old"]);
  });
});
