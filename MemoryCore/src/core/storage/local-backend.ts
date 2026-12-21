/**
 * LocalStorageBackend — file-system based implementation of IStorageBackend.
 *
 * Used for local development and "free" mode where no COS is available.
 * Maps object keys to local file paths under a configurable root directory.
 */

import { mkdir, readdir, unlink, rm, lstat, realpath, open } from "node:fs/promises";
import { existsSync, constants } from "node:fs";
import { join, dirname, sep, resolve, relative } from "node:path";
import type {
  IStorageBackend,
  StorageObject,
  PutObjectOptions,
  ListObjectsOptions,
  ListResult,
  ListEntry,
  StorageLogger,
} from "./types.js";
import { pageEntries } from "./list-page.js";

const TAG = "[storage][local]";

export interface LocalStorageBackendOptions {
  /** Root directory for all stored files. */
  rootDir: string;
  /** Logger instance. */
  logger?: StorageLogger;
}

export class LocalStorageBackend implements IStorageBackend {
  readonly type = "local" as const;
  private readonly rootDir: string;
  private readonly logger?: StorageLogger;

  constructor(opts: LocalStorageBackendOptions | string) {
    if (typeof opts === "string") {
      // Backwards-compatible: accept plain string rootDir
      this.rootDir = opts;
    } else {
      this.rootDir = opts.rootDir;
      this.logger = opts.logger;
    }
  }

  /**
   * Resolve a storage key to an absolute filesystem path under rootDir.
   *
   * CR-6 fix (2026-05-19): rejects path-traversal attempts. Without this guard
   * a key containing "../" or absolute paths could read/write arbitrary files
   * on disk (e.g. getObject("../../../etc/passwd") would resolve outside
   * rootDir). Affects standalone mode where user-controllable fields like
   * instanceId / sceneName / sessionKey end up in the key.
   *
   * Rejected:
   * - Empty key
   * - Keys containing NUL (\0) — POSIX/Linux path terminator, can confuse
   *   downstream tooling (sqlite, file managers).
   * - Keys with leading "/" or "\" (absolute paths).
   * - Keys whose resolved path falls outside rootDir (../ traversal).
   */
  private resolvePath(key: string): string {
    if (!key || typeof key !== "string") {
      throw new Error(`Invalid storage key: ${JSON.stringify(key)}`);
    }
    if (key.includes("\0")) {
      throw new Error("Storage key must not contain NUL character");
    }
    if (key.startsWith("/") || key.startsWith("\\")) {
      throw new Error(`Storage key must be relative, got absolute: ${key}`);
    }

    // Normalize key separators to OS path separators
    const normalized = key.split("/").join(sep);

    // Compute the absolute resolved path; resolve() collapses ".." segments.
    const absRoot = resolve(this.rootDir);
    const absResolved = resolve(absRoot, normalized);

    // Ensure the resolved path stays inside rootDir. Append sep so that
    // a key like "../rootDir2/foo" (which resolves to a sibling directory
    // whose name happens to start with rootDir's name) is also rejected.
    const rootWithSep = absRoot.endsWith(sep) ? absRoot : absRoot + sep;
    if (absResolved !== absRoot && !absResolved.startsWith(rootWithSep)) {
      throw new Error(`Path traversal rejected: key "${key}" escapes rootDir`);
    }

    return absResolved;
  }

  /** Reject links in every key component, including Scoped/Composite prefixes. */
  private async protectedPath(key: string, createParents = false): Promise<string> {
    const candidate = this.resolvePath(key);
    const lexicalRoot = resolve(this.rootDir);
    if (createParents) await mkdir(lexicalRoot, { recursive: true });
    let root: string;
    try { root = await realpath(lexicalRoot); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return candidate;
      throw error;
    }
    const parts = relative(lexicalRoot, candidate).split(sep).filter(Boolean);
    let current = root;
    for (const part of parts) {
      current = join(current, part);
      try {
        if ((await lstat(current)).isSymbolicLink()) throw new Error("STORAGE_SYMLINK_NOT_ALLOWED");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        break;
      }
    }
    const file = join(root, ...parts);
    if (createParents) {
      await mkdir(dirname(file), { recursive: true });
      if (await realpath(dirname(file)) !== dirname(file)) throw new Error("STORAGE_SYMLINK_NOT_ALLOWED");
    }
    return file;
  }

  private async writeProtected(file: string, content: string | Buffer, append = false): Promise<void> {
    const handle = await open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW
      | (append ? constants.O_APPEND : constants.O_TRUNC), 0o600);
    try { await handle.writeFile(content); } finally { await handle.close(); }
  }

  async putObject(key: string, content: string | Buffer, opts?: PutObjectOptions): Promise<void> {
    const filePath = await this.protectedPath(key, true);
    const hasMeta = opts?.contentType || (opts?.metadata && Object.keys(opts.metadata).length > 0);
    const metaPath = hasMeta ? await this.protectedPath(key + ".meta.json", true) : undefined;

    const buf = typeof content === "string" ? Buffer.from(content, "utf-8") : content;
    await this.writeProtected(filePath, buf);

    // Store metadata as a sidecar .meta.json file if metadata is provided
    if (metaPath) {
      await this.writeProtected(metaPath, JSON.stringify({
        contentType: opts?.contentType,
        metadata: opts?.metadata,
      }));
    }

    this.logger?.debug?.(`${TAG} putObject: ${key} (${buf.length} bytes)`);
  }

  /**
   * Append content to the end of a file. CR-1 fix (2026-05-19): uses POSIX
   * fs.appendFile (with O_APPEND flag) which is atomic per call on local fs,
   * so concurrent appendObject calls to the same key do not race.
   */
  async appendObject(key: string, content: string | Buffer): Promise<void> {
    const filePath = await this.protectedPath(key, true);

    const buf = typeof content === "string" ? Buffer.from(content, "utf-8") : content;
    // fs.appendFile uses O_APPEND which provides POSIX atomic-append guarantees
    // for writes up to PIPE_BUF (4096 bytes on Linux). Larger writes may be
    // interleaved but never overwritten — each chunk lands at the end.
    await this.writeProtected(filePath, buf, true);

    this.logger?.debug?.(`${TAG} appendObject: ${key} (+${buf.length} bytes)`);
  }

  async getObject(key: string): Promise<StorageObject | null> {
    const filePath = await this.protectedPath(key);

    if (!existsSync(filePath)) {
      return null;
    }

    try {
      const handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
      let content: Buffer;
      let stats: Awaited<ReturnType<typeof handle.stat>>;
      try { content = await handle.readFile(); stats = await handle.stat(); } finally { await handle.close(); }

      // Try to read sidecar metadata
      let contentType: string | undefined;
      let metadata: Record<string, string> | undefined;
      const metaPath = filePath + ".meta.json";
      if (existsSync(metaPath)) {
        try {
          await this.protectedPath(key + ".meta.json");
          const metaHandle = await open(metaPath, constants.O_RDONLY | constants.O_NOFOLLOW);
          let metaRaw: string;
          try { metaRaw = await metaHandle.readFile("utf8"); } finally { await metaHandle.close(); }
          const meta = JSON.parse(metaRaw);
          contentType = meta.contentType;
          metadata = meta.metadata;
        } catch {
          // ignore corrupt meta file
        }
      }

      return {
        key,
        content,
        contentType,
        metadata,
        lastModified: stats.mtime,
        size: stats.size,
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return null;
      }
      throw err;
    }
  }

  async exists(key: string): Promise<boolean> {
    const filePath = await this.protectedPath(key);
    return existsSync(filePath);
  }

  /**
   * List objects under a key prefix, per the D9.2 contract
   * (see storage/__contract__/storage-backend.contract.ts).
   *
   * The prefix is a *string* prefix rather than a directory, so it is split
   * into the deepest enclosing directory plus a leading fragment of the entry
   * name: "scene_blocks/wo" lists "scene_blocks/" and keeps names starting
   * with "wo".
   */
  async listObjects(prefix: string, opts?: ListObjectsOptions): Promise<ListResult> {
    const recursive = opts?.recursive ?? false;

    const lastSlash = prefix.lastIndexOf("/");
    const dirKey = lastSlash >= 0 ? prefix.slice(0, lastSlash + 1) : "";
    const namePrefix = lastSlash >= 0 ? prefix.slice(lastSlash + 1) : prefix;
    const dirPath = dirKey ? await this.protectedPath(dirKey) : resolve(this.rootDir);

    if (!existsSync(dirPath)) {
      return { entries: [], total: 0 };
    }

    const allEntries: ListEntry[] = [];
    if (recursive) {
      await this.collectFiles(dirPath, dirKey, prefix, allEntries, 10_000);
    } else {
      await this.collectFolded(dirPath, dirKey, namePrefix, allEntries);
    }

    return pageEntries(allEntries, opts);
  }

  async deleteObject(key: string): Promise<void> {
    const filePath = await this.protectedPath(key);

    try {
      await unlink(filePath);
      // Also remove sidecar metadata if exists
      const metaPath = filePath + ".meta.json";
      if (existsSync(metaPath)) {
        await unlink(metaPath);
      }
      this.logger?.debug?.(`${TAG} deleteObject: ${key}`);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw err;
      }
      // Idempotent: ignore if file doesn't exist
    }
  }

  async deleteByPrefix(prefix: string): Promise<number> {
    const dirPath = await this.protectedPath(prefix);

    if (!existsSync(dirPath)) {
      return 0;
    }

    // Count files before deleting
    const entries: ListEntry[] = [];
    const dirKey = prefix.endsWith("/") ? prefix : `${prefix}/`;
    await this.collectFiles(dirPath, dirKey, dirKey, entries, Number.MAX_SAFE_INTEGER);
    const fileCount = entries.length;

    await rm(dirPath, { recursive: true, force: true });
    this.logger?.debug?.(`${TAG} deleteByPrefix: ${prefix} (${fileCount} files)`);

    return fileCount;
  }

  // ── Private helpers ──────────────────────────────────────

  /**
   * Non-recursive listing (D9.2-2): direct children whose name starts with
   * `namePrefix`; subdirectories collapse into a single trailing-slash entry
   * without being descended into.
   */
  private async collectFolded(
    dirPath: string,
    dirKey: string,
    namePrefix: string,
    entries: ListEntry[],
  ): Promise<void> {
    let items: string[];
    try {
      items = await readdir(dirPath);
    } catch {
      return;
    }

    for (const item of items) {
      if (item.endsWith(".meta.json")) continue;
      if (!item.startsWith(namePrefix)) continue;

      try {
        const stats = await lstat(join(dirPath, item));
        if (stats.isSymbolicLink()) continue;
        entries.push(stats.isDirectory()
          ? { key: `${dirKey}${item}/`, size: 0, lastModified: stats.mtime, isDirectory: true }
          : { key: `${dirKey}${item}`, size: stats.size, lastModified: stats.mtime, isDirectory: false });
      } catch {
        // skip inaccessible items
      }
    }
  }

  /**
   * Recursive listing (D9.2-3): files only. Descends a subdirectory only when
   * it can still contain keys matching `filterPrefix`.
   */
  private async collectFiles(
    dirPath: string,
    dirKey: string,
    filterPrefix: string,
    entries: ListEntry[],
    limit: number,
  ): Promise<void> {
    if (entries.length >= limit) return;

    let items: string[];
    try {
      items = await readdir(dirPath);
    } catch {
      return;
    }

    for (const item of items) {
      if (entries.length >= limit) break;
      if (item.endsWith(".meta.json")) continue;

      const fullPath = join(dirPath, item);
      const itemKey = `${dirKey}${item}`;

      try {
        const stats = await lstat(fullPath);
        if (stats.isSymbolicLink()) continue;

        if (stats.isDirectory()) {
          const subKey = `${itemKey}/`;
          if (subKey.startsWith(filterPrefix) || filterPrefix.startsWith(subKey)) {
            await this.collectFiles(fullPath, subKey, filterPrefix, entries, limit);
          }
        } else if (itemKey.startsWith(filterPrefix)) {
          entries.push({
            key: itemKey,
            size: stats.size,
            lastModified: stats.mtime,
            isDirectory: false,
          });
        }
      } catch {
        // skip inaccessible items
      }
    }
  }
}
