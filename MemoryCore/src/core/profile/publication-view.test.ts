import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { afterEach, beforeEach, expect, it } from "vitest";
import { StorageAdapter } from "../storage/adapter.js";
import { LocalStorageBackend } from "../storage/local-backend.js";
import { buildL0Provenance } from "../provenance/contract.js";
import { profileProvenanceKey } from "../scene/provenance-storage.js";
import { publicationStorageView } from "./publication-view.js";
import type { PublicationSnapshot } from "./publication.js";

let dir: string, base: StorageAdapter;
const isolation = { teamId: "team", agentId: "agent" };
const provenance = buildL0Provenance({ content: "fact", sourceIds: ["message"], messages: [{ id: "message", content: "fact", role: "user" }] });
const snapshot = (): PublicationSnapshot => ({ release_id: "release-one", documents: {
  "persona.md": { content: "published persona", provenance },
  "scene_blocks/a.md": { content: "published a", provenance },
  "scene_blocks/b.md": { content: "published b", provenance },
}, index: [{ filename: "a.md", summary: "a", created: "", updated: "", heat: 1 }] });
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "publication-view-"));
  base = new StorageAdapter(new LocalStorageBackend(dir));
  await base.writeFile("persona.md", "legacy persona");
  await base.writeFile("scene_blocks/legacy.md", "legacy scene");
  await base.writeFile("records/source.jsonl", "evidence");
});
afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }); });

it("pins content, index and runtime provenance even if the caller mutates its snapshot", async () => {
  const input = snapshot(), view = publicationStorageView(base, input, isolation);
  input.documents["persona.md"].content = "new release"; input.index.length = 0;
  expect(await view.readFile("persona.md")).toBe("published persona");
  expect(JSON.parse((await view.readFile(".metadata/scene_index.json"))!)).toHaveLength(1);
  expect(JSON.parse((await view.readFile(profileProvenanceKey("l3", "persona.md", isolation)))!).provenance).toEqual(provenance);
  expect(await view.readFile("scene_blocks/legacy.md")).toBeNull();
  expect(await view.readFile("records/source.jsonl")).toBe("evidence");
});
it("paginates one pinned release and never enumerates legacy files from a broad prefix", async () => {
  const view = publicationStorageView(base, snapshot());
  const first = await view.getBackend().listObjects("scene_blocks/", { maxKeys: 1 });
  const second = await view.getBackend().listObjects("scene_blocks/", { maxKeys: 1, marker: first.nextMarker });
  expect(first.entries.map(entry => entry.key)).toEqual(["scene_blocks/a.md"]);
  expect(first.total).toBe(2); expect(second.entries.map(entry => entry.key)).toEqual(["scene_blocks/b.md"]);
  expect(second.nextMarker).toBeUndefined();
  const all = await view.getBackend().listObjects("", { recursive: true });
  expect(all.entries.map(entry => entry.key)).toEqual(["persona.md", "records/source.jsonl", "scene_blocks/a.md", "scene_blocks/b.md"]);
});
it("withdrawal remains empty under direct reads and listings", async () => {
  const view = publicationStorageView(base, { release_id: null, documents: {}, index: [] });
  expect(await view.readFile("persona.md")).toBeNull();
  expect((await view.getBackend().listObjects("scene_blocks/")).entries).toEqual([]);
  expect((await view.getBackend().listObjects("", { recursive: true })).entries.map(entry => entry.key)).toEqual(["records/source.jsonl"]);
});
it("blocks profile mutation while retaining checkpoint and source operations", async () => {
  const view = publicationStorageView(base, snapshot());
  await expect(view.writeFile("persona.md", "bypass")).rejects.toThrow("VERSION_REQUIRED");
  await expect(view.writeFile("./persona.md", "bypass")).rejects.toThrow("PATH_NOT_ALLOWED");
  await expect(view.readFile("./scene_blocks/legacy.md")).rejects.toThrow("PATH_NOT_ALLOWED");
  await expect(view.getBackend().listObjects("./")).rejects.toThrow("PATH_NOT_ALLOWED");
  await expect(view.getBackend().appendObject("scene_blocks/a.md", "bypass")).rejects.toThrow("VERSION_REQUIRED");
  await expect(view.getBackend().deleteByPrefix("")).rejects.toThrow("VERSION_REQUIRED");
  await view.writeFile(".metadata/recall_checkpoint.json", "checkpoint");
  expect(await base.readFile(".metadata/recall_checkpoint.json")).toBe("checkpoint");
  expect(await view.getBackend().deleteByPrefix("records/")).toBe(1);
});
