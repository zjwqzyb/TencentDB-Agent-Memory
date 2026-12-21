import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import type { StorageAdapter } from "../storage/adapter.js";
import { safeSceneFilename } from "./generation-workspace.js";

function assertProfileKey(key: string): void {
  if (key !== "persona.md" && !(key.startsWith("scene_blocks/") && safeSceneFilename(key.slice("scene_blocks/".length)))) {
    throw new Error("PROFILE_PATH_NOT_ALLOWED");
  }
}

async function localPath(dataDir: string, key: string, create: boolean): Promise<string> {
  assertProfileKey(key);
  const root = await fs.realpath(dataDir);
  const file = path.join(root, key);
  if (create) await fs.mkdir(path.dirname(file), { recursive: true });
  if (await fs.realpath(path.dirname(file)) !== path.dirname(file)) throw new Error("PROFILE_SYMLINK_NOT_ALLOWED");
  return file;
}

export async function readProfileDocument(dataDir: string, storage: StorageAdapter | undefined, key: string): Promise<string | null> {
  assertProfileKey(key);
  if (storage) return storage.readFile(key);
  try {
    const handle = await fs.open(await localPath(dataDir, key, false), constants.O_RDONLY | constants.O_NOFOLLOW);
    try { return await handle.readFile("utf8"); } finally { await handle.close(); }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

export async function writeProfileDocument(dataDir: string, storage: StorageAdapter | undefined, key: string, content: string): Promise<void> {
  assertProfileKey(key);
  if (storage) return storage.writeFile(key, content);
  const handle = await fs.open(await localPath(dataDir, key, true), constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o600);
  try { await handle.writeFile(content, "utf8"); } finally { await handle.close(); }
}
