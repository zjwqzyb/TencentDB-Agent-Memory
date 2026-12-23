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
import { PanelTeambitionError } from './contracts.js';
import { withStoreFileLock } from './store-file-lock.js';
import type {
  TeambitionChangeImpactConfirmationView,
  TeambitionChangePendingOperationRecord,
} from './change-impact.js';

interface ConfirmationFile {
  version: 1;
  confirmations: TeambitionChangeConfirmationRecord[];
}

export interface TeambitionChangeConfirmationRecord {
  key: string;
  confirmationId: string;
  requestId: string;
  instanceId: string;
  teamId: string;
  userId: string;
  projectId: string;
  reason: string | null;
  stateDigest: string;
  claimDigest: string;
  pendingDigest: string;
  pendingOperations: TeambitionChangePendingOperationRecord[];
  createdAt: string;
}

const REQUEST_ID = /^[a-zA-Z0-9_.:-]{1,200}$/;
const DIGEST = /^[0-9a-f]{64}$/;

export class FileTeambitionChangeConfirmationStore {
  private records = new Map<string, TeambitionChangeConfirmationRecord>();
  private fileState = 'missing';

  constructor(private readonly filePath: string) {
    this.reload();
  }

  async save(input: TeambitionChangeConfirmationRecord): Promise<TeambitionChangeConfirmationRecord> {
    if (!isRecord(input)) throw new Error('invalid Teambition change confirmation');
    return withStoreFileLock(this.filePath, `${this.filePath}.lock`, async () => {
      this.reload();
      const existing = this.records.get(input.key);
      if (existing) {
        if (!sameConfirmation(existing, input)) {
          throw new PanelTeambitionError('TB_REQUEST_ID_REUSED', 409);
        }
        return { ...existing };
      }
      const next = new Map(this.records);
      next.set(input.key, { ...input, pendingOperations: input.pendingOperations.map((item) => ({ ...item })) });
      const file: ConfirmationFile = {
        version: 1,
        confirmations: [...next.values()],
      };
      const temporaryPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
      mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
      writeFileSync(temporaryPath, JSON.stringify(file, null, 2), {
        encoding: 'utf8',
        mode: 0o600,
      });
      chmodSync(temporaryPath, 0o600);
      renameSync(temporaryPath, this.filePath);
      this.records = next;
      this.refreshFileState();
      return { ...input, pendingOperations: input.pendingOperations.map((item) => ({ ...item })) };
    });
  }

  get(requestId: string): TeambitionChangeConfirmationRecord | null {
    this.refresh();
    const record = [...this.records.values()].find((item) => item.requestId === requestId);
    return record ? viewRecord(record) : null;
  }

  getByConfirmationId(confirmationId: string): TeambitionChangeConfirmationRecord | null {
    this.refresh();
    const record = [...this.records.values()].find((item) => item.confirmationId === confirmationId);
    return record ? viewRecord(record) : null;
  }

  list(instanceId: string, teamId: string): TeambitionChangeConfirmationRecord[] {
    this.refresh();
    return [...this.records.values()]
      .filter((item) => item.instanceId === instanceId && item.teamId === teamId)
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
      .map(viewRecord);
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

  private refreshFileState(): void {
    const stats = statSync(this.filePath, { bigint: true });
    this.fileState = `${stats.ino}:${stats.size}:${stats.mtimeNs}`;
  }

  private reload(): void {
    this.records.clear();
    if (!existsSync(this.filePath)) {
      this.fileState = 'missing';
      return;
    }
    let parsed: ConfirmationFile;
    let nextState: string;
    const descriptor = openSync(this.filePath, 'r');
    try {
      const stats = fstatSync(descriptor, { bigint: true });
      nextState = `${stats.ino}:${stats.size}:${stats.mtimeNs}`;
      parsed = JSON.parse(readFileSync(descriptor, 'utf8')) as ConfirmationFile;
    } finally {
      closeSync(descriptor);
    }
    if (
      parsed.version !== 1 ||
      !Array.isArray(parsed.confirmations) ||
      !parsed.confirmations.every(isRecord)
    ) {
      throw new Error(`invalid Teambition change confirmation store: ${this.filePath}`);
    }
    const keys = new Set<string>();
    for (const record of parsed.confirmations) {
      if (keys.has(record.key)) {
        throw new Error(`invalid Teambition change confirmation store: ${this.filePath}`);
      }
      keys.add(record.key);
      this.records.set(record.key, { ...record });
    }
    this.fileState = nextState!;
  }
}

export function confirmationRecordKey(input: {
  instanceId: string;
  teamId: string;
  userId: string;
  requestId: string;
}): string {
  return createHash('sha256')
    .update(JSON.stringify([input.instanceId, input.teamId, input.userId, input.requestId]))
    .digest('hex');
}

export function confirmationView(record: TeambitionChangeConfirmationRecord): TeambitionChangeImpactConfirmationView {
  return {
    confirmation_id: record.confirmationId,
    request_id: record.requestId,
    instance_id: record.instanceId,
    team_id: record.teamId,
    user_id: record.userId,
    project_id: record.projectId,
    reason: record.reason,
    state_digest: record.stateDigest,
    claim_digest: record.claimDigest,
    pending_digest: record.pendingDigest,
    pending_operations: record.pendingOperations.map((item) => ({ ...item })),
    task_source_unchanged: true,
    confirmed_at: record.createdAt,
  };
}

function viewRecord(record: TeambitionChangeConfirmationRecord): TeambitionChangeConfirmationRecord {
  return {
    ...record,
    pendingOperations: record.pendingOperations.map((item) => ({ ...item })),
  };
}

function sameConfirmation(left: TeambitionChangeConfirmationRecord, right: TeambitionChangeConfirmationRecord): boolean {
  return (
    left.confirmationId === right.confirmationId &&
    left.requestId === right.requestId &&
    left.instanceId === right.instanceId &&
    left.teamId === right.teamId &&
    left.userId === right.userId &&
    left.projectId === right.projectId &&
    left.reason === right.reason &&
    left.stateDigest === right.stateDigest &&
    left.claimDigest === right.claimDigest &&
    left.pendingDigest === right.pendingDigest &&
    left.pendingOperations.length === right.pendingOperations.length &&
    left.pendingOperations.every((item, index) => {
      const other = right.pendingOperations[index]!;
      return item.request_id === other.request_id &&
        item.operation === other.operation &&
        item.task_id === other.task_id &&
        item.state === other.state;
    })
  );
}

function isRecord(value: unknown): value is TeambitionChangeConfirmationRecord {
  if (!value || typeof value !== 'object') return false;
  const record = value as Partial<TeambitionChangeConfirmationRecord>;
  return (
    typeof record.key === 'string' && DIGEST.test(record.key) &&
    typeof record.confirmationId === 'string' && DIGEST.test(record.confirmationId) &&
    typeof record.requestId === 'string' && REQUEST_ID.test(record.requestId) &&
    isId(record.instanceId) &&
    isId(record.teamId) &&
    isId(record.userId) &&
    isId(record.projectId) &&
    (record.reason === null || (typeof record.reason === 'string' && record.reason.trim().length > 0 && record.reason.length <= 500)) &&
    typeof record.stateDigest === 'string' && DIGEST.test(record.stateDigest) &&
    typeof record.claimDigest === 'string' && DIGEST.test(record.claimDigest) &&
    typeof record.pendingDigest === 'string' && DIGEST.test(record.pendingDigest) &&
    Array.isArray(record.pendingOperations) &&
    record.pendingOperations.every(isPendingOperation) &&
    isTime(record.createdAt)
  );
}

function isPendingOperation(value: unknown): value is TeambitionChangePendingOperationRecord {
  if (!value || typeof value !== 'object') return false;
  const item = value as Partial<TeambitionChangePendingOperationRecord>;
  return (
    typeof item.request_id === 'string' && REQUEST_ID.test(item.request_id) &&
    typeof item.operation === 'string' &&
    (item.task_id === null || isId(item.task_id)) &&
    (item.state === 'pending' || item.state === 'indeterminate')
  );
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 200 && !/\s/.test(value);
}

function isTime(value: unknown): value is string {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value));
}
