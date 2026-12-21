import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { randomUUID, createHash } from "node:crypto";
import type { StorageAdapter } from "../storage/adapter.js";
import type { IMemoryStore } from "../store/types.js";

export class PublicationError extends Error {
  constructor(public readonly code: string, options?: ErrorOptions) { super(code, options); this.name = "PublicationError"; }
}

export interface PublicationStorage {
  read(): Promise<string | null>;
  compareAndSwap(expectedRevision: number, json: string): Promise<boolean>;
}

/** Shared store boundary: revision zero means absent, never a blind upsert. */
export function assertPublicationWrite(scope: string, expectedRevision: number, json: string): void {
  if (!scope || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || expectedRevision >= Number.MAX_SAFE_INTEGER) throw new PublicationError("PUBLICATION_INVALID_REVISION");
  if (Buffer.byteLength(json) > 8 * 1024 * 1024) throw new PublicationError("PUBLICATION_STATE_TOO_LARGE");
  const value = JSON.parse(json) as { revision?: unknown; scope?: unknown };
  if (!value || value.scope !== scope || value.revision !== expectedRevision + 1) throw new PublicationError("PUBLICATION_INVALID_STATE");
}

function publicationStorage(options: {
  dataDir: string; scope: string; storage?: StorageAdapter; store?: IMemoryStore;
}): PublicationStorage {
  const { store, scope, dataDir } = options;
  if (store?.readProfilePublication && store.compareAndSwapProfilePublication) {
    return {
      read: () => store.readProfilePublication!(scope),
      compareAndSwap: (revision, json) => {
        assertPublicationWrite(scope, revision, json);
        return store.compareAndSwapProfilePublication!(scope, revision, json);
      },
    };
  }
  // Never split authority between an unsupported database/object backend and
  // a host-local file that other processes/hosts cannot see.
  if (store || options.storage) {
    const unavailable = async (): Promise<never> => { throw new PublicationError("PROFILE_PUBLICATION_CAS_UNSUPPORTED"); };
    return { read: unavailable, compareAndSwap: unavailable };
  }
  const digest = createHash("sha256").update(scope).digest("hex");
  async function directory(create: boolean): Promise<string> {
    if (create) await fs.mkdir(dataDir, { recursive: true });
    let current = await fs.realpath(dataDir);
    for (const name of [".metadata", "publication"]) {
      current = path.join(current, name);
      if (create) await fs.mkdir(current, { recursive: true, mode: 0o700 });
      if (await fs.realpath(current) !== current) throw new PublicationError("PUBLICATION_SYMLINK_NOT_ALLOWED");
    }
    return current;
  }
  async function read(): Promise<string | null> {
    try {
      const filename = path.join(await directory(false), `${digest}.json`);
      const handle = await fs.open(filename, constants.O_RDONLY | constants.O_NOFOLLOW);
      try { return await handle.readFile("utf8"); } finally { await handle.close(); }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }
  return {
    read,
    async compareAndSwap(expectedRevision, json) {
      assertPublicationWrite(scope, expectedRevision, json);
      const dir = await directory(true);
      const filename = path.join(dir, `${digest}.json`);
      const lock = `${filename}.lock`;
      let lockHandle;
      for (let attempt = 0; !lockHandle && attempt < 250; attempt++) {
        try { lockHandle = await fs.open(lock, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          await delay(10);
        }
      }
      // Do not steal a lock based on mtime: a slow live writer may still own it.
      if (!lockHandle) throw new PublicationError("PUBLICATION_LOCK_UNAVAILABLE");
      const temporary = `${filename}.${randomUUID()}.tmp`;
      try {
        const raw = await read();
        const previous = raw === null ? null : JSON.parse(raw) as { revision: number; scope: string };
        if (previous && (previous.scope !== scope || !Number.isSafeInteger(previous.revision) || previous.revision < 1)) {
          throw new PublicationError("PUBLICATION_INVALID_STATE");
        }
        if ((previous?.revision ?? 0) !== expectedRevision) return false;
        const file = await fs.open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        try { await file.writeFile(json, "utf8"); await file.sync(); } finally { await file.close(); }
        await fs.rename(temporary, filename);
        const parent = await fs.open(dir, constants.O_RDONLY);
        try { await parent.sync(); } finally { await parent.close(); }
        return true;
      } finally {
        try { await fs.rm(temporary, { force: true }); }
        finally {
          try { await lockHandle.close(); }
          finally { await fs.unlink(lock); }
        }
      }
    },
  };
}

/** Preserve structured rejection codes while wrapping real I/O failures. */
export function createPublicationStorage(options: Parameters<typeof publicationStorage>[0]): PublicationStorage {
  const backend = publicationStorage(options);
  const run = async <T>(action: () => Promise<T>): Promise<T> => {
    try { return await action(); }
    catch (error) {
      if (error instanceof PublicationError) throw error;
      throw new PublicationError("PUBLICATION_STORAGE_UNAVAILABLE", { cause: error });
    }
  };
  return { read: () => run(() => backend.read()), compareAndSwap: (revision, json) => run(() => backend.compareAndSwap(revision, json)) };
}

export { createPublicationRepository } from "./publication.js";
export type { PublicationRepository, PublicationRepository as ProfilePublicationRepository } from "./publication.js";
