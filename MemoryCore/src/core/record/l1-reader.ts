/**
 * L1 Memory Reader: reads persisted L1 memory records.
 *
 * Provides two data paths:
 *
 * 1. **SQLite** (preferred): `queryMemoryRecords()` — uses VectorStore's `queryL1Records()`
 *    with composite indexes on (session_key, updated_time) and (session_id, updated_time)
 *    for efficient session-scoped and time-range queries.
 *
 * 2. **JSONL** (fallback): `readMemoryRecords()` / `readAllMemoryRecords()` — reads from
 *    `records/YYYY-MM-DD.jsonl` files. Used when VectorStore is unavailable or degraded.
 */

import type { MemoryRecord, MemoryType } from "./l1-writer.js";
import type { IMemoryStore, L1RecordRow, L1QueryFilter } from "../store/types.js";
import type { StorageAdapter } from "../storage/adapter.js";
import { StoragePaths } from "../storage/types.js";
import { encodeMemoryMetadata, normalizeMemoryMetadata, sourceMessageIds } from "../provenance/contract.js";
import { commitStorage, committedL1Records } from "./l1-commit-storage.js";

// Re-export types that readers need
export type { MemoryRecord, MemoryType, EpisodicMetadata } from "./l1-writer.js";
export type { L1QueryFilter } from "../store/types.js";
import type { Logger } from "../types.js";

const TAG = "[memory-tdai] [l1-reader]";

export interface L1ReadOptions {
  /** Mutation callers must distinguish an unreadable archive from an empty one. */
  strict?: boolean;
}

// ============================
// SQLite-based queries (preferred)
// ============================

/**
 * Query L1 memory records from SQLite via VectorStore.
 *
 * This is the **preferred** read path — it uses the composite index
 * `idx_l1_session_updated(session_id, updated_time)` for efficient
 * session-scoped and time-range queries.
 *
 * All timestamps are UTC ISO 8601 (as stored by l1-writer's dual-write).
 *
 * Falls back to empty array if VectorStore is null or degraded.
 */
export async function queryMemoryRecords(
  vectorStore: IMemoryStore | null | undefined,
  filter?: L1QueryFilter,
  logger?: Logger,
): Promise<MemoryRecord[]> {
  if (!vectorStore) {
    logger?.warn(`${TAG} queryMemoryRecords: no VectorStore available, returning empty`);
    return [];
  }

  const rows = await vectorStore.queryL1Records(filter);
  return rows.map(rowToMemoryRecord);
}

/**
 * Convert a raw SQLite L1RecordRow to a MemoryRecord (same shape as JSONL records).
 */
function rowToMemoryRecord(row: L1RecordRow): MemoryRecord {
  const normalized = normalizeMemoryMetadata(row.metadata_json, row.content);
  const metadata = encodeMemoryMetadata(normalized, sourceMessageIds(normalized));

  // Reconstruct timestamps array from timestamp_start / timestamp_end
  const timestamps: string[] = [];
  if (row.timestamp_str) timestamps.push(row.timestamp_str);
  if (row.timestamp_start && row.timestamp_start !== row.timestamp_str) timestamps.push(row.timestamp_start);
  if (row.timestamp_end && row.timestamp_end !== row.timestamp_str && row.timestamp_end !== row.timestamp_start) {
    timestamps.push(row.timestamp_end);
  }

  return {
    id: row.record_id,
    content: row.content,
    type: row.type as MemoryType,
    priority: row.priority,
    scene_name: row.scene_name,
    source_message_ids: sourceMessageIds(metadata),
    metadata,
    timestamps,
    createdAt: row.created_time,
    updatedAt: row.updated_time,
    version: row.version ?? 0,
    sessionKey: row.session_key,
    sessionId: row.session_id,
    taskId: row.task_id,
    teamId: row.team_id,
    userId: row.user_id,
    agentId: row.agent_id,
  };
}

// ============================
// JSONL-based reads (fallback)
// ============================

/**
 * Read all memory records for a session from JSONL files.
 *
 * Current naming mode:
 * - Daily merged file: records/YYYY-MM-DD.jsonl (all sessions in one file)
 */
export async function readMemoryRecords(
  sessionKey: string,
  baseDir: string,
  logger?: Logger,
  storage?: StorageAdapter,
  options: L1ReadOptions = {},
): Promise<MemoryRecord[]> {
  // A replacement may live in a different authorized session. Compute global
  // visibility first so filtering cannot hide the receipt that retires this
  // session's predecessor. Only the final result is returned to the caller.
  const records = await readAllMemoryRecords(baseDir, logger, storage, options);
  return records.filter((record) => record.sessionKey === sessionKey);
}

/**
 * Read ALL memory records across all session JSONL files.
 */
export async function readAllMemoryRecords(
  baseDir: string,
  logger?: Logger,
  storage?: StorageAdapter,
  options: L1ReadOptions = {},
): Promise<MemoryRecord[]> {
  let files: string[];
  try {
    if (storage) {
      files = await storage.readdirNames(StoragePaths.recordsDir, ".jsonl");
    } else {
      const fs = await import("node:fs/promises");
      const path = await import("node:path");
      const recordsDir = path.default.join(baseDir, "records");
      files = (await fs.default.readdir(recordsDir)).filter((f: string) => f.endsWith(".jsonl"));
    }
  } catch (err) {
    if (options.strict && (err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    return [];
  }

  const allRecords: MemoryRecord[] = [];

  for (const file of files.sort()) {
    try {
      let raw: string | null;
      if (storage) {
        raw = await storage.readFile(`${StoragePaths.recordsDir}${file}`);
      } else {
        const fs = await import("node:fs/promises");
        const path = await import("node:path");
        raw = await fs.default.readFile(path.default.join(baseDir, "records", file), "utf-8");
      }
      if (raw === null && options.strict) throw new Error(`L1 listed archive is missing: ${file}`);
      if (!raw) continue;
      const lines = raw.split("\n").filter((line: string) => line.trim());
      for (const line of lines) {
        try {
          allRecords.push(normalizeRecord(JSON.parse(line) as MemoryRecord));
        } catch {
          logger?.warn?.(`${TAG} Skipping malformed JSONL line in ${file}`);
        }
      }
    } catch (err) {
      if (options.strict) throw err;
      logger?.warn?.(`${TAG} Failed to read ${file}`);
    }
  }

  allRecords.sort((a, b) => {
    const ta = a.updatedAt || a.createdAt || "";
    const tb = b.updatedAt || b.createdAt || "";
    return ta.localeCompare(tb);
  });

  return committedL1Records(allRecords, commitStorage(baseDir, storage), options);
}

// ============================
// Helpers
// ============================

function normalizeRecord(record: MemoryRecord): MemoryRecord {
  const normalized = normalizeMemoryMetadata(
    encodeMemoryMetadata(record.metadata, record.source_message_ids), record.content,
  );
  const metadata = encodeMemoryMetadata(normalized, sourceMessageIds(normalized));
  return { ...record, metadata, source_message_ids: sourceMessageIds(metadata) };
}

function sanitizeFilename(name: string): string {
  return name.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_");
}
