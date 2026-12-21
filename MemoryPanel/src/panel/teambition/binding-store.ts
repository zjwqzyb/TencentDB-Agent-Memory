import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const TEAMBITION_PROVIDER = 'teambition';
const TASK_ID_PATTERN = /^task-tb-[0-9a-f]{32}$/;

/**
 * Everything that identifies one Teambition task for one Memhub deployment.
 * Titles, notes and other remote content are deliberately not part of it.
 */
export interface TeambitionBindingIdentity {
  instanceId: string;
  teamId: string;
  organizationId: string;
  projectId: string;
  externalId: string;
}

/**
 * One Memhub user who bound this task with one of their own Agents, using the
 * Teambition account that was authorized at that time. `updated` is this
 * link's own comparison baseline, so another member binding later cannot
 * change it, and another TB account cannot inherit the association.
 */
export interface TeambitionAgentLink {
  userId: string;
  agentId: string;
  tbUserId: string;
  updated: string;
  boundAt: string;
}

export interface TeambitionBindingRecord extends TeambitionBindingIdentity {
  version: 1;
  provider: typeof TEAMBITION_PROVIDER;
  taskId: string;
  /**
    * Historical task-* identities that resolved to this task through the
    * migration mapping. Kept in the reverse direction for traceability; they
    * are never used as a Teambition task_id. Absent until one is resolved.
   */
  legacyTaskIds?: string[];
  /** Direct Teambition parent external id, when observed or explicitly created. */
  parentExternalId: string | null;
  links: TeambitionAgentLink[];
  createdAt: string;
  updatedAt: string;
}

export interface TeambitionBindingUpsert extends TeambitionBindingIdentity {
  userId: string;
  agentId: string;
  tbUserId: string;
  updated: string;
  now: string;
  parentExternalId?: string | null;
  /** The historical identity that was resolved, when this upsert comes from resolve. */
  legacyTaskId?: string;
}

export interface TeambitionBindingStore {
  get(taskId: string): TeambitionBindingRecord | null;
  list(): TeambitionBindingRecord[];
  /** Inserts the mapping or merges this user/Agent link into the existing one. */
  upsert(input: TeambitionBindingUpsert): TeambitionBindingRecord;
}

/** True for the stable internal identity of a Teambition task (never a native or historical task-* id). */
export function isTeambitionTaskId(taskId: string): boolean {
  return TASK_ID_PATTERN.test(taskId);
}

/**
 * Stable internal task_id. The same (instance, team, organization, project,
 * external id) always maps to the same value, across restarts and across the
 * users of the team, while the same external id under another scope differs.
 */
export function teambitionTaskId(identity: TeambitionBindingIdentity): string {
  const material = JSON.stringify([
    TEAMBITION_PROVIDER,
    identity.instanceId,
    identity.teamId,
    identity.organizationId,
    identity.projectId,
    identity.externalId,
  ]);
  return `task-tb-${createHash('sha256').update(material).digest('hex').slice(0, 32)}`;
}

interface BindingFile {
  version: 1;
  bindings: TeambitionBindingRecord[];
}

/**
 * Single-process mapping store, separate from the encrypted grant store.
 * Records hold identifiers and the verified `updated` snapshot only.
 * Memory changes become visible only after the atomic file replacement succeeds.
 */
export class FileTeambitionBindingStore implements TeambitionBindingStore {
  private records = new Map<string, TeambitionBindingRecord>();

  constructor(private readonly filePath: string) {
    this.load();
  }

  get(taskId: string): TeambitionBindingRecord | null {
    return this.records.get(taskId) ?? null;
  }

  list(): TeambitionBindingRecord[] {
    return [...this.records.values()];
  }

  upsert(input: TeambitionBindingUpsert): TeambitionBindingRecord {
    const taskId = teambitionTaskId(input);
    const existing = this.records.get(taskId);
    const link: TeambitionAgentLink = {
      userId: input.userId,
      agentId: input.agentId,
      tbUserId: input.tbUserId,
      updated: input.updated,
      boundAt: input.now,
    };
    const record: TeambitionBindingRecord = existing
      ? {
          ...existing,
          ...(input.legacyTaskId && !existing.legacyTaskIds?.includes(input.legacyTaskId)
            ? { legacyTaskIds: [...(existing.legacyTaskIds ?? []), input.legacyTaskId] }
            : {}),
          parentExternalId:
            input.parentExternalId !== undefined
              ? input.parentExternalId
              : existing.parentExternalId ?? null,
          links: mergeLinks(existing.links, link),
          updatedAt: input.now,
        }
      : {
          version: 1,
          provider: TEAMBITION_PROVIDER,
          taskId,
          instanceId: input.instanceId,
          teamId: input.teamId,
          organizationId: input.organizationId,
          projectId: input.projectId,
          externalId: input.externalId,
          ...(input.legacyTaskId ? { legacyTaskIds: [input.legacyTaskId] } : {}),
          parentExternalId: input.parentExternalId ?? null,
          links: [link],
          createdAt: input.now,
          updatedAt: input.now,
        };
    // Refuse to persist anything the restart loader would reject, and never
    // evict existing links: the history of who bound the task stays traceable.
    if (!isBindingRecord(record)) {
      throw new Error('Teambition binding record does not satisfy the stored record contract');
    }
    const updated = new Map(this.records);
    updated.set(taskId, record);
    this.flush(updated.values());
    this.records = updated;
    return record;
  }

  private load(): void {
    if (!existsSync(this.filePath)) return;
    let parsed: Partial<BindingFile>;
    try {
      parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<BindingFile>;
    } catch {
      throw new Error(`invalid Teambition binding store: ${this.filePath}`);
    }
    if (parsed.version !== 1 || !Array.isArray(parsed.bindings)) {
      throw new Error(`invalid Teambition binding store: ${this.filePath}`);
    }
    for (const record of parsed.bindings) {
      if (!isBindingRecord(record) || this.records.has(record.taskId)) {
        throw new Error(`invalid Teambition binding store: ${this.filePath}`);
      }
      this.records.set(
        record.taskId,
        Object.freeze({
          ...record,
          parentExternalId: record.parentExternalId ?? null,
          links: record.links.map((link) => ({ ...link })),
        }),
      );
    }
  }

  private flush(records: Iterable<TeambitionBindingRecord>): void {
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

function mergeLinks(links: TeambitionAgentLink[], link: TeambitionAgentLink): TeambitionAgentLink[] {
  const index = links.findIndex(
    (item) => item.userId === link.userId && item.agentId === link.agentId,
  );
  if (index >= 0) {
    const merged = [...links];
    merged[index] = link;
    return merged;
  }
  const merged = [...links, link];
  return merged;
}

function isBindingRecord(value: unknown): value is TeambitionBindingRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Partial<TeambitionBindingRecord>;
  return (
    record.version === 1 &&
    record.provider === TEAMBITION_PROVIDER &&
    typeof record.taskId === 'string' &&
    isTeambitionTaskId(record.taskId) &&
    isResourceId(record.instanceId) &&
    isResourceId(record.teamId) &&
    isResourceId(record.organizationId) &&
    isResourceId(record.projectId) &&
    isResourceId(record.externalId) &&
    (record.legacyTaskIds === undefined ||
      (Array.isArray(record.legacyTaskIds) &&
        record.legacyTaskIds.length > 0 &&
        new Set(record.legacyTaskIds).size === record.legacyTaskIds.length &&
        record.legacyTaskIds.every((legacyTaskId) => isResourceId(legacyTaskId) && !isTeambitionTaskId(legacyTaskId)))) &&
    (record.parentExternalId === undefined ||
      record.parentExternalId === null ||
      isResourceId(record.parentExternalId)) &&
    typeof record.createdAt === 'string' &&
    typeof record.updatedAt === 'string' &&
    Array.isArray(record.links) &&
    record.links.length > 0 &&
    record.links.every(
      (link) =>
        !!link &&
        isResourceId(link.userId) &&
        isResourceId(link.agentId) &&
        isResourceId(link.tbUserId) &&
        (link.updated === '' || isResourceId(link.updated)) &&
        typeof link.boundAt === 'string',
    ) &&
    teambitionTaskId(record as TeambitionBindingIdentity) === record.taskId
  );
}

function isResourceId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 200 &&
    !/[\s\u0000-\u001f\u007f]/.test(value)
  );
}
