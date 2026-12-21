import fs from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { CheckpointManager } from "./checkpoint.js";
import { StorageAdapter } from "../core/storage/adapter.js";
import { LocalStorageBackend } from "../core/storage/local-backend.js";

const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0)) await fs.rm(directory, { recursive: true, force: true });
});

async function fixture(storageMode: boolean) {
  const dataDir = await fs.mkdtemp(path.join(tmpdir(), "checkpoint-publication-"));
  directories.push(dataDir);
  const storage = storageMode ? new StorageAdapter(new LocalStorageBackend(dataDir)) : undefined;
  const manager = () => new CheckpointManager(dataDir, undefined, storage);
  return { checkpoint: manager(), concurrent: manager(), read: () => manager().read() };
}

describe.each([false, true])("publication checkpoint consumption (storage=%s)", storageMode => {
  it("consumes the captured request and count while retaining later memories and unrelated state", async () => {
    const f = await fixture(storageMode);
    await f.checkpoint.incrementMemoriesSincePersona(4);
    await f.checkpoint.incrementScenesProcessed();
    await f.checkpoint.setPersonaUpdateRequest("review the published evidence");
    const start = await f.checkpoint.read();
    await f.concurrent.incrementMemoriesSincePersona(7);

    await f.checkpoint.markPersonaGenerated(12, start);

    expect(await f.read()).toMatchObject({
      last_persona_at: 12, memories_since_last_persona: 7, total_memories_extracted: 11,
      scenes_processed: 1, request_persona_update: false, persona_update_reason: "",
    });
    expect((await f.read()).last_persona_time).not.toBe("");
    expect((await f.read()).persona_update_request_id).toBeUndefined();
  });

  it.each(["same reason", "changed reason"])("preserves a newer request with %s", async reason => {
    const f = await fixture(storageMode);
    await f.checkpoint.incrementMemoriesSincePersona(4);
    await f.checkpoint.setPersonaUpdateRequest("same reason");
    const start = await f.checkpoint.read();
    await f.concurrent.setPersonaUpdateRequest(reason);
    await f.concurrent.incrementMemoriesSincePersona(7);
    const newer = await f.concurrent.read();

    expect(start.persona_update_request_id).toEqual(expect.any(String));
    expect(newer.persona_update_request_id).not.toBe(start.persona_update_request_id);
    await f.checkpoint.markPersonaGenerated(12, start);

    expect(await f.read()).toMatchObject({
      memories_since_last_persona: 7, total_memories_extracted: 11,
      request_persona_update: true, persona_update_reason: reason,
      persona_update_request_id: newer.persona_update_request_id,
    });
  });

  it("preserves a request arriving after a snapshot with no pending request", async () => {
    const f = await fixture(storageMode);
    const start = await f.checkpoint.read();
    await f.concurrent.setPersonaUpdateRequest("new request");
    const newer = await f.concurrent.read();

    await f.checkpoint.markPersonaGenerated(3, start);

    expect(await f.read()).toMatchObject({
      request_persona_update: true, persona_update_reason: "new request",
      persona_update_request_id: newer.persona_update_request_id,
    });
  });

  it("requires the captured reason to match even when the request ID is unchanged", async () => {
    const f = await fixture(storageMode);
    await f.checkpoint.setPersonaUpdateRequest("original reason");
    const start = await f.checkpoint.read();
    await f.concurrent.write({ ...start, persona_update_reason: "amended reason" });

    await f.checkpoint.markPersonaGenerated(3, start);

    expect(await f.read()).toMatchObject({
      request_persona_update: true, persona_update_reason: "amended reason",
      persona_update_request_id: start.persona_update_request_id,
    });
  });

  it("does not acknowledge a request the supplied snapshot did not consume", async () => {
    const f = await fixture(storageMode);
    await f.checkpoint.setPersonaUpdateRequest("pending request");
    const start = await f.checkpoint.read();

    await f.checkpoint.markPersonaGenerated(3, { ...start, request_persona_update: false });

    expect(await f.read()).toMatchObject({
      request_persona_update: true, persona_update_reason: "pending request",
      persona_update_request_id: start.persona_update_request_id,
    });
  });

  it("accepts an old checkpoint without a request ID and consumes only its captured memories", async () => {
    const f = await fixture(storageMode);
    const old = { ...await f.checkpoint.read(), request_persona_update: true,
      persona_update_reason: "legacy request", memories_since_last_persona: 4, total_memories_extracted: 4 };
    expect(old.persona_update_request_id).toBeUndefined();
    await f.checkpoint.write(old);
    const start = await f.checkpoint.read();
    await f.concurrent.incrementMemoriesSincePersona(7);

    await f.checkpoint.markPersonaGenerated(3, start);

    expect(await f.read()).toMatchObject({
      request_persona_update: false, persona_update_reason: "", memories_since_last_persona: 7,
    });
  });

  it("preserves a newly identified request when consuming an older checkpoint without an ID", async () => {
    const f = await fixture(storageMode);
    await f.checkpoint.write({ ...await f.checkpoint.read(), request_persona_update: true, persona_update_reason: "same reason" });
    const start = await f.checkpoint.read();
    await f.concurrent.setPersonaUpdateRequest("same reason");
    const newer = await f.concurrent.read();

    await f.checkpoint.markPersonaGenerated(3, start);

    expect(newer.persona_update_request_id).toEqual(expect.any(String));
    expect(await f.read()).toMatchObject({ request_persona_update: true,
      persona_update_request_id: newer.persona_update_request_id });
  });

  it("clamps a counter already below the captured value to zero", async () => {
    const f = await fixture(storageMode);
    await f.checkpoint.incrementMemoriesSincePersona(4);
    const start = await f.checkpoint.read();
    await f.concurrent.write({ ...start, memories_since_last_persona: 2 });

    await f.checkpoint.markPersonaGenerated(3, start);

    expect((await f.read()).memories_since_last_persona).toBe(0);
  });

  it.each([false, true])("retains concurrent arrivals when completion is queued first=%s", async completeFirst => {
    const f = await fixture(storageMode);
    await f.checkpoint.incrementMemoriesSincePersona(4);
    await f.checkpoint.setPersonaUpdateRequest("same reason");
    const start = await f.checkpoint.read();
    const complete = () => f.checkpoint.markPersonaGenerated(3, start);
    const arrive = async () => {
      await f.concurrent.setPersonaUpdateRequest("same reason");
      await f.concurrent.incrementMemoriesSincePersona(7);
    };

    await Promise.all(completeFirst ? [complete(), arrive()] : [arrive(), complete()]);

    expect(await f.read()).toMatchObject({
      memories_since_last_persona: 7, total_memories_extracted: 11,
      request_persona_update: true, persona_update_reason: "same reason",
    });
    expect((await f.read()).persona_update_request_id).not.toBe(start.persona_update_request_id);
  });

  it("preserves the legacy unconditional completion behavior without a consumed snapshot", async () => {
    const f = await fixture(storageMode);
    await f.checkpoint.incrementMemoriesSincePersona(4);
    await f.checkpoint.setPersonaUpdateRequest("old caller");

    await f.checkpoint.markPersonaGenerated(3);

    expect(await f.read()).toMatchObject({ last_persona_at: 3, memories_since_last_persona: 0,
      request_persona_update: false, persona_update_reason: "" });
    expect((await f.read()).persona_update_request_id).toBeUndefined();
  });

  it("clears request identity explicitly and generates a fresh identity for another request", async () => {
    const f = await fixture(storageMode);
    await f.checkpoint.setPersonaUpdateRequest("same reason");
    const before = await f.checkpoint.read();
    await f.checkpoint.clearPersonaRequest();
    expect((await f.read()).persona_update_request_id).toBeUndefined();
    await f.checkpoint.setPersonaUpdateRequest("same reason");

    expect((await f.read()).persona_update_request_id).toEqual(expect.any(String));
    expect((await f.read()).persona_update_request_id).not.toBe(before.persona_update_request_id);
  });
});
