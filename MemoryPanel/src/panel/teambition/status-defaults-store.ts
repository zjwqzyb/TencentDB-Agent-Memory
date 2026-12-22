import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import type { TeambitionIssueStage } from './contracts.js';
import { withStoreFileLock } from './store-file-lock.js';

const STAGES = new Set(['backlog', 'todo', 'in_progress', 'in_review', 'done', 'cancelled']);
const ID = /^[^\s]{1,200}$/;
const TIME = /^\d{4}-\d{2}-\d{2}T/;

/** One team's default writeback status per stage, for the project it works in. */
export interface TeambitionStatusDefaultRecord {
  instanceId: string;
  teamId: string;
  projectId: string;
  defaults: Partial<Record<TeambitionIssueStage, string>>;
  updatedByUserId: string;
  updatedAt: string;
}

interface StatusDefaultsFile {
  version: 1;
  records: TeambitionStatusDefaultRecord[];
}

/**
 * Per-team default writeback statuses. Writers reload and merge under the
 * same interprocess lock as the other Teambition stores, so two teams on one
 * host never overwrite each other's record. A damaged file fails closed.
 */
export class FileTeambitionStatusDefaultsStore {
  private records = new Map<string, TeambitionStatusDefaultRecord>();
  private fileState = 'missing';
  private readonly lockPath: string;

  constructor(private readonly filePath: string) {
    this.lockPath = `${filePath}.lock`;
    this.reload();
  }

  get(instanceId: string, teamId: string): TeambitionStatusDefaultRecord | null {
    this.refresh();
    const record = this.records.get(key(instanceId, teamId));
    return record ? { ...record, defaults: { ...record.defaults } } : null;
  }

  /**
   * Sets one stage. A record for another project is replaced, because
   * defaults only make sense for the project they were chosen in.
   */
  async set(input: {
    instanceId: string;
    teamId: string;
    projectId: string;
    stage: TeambitionIssueStage;
    statusId: string;
    userId: string;
    now: string;
  }): Promise<TeambitionStatusDefaultRecord> {
    return this.commit(() => {
      const existing = this.records.get(key(input.instanceId, input.teamId));
      const base =
        existing && existing.projectId === input.projectId
          ? existing
          : {
              instanceId: input.instanceId,
              teamId: input.teamId,
              projectId: input.projectId,
              defaults: {},
            };
      const record: TeambitionStatusDefaultRecord = {
        ...base,
        defaults: { ...base.defaults, [input.stage]: input.statusId },
        updatedByUserId: input.userId,
        updatedAt: input.now,
      };
      this.records.set(key(input.instanceId, input.teamId), record);
      return record;
    });
  }

  async clear(input: {
    instanceId: string;
    teamId: string;
    stage: TeambitionIssueStage;
    userId: string;
    now: string;
  }): Promise<TeambitionStatusDefaultRecord | null> {
    return this.commit(() => {
      const existing = this.records.get(key(input.instanceId, input.teamId));
      if (!existing || existing.defaults[input.stage] === undefined) return null;
      const defaults = { ...existing.defaults };
      delete defaults[input.stage];
      const record: TeambitionStatusDefaultRecord = {
        ...existing,
        defaults,
        updatedByUserId: input.userId,
        updatedAt: input.now,
      };
      this.records.set(key(input.instanceId, input.teamId), record);
      return record;
    });
  }

  private async commit<T>(change: () => T): Promise<T> {
    return withStoreFileLock(this.filePath, this.lockPath, async () => {
      this.reload();
      const result = change();
      const file: StatusDefaultsFile = { version: 1, records: [...this.records.values()] };
      validateFile(file);
      const temporaryPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
      mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
      writeFileSync(temporaryPath, JSON.stringify(file, null, 2), { encoding: 'utf8', mode: 0o600 });
      chmodSync(temporaryPath, 0o600);
      renameSync(temporaryPath, this.filePath);
      return result;
    });
  }

  private refresh(): void {
    let state: string;
    try {
      const stats = statSync(this.filePath, { bigint: true });
      state = `${stats.ino}:${stats.size}:${stats.mtimeNs}`;
    } catch {
      state = 'missing';
    }
    if (state !== this.fileState) this.reload();
  }

  private reload(): void {
    this.records.clear();
    if (!existsSync(this.filePath)) {
      this.fileState = 'missing';
      return;
    }
    let parsed: StatusDefaultsFile;
    let nextState: string;
    const descriptor = openSync(this.filePath, 'r');
    try {
      const stats = fstatSync(descriptor, { bigint: true });
      nextState = `${stats.ino}:${stats.size}:${stats.mtimeNs}`;
      parsed = JSON.parse(readFileSync(descriptor, 'utf8')) as StatusDefaultsFile;
    } catch {
      throw new Error(`invalid Teambition status defaults store: ${this.filePath}`);
    } finally {
      closeSync(descriptor);
    }
    validateFile(parsed);
    for (const record of parsed.records) this.records.set(key(record.instanceId, record.teamId), record);
    this.fileState = nextState;
  }
}

function key(instanceId: string, teamId: string): string {
  return JSON.stringify([instanceId, teamId]);
}

function validateFile(file: StatusDefaultsFile): void {
  if (!file || file.version !== 1 || !Array.isArray(file.records)) {
    throw new Error('invalid Teambition status defaults store');
  }
  for (const record of file.records) {
    if (
      !record ||
      !ID.test(record.instanceId) ||
      !ID.test(record.teamId) ||
      !ID.test(record.projectId) ||
      !ID.test(record.updatedByUserId) ||
      !TIME.test(record.updatedAt) ||
      !record.defaults ||
      typeof record.defaults !== 'object' ||
      Object.entries(record.defaults).some(
        ([stage, statusId]) => !STAGES.has(stage) || typeof statusId !== 'string' || !ID.test(statusId),
      )
    ) {
      throw new Error('invalid Teambition status default record');
    }
  }
}
