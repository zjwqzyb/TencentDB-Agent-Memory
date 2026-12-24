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
import type {
  TeambitionAcceptanceRecord,
  TeambitionAttachmentRecord,
  TeambitionClaimRecord,
  TeambitionClaimRelease,
  TeambitionDueDateAssignmentRecord,
  TeambitionLocalDescription,
  TeambitionOperationReceipt,
  TeambitionSessionRecord,
  TeambitionWorkItemRecord,
} from './contracts.js';
import type { TeambitionBindingRecord } from './binding-store.js';
import { TeambitionStoreLockError, withStoreFileLock } from './store-file-lock.js';

const TASK_ID = /^task-tb-[0-9a-f]{32}$/;
const CLAIM_SCOPE_KEY = /^tb-claim-[0-9a-f]{32}$/;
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
const SCHEDULE_DATE_STATE = new Set([
  'applied',
  'already_assigned',
  'skipped',
  'failed',
  'indeterminate',
]);
const DUE_DATE_ASSIGNMENT_STATE = new Set([
  'applied',
  'already_assigned',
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

export {
  TeambitionStoreLockError as TeambitionClaimLockError,
} from './store-file-lock.js';

interface CollaborationMaps {
  workItems: Map<string, TeambitionWorkItemRecord>;
  claims: Map<string, TeambitionClaimRecord[]>;
  acceptances: Map<string, TeambitionAcceptanceRecord[]>;
  operations: Map<string, TeambitionOperationReceipt>;
  sessions: Map<string, TeambitionSessionRecord>;
  attachments: Map<string, TeambitionAttachmentRecord[]>;
  localDescriptions: Map<string, TeambitionLocalDescription>;
}

type CollaborationChange = (
  current: Readonly<CollaborationMaps>,
) => Partial<CollaborationMaps>;

/**
 * Claim identity for one Teambition task. Team is deliberately excluded:
 * every team linked to the same instance, organization and project competes
 * for the same claim, while its internal task_id and work item stay separate.
 */
export function teambitionClaimScopeKey(identity: {
  instanceId: string;
  organizationId: string;
  projectId: string;
  externalId: string;
}): string {
  return `tb-claim-${createHash('sha256')
    .update(
      JSON.stringify([
        identity.instanceId,
        identity.organizationId,
        identity.projectId,
        identity.externalId,
      ]),
    )
    .digest('hex')
    .slice(0, 32)}`;
}

export function teambitionOperationKey(input: {
  instanceId: string;
  teamId: string;
  userId: string;
  agentId: string;
  requestId: string;
}): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        input.instanceId,
        input.teamId,
        input.userId,
        input.agentId,
        input.requestId,
      ]),
    )
    .digest('hex');
}

/**
 * Memhub-side collaboration records for Teambition tasks.
 *
 * The binding store remains identifiers-only. This store holds the Agent work
 * item, claims, acceptances, session links and write receipts. Operation
 * receipts deliberately exclude titles, bodies, comments, evidence and request
 * payloads; they keep identifiers, a digest and an outcome only.
 *
 * Single-host, like the grant and binding stores. Every mutation reloads and
 * replaces the file under an interprocess lock after validating the full
 * record set. Unrelated writers therefore merge into the latest file, and a
 * damaged file fails closed without being overwritten.
 */
export class FileTeambitionCollaborationStore {
  private workItems = new Map<string, TeambitionWorkItemRecord>();
  private claims = new Map<string, TeambitionClaimRecord[]>();
  private acceptances = new Map<string, TeambitionAcceptanceRecord[]>();
  private operations = new Map<string, TeambitionOperationReceipt>();
  private sessions = new Map<string, TeambitionSessionRecord>();
  private attachments = new Map<string, TeambitionAttachmentRecord[]>();
  private localDescriptions = new Map<string, TeambitionLocalDescription>();
  private fileState = 'missing';
  private readonly storeLockPath: string;

  constructor(private readonly filePath: string) {
    this.storeLockPath = `${filePath}.claim-locks/store.lock`;
    this.reload();
  }

  /** Reloads when another Panel process replaced the shared file. */
  refresh(): void {
    let state: string;
    try {
      const stats = statSync(this.filePath, { bigint: true });
      state = `${stats.ino}:${stats.size}:${stats.mtimeNs}`;
    } catch {
      state = 'missing';
    }
    if (state !== this.fileState) this.reload();
  }

  getWorkItem(taskId: string): TeambitionWorkItemRecord | null {
    return this.workItems.get(taskId) ?? null;
  }

  async saveWorkItem(record: TeambitionWorkItemRecord): Promise<void> {
    if (!isWorkItem(record)) throw new Error('invalid Teambition work item');
    await this.commit((current) => {
      const next = new Map(current.workItems);
      next.set(record.taskId, record);
      return { workItems: next };
    });
  }

  /**
   * Applies a work item change to the latest record under the store lock. A
   * caller that read the item before a slow remote call must not write the
   * claim's assignee back to null or reuse the revision the claim advanced to.
   * Returning null leaves the item unchanged.
   */
  async updateWorkItem(
    taskId: string,
    update: (current: TeambitionWorkItemRecord | null) => TeambitionWorkItemRecord | null,
  ): Promise<void> {
    await this.commit((current) => {
      const record = update(current.workItems.get(taskId) ?? null);
      if (!record) return {};
      if (!isWorkItem(record) || record.taskId !== taskId) {
        throw new Error('invalid Teambition work item');
      }
      const next = new Map(current.workItems);
      next.set(taskId, record);
      return { workItems: next };
    });
  }

  getClaims(taskId: string): TeambitionClaimRecord[] {
    return (this.claims.get(taskId) ?? []).map((claim) => ({ ...claim }));
  }

  async saveClaims(taskId: string, claims: TeambitionClaimRecord[]): Promise<void> {
    if (!claims.every((claim) => isClaim(claim) && claim.taskId === taskId)) {
      throw new Error('invalid Teambition claim');
    }
    await this.commit((current) => {
      const next = new Map(current.claims);
      if (claims.length) next.set(taskId, claims.map((claim) => ({ ...claim })));
      else next.delete(taskId);
      return { claims: next };
    });
  }

  listClaims(): TeambitionClaimRecord[] {
    return [...this.claims.values()].flat().map((claim) => ({ ...claim }));
  }

  /** Claims the work item and the claim history in one durable replacement. */
  async saveClaimWithWorkItem(
    taskId: string,
    claims: TeambitionClaimRecord[],
    workItem: TeambitionWorkItemRecord,
  ): Promise<void> {
    if (!claims.every((claim) => isClaim(claim) && claim.taskId === taskId)) {
      throw new Error('invalid Teambition claim');
    }
    if (!isWorkItem(workItem) || workItem.taskId !== taskId) {
      throw new Error('invalid Teambition work item');
    }
    await this.commit((current) => {
      const nextClaims = new Map(current.claims);
      if (claims.length) nextClaims.set(taskId, claims.map((claim) => ({ ...claim })));
      else nextClaims.delete(taskId);
      const nextWorkItems = new Map(current.workItems);
      nextWorkItems.set(workItem.taskId, workItem);
      return { claims: nextClaims, workItems: nextWorkItems };
    });
  }

  /** Acceptance, the final claim state and the work item succeed together. */
  async saveCompletion(
    taskId: string,
    acceptances: TeambitionAcceptanceRecord[],
    claims: TeambitionClaimRecord[],
    workItem: TeambitionWorkItemRecord,
  ): Promise<void> {
    if (!acceptances.every((record) => isAcceptance(record) && record.taskId === taskId)) {
      throw new Error('invalid Teambition acceptance');
    }
    if (!claims.every((claim) => isClaim(claim) && claim.taskId === taskId)) {
      throw new Error('invalid Teambition claim');
    }
    if (!isWorkItem(workItem) || workItem.taskId !== taskId) {
      throw new Error('invalid Teambition work item');
    }
    await this.commit((current) => {
      const nextAcceptances = new Map(current.acceptances);
      if (acceptances.length) {
        nextAcceptances.set(taskId, acceptances.map((record) => ({ ...record })));
      } else nextAcceptances.delete(taskId);
      const nextClaims = new Map(current.claims);
      if (claims.length) nextClaims.set(taskId, claims.map((claim) => ({ ...claim })));
      else nextClaims.delete(taskId);
      const nextWorkItems = new Map(current.workItems);
      nextWorkItems.set(workItem.taskId, workItem);
      return {
        acceptances: nextAcceptances,
        claims: nextClaims,
        workItems: nextWorkItems,
      };
    });
  }

  /**
   * Serializes claim transitions between Panel processes that share this
   * store. Completion intentionally holds this lock across its Teambition
   * writes so release cannot interleave with the original claim. Other
   * callbacks should keep Teambition calls outside the lock. The store is
   * reloaded after the lock is won.
   */
  async withClaimLock<T>(scopeKey: string, update: () => T | Promise<T>): Promise<T> {
    if (!CLAIM_SCOPE_KEY.test(scopeKey)) throw new Error('invalid Teambition claim scope');
    const lockDirectory = `${this.filePath}.claim-locks`;
    const lockPath = `${lockDirectory}/${scopeKey}.lock`;
    return withStoreFileLock(this.filePath, lockPath, () =>
      withStoreFileLock(this.filePath, this.storeLockPath, async () => {
        this.reload();
        return update();
      }),
    );
  }

  getAcceptances(taskId: string): TeambitionAcceptanceRecord[] {
    return (this.acceptances.get(taskId) ?? []).map((record) => ({ ...record }));
  }

  async saveAcceptances(taskId: string, records: TeambitionAcceptanceRecord[]): Promise<void> {
    if (!records.every((record) => isAcceptance(record) && record.taskId === taskId)) {
      throw new Error('invalid Teambition acceptance');
    }
    await this.commit((current) => {
      const next = new Map(current.acceptances);
      if (records.length) next.set(taskId, records.map((record) => ({ ...record })));
      else next.delete(taskId);
      return { acceptances: next };
    });
  }

  getOperation(key: string): TeambitionOperationReceipt | null {
    const receipt = this.operations.get(key);
    return receipt ? { ...receipt } : null;
  }

  async saveOperation(receipt: TeambitionOperationReceipt): Promise<void> {
    if (!isOperation(receipt)) throw new Error('invalid Teambition operation receipt');
    await this.commit((current) => {
      const next = new Map(current.operations);
      next.set(receipt.key, { ...receipt });
      return { operations: next };
    });
  }

  listOperations(taskId: string): TeambitionOperationReceipt[] {
    return [...this.operations.values()]
      .filter((receipt) => receipt.taskId === taskId)
      .map((receipt) => ({ ...receipt }))
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }

  /** All operation receipts of one team, including an unbound create still being reconciled. */
  listOperationsForTeam(instanceId: string, teamId: string): TeambitionOperationReceipt[] {
    return [...this.operations.values()]
      .filter((receipt) => receipt.teamId === teamId)
      // The receipt key is the durable instance scope, including legacy records.
      .filter((receipt) =>
        receipt.key === teambitionOperationKey({
          instanceId,
          teamId: receipt.teamId,
          userId: receipt.userId,
          agentId: receipt.agentId,
          requestId: receipt.requestId,
        }),
      )
      .map((receipt) => ({ ...receipt }))
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }

  getSession(key: string): TeambitionSessionRecord | null {
    const record = this.sessions.get(key);
    return record ? { ...record } : null;
  }

  async saveSession(record: TeambitionSessionRecord): Promise<void> {
    if (!isSession(record)) throw new Error('invalid Teambition session');
    await this.commit((current) => {
      const next = new Map(current.sessions);
      next.set(record.key, { ...record });
      return { sessions: next };
    });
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

  listSessionsForTask(taskId: string, teamId: string): TeambitionSessionRecord[] {
    return [...this.sessions.values()]
      .filter((record) => record.taskId === taskId && record.teamId === teamId)
      .map((record) => ({ ...record }))
      .sort((left, right) => left.boundAt.localeCompare(right.boundAt));
  }

  getAttachments(taskId: string): TeambitionAttachmentRecord[] {
    return (this.attachments.get(taskId) ?? []).map((record) => ({ ...record }));
  }

  async saveAttachments(taskId: string, records: TeambitionAttachmentRecord[]): Promise<void> {
    if (!records.every((record) => isAttachment(record) && record.taskId === taskId)) {
      throw new Error('invalid Teambition attachment');
    }
    await this.commit((current) => {
      const next = new Map(current.attachments);
      if (records.length) next.set(taskId, records.map((record) => ({ ...record })));
      else next.delete(taskId);
      return { attachments: next };
    });
  }

  getLocalDescription(taskId: string): TeambitionLocalDescription | null {
    const record = this.localDescriptions.get(taskId);
    return record ? { ...record } : null;
  }

  async saveLocalDescription(record: TeambitionLocalDescription): Promise<void> {
    if (!isLocalDescription(record)) throw new Error('invalid Teambition local description');
    await this.commit((current) => {
      const next = new Map(current.localDescriptions);
      next.set(record.taskId, { ...record });
      return { localDescriptions: next };
    });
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

  private async commit(change: CollaborationChange): Promise<void> {
    await withStoreFileLock(this.filePath, this.storeLockPath, async () => {
      // Normal writers reload under the lock so their change merges into the
      // latest snapshot instead of replacing records committed by another process.
      this.reload();
      const changeResult = change({
        workItems: this.workItems,
        claims: this.claims,
        acceptances: this.acceptances,
        operations: this.operations,
        sessions: this.sessions,
        attachments: this.attachments,
        localDescriptions: this.localDescriptions,
      });
      const workItems = changeResult.workItems ?? this.workItems;
      const claims = changeResult.claims ?? this.claims;
      const acceptances = changeResult.acceptances ?? this.acceptances;
      const operations = changeResult.operations ?? this.operations;
      const sessions = changeResult.sessions ?? this.sessions;
      const attachments = changeResult.attachments ?? this.attachments;
      const localDescriptions = changeResult.localDescriptions ?? this.localDescriptions;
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
    });
  }

  private reload(): void {
    this.workItems.clear();
    this.claims.clear();
    this.acceptances.clear();
    this.operations.clear();
    this.sessions.clear();
    this.attachments.clear();
    this.localDescriptions.clear();
    if (!existsSync(this.filePath)) {
      this.fileState = 'missing';
      return;
    }
    let parsed: CollaborationFile;
    let nextState: string;
    const descriptor = openSync(this.filePath, 'r');
    try {
      const stats = fstatSync(descriptor, { bigint: true });
      nextState = `${stats.ino}:${stats.size}:${stats.mtimeNs}`;
      parsed = JSON.parse(readFileSync(descriptor, 'utf8')) as CollaborationFile;
    } catch {
      throw new Error(`invalid Teambition collaboration store: ${this.filePath}`);
    } finally {
      closeSync(descriptor);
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
    this.fileState = nextState;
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
  const release = claim.release;
  return (
    TASK_ID.test(String(claim.taskId)) &&
    isId(claim.teamId) &&
    (claim.requestId === undefined || isId(claim.requestId)) &&
    isId(claim.agentId) &&
    isId(claim.userId) &&
    (claim.scopeKey === undefined || CLAIM_SCOPE_KEY.test(claim.scopeKey)) &&
    (claim.tbUserId === undefined || isId(claim.tbUserId)) &&
    (claim.executorAssignment === undefined ||
      (!!claim.executorAssignment &&
        EXECUTOR_ASSIGNMENT_STATE.has(String(claim.executorAssignment.state)) &&
        isTime(claim.executorAssignment.at) &&
        (claim.executorAssignment.detail === undefined ||
          (typeof claim.executorAssignment.detail === 'string' &&
            /^[a-z0-9_]{1,64}$/.test(claim.executorAssignment.detail))))) &&
    (claim.startDateAssignment === undefined ||
      (!!claim.startDateAssignment &&
        SCHEDULE_DATE_STATE.has(String(claim.startDateAssignment.state)) &&
        isTime(claim.startDateAssignment.value) &&
        (claim.startDateAssignment.dueDate === undefined ||
          claim.startDateAssignment.dueDate === null ||
          isTime(claim.startDateAssignment.dueDate)) &&
        isTime(claim.startDateAssignment.at) &&
        (claim.startDateAssignment.detail === undefined ||
          (typeof claim.startDateAssignment.detail === 'string' &&
            /^[a-z0-9_]{1,64}$/.test(claim.startDateAssignment.detail))))) &&
    ['claimed', 'released', 'accepted'].includes(String(claim.state)) &&
    isTime(claim.claimedAt) &&
    isTime(claim.updatedAt) &&
    (release === undefined || isClaimRelease(release))
  );
}

function isClaimRelease(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const release = value as Partial<TeambitionClaimRelease>;
  return (
    isId(release.userId) &&
    isId(release.agentId) &&
    ['claimant', 'owner', 'admin'].includes(String(release.role)) &&
    (release.reason === undefined ||
      (typeof release.reason === 'string' &&
        release.reason.trim().length > 0 &&
        release.reason.length <= 500)) &&
    typeof release.requestId === 'string' &&
    release.requestId.length > 0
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
    isTime(record.writeback.at) &&
    (record.dueDateAssignment === undefined || isDueDateAssignment(record.dueDateAssignment))
  );
}

function isDueDateAssignment(
  value: TeambitionDueDateAssignmentRecord,
): boolean {
  return (
    !!value &&
    DUE_DATE_ASSIGNMENT_STATE.has(String(value.state)) &&
    (value.value === null || isTime(value.value)) &&
    isTime(value.at) &&
    (value.detail === undefined ||
      (typeof value.detail === 'string' && /^[a-z0-9_]{1,64}$/.test(value.detail)))
  );
}

function isOperation(value: unknown): value is TeambitionOperationReceipt {
  if (!value || typeof value !== 'object') return false;
  const receipt = value as Partial<TeambitionOperationReceipt>;
  return (
    isId(receipt.key) &&
    (receipt.dueDateAssignment === undefined || isDueDateAssignment(receipt.dueDateAssignment)) &&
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
