import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { MongoServerError } from "mongodb";
import { VectorStore } from "../store/sqlite/memory-store.js";
import { MongoMemoryStore } from "../store/mongodb/memory-store.js";
import type { MongoClientPool } from "../store/mongodb/client-pool.js";
import type { StorageAdapter } from "../storage/adapter.js";
import { buildL0Provenance } from "../provenance/contract.js";
import { createPublicationStorage } from "./publication-storage.js";
import { createPublicationRepository } from "./publication.js";

const directories: string[] = []; const stores: VectorStore[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const store of stores.splice(0)) store.close(); for (const dir of directories.splice(0)) await fs.rm(dir, { recursive: true, force: true }); });
async function directory() { const dir = await fs.mkdtemp(path.join(tmpdir(), "publication-storage-")); directories.push(dir); return dir; }
function sqlite(dataDir: string) { const store = new VectorStore(path.join(dataDir, "memory.db"), 0); stores.push(store); store.init(); expect(store.isDegraded()).toBe(false); return store; }
const json = (scope: string, revision: number, value = "next") => JSON.stringify({ scope, revision, value });

describe("profile publication atomic storage", () => {
  it.each(["local", "sqlite"])("%s implements create-only and revision CAS, survives reopen, and rejects malformed writes", async mode => {
    const dataDir = await directory(); const store = mode === "sqlite" ? sqlite(dataDir) : undefined;
    const backend = createPublicationStorage({ dataDir, store, scope: "scope" });
    expect(await backend.read()).toBeNull();
    expect(await backend.compareAndSwap(0, json("scope", 1))).toBe(true);
    expect(await backend.compareAndSwap(0, json("scope", 1, "loser"))).toBe(false);
    expect(await backend.compareAndSwap(1, json("scope", 2))).toBe(true);
    expect(await backend.compareAndSwap(1, json("scope", 2, "loser"))).toBe(false);
    await expect(backend.compareAndSwap(2, json("foreign", 3))).rejects.toMatchObject({ code: "PUBLICATION_INVALID_STATE" });
    await expect(backend.compareAndSwap(2, json("scope", 4))).rejects.toMatchObject({ code: "PUBLICATION_INVALID_STATE" });
    if (store) store.close();
    const reopened = createPublicationStorage({ dataDir, scope: "scope", store: store ? sqlite(dataDir) : undefined });
    expect(JSON.parse((await reopened.read())!).revision).toBe(2);
    expect(await createPublicationStorage({ dataDir, store: store ? sqlite(dataDir) : undefined, scope: "other" }).read()).toBeNull();
  });

  it("SQLite insertion/update failure preserves the prior state and throws", async () => {
    const dataDir = await directory(); const store = sqlite(dataDir); const backend = createPublicationStorage({ dataDir, store, scope: "scope" });
    await backend.compareAndSwap(0, json("scope", 1));
    store.getRawDb().exec("CREATE TRIGGER fail_publication BEFORE UPDATE ON profile_publications BEGIN SELECT RAISE(ABORT, 'injected write failure'); END");
    await expect(backend.compareAndSwap(1, json("scope", 2))).rejects.toMatchObject({ code: "PUBLICATION_STORAGE_UNAVAILABLE" });
    expect(await backend.read()).toBe(json("scope", 1));
    store.close(); await expect(backend.read()).rejects.toMatchObject({ code: "PUBLICATION_STORAGE_UNAVAILABLE" });
  });

  it("SQLite scope discovery enumerates only publication keys without parsing state JSON", async () => {
    const dataDir = await directory(); const store = sqlite(dataDir);
    expect(await store.listProfilePublicationScopes()).toEqual([]);
    await store.compareAndSwapProfilePublication("scope-b", 0, json("scope-b", 1));
    store.getRawDb().prepare("INSERT INTO profile_publications(scope,revision,state_json) VALUES(?,1,?)").run("scope-a", "{bad JSON");
    expect(await store.listProfilePublicationScopes()).toEqual(["scope-a", "scope-b"]);
    await expect(store.readProfilePublication("scope-a")).rejects.toThrow();
    store.close(); await expect(store.listProfilePublicationScopes()).rejects.toThrow("STORE_UNAVAILABLE");
  });

  it("local fault after atomic rename reconciles by request id and never publishes a partial state", async () => {
    const dataDir = await directory(); const repo = createPublicationRepository({ dataDir });
    const request = { request_id: "empty-result", base_release_id: null, documents: {}, sources: [] };
    const rename = fs.rename.bind(fs);
    const fault = vi.spyOn(fs, "rename").mockImplementationOnce(async (...args) => { await rename(...args); throw new Error("lost response after rename"); });
    await expect(repo.stage(request)).rejects.toMatchObject({ code: "PUBLICATION_STORAGE_UNAVAILABLE" }); fault.mockRestore();
    const candidate = await repo.stage(request);
    expect(candidate.request_id).toBe("empty-result"); expect((await repo.read())!.revision).toBe(1);
    expect(await repo.readSnapshot()).toBeUndefined();
    const files = await fs.readdir(path.join(dataDir, ".metadata", "publication"));
    expect(files).toHaveLength(1); expect(files[0]).toMatch(/\.json$/);
  });

  it("local failure before rename retains the prior state and cleans its lock and temp file", async () => {
    const dataDir = await directory(); const backend = createPublicationStorage({ dataDir, scope: "scope" });
    await backend.compareAndSwap(0, json("scope", 1));
    vi.spyOn(fs, "rename").mockRejectedValueOnce(new Error("rename failure"));
    await expect(backend.compareAndSwap(1, json("scope", 2))).rejects.toMatchObject({ code: "PUBLICATION_STORAGE_UNAVAILABLE" });
    expect(await backend.read()).toBe(json("scope", 1));
    expect(await backend.compareAndSwap(1, json("scope", 2))).toBe(true);
    expect((await fs.readdir(path.join(dataDir, ".metadata", "publication")))).toHaveLength(1);
  });

  it("local corrupt JSON and symlink state never become missing", async () => {
    const dataDir = await directory(); const repo = createPublicationRepository({ dataDir });
    await repo.stage({ request_id: "stage", base_release_id: null, documents: {}, sources: [] });
    const dir = path.join(dataDir, ".metadata", "publication"); const file = path.join(dir, (await fs.readdir(dir))[0]);
    await fs.writeFile(file, "{truncated");
    await expect(repo.readSnapshot()).rejects.toMatchObject({ code: "PUBLICATION_INVALID_STATE" });
    await fs.rm(file); const elsewhere = path.join(dataDir, "outside.json"); await fs.writeFile(elsewhere, "{}"); await fs.symlink(elsewhere, file);
    await expect(repo.readSnapshot()).rejects.toMatchObject({ code: "PUBLICATION_STORAGE_UNAVAILABLE" });
  });

  it("storage-only capability is rejected before any read or write", async () => {
    const fake = { readFile: vi.fn(), writeFile: vi.fn() };
    const backend = createPublicationStorage({ dataDir: "", scope: "scope", storage: fake as unknown as StorageAdapter });
    await expect(backend.read()).rejects.toMatchObject({ code: "PROFILE_PUBLICATION_CAS_UNSUPPORTED" });
    await expect(backend.compareAndSwap(0, json("scope", 1))).rejects.toMatchObject({ code: "PROFILE_PUBLICATION_CAS_UNSUPPORTED" });
    expect(fake.readFile).not.toHaveBeenCalled(); expect(fake.writeFile).not.toHaveBeenCalled();
  });
});

function mongo() {
  type Row = { _id: string; revision: number; state_json: string };
  const docs = new Map<string, Row>();
  const collection = {
    find: vi.fn(() => ({ sort: vi.fn(() => ({ toArray: async () => [...docs.keys()].sort().map(_id => ({ _id })) })) })),
    findOne: vi.fn(async (query: { _id: string }) => structuredClone(docs.get(query._id) ?? null)),
    insertOne: vi.fn(async (doc: Row) => { if (docs.has(doc._id)) throw new MongoServerError({ code: 11000, message: "duplicate scope" }); docs.set(doc._id, structuredClone(doc)); return { acknowledged: true }; }),
    updateOne: vi.fn(async (query: { _id: string; revision: number }, change: { $set: Partial<Row> }) => {
      const old = docs.get(query._id); const match = old?.revision === query.revision;
      if (match) docs.set(query._id, { ...old!, ...change.$set });
      return { acknowledged: true, matchedCount: match ? 1 : 0 };
    }),
  };
  const store = new MongoMemoryStore({ pool: {} as MongoClientPool,
    mongoConfig: { endpoint: "mongodb://fixture.invalid", database: "fixture", user: "fixture", password: "fixture" } });
  const db = { collection: vi.fn(() => collection) }; Object.assign(store, { db });
  return { store, collection, docs, db };
}

describe("Mongo single document publication adapter", () => {
  it("scope discovery projects only primary keys from the publication collection", async () => {
    const { store, collection, docs } = mongo();
    docs.set("scope-b", { _id: "scope-b", revision: 1, state_json: "{invalid" });
    docs.set("scope-a", { _id: "scope-a", revision: 1, state_json: "{invalid" });
    expect(await store.listProfilePublicationScopes()).toEqual(["scope-a", "scope-b"]);
    expect(collection.find).toHaveBeenCalledWith({}, { projection: { _id: 1 }, readConcern: { level: "majority" } });
  });
  it("uses majority writes and exact revision updates without needing multi-document transactions", async () => {
    const { store, collection, db } = mongo();
    expect(await store.readProfilePublication("scope")).toBeNull();
    expect(await store.compareAndSwapProfilePublication("scope", 0, json("scope", 1))).toBe(true);
    expect(await store.compareAndSwapProfilePublication("scope", 0, json("scope", 1, "loser"))).toBe(false);
    expect(await store.compareAndSwapProfilePublication("scope", 1, json("scope", 2))).toBe(true);
    expect(await store.compareAndSwapProfilePublication("scope", 1, json("scope", 2, "loser"))).toBe(false);
    expect(await store.readProfilePublication("scope")).toBe(json("scope", 2));
    expect(collection.updateOne).toHaveBeenCalledWith({ _id: "scope", revision: 1 },
      { $set: { revision: 2, state_json: json("scope", 2) } }, { writeConcern: { w: "majority" } });
    expect(collection.findOne).toHaveBeenLastCalledWith({ _id: "scope" }, { readConcern: { level: "majority" } });
    expect(db.collection).toHaveBeenCalledWith("profile_publications");
  });

  it("propagates real read errors, unknown writes and unacknowledged outcomes", async () => {
    const { store, collection } = mongo();
    collection.findOne.mockRejectedValueOnce(new Error("read failed")); await expect(store.readProfilePublication("scope")).rejects.toThrow("read failed");
    collection.insertOne.mockRejectedValueOnce(new Error("unknown write outcome"));
    await expect(store.compareAndSwapProfilePublication("scope", 0, json("scope", 1))).rejects.toThrow("unknown write outcome");
    collection.insertOne.mockResolvedValueOnce({ acknowledged: false });
    await expect(store.compareAndSwapProfilePublication("scope", 0, json("scope", 1))).rejects.toThrow("UNACKNOWLEDGED");
    collection.updateOne.mockResolvedValueOnce({ acknowledged: false, matchedCount: 0 });
    await expect(store.compareAndSwapProfilePublication("scope", 1, json("scope", 2))).rejects.toThrow("UNACKNOWLEDGED");
  });
});

describe("independent process publication writers", () => {
  it.each(["local", "sqlite"])("%s allows exactly one complete published head for one expected revision", async mode => {
    const dataDir = await directory(); const store = mode === "sqlite" ? sqlite(dataDir) : undefined;
    const isolation = { teamId: "team", agentId: "agent" };
    const repo = createPublicationRepository({ dataDir, store, isolation });
    const candidateIds: string[] = [];
    for (const label of ["甲", "乙"]) {
      const content = `项目${label}的负责人是李明。`;
      const provenance = buildL0Provenance({ content, sourceIds: ["message"], messages: [{ id: "message", role: "user", content }], context: { team_id: "team", agent_id: "agent" }, proposal: { claim_type: "observed_fact" } });
      const candidate = await repo.stage({ request_id: `stage-${label}`, base_release_id: null, documents: { "persona.md": { content, provenance } }, sources: [{ id: "fact", content, provenance }] });
      candidateIds.push(candidate.id);
      await repo.transition({ request_id: `validate-${label}`, candidate_id: candidate.id, expected_revision: (await repo.read())!.revision, action: "validate", actor_user_id: "owner", reason: "review" });
    }
    const expected = (await repo.read())!.revision;
    const code = `
      import { createPublicationRepository } from ${JSON.stringify(new URL("./publication.ts", import.meta.url).href)};
      import { VectorStore } from ${JSON.stringify(new URL("../store/sqlite/memory-store.ts", import.meta.url).href)};
      const [mode, dataDir, candidate_id, revision, request_id] = process.argv.slice(1);
      const store = mode === "sqlite" ? new VectorStore(dataDir + "/memory.db", 0) : undefined;
      store?.init();
      const repo = createPublicationRepository({dataDir, store, isolation:{teamId:"team",agentId:"agent"}});
      await repo.read(); process.send({ready:true});
      await new Promise(resolve => process.once("message", resolve));
      try { const state = await repo.transition({request_id, candidate_id, expected_revision:Number(revision), action:"publish",actor_user_id:"owner",reason:"review"}); process.send({result:"committed",revision:state.revision}); }
      catch(error) { process.send({result:error.code ?? error.message}); }
      finally { store?.close(); process.disconnect(); }
    `;
    const workers = candidateIds.map((candidateId, i) => {
      const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code, mode, dataDir, candidateId, String(expected), `publish-${i}`],
        { cwd: path.resolve(import.meta.dirname, "../../.."), stdio: ["ignore", "pipe", "pipe", "ipc"] });
      let stderr = ""; child.stderr!.on("data", chunk => { stderr += chunk; });
      let result: { result: string } | undefined;
      const ready = new Promise<void>((resolve, reject) => {
        child.on("error", reject); child.on("message", message => { if ((message as { ready?: boolean }).ready) resolve(); else result = message as { result: string }; });
        child.on("exit", code => { if (code) reject(new Error(stderr)); });
      });
      const done = new Promise<{ result: string }>((resolve, reject) => { child.on("error", reject); child.on("exit", code => { if (code || !result) reject(new Error(stderr || "worker missing result")); else resolve(result); }); });
      return { child, ready, done };
    });
    try {
      await Promise.all(workers.map(worker => worker.ready)); workers.forEach(worker => worker.child.send("go"));
      const results = await Promise.all(workers.map(worker => worker.done));
      expect(results.map(result => result.result).sort()).toEqual(["PUBLICATION_REVISION_CONFLICT", "committed"]);
      const state = (await repo.read())!;
      expect(state.revision).toBe(expected + 1); expect(Object.keys(state.releases)).toHaveLength(1);
      const snapshot = (await repo.readSnapshot())!;
      expect(snapshot.release_id).toBe(state.active_release_id); expect(Object.keys(snapshot.documents)).toEqual(["persona.md"]);
      expect(snapshot.documents["persona.md"].provenance.content_sha256).toBeTruthy();
    } finally { workers.forEach(worker => { if (worker.child.exitCode === null) worker.child.kill(); }); }
  });
});
