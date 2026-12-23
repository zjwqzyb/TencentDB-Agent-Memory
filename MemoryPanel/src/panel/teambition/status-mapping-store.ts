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
  teamId: string;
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

export type TeambitionStatusMappingRequestReplay =
  | { result: 'miss' }
  | { result: 'conflict' }
  | {
      result: 'applied';
      record: TeambitionStatusMappingRecord;
      previousRevision: number;
    }
  | {
      result: 'failed';
      errorCode: string;
      errorStatus: number;
      errorCallbackReason: string;
      errorDetails: Record<string, unknown> | null;
    };

interface TeambitionStatusMappingRequestRecord {
  requestId: string;
  instanceId: string;
  teamId: string;
  organizationId: string;
  projectId: string;
  memhubUserId: string;
  expectedRevision: number;
  statusMap: Record<string, TeambitionIssueStage>;
  result: 'applied' | 'failed';
  record: TeambitionStatusMappingRecord | null;
  revision: number;
  errorCode?: string;
  errorStatus?: number;
  errorCallbackReason?: string;
  errorDetails?: Record<string, unknown> | null;
  createdAt: string;
}

interface StatusMappingFile {
  version: 1;
  records: TeambitionStatusMappingRecord[];
  audits: TeambitionStatusMappingAuditRecord[];
  requests: TeambitionStatusMappingRequestRecord[];
  drafts?: TeambitionStatusMappingDraftRecord[];
  draftRequests?: TeambitionStatusMappingDraftRequestRecord[];
}

export interface TeambitionStatusMappingDraftRecord {
  instanceId: string;
  teamId: string;
  organizationId: string;
  projectId: string;
  statusMap: Record<string, TeambitionIssueStage>;
  requestId: string;
  revision: number;
  updatedAt: string;
}

export interface TeambitionStatusMappingDraftStoreResult {
  state: 'draft' | 'published';
  record: TeambitionStatusMappingRecord | TeambitionStatusMappingDraftRecord;
}

interface TeambitionStatusMappingDraftRequestRecord {
  requestId: string;
  instanceId: string;
  teamId: string;
  organizationId: string;
  projectId: string;
  statusMap: Record<string, TeambitionIssueStage>;
  result: 'draft';
  record: TeambitionStatusMappingDraftRecord;
  revision: number;
  createdAt: string;
}

/**
 * Status mappings shared by page-managed teams for one instance,
 * organization and project. Deployment-managed teams keep their own scope.
 */
export class FileTeambitionStatusMappingStore {
  private records = new Map<string, TeambitionStatusMappingRecord>();
  private audits: TeambitionStatusMappingAuditRecord[] = [];
  private requests = new Map<string, TeambitionStatusMappingRequestRecord>();
  private drafts = new Map<string, TeambitionStatusMappingDraftRecord>();
  private draftRequests = new Map<string, TeambitionStatusMappingDraftRequestRecord>();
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
    teamId: string,
    organizationId: string,
    projectId: string,
    requestId?: string,
  ): TeambitionStatusMappingAuditRecord[] {
    this.refresh();
    return this.audits
      .filter((audit) => (
        audit.instanceId === instanceId &&
        audit.teamId === teamId &&
        audit.organizationId === organizationId &&
        audit.projectId === projectId &&
        (requestId === undefined || audit.requestId === requestId)
      ))
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
      .map((audit) => ({ ...audit }));
  }

  getDraft(
    instanceId: string,
    teamId: string,
    organizationId: string,
    projectId: string,
  ): TeambitionStatusMappingDraftRecord | null {
    this.refresh();
    const record = this.drafts.get(draftKey(instanceId, teamId, organizationId, projectId));
    return record ? { ...record, statusMap: { ...record.statusMap } } : null;
  }

  getMigrationSnapshot(
    instanceId: string,
    teamId: string,
    organizationId: string,
    projectId: string,
  ): {
    published: TeambitionStatusMappingRecord | null;
    draft: TeambitionStatusMappingDraftRecord | null;
  } {
    this.refresh();
    const published = this.records.get(key(instanceId, organizationId, projectId)) ?? null;
    const draft = this.drafts.get(draftKey(instanceId, teamId, organizationId, projectId)) ?? null;
    return {
      published: published ? { ...published, statusMap: { ...published.statusMap } } : null,
      draft: draft ? { ...draft, statusMap: { ...draft.statusMap } } : null,
    };
  }

  async withMappingLock<T>(update: () => T | Promise<T>): Promise<T> {
    return withStoreFileLock(this.filePath, this.lockPath, update);
  }

  async stageDraft(input: {
    instanceId: string;
    teamId: string;
    organizationId: string;
    projectId: string;
    statusMap: Record<string, TeambitionIssueStage>;
    requestId: string;
    now: string;
  }): Promise<TeambitionStatusMappingDraftStoreResult> {
    return this.commit(() => {
      const target = draftKey(
        input.instanceId,
        input.teamId,
        input.organizationId,
        input.projectId,
      );
      const published = this.records.get(
        key(input.instanceId, input.organizationId, input.projectId),
      );
      if (published) {
        return {
          state: 'published',
          record: { ...published, statusMap: { ...published.statusMap } },
        };
      }

      const existingRequest = this.draftRequests.get(input.requestId);
      if (existingRequest) {
        if (!draftRequestMatches(existingRequest, input)) {
          throw new PanelTeambitionError('TB_REQUEST_CONFLICT', 409, 'request_failed');
        }
        return {
          state: 'draft',
          record: {
            ...existingRequest.record,
            statusMap: { ...existingRequest.record.statusMap },
          },
        };
      }

      const existingDraft = this.drafts.get(target) ?? null;
      const record: TeambitionStatusMappingDraftRecord = existingDraft
        ? {
            ...existingDraft,
            statusMap: { ...input.statusMap },
            requestId: input.requestId,
            updatedAt: input.now,
          }
        : {
            instanceId: input.instanceId,
            teamId: input.teamId,
            organizationId: input.organizationId,
            projectId: input.projectId,
            statusMap: { ...input.statusMap },
            requestId: input.requestId,
            revision: 1,
            updatedAt: input.now,
          };
      const request: TeambitionStatusMappingDraftRequestRecord = {
        requestId: input.requestId,
        instanceId: input.instanceId,
        teamId: input.teamId,
        organizationId: input.organizationId,
        projectId: input.projectId,
        statusMap: { ...input.statusMap },
        result: 'draft',
        record,
        revision: record.revision,
        createdAt: input.now,
      };

      this.drafts.set(target, record);
      this.draftRequests.set(input.requestId, request);
      return {
        state: 'draft',
        record: { ...record, statusMap: { ...record.statusMap } },
      };
    });
  }

  async publish(input: {
    instanceId: string;
    teamId: string;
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
        if (!requestMatches(existingRequest, input)) {
          throw new PanelTeambitionError('TB_REQUEST_CONFLICT', 409, 'request_failed');
        }
        if (existingRequest.result === 'failed') {
          throw requestError(existingRequest);
        }
        const existingRecord = existingRequest.record;
        if (!existingRecord) {
          throw new Error('invalid Teambition status mapping request');
        }
        return {
          record: { ...existingRecord, statusMap: { ...existingRecord.statusMap } },
          previousRevision: existingRecord.revision - 1,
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
        teamId: input.teamId,
        organizationId: input.organizationId,
        projectId: input.projectId,
        memhubUserId: input.memhubUserId,
        expectedRevision: input.expectedRevision,
        statusMap: { ...input.statusMap },
        result: 'applied',
        record,
        revision: record.revision,
        createdAt: input.now,
      };
      const audit: TeambitionStatusMappingAuditRecord = {
        requestId: input.requestId,
        instanceId: input.instanceId,
        teamId: input.teamId,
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
    teamId: string;
    organizationId: string;
    projectId: string;
    memhubUserId: string;
    requestId: string;
    expectedRevision: number;
    statusMap: Record<string, TeambitionIssueStage>;
    errorCode: string;
    errorStatus: number;
    errorCallbackReason: string;
    errorDetails: Record<string, unknown> | null;
    now: string;
  }): Promise<void> {
    await this.commit(() => {
      const existingRequest = this.requests.get(input.requestId);
      if (existingRequest && requestMatches(existingRequest, input)) {
        return;
      }
      const target = key(input.instanceId, input.organizationId, input.projectId);
      const current = this.records.get(target);
      const revision = current?.revision ?? 0;
      const errorCode = existingRequest ? 'TB_REQUEST_CONFLICT' : input.errorCode;
      if (!existingRequest) {
        this.requests.set(input.requestId, {
          requestId: input.requestId,
          instanceId: input.instanceId,
          teamId: input.teamId,
          organizationId: input.organizationId,
          projectId: input.projectId,
          memhubUserId: input.memhubUserId,
          expectedRevision: input.expectedRevision,
          statusMap: { ...input.statusMap },
          result: 'failed',
          record: null,
          revision,
          errorCode: input.errorCode,
          errorStatus: input.errorStatus,
          errorCallbackReason: input.errorCallbackReason,
          errorDetails: input.errorDetails,
          createdAt: input.now,
        });
      }
      this.audits.push({
        requestId: input.requestId,
        instanceId: input.instanceId,
        teamId: input.teamId,
        organizationId: input.organizationId,
        projectId: input.projectId,
        memhubUserId: input.memhubUserId,
        action: 'publish',
        beforeRevision: revision,
        afterRevision: revision,
        result: 'failed',
        errorCode,
        createdAt: input.now,
      });
    });
  }

  replay(input: {
    requestId: string;
    instanceId: string;
    teamId: string;
    organizationId: string;
    projectId: string;
    memhubUserId: string;
    expectedRevision: number;
    statusMap: Record<string, TeambitionIssueStage>;
  }): TeambitionStatusMappingRequestReplay {
    this.refresh();
    const request = this.requests.get(input.requestId);
    if (!request) return { result: 'miss' };
    if (!requestMatches(request, input)) return { result: 'conflict' };
    if (request.result === 'failed') {
      return {
        result: 'failed',
        errorCode: request.errorCode!,
        errorStatus: request.errorStatus!,
        errorCallbackReason: request.errorCallbackReason!,
        errorDetails: request.errorDetails ?? null,
      };
    }
    return {
      result: 'applied',
      record: { ...request.record!, statusMap: { ...request.record!.statusMap } },
      previousRevision: request.record!.revision - 1,
    };
  }

  private async commit<T>(change: () => T | Promise<T>): Promise<T> {
    return withStoreFileLock(this.filePath, this.lockPath, async () => {
      this.reload();
      const previousRecords = new Map(this.records);
      const previousAudits = [...this.audits];
      const previousRequests = new Map(this.requests);
      const previousDrafts = new Map(this.drafts);
      const previousDraftRequests = new Map(this.draftRequests);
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
            record: request.record
              ? { ...request.record, statusMap: { ...request.record.statusMap } }
              : null,
            statusMap: { ...request.statusMap },
            ...(request.errorDetails === undefined ? {} : { errorDetails: { ...request.errorDetails } }),
          })),
          drafts: [...this.drafts.values()].map((record) => ({
            ...record,
            statusMap: { ...record.statusMap },
          })),
          draftRequests: [...this.draftRequests.values()].map((request) => ({
            ...request,
            record: { ...request.record, statusMap: { ...request.record.statusMap } },
            statusMap: { ...request.statusMap },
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
        this.drafts = previousDrafts;
        this.draftRequests = previousDraftRequests;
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
    this.drafts.clear();
    this.draftRequests.clear();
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
    for (const draft of parsed.drafts ?? []) {
      this.drafts.set(
        draftKey(draft.instanceId, draft.teamId, draft.organizationId, draft.projectId),
        draft,
      );
    }
    for (const request of parsed.draftRequests ?? []) {
      this.draftRequests.set(request.requestId, request);
    }
    this.fileState = nextState;
  }
}

function key(instanceId: string, organizationId: string, projectId: string): string {
  return JSON.stringify([instanceId, organizationId, projectId]);
}

function draftKey(
  instanceId: string,
  teamId: string,
  organizationId: string,
  projectId: string,
): string {
  return JSON.stringify([instanceId, teamId, organizationId, projectId]);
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
  const draftKeys = new Set<string>();
  for (const draft of file.drafts ?? []) {
    if (
      !draft ||
      !ID.test(draft.instanceId) ||
      !ID.test(draft.teamId) ||
      !ID.test(draft.organizationId) ||
      !ID.test(draft.projectId) ||
      !ID.test(draft.requestId) ||
      !Number.isInteger(draft.revision) ||
      draft.revision < 1 ||
      !draft.statusMap ||
      typeof draft.statusMap !== 'object' ||
      Array.isArray(draft.statusMap) ||
      !TIME.test(draft.updatedAt)
    ) {
      throw new Error('invalid Teambition status mapping draft');
    }
    for (const [statusId, stage] of Object.entries(draft.statusMap)) {
      if (!ID.test(statusId) || !STAGES.has(stage)) {
        throw new Error('invalid Teambition status mapping draft');
      }
    }
    const currentDraftKey = draftKey(
      draft.instanceId,
      draft.teamId,
      draft.organizationId,
      draft.projectId,
    );
    if (draftKeys.has(currentDraftKey)) {
      throw new Error('duplicate Teambition status mapping draft');
    }
    draftKeys.add(currentDraftKey);
  }
  const draftRequestIds = new Set<string>();
  for (const request of file.draftRequests ?? []) {
    if (
      !request ||
      !ID.test(request.requestId) ||
      !ID.test(request.instanceId) ||
      !ID.test(request.teamId) ||
      !ID.test(request.organizationId) ||
      !ID.test(request.projectId) ||
      !request.statusMap ||
      typeof request.statusMap !== 'object' ||
      Array.isArray(request.statusMap) ||
      !Number.isInteger(request.revision) ||
      request.revision < 1 ||
      !TIME.test(request.createdAt) ||
      request.result !== 'draft' ||
      !request.record ||
      request.record.revision !== request.revision ||
      request.record.instanceId !== request.instanceId ||
      request.record.teamId !== request.teamId ||
      request.record.requestId !== request.requestId ||
      request.record.organizationId !== request.organizationId ||
      request.record.projectId !== request.projectId ||
      !sameStatusMap(request.record.statusMap, request.statusMap)
    ) {
      throw new Error('invalid Teambition status mapping draft request');
    }
    for (const [statusId, stage] of Object.entries(request.statusMap)) {
      if (!ID.test(statusId) || !STAGES.has(stage)) {
        throw new Error('invalid Teambition status mapping draft request');
      }
    }
    if (draftRequestIds.has(request.requestId)) {
      throw new Error('duplicate Teambition status mapping draft request');
    }
    draftRequestIds.add(request.requestId);
  }
  const requestIds = new Set<string>();
  for (const request of file.requests) {
    if (
      !request ||
      !ID.test(request.requestId) ||
      !ID.test(request.instanceId) ||
      !ID.test(request.teamId) ||
      !ID.test(request.organizationId) ||
      !ID.test(request.projectId) ||
      !ID.test(request.memhubUserId) ||
      !Number.isInteger(request.expectedRevision) ||
      request.expectedRevision < 0 ||
      !request.statusMap ||
      typeof request.statusMap !== 'object' ||
      Array.isArray(request.statusMap) ||
      !Number.isInteger(request.revision) ||
      request.revision < 0 ||
      !TIME.test(request.createdAt) ||
      (request.result !== 'applied' && request.result !== 'failed')
    ) {
      throw new Error('invalid Teambition status mapping request');
    }
    if (
      request.result === 'applied' &&
      (
        !request.record ||
        request.record.revision !== request.revision ||
        request.record.instanceId !== request.instanceId ||
        request.record.organizationId !== request.organizationId ||
        request.record.projectId !== request.projectId ||
        request.record.updatedByUserId !== request.memhubUserId ||
        !sameStatusMap(request.record.statusMap, request.statusMap)
      )
    ) {
      throw new Error('invalid Teambition status mapping request');
    }
    if (
      request.result === 'failed' && (
        request.record !== null ||
        !ID.test(request.errorCode ?? '') ||
        typeof request.errorStatus !== 'number' ||
        request.errorStatus < 400 ||
        request.errorStatus > 599 ||
        !ID.test(request.errorCallbackReason ?? '') ||
        request.errorDetails === undefined ||
        typeof request.errorDetails !== 'object' ||
        Array.isArray(request.errorDetails)
      )
    ) {
      throw new Error('invalid Teambition status mapping request');
    }
    for (const [statusId, stage] of Object.entries(request.statusMap)) {
      if (!ID.test(statusId) || !STAGES.has(stage)) {
        throw new Error('invalid Teambition status mapping request');
      }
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
    ID.test(audit.teamId) &&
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

function requestMatches(
  request: TeambitionStatusMappingRequestRecord,
  input: {
    instanceId: string;
    teamId: string;
    organizationId: string;
    projectId: string;
    memhubUserId: string;
    expectedRevision: number;
    statusMap: Record<string, TeambitionIssueStage>;
  },
): boolean {
  return (
    request.instanceId === input.instanceId &&
    request.teamId === input.teamId &&
    request.organizationId === input.organizationId &&
    request.projectId === input.projectId &&
    request.memhubUserId === input.memhubUserId &&
    request.expectedRevision === input.expectedRevision &&
    sameStatusMap(request.statusMap, input.statusMap)
  );
}

function draftRequestMatches(
  request: TeambitionStatusMappingDraftRequestRecord,
  input: {
    instanceId: string;
    teamId: string;
    organizationId: string;
    projectId: string;
    statusMap: Record<string, TeambitionIssueStage>;
  },
): boolean {
  return (
    request.instanceId === input.instanceId &&
    request.teamId === input.teamId &&
    request.organizationId === input.organizationId &&
    request.projectId === input.projectId &&
    sameStatusMap(request.statusMap, input.statusMap)
  );
}

function requestError(request: TeambitionStatusMappingRequestRecord): PanelTeambitionError {
  const { errorCode, errorStatus, errorCallbackReason, errorDetails } = request;
  if (
    !errorCode ||
    typeof errorStatus !== 'number' ||
    !errorCallbackReason
  ) {
    throw new Error('invalid Teambition status mapping request');
  }
  return new PanelTeambitionError(
    errorCode,
    errorStatus,
    errorCallbackReason,
    errorDetails ?? null,
  );
}

function sameStatusMap(
  left: Record<string, TeambitionIssueStage>,
  right: Record<string, TeambitionIssueStage>,
): boolean {
  const leftEntries = Object.entries(left).sort(([a], [b]) => a.localeCompare(b));
  const rightEntries = Object.entries(right).sort(([a], [b]) => a.localeCompare(b));
  return leftEntries.length === rightEntries.length &&
    leftEntries.every(([statusId, stage], index) => (
      rightEntries[index]?.[0] === statusId && rightEntries[index]?.[1] === stage
    ));
}
