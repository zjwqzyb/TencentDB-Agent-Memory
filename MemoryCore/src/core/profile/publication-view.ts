import { StorageAdapter } from "../storage/adapter.js";
import type { IStorageBackend, ListObjectsOptions, StorageObject, ListResult } from "../storage/types.js";
import { profileProvenanceKey } from "../scene/provenance-storage.js";
import type { ProfileIsolation } from "./profile-scope.js";
import type { PublicationSnapshot } from "./publication.js";

/** A request pins one complete release. No per-file mutable projection exists. */
export function publicationStorageView(base: StorageAdapter, snapshot: PublicationSnapshot, isolation?: ProfileIsolation): StorageAdapter {
  snapshot = structuredClone(snapshot);
  const metadata = new Map<string, string>();
  const checkKey = (key: string) => {
    if (typeof key !== "string" || key.startsWith("/") || key.includes("\\") || /[\u0000-\u001f]/.test(key)
      || key.split("/").some(part => part === "." || part === "..")) throw new Error("PUBLICATION_PATH_NOT_ALLOWED");
  };
  for (const [key, document] of Object.entries(snapshot.documents)) {
    const layer = key === "persona.md" ? "l3" : "l2";
    const filename = layer === "l3" ? key : key.slice("scene_blocks/".length);
    metadata.set(profileProvenanceKey(layer, filename, isolation), JSON.stringify({ provenance: document.provenance }));
  }
  const profileKey = (key: string) => key === "persona.md" || key.startsWith("scene_blocks/")
    || key === ".metadata/scene_index.json" || key.startsWith(".metadata/provenance/");
  const backend: IStorageBackend & { deriveSceneIndex(): Promise<typeof snapshot.index> } = {
    type: base.type,
    deriveSceneIndex: async () => structuredClone(snapshot.index),
    getObject: async (key): Promise<StorageObject | null> => {
      checkKey(key);
      const content = snapshot.documents[key]?.content ?? metadata.get(key)
        ?? (key === ".metadata/scene_index.json" ? JSON.stringify(snapshot.index) : undefined);
      if (content !== undefined) return { key, content: Buffer.from(content), size: Buffer.byteLength(content), lastModified: new Date(0) };
      return profileKey(key) ? null : base.getBackend().getObject(key);
    },
    exists: async (key) => !!(await backend.getObject(key)),
    listObjects: async (prefix, options?: ListObjectsOptions): Promise<ListResult> => {
      checkKey(prefix);
      const entries = Object.entries(snapshot.documents).filter(([key]) => key.startsWith(prefix))
        .map(([key, document]) => ({ key, size: Buffer.byteLength(document.content), lastModified: new Date(0), isDirectory: false }));
      if (!profileKey(prefix)) {
        let marker: string | undefined;
        do {
          const page = await base.getBackend().listObjects(prefix, { recursive: true, maxKeys: 1000, marker });
          entries.push(...page.entries.filter(entry => !profileKey(entry.key) && !entry.isDirectory));
          if (page.nextMarker && page.nextMarker === marker) throw new Error("PUBLICATION_LIST_PAGINATION_STALLED");
          marker = page.nextMarker;
        } while (marker);
      }
      const sorted = entries.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
      const filtered = options?.marker ? sorted.filter(entry => entry.key > options.marker!) : sorted;
      const selected = filtered.slice(0, options?.maxKeys ?? filtered.length);
      return { entries: selected, total: entries.length,
        ...(selected.length < filtered.length ? { nextMarker: selected.at(-1)?.key } : {}) };
    },
    putObject: async (key, content, opts) => {
      checkKey(key);
      if (profileKey(key)) throw new Error("PROFILE_PUBLICATION_VERSION_REQUIRED");
      return base.getBackend().putObject(key, content, opts);
    },
    appendObject: async (key, content) => {
      checkKey(key);
      if (profileKey(key)) throw new Error("PROFILE_PUBLICATION_VERSION_REQUIRED");
      return base.getBackend().appendObject(key, content);
    },
    deleteObject: async (key) => {
      checkKey(key);
      if (profileKey(key)) throw new Error("PROFILE_PUBLICATION_VERSION_REQUIRED");
      return base.getBackend().deleteObject(key);
    },
    deleteByPrefix: async (prefix) => {
      checkKey(prefix);
      if (profileKey(prefix) || ["persona.md", "scene_blocks/", ".metadata/scene_index.json", ".metadata/provenance/"].some(key => key.startsWith(prefix))) {
        throw new Error("PROFILE_PUBLICATION_VERSION_REQUIRED");
      }
      return base.getBackend().deleteByPrefix(prefix);
    },
  };
  return new StorageAdapter(backend);
}
