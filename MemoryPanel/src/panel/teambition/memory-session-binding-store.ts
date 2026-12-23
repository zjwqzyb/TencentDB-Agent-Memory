import { createHash, randomUUID } from 'node:crypto';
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
import { withStoreFileLock } from './store-file-lock.js';

export type MemoryTaskSource = 'native' | 'teambition';

export interface MemorySessionBindingIdentity {
  instanceId: string;
  teamId: string;
  userId: string;
  agentId: string;
  sessionId: string;
}

export interface MemorySessionBindingRecord extends MemorySessionBindingIdentity {
  version: 1;
  taskId: string;
  taskSource: MemoryTaskSource;
  projectId: string | null;
  associationGeneration?: number;
  configurationRevision?: number;
  boundAt: string;
  lastSeenAt: string;
}

export interface MemorySessionBindingSaveInput extends MemorySessionBindingIdentity {
  taskId: string;
  taskSource: MemoryTaskSource;
  projectId: string | null;
  associationGeneration?: number;
  configurationRevision?: number;
  now: string;
}

export interface MemorySessionBindingStore {
  get(input: MemorySessionBindingIdentity): MemorySessionBindingRecord | null;
  save(input: MemorySessionBindingSaveInput): Promise<MemorySessionBindingRecord>;
}

interface BindingFile {
  version: 1;
  bindings: MemorySessionBindingRecord[];
}

function bindingKey(input: MemorySessionBindingIdentity): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        input.instanceId,
        input.teamId,
        input.userId,
        input.agentId,
        input.sessionId,
      ]),
    )
    .digest('hex');
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(value);
}

function isTime(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function optionalPositiveInteger(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 1;
}

function isBindingRecord(value: unknown): value is MemorySessionBindingRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Partial<MemorySessionBindingRecord>;
  return (
    record.version === 1 &&
    isId(record.instanceId) &&
    isId(record.teamId) &&
    isId(record.userId) &&
    isId(record.agentId) &&
    isId(record.sessionId) &&
    isId(record.taskId) &&
    (record.taskSource === 'native' || record.taskSource === 'teambition') &&
    (record.projectId === null || isId(record.projectId)) &&
    (record.associationGeneration === undefined ||
      optionalPositiveInteger(record.associationGeneration)) &&
    (record.configurationRevision === undefined ||
      optionalPositiveInteger(record.configurationRevision)) &&
    isTime(record.boundAt) &&
    isTime(record.lastSeenAt)
  );
}

/**
 * Server-side source identity for a Codex session that selected a task.
 *
 * The client supplies only identifiers. Panel writes the effective task source
 * after re-reading Teambition status, and chat-memory imports compare this
 * record with the live status before attributing new memory to the task.
 */
export class FileMemorySessionBindingStore implements MemorySessionBindingStore {
  private records = new Map<string, MemorySessionBindingRecord>();
  private fileState = 'missing';

  constructor(private readonly filePath: string) {
    this.load();
  }

  get(input: MemorySessionBindingIdentity): MemorySessionBindingRecord | null {
    this.refresh();
    const record = this.records.get(bindingKey(input));
    return record ? { ...record } : null;
  }

  async save(input: MemorySessionBindingSaveInput): Promise<MemorySessionBindingRecord> {
    const record: MemorySessionBindingRecord = {
      version: 1,
      instanceId: input.instanceId,
      teamId: input.teamId,
      userId: input.userId,
      agentId: input.agentId,
      sessionId: input.sessionId,
      taskId: input.taskId,
      taskSource: input.taskSource,
      projectId: input.projectId,
      ...(input.associationGeneration === undefined
        ? {}
        : { associationGeneration: input.associationGeneration }),
      ...(input.configurationRevision === undefined
        ? {}
        : { configurationRevision: input.configurationRevision }),
      boundAt: input.now,
      lastSeenAt: input.now,
    };
    if (!isBindingRecord(record)) {
      throw new Error('Memory session binding record is invalid');
    }
    return withStoreFileLock(this.filePath, `${this.filePath}.lock`, async () => {
      this.refresh();
      const updated = new Map(this.records);
      updated.set(bindingKey(input), record);
      this.flush(updated.values());
      this.load();
      return { ...record };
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
    if (state !== this.fileState) this.load();
  }

  private load(): void {
    this.records.clear();
    if (!existsSync(this.filePath)) {
      this.fileState = 'missing';
      return;
    }
    let parsed: Partial<BindingFile>;
    let nextState: string;
    try {
      const descriptor = openSync(this.filePath, 'r');
      try {
        const stats = fstatSync(descriptor, { bigint: true });
        nextState = `${stats.ino}:${stats.size}:${stats.mtimeNs}`;
        parsed = JSON.parse(readFileSync(descriptor, 'utf8')) as Partial<BindingFile>;
      } finally {
        closeSync(descriptor);
      }
    } catch {
      throw new Error(`invalid memory session binding store: ${this.filePath}`);
    }
    if (parsed.version !== 1 || !Array.isArray(parsed.bindings)) {
      throw new Error(`invalid memory session binding store: ${this.filePath}`);
    }
    for (const record of parsed.bindings) {
      if (!isBindingRecord(record) || this.records.has(bindingKey(record))) {
        throw new Error(`invalid memory session binding store: ${this.filePath}`);
      }
      this.records.set(bindingKey(record), Object.freeze({ ...record }));
    }
    this.fileState = nextState!;
  }

  private flush(records: Iterable<MemorySessionBindingRecord>): void {
    mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
    const temporaryPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    writeFileSync(
      temporaryPath,
      JSON.stringify({ version: 1, bindings: [...records] }, null, 2),
      { encoding: 'utf8', mode: 0o600 },
    );
    chmodSync(temporaryPath, 0o600);
    renameSync(temporaryPath, this.filePath);
  }
}
