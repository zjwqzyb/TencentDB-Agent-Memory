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
import { PanelTeambitionError } from './contracts.js';
import { withStoreFileLock } from './store-file-lock.js';

const STAGES = new Set(['backlog', 'todo', 'in_progress', 'in_review', 'done', 'cancelled']);
const ID = /^[^\s]{1,200}$/;
const TIME = /^\d{4}-\d{2}-\d{2}T/;

export interface TeambitionStatusMappingRecord {
  instanceId: string;
  organizationId: string;
  projectId: string;
  revision: number;
  statusMap: Record<string, TeambitionIssueStage>;
  updatedByUserId: string;
  updatedAt: string;
}

export interface TeambitionStatusMappingAuditRecord {
  requestId: string;
  instanceId: string;
  organizationId: string;
  projectId: string;
  memhubUserId: string;
  action: 'publish';
  beforeRevision: number;
  afterRevision: number;
  result: 'applied' | 'failed';
  errorCode?: string;
  createdAt: string;
}

export interface TeambitionStatusMappingPublishStoreResult {
  record: TeambitionStatusMappingRecord;
  previousRevision: number;
}

interface TeambitionStatusMappingRequestRecord {
  requestId: string;
  instanceId: string;
  organizationId: string;
  projectId: string;
  memhubUserId: string;
  record: TeambitionStatusMappingRecord;
  createdAt: string;
}

interface StatusMappingFile {
  version: 1;
  records: TeambitionStatusMappingRecord[];
  audits: TeambitionStatusMappingAuditRecord[];
  requests: TeambitionStatusMappingRequestRecord[];
}

/**
 * Status mappings shared by page-managed teams for one instance,
 * organization and project. Deployment-managed teams keep their own scope.
 */
export class FileTeambitionStatusMappingStore {
  private records = new Map<string, TeambitionStatusMappingRecord>();
  private audits: TeambitionStatusMappingAuditRecord[] = [];
  private requests = new Map<string, TeambitionStatusMappingRequestRecord>();
  private fileState = 'missing';
  private readonly lockPath: string;

  constructor(private readonly filePath: string) {
    this.lockPath = `${filePath}.lock`;
    this.reload();
  }

  get(
    instanceId: string,
    organizationId: string,
    projectId: string,
  ): TeambitionStatusMappingRecord | null {
    this.refresh();
    const record = this.records.get(key(instanceId, organizationId, projectId));
    return record ? { ...record, statusMap: { ...record.statusMap } } : null;
  }

  auditsFor(
    instanceId: string,
    organizationId: string,
    projectId: string,
    requestId?: string,
  ): TeambitionStatusMappingAuditRecord[] {
    this.refresh();
    return this.audits
      .filter((audit) => (
        audit.instanceId === instanceId &&
        audit.organizationId === organizationId &&
        audit.projectId === projectId &&
        (requestId === undefined || audit.requestId === requestId)
      ))
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
      .map((audit) => ({ ...audit }));
  }

  async publish(input: {
    instanceId: string;
    organizationId: string;
    projectId: string;
    expectedRevision: number;
    statusMap: Record<string, TeambitionIssueStage>;
    memhubUserId: string;
    requestId: string;
    now: string;
  }): Promise<TeambitionStatusMappingPublishStoreResult> {
    return this.commit(async () => {
      const target = key(input.instanceId, input.organizationId, input.projectId);
      const existingRequest = this.requests.get(input.requestId);
      if (existingRequest) {
        const existingTarget = key(
          existingRequest.instanceId,
          existingRequest.organizationId,
          existingRequest.projectId,
        );
        if (existingTarget !== target) {
          throw new PanelTeambitionError('TB_REQUEST_CONFLICT', 409, 'request_failed');
        }
        return {
          record: { ...existingRequest.record, statusMap: { ...existingRequest.record.statusMap } },
          previousRevision: existingRequest.record.revision - 1,
        };
      }

      const current = this.records.get(target) ?? null;
      const currentRevision = current?.revision ?? 0;
      if (currentRevision !== input.expectedRevision) {
        throw new PanelTeambitionError('TB_STATUS_MAPPING_CHANGED', 409, 'request_failed', {
          current_revision: currentRevision,
        });
      }

      const record: TeambitionStatusMappingRecord = {
        instanceId: input.instanceId,
        organizationId: input.organizationId,
        projectId: input.projectId,
        revision: currentRevision + 1,
        statusMap: { ...input.statusMap },
        updatedByUserId: input.memhubUserId,
        updatedAt: input.now,
      };
      const request: TeambitionStatusMappingRequestRecord = {
        requestId: input.requestId,
        instanceId: input.instanceId,
        organizationId: input.organizationId,
        projectId: input.projectId,
        memhubUserId: input.memhubUserId,
        record,
        createdAt: input.now,
      };
      const audit: TeambitionStatusMappingAuditRecord = {
        requestId: input.requestId,
        instanceId: input.instanceId,
        organizationId: input.organizationId,
        projectId: input.projectId,
        memhubUserId: input.memhubUserId,
        action: 'publish',
        beforeRevision: currentRevision,
        afterRevision: record.revision,
        result: 'applied',
        createdAt: input.now,
      };

      this.records.set(target, record);
      this.requests.set(input.requestId, request);
      this.audits.push(audit);
      return {
        record: { ...record, statusMap: { ...record.statusMap } },
        previousRevision: currentRevision,
      };
    });
  }

  async appendFailure(input: {
    instanceId: string;
    organizationId: string;
    projectId: string;
    memhubUserId: string;
    requestId: string;
    errorCode: string;
    now: string;
  }): Promise<void> {
    await this.commit(() => {
      const current = this.records.get(key(input.instanceId, input.organizationId, input.projectId));
      const revision = current?.revision ?? 0;
      this.audits.push({
        requestId: input.requestId,
        instanceId: input.instanceId,
        organizationId: input.organizationId,
        projectId: input.projectId,
        memhubUserId: input.memhubUserId,
        action: 'publish',
        beforeRevision: revision,
        afterRevision: revision,
        result: 'failed',
        errorCode: input.errorCode,
        createdAt: input.now,
      });
    });
  }

  private async commit<T>(change: () => T | Promise<T>): Promise<T> {
    return withStoreFileLock(this.filePath, this.lockPath, async () => {
      this.reload();
      const previousRecords = new Map(this.records);
      const previousAudits = [...this.audits];
      const previousRequests = new Map(this.requests);
      try {
        const result = await change();
        const file: StatusMappingFile = {
          version: 1,
          records: [...this.records.values()].map((record) => ({
            ...record,
            statusMap: { ...record.statusMap },
          })),
          audits: this.audits.map((audit) => ({ ...audit })),
          requests: [...this.requests.values()].map((request) => ({
            ...request,
            record: { ...request.record, statusMap: { ...request.record.statusMap } },
          })),
        };
        validateFile(file);
        const temporaryPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
        mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
        writeFileSync(temporaryPath, JSON.stringify(file, null, 2), {
          encoding: 'utf8',
          mode: 0o600,
        });
        chmodSync(temporaryPath, 0o600);
        renameSync(temporaryPath, this.filePath);
        return result;
      } catch (err) {
        this.records = previousRecords;
        this.audits = previousAudits;
        this.requests = previousRequests;
        throw err;
      }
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
    this.audits = [];
    this.requests.clear();
    if (!existsSync(this.filePath)) {
      this.fileState = 'missing';
      return;
    }
    let parsed: StatusMappingFile;
    let nextState: string;
    const descriptor = openSync(this.filePath, 'r');
    try {
      const stats = fstatSync(descriptor, { bigint: true });
      nextState = `${stats.ino}:${stats.size}:${stats.mtimeNs}`;
      parsed = JSON.parse(readFileSync(descriptor, 'utf8')) as StatusMappingFile;
    } catch {
      throw new Error(`invalid Teambition status mapping store: ${this.filePath}`);
    } finally {
      closeSync(descriptor);
    }
    validateFile(parsed);
    for (const record of parsed.records) {
      this.records.set(key(record.instanceId, record.organizationId, record.projectId), record);
    }
    this.audits = parsed.audits.map((audit) => ({ ...audit }));
    for (const request of parsed.requests) {
      this.requests.set(request.requestId, request);
    }
    this.fileState = nextState;
  }
}

function key(instanceId: string, organizationId: string, projectId: string): string {
  return JSON.stringify([instanceId, organizationId, projectId]);
}

function validateFile(file: StatusMappingFile): void {
  if (!file || file.version !== 1 || !Array.isArray(file.records) || !Array.isArray(file.audits) || !Array.isArray(file.requests)) {
    throw new Error('invalid Teambition status mapping store');
  }
  const recordKeys = new Set<string>();
  for (const record of file.records) {
    if (
      !record ||
      !ID.test(record.instanceId) ||
      !ID.test(record.organizationId) ||
      !ID.test(record.projectId) ||
      !Number.isInteger(record.revision) ||
      record.revision < 1 ||
      !record.statusMap ||
      typeof record.statusMap !== 'object' ||
      Array.isArray(record.statusMap) ||
      !ID.test(record.updatedByUserId) ||
      !TIME.test(record.updatedAt)
    ) {
      throw new Error('invalid Teambition status mapping record');
    }
    for (const [statusId, stage] of Object.entries(record.statusMap)) {
      if (!ID.test(statusId) || !STAGES.has(stage)) {
        throw new Error('invalid Teambition status mapping record');
      }
    }
    const recordKey = key(record.instanceId, record.organizationId, record.projectId);
    if (recordKeys.has(recordKey)) throw new Error('duplicate Teambition status mapping record');
    recordKeys.add(recordKey);
  }
  for (const audit of file.audits) {
    if (!validateAudit(audit)) {
      throw new Error('invalid Teambition status mapping audit');
    }
  }
  const requestIds = new Set<string>();
  for (const request of file.requests) {
    if (
      !request ||
      !ID.test(request.requestId) ||
      !ID.test(request.instanceId) ||
      !ID.test(request.organizationId) ||
      !ID.test(request.projectId) ||
      !ID.test(request.memhubUserId) ||
      !TIME.test(request.createdAt) ||
      !request.record ||
      !Number.isInteger(request.record.revision) ||
      request.record.revision < 1
    ) {
      throw new Error('invalid Teambition status mapping request');
    }
    if (requestIds.has(request.requestId)) {
      throw new Error('duplicate Teambition status mapping request');
    }
    requestIds.add(request.requestId);
  }
}

function validateAudit(audit: TeambitionStatusMappingAuditRecord): boolean {
  return (
    !!audit &&
    ID.test(audit.requestId) &&
    ID.test(audit.instanceId) &&
    ID.test(audit.organizationId) &&
    ID.test(audit.projectId) &&
    ID.test(audit.memhubUserId) &&
    audit.action === 'publish' &&
    Number.isInteger(audit.beforeRevision) &&
    audit.beforeRevision >= 0 &&
    Number.isInteger(audit.afterRevision) &&
    audit.afterRevision >= 0 &&
    (audit.result === 'applied' || audit.result === 'failed') &&
    (audit.result !== 'failed' || (typeof audit.errorCode === 'string' && !!audit.errorCode)) &&
    (audit.result !== 'applied' || audit.errorCode === undefined) &&
    TIME.test(audit.createdAt)
  );
}
