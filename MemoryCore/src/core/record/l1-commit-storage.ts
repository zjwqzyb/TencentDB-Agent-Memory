import { constants } from "node:fs";
import { mkdir, open, lstat, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { MemoryRecord } from "./l1-writer.js";
import { StorageAdapter } from "../storage/adapter.js";
import { LocalStorageBackend } from "../storage/local-backend.js";
import { L1CommitError, l1Hash, l1Scope, l1RevisionToken, sameL1CommitRecord, type L1CommitJournal } from "./l1-commit.js";

const queues = new Map<string, Promise<void>>();
export function commitStorage(baseDir: string, storage?: StorageAdapter): StorageAdapter {
  return storage ?? new StorageAdapter(new LocalStorageBackend(baseDir));
}
export function commitJournalKey(scope: unknown, operationId: string): string {
  return `.metadata/l1-commits/${l1Hash(scope)}/${operationId}.json`;
}
export async function readCommitJournal(storage: StorageAdapter, key: string): Promise<L1CommitJournal | null> {
  if (!/^\.metadata\/l1-commits\/[a-f0-9]{64}\/[a-f0-9]{64}\.json$/.test(key)) throw new L1CommitError("invalid_journal_key");
  // Completion is a separate object: a torn receipt cannot destroy the prepared
  // record/predecessor archive needed to reconcile an acknowledged DB commit.
  const receipt = await storage.readFile(key.replace(/\.json$/, ".committed.json"));
  if (receipt) {
    try {
      const completed = JSON.parse(receipt) as L1CommitJournal;
      if (completed.schema_version === 1 && completed.state === "committed" && completed.record
        && commitJournalKey(completed.filter, completed.operation_id) === key
        && l1Hash(l1Scope(completed.record)) === l1Hash(completed.filter)
        && Array.isArray(completed.previous_records) && Array.isArray(completed.expected_targets)) return completed;
    } catch { /* Reconcile using the untouched prepared object. */ }
  }
  const raw = await storage.readFile(key);
  if (!raw) return null;
  const journal = JSON.parse(raw) as L1CommitJournal;
  if (journal.schema_version !== 1 || !journal.record || commitJournalKey(journal.filter, journal.operation_id) !== key
    || l1Hash(l1Scope(journal.record)) !== l1Hash(journal.filter) || !Array.isArray(journal.previous_records)
    || !Array.isArray(journal.expected_targets) || !["prepared", "committed", "conflict"].includes(journal.state)) {
    throw new L1CommitError("invalid_journal");
  }
  return journal;
}
export async function writeCommitJournal(storage: StorageAdapter, key: string, journal: L1CommitJournal): Promise<void> {
  await storage.writeFile(journal.state === "committed" ? key.replace(/\.json$/, ".committed.json") : key, JSON.stringify(journal));
}

function commitReference(record: MemoryRecord): { operation_id: string; journal_key: string } | null {
  const commit = record.metadata?.l1_commit as { operation_id?: string; journal_key?: string } | undefined;
  if (commit === undefined) return null; // Legacy predecessors have no receipt to complete.
  if (!commit || typeof commit.operation_id !== "string" || !/^[a-f0-9]{64}$/.test(commit.operation_id)
    || commit.journal_key !== commitJournalKey(l1Scope(record), commit.operation_id)) {
    throw new L1CommitError("invalid_commit_reference");
  }
  return { operation_id: commit.operation_id, journal_key: commit.journal_key };
}

/** Validate the snapshots actually compared by CAS, not merely their record IDs. */
function validateCommitProof(key: string, journal: L1CommitJournal): void {
  const commit = commitReference(journal.record);
  if (journal.schema_version !== 1 || !commit || commit.journal_key !== key || commit.operation_id !== journal.operation_id
    || l1Hash(l1Scope(journal.record)) !== l1Hash(journal.filter)
    || !Array.isArray(journal.previous_records) || !Array.isArray(journal.expected_targets)) {
    throw new L1CommitError("invalid_journal", journal.operation_id);
  }
  if (journal.state !== "prepared" && journal.state !== "committed") {
    throw new L1CommitError("commit_lineage_conflict", journal.operation_id);
  }
  const expected = new Map(journal.expected_targets.map((target) => [target.id, target.token]));
  const previousIds = new Set(journal.previous_records.map((record) => record.id));
  if (expected.size !== journal.expected_targets.length || previousIds.size !== journal.previous_records.length
    || expected.size !== previousIds.size) throw new L1CommitError("invalid_commit_targets", journal.operation_id);
  const scope = l1Scope(journal.record);
  for (const prior of journal.previous_records) {
    const previousScope = l1Scope(prior);
    if (["teamId", "userId", "agentId", "taskId"].some((field) =>
      scope[field as keyof typeof scope] !== previousScope[field as keyof typeof scope])) {
      throw new L1CommitError("commit_lineage_out_of_scope", journal.operation_id);
    }
    if (prior.id === journal.record.id || expected.get(prior.id) !== l1RevisionToken(prior)) {
      throw new L1CommitError("commit_target_revision_mismatch", journal.operation_id);
    }
  }
}

/**
 * Call only after the backend has acknowledged this exact replacement (or the
 * file-only writer has completed its locked revision checks). Successful CAS
 * proves that each exact predecessor revision existed in the backend, even if
 * its own receipt was lost. It does not prove a different prepared revision.
 * Validate the whole chain before writing any receipts, then complete ancestors
 * first. A read/write failure propagates; untouched prepared objects allow retry.
 */
export async function completeL1Commit(storage: StorageAdapter, key: string, journal: L1CommitJournal): Promise<void> {
  const visiting = new Set<string>();
  const visited = new Map<string, string>();
  const completion: Array<{ key: string; journal: L1CommitJournal }> = [];
  async function visit(currentKey: string, current: L1CommitJournal, root = false): Promise<void> {
    validateCommitProof(currentKey, current);
    const token = l1RevisionToken(current.record);
    if (visiting.has(currentKey)) throw new L1CommitError("commit_lineage_cycle", current.operation_id);
    const knownToken = visited.get(currentKey);
    if (knownToken !== undefined) {
      if (knownToken !== token) throw new L1CommitError("ancestor_revision_mismatch", current.operation_id);
      return;
    }
    visiting.add(currentKey);
    for (const prior of current.previous_records) {
      const reference = commitReference(prior);
      if (!reference) continue;
      const ancestor = await readCommitJournal(storage, reference.journal_key);
      if (!ancestor) throw new L1CommitError("ancestor_journal_missing", reference.operation_id);
      if (ancestor.operation_id !== reference.operation_id || l1RevisionToken(ancestor.record) !== l1RevisionToken(prior)) {
        throw new L1CommitError("ancestor_revision_mismatch", reference.operation_id);
      }
      await visit(reference.journal_key, ancestor);
    }
    visiting.delete(currentKey);
    visited.set(currentKey, token);
    // The root's input state is not a persisted receipt. Always write it, even
    // if the caller supplied an in-memory copy marked committed.
    if (root || current.state !== "committed") completion.push({ key: currentKey, journal: current });
  }
  await visit(key, journal, true);
  for (const entry of completion) await writeCommitJournal(storage, entry.key, { ...entry.journal, state: "committed" });
}

/** Same-process ordering plus an exclusive local lock for file-only writers.
 * An abandoned local lock fails visibly; it is never broken on a clock timeout.
 * Database-backed writers use the backend's cross-process transaction/CAS.
 */
export async function withL1CommitLock<T>(baseDir: string, fileOnly: boolean, callback: () => Promise<T>): Promise<T> {
  const key = resolve(baseDir);
  const prior = queues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const pending = new Promise<void>((r) => { release = r; });
  const tail = prior.then(() => pending);
  queues.set(key, tail);
  await prior;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  const dir = join(key, ".metadata");
  const lock = join(dir, "l1-commit.lock");
  try {
    if (fileOnly) {
      await mkdir(dir, { recursive: true });
      if ((await lstat(dir)).isSymbolicLink()) throw new L1CommitError("symlink_lock_directory");
      try {
        handle = await open(lock, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EEXIST") throw new L1CommitError("local_commit_lock_busy");
        throw err;
      }
      await handle.writeFile(JSON.stringify({ pid: process.pid, created_at: new Date().toISOString() }));
    }
    return await callback();
  } finally {
    try { if (handle) { await handle.close(); await unlink(lock); } }
    finally { release(); if (queues.get(key) === tail) queues.delete(key); }
  }
}

/** Keep history on disk while presenting only fully committed current versions. */
export async function committedL1Records(records: MemoryRecord[], storage: StorageAdapter, options: { strict?: boolean } = {}): Promise<MemoryRecord[]> {
  const journals = new Map<string, L1CommitJournal | null>();
  const active = new Map<string, MemoryRecord>();
  const superseded = new Set<string>();
  for (const record of records) {
    const commit = record.metadata?.l1_commit as { operation_id?: string; journal_key?: string } | undefined;
    if (commit) {
      try {
        if (!commit.journal_key) continue;
        if (!journals.has(commit.journal_key)) journals.set(commit.journal_key, await readCommitJournal(storage, commit.journal_key));
        const journal = journals.get(commit.journal_key);
        if (journal?.state !== "committed" || journal.operation_id !== commit.operation_id || !sameL1CommitRecord(journal.record, record)
          || l1RevisionToken(journal.record) !== l1RevisionToken(record)) continue;
        validateCommitProof(commit.journal_key, journal);
        for (const prior of journal.previous_records) superseded.add(`${l1Hash(l1Scope(prior))}:${prior.id}:${l1RevisionToken(prior)}`);
      } catch (err) {
        if (options.strict) throw err;
        continue;
      }
    }
    // Full ownership is part of the key: one team's ID never suppresses another.
    const identity = `${l1Hash(l1Scope(record))}:${record.id}`;
    const prior = active.get(identity);
    if (!prior || (record.version ?? 0) >= (prior.version ?? 0)) active.set(identity, record);
  }
  return [...active].filter(([key, record]) => !superseded.has(`${key}:${l1RevisionToken(record)}`)).map(([, record]) => record);
}
