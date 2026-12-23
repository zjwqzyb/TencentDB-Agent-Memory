import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type {
  TeambitionAcceptanceRecord,
  TeambitionAttachmentRecord,
  TeambitionClaimRecord,
  TeambitionLocalDescription,
  TeambitionOperationReceipt,
  TeambitionSessionRecord,
  TeambitionWorkItemRecord,
} from './contracts.js';
import type { TeambitionBindingRecord } from './binding-store.js';

const TASK_ID = /^task-tb-[0-9a-f]{32}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const STAGES = new Set(['backlog', 'todo', 'in_progress', 'in_review', 'done', 'cancelled']);
const KINDS = new Set(['spec', 'enhancement', 'bug']);
const TRIAGES = new Set([
  'needs-triage',
  'needs-info',
  'ready-for-agent',
  'ready-for-human',
  'wontfix',
]);
const WRITEBACK = new Set(['applied', 'disabled', 'failed', 'indeterminate']);
const ATTACHMENT_STATE = new Set(['applied', 'disabled', 'indeterminate']);
const OPERATION_STATE = new Set(['pending', 'applied', 'indeterminate', 'failed']);
const EXECUTOR_ASSIGNMENT_STATE = new Set([
  'applied',
  'already_assigned',
  'conflict',
  'skipped',
  'failed',
  'indeterminate',
]);

interface CollaborationFile {
  version: 1;
  workItems: TeambitionWorkItemRecord[];
  claims: TeambitionClaimRecord[];
  acceptances: TeambitionAcceptanceRecord[];
  operations: TeambitionOperationReceipt[];
  sessions: TeambitionSessionRecord[];
  attachments: TeambitionAttachmentRecord[];
  localDescriptions: TeambitionLocalDescription[];
}

/**
 * Memhub-side collaboration records for Teambition tasks.
 *
 * The binding store remains identifiers-only. This store holds the Agent work
 * item, claims, acceptances, session links and write receipts. Operation
 * receipts deliberately exclude titles, bodies, comments, evidence and request
 * payloads; they keep identifiers, a digest and an outcome only.
 *
 * Single-process and single-host, like the grant and binding stores. Every
 * mutation replaces the file atomically after validating the full record set,
 * so a damaged file fails closed and is never overwritten.
 */
export class FileTeambitionCollaborationStore {
  private workItems = new Map<string, TeambitionWorkItemRecord>();
  private claims = new Map<string, TeambitionClaimRecord[]>();
  private acceptances = new Map<string, TeambitionAcceptanceRecord[]>();
  private operations = new Map<string, TeambitionOperationReceipt>();
  private sessions = new Map<string, TeambitionSessionRecord>();
  private attachments = new Map<string, TeambitionAttachmentRecord[]>();
  private localDescriptions = new Map<string, TeambitionLocalDescription>();

  constructor(private readonly filePath: string) {
    this.load();
  }

  getWorkItem(taskId: string): TeambitionWorkItemRecord | null {
    return this.workItems.get(taskId) ?? null;
  }

  saveWorkItem(record: TeambitionWorkItemRecord): void {
    if (!isWorkItem(record)) throw new Error('invalid Teambition work item');
    const next = new Map(this.workItems);
    next.set(record.taskId, record);
    this.commit({ workItems: next });
  }

  getClaims(taskId: string): TeambitionClaimRecord[] {
    return (this.claims.get(taskId) ?? []).map((claim) => ({ ...claim }));
  }

  saveClaims(taskId: string, claims: TeambitionClaimRecord[]): void {
    if (!claims.every((claim) => isClaim(claim) && claim.taskId === taskId)) {
      throw new Error('invalid Teambition claim');
    }
    const next = new Map(this.claims);
    if (claims.length) next.set(taskId, claims.map((claim) => ({ ...claim })));
    else next.delete(taskId);
    this.commit({ claims: next });
  }

  getAcceptances(taskId: string): TeambitionAcceptanceRecord[] {
    return (this.acceptances.get(taskId) ?? []).map((record) => ({ ...record }));
  }

  saveAcceptances(taskId: string, records: TeambitionAcceptanceRecord[]): void {
    if (!records.every((record) => isAcceptance(record) && record.taskId === taskId)) {
      throw new Error('invalid Teambition acceptance');
    }
    const next = new Map(this.acceptances);
    if (records.length) next.set(taskId, records.map((record) => ({ ...record })));
    else next.delete(taskId);
    this.commit({ acceptances: next });
  }

  getOperation(key: string): TeambitionOperationReceipt | null {
    const receipt = this.operations.get(key);
    return receipt ? { ...receipt } : null;
  }

  saveOperation(receipt: TeambitionOperationReceipt): void {
    if (!isOperation(receipt)) throw new Error('invalid Teambition operation receipt');
    const next = new Map(this.operations);
    next.set(receipt.key, { ...receipt });
    this.commit({ operations: next });
  }

  listOperations(taskId: string): TeambitionOperationReceipt[] {
    return [...this.operations.values()]
      .filter((receipt) => receipt.taskId === taskId)
      .map((receipt) => ({ ...receipt }))
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }

  getSession(key: string): TeambitionSessionRecord | null {
    const record = this.sessions.get(key);
    return record ? { ...record } : null;
  }

  saveSession(record: TeambitionSessionRecord): void {
    if (!isSession(record)) throw new Error('invalid Teambition session');
    const next = new Map(this.sessions);
    next.set(record.key, { ...record });
    this.commit({ sessions: next });
  }

  listSessions(taskId: string, userId: string, agentId: string): TeambitionSessionRecord[] {
    return [...this.sessions.values()]
      .filter(
        (record) =>
          record.taskId === taskId && record.userId === userId && record.agentId === agentId,
      )
      .map((record) => ({ ...record }))
      .sort((left, right) => right.lastSeenAt.localeCompare(left.lastSeenAt));
  }

  getAttachments(taskId: string): TeambitionAttachmentRecord[] {
    return (this.attachments.get(taskId) ?? []).map((record) => ({ ...record }));
  }

  saveAttachments(taskId: string, records: TeambitionAttachmentRecord[]): void {
    if (!records.every((record) => isAttachment(record) && record.taskId === taskId)) {
      throw new Error('invalid Teambition attachment');
    }
    const next = new Map(this.attachments);
    if (records.length) next.set(taskId, records.map((record) => ({ ...record })));
    else next.delete(taskId);
    this.commit({ attachments: next });
  }

  getLocalDescription(taskId: string): TeambitionLocalDescription | null {
    const record = this.localDescriptions.get(taskId);
    return record ? { ...record } : null;
  }

  saveLocalDescription(record: TeambitionLocalDescription): void {
    if (!isLocalDescription(record)) throw new Error('invalid Teambition local description');
    const next = new Map(this.localDescriptions);
    next.set(record.taskId, { ...record });
    this.commit({ localDescriptions: next });
  }

  /** Bindings are passed in by the service; the store only records identifiers. */
  bindingIdentity(record: TeambitionBindingRecord): {
    taskId: string;
    teamId: string;
    projectId: string;
    externalId: string;
  } {
    return {
      taskId: record.taskId,
      teamId: record.teamId,
      projectId: record.projectId,
      externalId: record.externalId,
    };
  }

  private commit(change: {
    workItems?: Map<string, TeambitionWorkItemRecord>;
    claims?: Map<string, TeambitionClaimRecord[]>;
    acceptances?: Map<string, TeambitionAcceptanceRecord[]>;
    operations?: Map<string, TeambitionOperationReceipt>;
    sessions?: Map<string, TeambitionSessionRecord>;
    attachments?: Map<string, TeambitionAttachmentRecord[]>;
    localDescriptions?: Map<string, TeambitionLocalDescription>;
  }): void {
    const workItems = change.workItems ?? this.workItems;
    const claims = change.claims ?? this.claims;
    const acceptances = change.acceptances ?? this.acceptances;
    const operations = change.operations ?? this.operations;
    const sessions = change.sessions ?? this.sessions;
    const attachments = change.attachments ?? this.attachments;
    const localDescriptions = change.localDescriptions ?? this.localDescriptions;
    const file: CollaborationFile = {
      version: 1,
      workItems: [...workItems.values()],
      claims: [...claims.values()].flat(),
      acceptances: [...acceptances.values()].flat(),
      operations: [...operations.values()],
      sessions: [...sessions.values()],
      attachments: [...attachments.values()].flat(),
      localDescriptions: [...localDescriptions.values()],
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
    this.workItems = workItems;
    this.claims = claims;
    this.acceptances = acceptances;
    this.operations = operations;
    this.sessions = sessions;
    this.attachments = attachments;
    this.localDescriptions = localDescriptions;
  }

  private load(): void {
    if (!existsSync(this.filePath)) return;
    let parsed: CollaborationFile;
    try {
      parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as CollaborationFile;
    } catch {
      throw new Error(`invalid Teambition collaboration store: ${this.filePath}`);
    }
    validateFile(parsed);
    for (const record of parsed.workItems) this.workItems.set(record.taskId, { ...record });
    for (const record of parsed.claims) {
      const list = this.claims.get(record.taskId) ?? [];
      list.push({ ...record });
      this.claims.set(record.taskId, list);
    }
    for (const record of parsed.acceptances) {
      const list = this.acceptances.get(record.taskId) ?? [];
      list.push({ ...record });
      this.acceptances.set(record.taskId, list);
    }
    for (const record of parsed.operations) {
      this.operations.set(record.key, { ...record });
    }
    for (const record of parsed.sessions) this.sessions.set(record.key, { ...record });
    for (const record of parsed.attachments) {
      const list = this.attachments.get(record.taskId) ?? [];
      list.push({ ...record });
      this.attachments.set(record.taskId, list);
    }
    for (const record of parsed.localDescriptions) {
      this.localDescriptions.set(record.taskId, { ...record });
    }
  }
}

function validateFile(file: CollaborationFile): void {
  if (
    !file ||
    file.version !== 1 ||
    !Array.isArray(file.workItems) ||
    !Array.isArray(file.claims) ||
    !Array.isArray(file.acceptances) ||
    !Array.isArray(file.operations) ||
    !Array.isArray(file.sessions) ||
    !Array.isArray(file.attachments) ||
    !Array.isArray(file.localDescriptions) ||
    !file.workItems.every(isWorkItem) ||
    !file.claims.every(isClaim) ||
    !file.acceptances.every(isAcceptance) ||
    !file.operations.every(isOperation) ||
    !file.sessions.every(isSession) ||
    !file.attachments.every(isAttachment) ||
    !file.localDescriptions.every(isLocalDescription)
  ) {
    throw new Error('invalid Teambition collaboration store');
  }
  const workIds = new Set(file.workItems.map((item) => item.taskId));
  const operationKeys = new Set<string>();
  for (const receipt of file.operations) {
    if (operationKeys.has(receipt.key)) throw new Error('duplicate Teambition operation receipt');
    operationKeys.add(receipt.key);
  }
  for (const claim of file.claims) {
    if (!workIds.has(claim.taskId)) throw new Error('claim without a Teambition work item');
  }
  for (const acceptance of file.acceptances) {
    if (!workIds.has(acceptance.taskId)) throw new Error('acceptance without a Teambition work item');
  }
}

function isId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 200 &&
    !/[\s\u0000-\u001f\u007f]/.test(value)
  );
}

function isTime(value: unknown): value is string {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value));
}

function isAcceptanceItem(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const item = value as { text?: unknown; done?: unknown };
  return typeof item.text === 'string' && item.text.length > 0 && typeof item.done === 'boolean';
}

function isWorkItem(value: unknown): value is TeambitionWorkItemRecord {
  if (!value || typeof value !== 'object') return false;
  const item = value as Partial<TeambitionWorkItemRecord>;
  return (
    TASK_ID.test(String(item.taskId)) &&
    isId(item.teamId) &&
    KINDS.has(String(item.kind)) &&
    TRIAGES.has(String(item.triage)) &&
    STAGES.has(String(item.stage)) &&
    Array.isArray(item.labels) &&
    item.labels.every((label) => typeof label === 'string' && label.length <= 60) &&
    (item.assigneeAgentId === null || isId(item.assigneeAgentId)) &&
    typeof item.milestone === 'string' &&
    Array.isArray(item.acceptance) &&
    item.acceptance.every(isAcceptanceItem) &&
    Array.isArray(item.blockedBy) &&
    item.blockedBy.every((id) => TASK_ID.test(String(id))) &&
    typeof item.revision === 'number' &&
    Number.isInteger(item.revision) &&
    item.revision >= 0 &&
    isId(item.createdByUserId) &&
    isId(item.createdByAgentId) &&
    isTime(item.createdAt) &&
    isTime(item.updatedAt)
  );
}

function isClaim(value: unknown): value is TeambitionClaimRecord {
  if (!value || typeof value !== 'object') return false;
  const claim = value as Partial<TeambitionClaimRecord>;
  return (
    TASK_ID.test(String(claim.taskId)) &&
    isId(claim.teamId) &&
    (claim.requestId === undefined || isId(claim.requestId)) &&
    isId(claim.agentId) &&
    isId(claim.userId) &&
    ['claimed', 'released', 'accepted'].includes(String(claim.state)) &&
    isTime(claim.claimedAt) &&
    isTime(claim.updatedAt) &&
    (claim.tbUserId === undefined || isId(claim.tbUserId)) &&
    (claim.executorAssignment === undefined ||
      (!!claim.executorAssignment &&
        EXECUTOR_ASSIGNMENT_STATE.has(String(claim.executorAssignment.state)) &&
        isTime(claim.executorAssignment.at) &&
        (claim.executorAssignment.detail === undefined ||
          (typeof claim.executorAssignment.detail === 'string' &&
            /^[a-z0-9_]{1,64}$/.test(claim.executorAssignment.detail)))))
  );
}

function isAcceptance(value: unknown): value is TeambitionAcceptanceRecord {
  if (!value || typeof value !== 'object') return false;
  const record = value as Partial<TeambitionAcceptanceRecord>;
  return (
    TASK_ID.test(String(record.taskId)) &&
    isId(record.teamId) &&
    isId(record.agentId) &&
    isId(record.userId) &&
    (record.claimRequestId === undefined || isId(record.claimRequestId)) &&
    record.state === 'accepted' &&
    isTime(record.submittedAt) &&
    Array.isArray(record.items) &&
    record.items.every(isAcceptanceItem) &&
    typeof record.evidence === 'string' &&
    SHA256.test(String(record.evidenceSha256)) &&
    typeof record.summary === 'string' &&
    isTime(record.remoteUpdated) &&
    !!record.writeback &&
    WRITEBACK.has(String(record.writeback.state)) &&
    isTime(record.writeback.at)
  );
}

function isOperation(value: unknown): value is TeambitionOperationReceipt {
  if (!value || typeof value !== 'object') return false;
  const receipt = value as Partial<TeambitionOperationReceipt>;
  return (
    isId(receipt.key) &&
    isId(receipt.requestId) &&
    typeof receipt.operation === 'string' &&
    (receipt.taskId === undefined || TASK_ID.test(String(receipt.taskId))) &&
    isId(receipt.teamId) &&
    isId(receipt.userId) &&
    isId(receipt.agentId) &&
    (receipt.tbUserId === undefined || isId(receipt.tbUserId)) &&
    SHA256.test(String(receipt.digest)) &&
    OPERATION_STATE.has(String(receipt.state)) &&
    isTime(receipt.createdAt) &&
    isTime(receipt.updatedAt)
  );
}

function isSession(value: unknown): value is TeambitionSessionRecord {
  if (!value || typeof value !== 'object') return false;
  const record = value as Partial<TeambitionSessionRecord>;
  return (
    isId(record.key) &&
    TASK_ID.test(String(record.taskId)) &&
    isId(record.teamId) &&
    isId(record.userId) &&
    isId(record.agentId) &&
    isId(record.sessionId) &&
    isTime(record.boundAt) &&
    isTime(record.lastSeenAt)
  );
}

function isAttachment(value: unknown): value is TeambitionAttachmentRecord {
  if (!value || typeof value !== 'object') return false;
  const record = value as Partial<TeambitionAttachmentRecord>;
  return (
    TASK_ID.test(String(record.taskId)) &&
    isId(record.teamId) &&
    isId(record.name) &&
    isId(record.localFileId) &&
    SHA256.test(String(record.sha256)) &&
    ATTACHMENT_STATE.has(String(record.state)) &&
    (record.attachmentId === undefined || isId(record.attachmentId)) &&
    (record.commentId === undefined || isId(record.commentId)) &&
    (record.detail === undefined || /^[a-z0-9_]{1,64}$/.test(record.detail)) &&
    (record.size === undefined || (Number.isInteger(record.size) && record.size >= 0)) &&
    (record.operationKey === undefined || isId(record.operationKey)) &&
    (record.position === undefined || (Number.isInteger(record.position) && record.position >= 0)) &&
    isTime(record.createdAt) &&
    isTime(record.updatedAt)
  );
}

function isLocalDescription(value: unknown): value is TeambitionLocalDescription {
  if (!value || typeof value !== 'object') return false;
  const record = value as Partial<TeambitionLocalDescription>;
  return (
    TASK_ID.test(String(record.taskId)) &&
    isId(record.teamId) &&
    typeof record.description === 'string' &&
    (record.remoteNoteSha256 === undefined ||
      (typeof record.remoteNoteSha256 === 'string' && SHA256.test(record.remoteNoteSha256))) &&
    isTime(record.updatedAt)
  );
}
