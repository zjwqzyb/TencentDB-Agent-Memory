import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import {
  PanelTeambitionError,
  type TeambitionManagementMigrationPendingWriteAudit,
} from './contracts.js';
import { withStoreFileLock } from './store-file-lock.js';

export interface TeambitionTeamConfigurationRecord {
  instanceId: string;
  teamId: string;
  revision: number;
  associationGeneration?: number;
  managementSource: 'page';
  state: 'active' | 'disconnected' | 'deployment_rollback';
  organizationId: string;
  projectId: string;
  projectName: string;
  uniqueIdPrefix: string;
  statusMap: Record<string, string>;
  managementMigration?: TeambitionManagementMigrationMarker;
  updatedByUserId: string;
  updatedAt: string;
}

export interface TeambitionManagementMigrationMarker {
  source: 'deployment';
  fromProjectIds: string[];
  requestId: string;
  migratedAt: string;
}

export interface TeambitionConfigurationAuditRecord {
  requestId: string;
  instanceId: string;
  teamId: string;
  memhubUserId: string;
  action:
    | 'activate'
    | 'change_project'
    | 'disconnect'
    | 'migrate_management'
    | 'rollback_management';
  organizationId: string;
  projectId: string;
  beforeRevision: number;
  afterRevision: number;
  result: 'applied' | 'failed';
  errorCode?: string;
  pendingWriteConfirmations?: TeambitionManagementMigrationPendingWriteAudit[];
  pendingWriteReason?: string;
  createdAt: string;
}

interface ConfigurationFile {
  version: 1 | 2;
  commitState?: 'committed';
  configurations: TeambitionTeamConfigurationRecord[];
  audits: TeambitionConfigurationAuditRecord[];
}

interface ConfigurationTransaction {
  version: 1;
  state: 'prepared' | 'committed';
  previous: ConfigurationFile;
  next: ConfigurationFile;
}

const CONFIGURATION_STAGES = new Set([
  'backlog',
  'todo',
  'in_progress',
  'in_review',
  'done',
  'cancelled',
]);
const PENDING_WRITE_OPERATIONS = new Set([
  'list',
  'get',
  'prepare',
  'create',
  'update',
  'comment',
  'dependency',
  'claim',
  'release',
  'complete',
]);

/** Page-managed team associations and their audit trail, shared by Panel processes on one host. */
export class FileTeambitionTeamConfigurationStore {
  private configurations = new Map<string, TeambitionTeamConfigurationRecord>();
  private audits: TeambitionConfigurationAuditRecord[] = [];
  private fileState = 'missing';
  private failureAudits: TeambitionConfigurationAuditRecord[] = [];
  private unavailable = false;
  private degraded = false;
  private readonly backupPath: string;
  private readonly failurePath: string;
  private readonly transactionPath: string;

  constructor(private readonly filePath: string) {
    this.backupPath = `${filePath}.last-good.json`;
    this.failurePath = `${filePath}.failures.jsonl`;
    this.transactionPath = `${filePath}.transaction.json`;
    this.reload();
    this.reloadFailureAudits();
  }

  get(instanceId: string, teamId: string): TeambitionTeamConfigurationRecord | null {
    this.refresh();
    this.assertReadable();
    const record = this.configurations.get(key(instanceId, teamId));
    return record ? { ...record, statusMap: { ...record.statusMap } } : null;
  }

  list(instanceId: string): TeambitionTeamConfigurationRecord[] {
    this.refresh();
    this.assertReadable();
    return [...this.configurations.values()]
      .filter((record) => record.instanceId === instanceId)
      .map((record) => ({ ...record, statusMap: { ...record.statusMap } }));
  }

  hasActiveTeam(teamId: string): boolean {
    this.refresh();
    if (this.unavailable) return true;
    return [...this.configurations.values()].some(
      (record) => record.teamId === teamId && record.state === 'active',
    );
  }

  hasActiveTeams(): boolean {
    this.refresh();
    this.assertReadable();
    return [...this.configurations.values()].some((record) => record.state === 'active');
  }

  isDegraded(): boolean {
    this.refresh();
    this.assertReadable();
    return this.degraded;
  }

  auditsFor(instanceId: string, teamId: string, requestId?: string): TeambitionConfigurationAuditRecord[] {
    const record = this.get(instanceId, teamId);
    void record;
    this.reloadFailureAudits();
    return [...this.audits, ...this.failureAudits]
      .filter((audit) => (
        audit.instanceId === instanceId &&
        audit.teamId === teamId &&
        (requestId === undefined || audit.requestId === requestId)
      ))
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
      .map((audit) => ({ ...audit }));
  }

  appendFailure(input: {
    instanceId: string;
    teamId: string;
    memhubUserId: string;
    organizationId: string;
    projectId: string;
    beforeRevision: number;
    afterRevision: number;
    errorCode: string;
    requestId: string;
    now: string;
    action?:
      | 'activate'
      | 'change_project'
      | 'disconnect'
      | 'migrate_management'
      | 'rollback_management';
    pendingWriteConfirmations?: TeambitionManagementMigrationPendingWriteAudit[];
    pendingWriteReason?: string;
  }): void {
    const audit: TeambitionConfigurationAuditRecord = {
      requestId: input.requestId,
      instanceId: input.instanceId,
      teamId: input.teamId,
      memhubUserId: input.memhubUserId,
      action: input.action ?? 'activate',
      organizationId: input.organizationId,
      projectId: input.projectId,
      beforeRevision: input.beforeRevision,
      afterRevision: input.afterRevision,
      result: 'failed',
      errorCode: input.errorCode,
      ...(input.pendingWriteConfirmations
        ? { pendingWriteConfirmations: input.pendingWriteConfirmations.map((item) => ({ ...item })) }
        : {}),
      ...(input.pendingWriteReason === undefined ? {} : { pendingWriteReason: input.pendingWriteReason }),
      createdAt: input.now,
    };
    try {
      mkdirSync(dirname(this.failurePath), { recursive: true, mode: 0o700 });
      appendFileSync(this.failurePath, `${JSON.stringify(audit)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      });
      this.failureAudits.push(audit);
    } catch {
      // Failure audits are best-effort and never replace the original rejection.
    }
  }

  async activate(input: {
    instanceId: string;
    teamId: string;
    expectedRevision: number;
    organizationId: string;
    project: {
      id: string;
      organization_id: string;
      name: string;
      unique_id_prefix: string;
    };
    userId: string;
    requestId: string;
    now: string;
    beforeCommit?: () => Promise<void>;
    pendingWriteConfirmations?: TeambitionManagementMigrationPendingWriteAudit[];
    pendingWriteReason?: string;
  }): Promise<TeambitionTeamConfigurationRecord> {
    return withStoreFileLock(this.filePath, `${this.filePath}.lock`, async () => {
      this.refresh();
      this.assertReadable();
      if (this.degraded) {
        throw new PanelTeambitionError('TB_CONFIGURATION_STORE_INVALID', 503);
      }
      const current = this.configurations.get(key(input.instanceId, input.teamId));
      const currentRevision = current?.revision ?? 0;
      if (currentRevision !== input.expectedRevision) {
        throw new PanelTeambitionError('TB_CONFIGURATION_CHANGED', 409, 'request_failed', {
          current_revision: currentRevision,
        });
      }
      await input.beforeCommit?.();
      const record: TeambitionTeamConfigurationRecord = {
        instanceId: input.instanceId,
        teamId: input.teamId,
        revision: currentRevision + 1,
        associationGeneration: (current?.associationGeneration ?? currentRevision) + 1,
        managementSource: 'page',
        state: 'active',
        organizationId: input.organizationId,
        projectId: input.project.id,
        projectName: input.project.name,
        uniqueIdPrefix: input.project.unique_id_prefix,
        statusMap: {},
        updatedByUserId: input.userId,
        updatedAt: input.now,
      };
      const audit: TeambitionConfigurationAuditRecord = {
        requestId: input.requestId,
        instanceId: input.instanceId,
        teamId: input.teamId,
        memhubUserId: input.userId,
        action: 'activate',
        organizationId: input.organizationId,
        projectId: input.project.id,
        beforeRevision: currentRevision,
        afterRevision: record.revision,
        result: 'applied',
      ...(input.pendingWriteConfirmations
        ? { pendingWriteConfirmations: input.pendingWriteConfirmations.map((item) => ({ ...item })) }
        : {}),
      ...(input.pendingWriteReason === undefined ? {} : { pendingWriteReason: input.pendingWriteReason }),
        createdAt: input.now,
      };
      const previous = this.fileSnapshot();
      this.configurations.set(key(input.instanceId, input.teamId), record);
      this.audits.push(audit);
      const next = this.fileSnapshot();
      try {
        this.commitFile(previous, next);
      } catch (error) {
        this.reload();
        throw new PanelTeambitionError('TB_CONFIGURATION_WRITE_FAILED', 409, 'request_failed', {
          reason: error instanceof Error ? error.name : 'write_failed',
        });
      }
      return { ...record, statusMap: {} };
    });
  }

  async changeProject(input: {
    instanceId: string;
    teamId: string;
    expectedRevision: number;
    organizationId: string;
    project: {
      id: string;
      organization_id: string;
      name: string;
      unique_id_prefix: string;
    };
    userId: string;
    requestId: string;
    now: string;
    beforeCommit?: () => Promise<void>;
  }): Promise<TeambitionTeamConfigurationRecord> {
    return this.commitAssociationChange({
      ...input,
      action: 'change_project',
      state: 'active',
    });
  }

  async disconnect(input: {
    instanceId: string;
    teamId: string;
    expectedRevision: number;
    userId: string;
    requestId: string;
    now: string;
    beforeCommit?: () => Promise<void>;
  }): Promise<TeambitionTeamConfigurationRecord> {
    const current = this.get(input.instanceId, input.teamId);
    if (!current || current.managementSource !== 'page' || current.state !== 'active') {
      throw new PanelTeambitionError('TB_NOT_CONFIGURED', 503);
    }
    return this.commitAssociationChange({
      ...input,
      action: 'disconnect',
      state: 'disconnected',
      organizationId: current.organizationId,
      project: {
        id: current.projectId,
        organization_id: current.organizationId,
        name: current.projectName,
        unique_id_prefix: current.uniqueIdPrefix,
      },
    });
  }

  async rollbackToDeployment(input: {
    instanceId: string;
    teamId: string;
    expectedRevision: number;
    expectedMigrationRequestId: string;
    organizationId: string;
    projectId: string;
    userId: string;
    requestId: string;
    now: string;
    pendingWriteConfirmations?: TeambitionManagementMigrationPendingWriteAudit[];
    pendingWriteReason?: string;
    beforeCommit?: () => Promise<void>;
  }): Promise<TeambitionTeamConfigurationRecord> {
    return withStoreFileLock(this.filePath, `${this.filePath}.lock`, async () => {
      this.refresh();
      this.assertReadable();
      if (this.degraded) {
        throw new PanelTeambitionError('TB_CONFIGURATION_STORE_INVALID', 503);
      }
      const current = this.configurations.get(key(input.instanceId, input.teamId));
      if (
        !current ||
        current.managementSource !== 'page' ||
        !current.managementMigration ||
        current.managementMigration.requestId !== input.expectedMigrationRequestId
      ) {
        throw new PanelTeambitionError('TB_MIGRATION_MARKER_REQUIRED', 409, 'request_failed');
      }
      if (current.state === 'deployment_rollback') {
        throw new PanelTeambitionError('TB_ROLLBACK_ALREADY_APPLIED', 409, 'request_failed', {
          current_revision: current.revision,
        });
      }
      if (current.revision !== input.expectedRevision) {
        throw new PanelTeambitionError('TB_CONFIGURATION_CHANGED', 409, 'request_failed', {
          current_revision: current.revision,
        });
      }
      await input.beforeCommit?.();
      const record: TeambitionTeamConfigurationRecord = {
        ...current,
        revision: current.revision + 1,
        associationGeneration: (current.associationGeneration ?? current.revision) + 1,
        state: 'deployment_rollback',
        statusMap: {},
        updatedByUserId: input.userId,
        updatedAt: input.now,
      };
      const audit: TeambitionConfigurationAuditRecord = {
        requestId: input.requestId,
        instanceId: input.instanceId,
        teamId: input.teamId,
        memhubUserId: input.userId,
        action: 'rollback_management',
        organizationId: input.organizationId,
        projectId: input.projectId,
        beforeRevision: current.revision,
        afterRevision: record.revision,
        result: 'applied',
        ...(input.pendingWriteConfirmations
          ? {
              pendingWriteConfirmations: input.pendingWriteConfirmations.map((item) => ({
                ...item,
                pending_writes: item.pending_writes.map((write) => ({
                  ...write,
                  reconciliation: { ...write.reconciliation },
                })),
              })),
            }
          : {}),
        ...(input.pendingWriteReason === undefined
          ? {}
          : { pendingWriteReason: input.pendingWriteReason }),
        createdAt: input.now,
      };
      const previous = this.fileSnapshot();
      this.configurations.set(key(input.instanceId, input.teamId), record);
      this.audits.push(audit);
      const next = this.fileSnapshot();
      try {
        this.commitFile(previous, next);
      } catch (error) {
        this.reload();
        throw new PanelTeambitionError('TB_CONFIGURATION_WRITE_FAILED', 409, 'request_failed', {
          reason: error instanceof Error ? error.name : 'write_failed',
        });
      }
      return { ...record, statusMap: {} };
    });
  }

  async migrateFromDeployment(input: {
    instanceId: string;
    teamId: string;
    expectedOrganizationId: string;
    expectedProjectIds: string[];
    organizationId: string;
    project: {
      id: string;
      organization_id: string;
      name: string;
      unique_id_prefix: string;
    };
    userId: string;
    requestId: string;
    now: string;
    pendingWriteConfirmations?: TeambitionManagementMigrationPendingWriteAudit[];
    pendingWriteReason?: string;
    beforeCommit?: () => Promise<void>;
  }): Promise<TeambitionTeamConfigurationRecord> {
    return withStoreFileLock(this.filePath, `${this.filePath}.lock`, async () => {
      this.refresh();
      this.assertReadable();
      if (this.degraded) {
        throw new PanelTeambitionError('TB_CONFIGURATION_STORE_INVALID', 503);
      }
      const current = this.configurations.get(key(input.instanceId, input.teamId));
      if (current) {
        throw new PanelTeambitionError(
          current.state === 'active' ? 'TB_ALREADY_ACTIVE' : 'TB_ALREADY_MIGRATED',
          409,
          'request_failed',
          { current_revision: current.revision },
        );
      }
      if (
        input.expectedOrganizationId !== input.organizationId ||
        !sameProjectIds(input.expectedProjectIds, [...new Set(input.expectedProjectIds)])
      ) {
        throw new PanelTeambitionError('TB_DEPLOYMENT_SCOPE_CHANGED', 409, 'request_failed');
      }
      await input.beforeCommit?.();
      const record: TeambitionTeamConfigurationRecord = {
        instanceId: input.instanceId,
        teamId: input.teamId,
        revision: 1,
        associationGeneration: 1,
        managementSource: 'page',
        state: 'active',
        organizationId: input.project.organization_id,
        projectId: input.project.id,
        projectName: input.project.name,
        uniqueIdPrefix: input.project.unique_id_prefix,
        statusMap: {},
        managementMigration: {
          source: 'deployment',
          fromProjectIds: [...input.expectedProjectIds],
          requestId: input.requestId,
          migratedAt: input.now,
        },
        updatedByUserId: input.userId,
        updatedAt: input.now,
      };
      const audit: TeambitionConfigurationAuditRecord = {
        requestId: input.requestId,
        instanceId: input.instanceId,
        teamId: input.teamId,
        memhubUserId: input.userId,
        action: 'migrate_management',
        organizationId: input.organizationId,
        projectId: input.project.id,
        beforeRevision: 0,
        afterRevision: record.revision,
        result: 'applied',
        ...(input.pendingWriteConfirmations
          ? {
              pendingWriteConfirmations: input.pendingWriteConfirmations.map((item) => ({
                ...item,
                pending_writes: item.pending_writes.map((write) => ({
                  ...write,
                  reconciliation: { ...write.reconciliation },
                })),
              })),
            }
          : {}),
        ...(input.pendingWriteReason === undefined
          ? {}
          : { pendingWriteReason: input.pendingWriteReason }),
        createdAt: input.now,
      };
      const previous = this.fileSnapshot();
      this.configurations.set(key(input.instanceId, input.teamId), record);
      this.audits.push(audit);
      const next = this.fileSnapshot();
      try {
        this.commitFile(previous, next);
      } catch (error) {
        this.reload();
        throw new PanelTeambitionError('TB_CONFIGURATION_WRITE_FAILED', 409, 'request_failed', {
          reason: error instanceof Error ? error.name : 'write_failed',
        });
      }
      return { ...record, statusMap: {} };
    });
  }

  /**
   * Holds the same interprocess lock as configuration commits while a native
   * task write is checked and forwarded. This closes the activation window
   * between the final native claim check and the effective configuration.
   */
  async withNativeWriteLock<T>(update: () => T | Promise<T>): Promise<T> {
    return withStoreFileLock(this.filePath, `${this.filePath}.lock`, update);
  }

  private assertReadable(): void {
    if (this.unavailable) {
      throw new PanelTeambitionError('TB_CONFIGURATION_UNAVAILABLE', 503);
    }
  }

  private async commitAssociationChange(input: {
    instanceId: string;
    teamId: string;
    expectedRevision: number;
    organizationId: string;
    project: {
      id: string;
      organization_id: string;
      name: string;
      unique_id_prefix: string;
    };
    userId: string;
    requestId: string;
    now: string;
    action: 'change_project' | 'disconnect';
    state: 'active' | 'disconnected';
    beforeCommit?: () => Promise<void>;
  }): Promise<TeambitionTeamConfigurationRecord> {
    return withStoreFileLock(this.filePath, `${this.filePath}.lock`, async () => {
      this.refresh();
      this.assertReadable();
      if (this.degraded) {
        throw new PanelTeambitionError('TB_CONFIGURATION_STORE_INVALID', 503);
      }
      const current = this.configurations.get(key(input.instanceId, input.teamId));
      if (!current || current.managementSource !== 'page' || current.state !== 'active') {
        throw new PanelTeambitionError('TB_NOT_CONFIGURED', 503);
      }
      if (current.revision !== input.expectedRevision) {
        throw new PanelTeambitionError('TB_CONFIGURATION_CHANGED', 409, 'request_failed', {
          current_revision: current.revision,
        });
      }
      await input.beforeCommit?.();
      const record: TeambitionTeamConfigurationRecord = {
        ...current,
        revision: current.revision + 1,
        associationGeneration: (current.associationGeneration ?? current.revision) + 1,
        state: input.state,
        organizationId: input.project.organization_id,
        projectId: input.project.id,
        projectName: input.project.name,
        uniqueIdPrefix: input.project.unique_id_prefix,
        statusMap: {},
        updatedByUserId: input.userId,
        updatedAt: input.now,
      };
      const audit: TeambitionConfigurationAuditRecord = {
        requestId: input.requestId,
        instanceId: input.instanceId,
        teamId: input.teamId,
        memhubUserId: input.userId,
        action: input.action,
        organizationId: input.organizationId,
        projectId: input.project.id,
        beforeRevision: current.revision,
        afterRevision: record.revision,
        result: 'applied',
        createdAt: input.now,
      };
      const previous = this.fileSnapshot();
      this.configurations.set(key(input.instanceId, input.teamId), record);
      this.audits.push(audit);
      const next = this.fileSnapshot();
      try {
        this.commitFile(previous, next);
      } catch (error) {
        this.reload();
        throw new PanelTeambitionError('TB_CONFIGURATION_WRITE_FAILED', 409, 'request_failed', {
          reason: error instanceof Error ? error.name : 'write_failed',
        });
      }
      return { ...record, statusMap: {} };
    });
  }

  private refresh(): void {
    if (this.stateToken() !== this.fileState) this.reload();
  }

  private reload(): void {
    this.configurations.clear();
    this.audits = [];
    this.unavailable = false;
    this.degraded = false;
    if (existsSync(this.transactionPath)) {
      try {
        const transaction = this.readTransaction();
        this.applyFile(transaction.state === 'committed' ? transaction.next : transaction.previous);
        this.degraded = transaction.state === 'prepared' || !this.primaryIsReadable();
      } catch {
        this.unavailable = true;
      }
      this.fileState = this.stateToken();
      return;
    }
    if (!existsSync(this.filePath) && !existsSync(this.backupPath)) {
      this.fileState = this.stateToken();
      return;
    }
    let loaded = false;
    if (existsSync(this.filePath)) {
      try {
        this.applyFile(this.readConfigurationFile(this.filePath));
        loaded = true;
      } catch {
        this.degraded = true;
      }
    } else {
      this.degraded = true;
    }
    if (!loaded && existsSync(this.backupPath)) {
      this.configurations.clear();
      this.audits = [];
      try {
        const backup = this.readConfigurationFile(this.backupPath);
        if (!isCommittedBackup(backup)) throw new Error('backup is not commit-confirmed');
        this.applyFile(backup);
        loaded = true;
      } catch {
        this.unavailable = true;
      }
    }
    if (!loaded) this.unavailable = true;
    this.fileState = this.stateToken();
  }

  private reloadFailureAudits(): void {
    this.failureAudits = [];
    let content: string;
    try {
      content = readFileSync(this.failurePath, 'utf8');
    } catch {
      return;
    }
    for (const line of content.split('\n')) {
      if (!line) continue;
      try {
        const audit = JSON.parse(line) as TeambitionConfigurationAuditRecord;
        if (validateFailureAudit(audit)) this.failureAudits.push(audit);
      } catch {
        // Invalid best-effort audit lines are skipped, not treated as configuration damage.
      }
    }
  }

  private commitFile(previous: ConfigurationFile, next: ConfigurationFile): void {
    mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
    this.writeTransaction({
      version: 1,
      state: 'prepared',
      previous,
      next,
    });
    this.writeAtomic(this.filePath, next);
    this.writeTransaction({
      version: 1,
      state: 'committed',
      previous,
      next,
    });
    try {
      this.writeAtomic(this.backupPath, next);
      requireUnlink(this.transactionPath);
    } catch {
      // The committed transaction remains and is authoritative if the backup cannot be updated.
    }
    this.reload();
  }

  private fileSnapshot(): ConfigurationFile {
    return {
      version: 2,
      commitState: 'committed',
      configurations: [...this.configurations.values()].map((record) => ({
        ...record,
        statusMap: { ...record.statusMap },
      })),
      audits: this.audits.map((audit) => ({ ...audit })),
    };
  }

  private writeTransaction(transaction: ConfigurationTransaction): void {
    validateTransaction(transaction);
    this.writeAtomic(this.transactionPath, transaction);
  }

  private writeAtomic(path: string, value: unknown): void {
    const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify(value, null, 2), {
        encoding: 'utf8',
        mode: 0o600,
      });
      chmodSync(temporary, 0o600);
      renameSync(temporary, path);
    } finally {
      if (existsSync(temporary)) requireUnlink(temporary);
    }
  }

  private stateToken(): string {
    return `${fileToken(this.filePath)}|${fileToken(this.transactionPath)}`;
  }

  private primaryIsReadable(): boolean {
    try {
      validateFile(this.readConfigurationFile(this.filePath));
      return true;
    } catch {
      return false;
    }
  }

  private readTransaction(): ConfigurationTransaction {
    const transaction = JSON.parse(readFileSync(this.transactionPath, 'utf8')) as ConfigurationTransaction;
    validateTransaction(transaction);
    return transaction;
  }

  private readConfigurationFile(path: string): ConfigurationFile {
    const descriptor = openSync(path, 'r');
    let parsed: ConfigurationFile;
    try {
      parsed = JSON.parse(readFileSync(descriptor, 'utf8')) as ConfigurationFile;
    } catch {
      throw new Error('invalid Teambition team configuration store');
    } finally {
      closeSync(descriptor);
    }
    validateFile(parsed);
    return parsed;
  }

  private applyFile(file: ConfigurationFile): void {
    validateFile(file);
    this.configurations.clear();
    this.audits = [];
    for (const record of file.configurations) {
      this.configurations.set(key(record.instanceId, record.teamId), { ...record });
    }
    this.audits = file.audits.map((audit) => ({ ...audit }));
  }
}

function fileToken(path: string): string {
  try {
    const stats = statSync(path, { bigint: true });
    return `${stats.ino}:${stats.size}:${stats.mtimeNs}`;
  } catch {
    return 'missing';
  }
}

function isCommittedBackup(file: ConfigurationFile): boolean {
  return file.version === 2 && file.commitState === 'committed';
}

function key(instanceId: string, teamId: string): string {
  return JSON.stringify([instanceId, teamId]);
}

function sameProjectIds(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function validateFile(file: ConfigurationFile): void {
  if (
    !file ||
    (file.version !== 1 && file.version !== 2) ||
    (file.version === 1 && file.commitState !== undefined) ||
    (file.version === 2 && file.commitState !== 'committed') ||
    !Array.isArray(file.configurations) ||
    !Array.isArray(file.audits)
  ) {
    throw new Error('invalid Teambition team configuration store');
  }
  const configurationKeys = new Set<string>();
  for (const record of file.configurations) {
    if (
      !record ||
      typeof record.instanceId !== 'string' ||
      !record.instanceId ||
      typeof record.teamId !== 'string' ||
      !record.teamId ||
      !Number.isInteger(record.revision) ||
      record.revision < 1 ||
      (record.associationGeneration !== undefined &&
        (!Number.isInteger(record.associationGeneration) ||
          record.associationGeneration < 1)) ||
      record.managementSource !== 'page' ||
      !['active', 'disconnected', 'deployment_rollback'].includes(record.state) ||
      typeof record.organizationId !== 'string' ||
      !record.organizationId ||
      typeof record.projectId !== 'string' ||
      !record.projectId ||
      typeof record.projectName !== 'string' ||
      typeof record.uniqueIdPrefix !== 'string' ||
      !record.statusMap ||
      typeof record.statusMap !== 'object' ||
      Array.isArray(record.statusMap) ||
      typeof record.updatedByUserId !== 'string' ||
      !record.updatedByUserId ||
      typeof record.updatedAt !== 'string' ||
      !record.updatedAt
    ) {
      throw new Error('invalid Teambition team configuration record');
    }
    if (record.managementMigration !== undefined) {
      const marker = record.managementMigration;
      if (
        marker.source !== 'deployment' ||
        !Array.isArray(marker.fromProjectIds) ||
        marker.fromProjectIds.length < 1 ||
        marker.fromProjectIds.some((projectId) => typeof projectId !== 'string' || !projectId) ||
        new Set(marker.fromProjectIds).size !== marker.fromProjectIds.length ||
        typeof marker.requestId !== 'string' ||
        !marker.requestId ||
        typeof marker.migratedAt !== 'string' ||
        !marker.migratedAt
      ) {
        throw new Error('invalid Teambition team configuration migration marker');
      }
    }
    for (const [statusId, stage] of Object.entries(record.statusMap)) {
      if (!statusId || typeof stage !== 'string' || !CONFIGURATION_STAGES.has(stage)) {
        throw new Error('invalid Teambition team configuration record');
      }
    }
    const recordKey = key(record.instanceId, record.teamId);
    if (configurationKeys.has(recordKey)) {
      throw new Error('duplicate Teambition team configuration record');
    }
    configurationKeys.add(recordKey);
  }
  for (const audit of file.audits) {
    if (!validateAudit(audit)) {
      throw new Error('invalid Teambition team configuration audit');
    }
  }
}

function validateTransaction(transaction: ConfigurationTransaction): void {
  if (
    !transaction ||
    transaction.version !== 1 ||
    (transaction.state !== 'prepared' && transaction.state !== 'committed')
  ) {
    throw new Error('invalid Teambition team configuration transaction');
  }
  validateFile(transaction.previous);
  validateFile(transaction.next);
}

function validateAudit(audit: TeambitionConfigurationAuditRecord): boolean {
  return (
    !!audit &&
    typeof audit.requestId === 'string' &&
    !!audit.requestId &&
    typeof audit.instanceId === 'string' &&
    !!audit.instanceId &&
    typeof audit.teamId === 'string' &&
    !!audit.teamId &&
    typeof audit.memhubUserId === 'string' &&
    !!audit.memhubUserId &&
    [
      'activate',
      'change_project',
      'disconnect',
      'migrate_management',
      'rollback_management',
    ].includes(audit.action) &&
    typeof audit.organizationId === 'string' &&
    !!audit.organizationId &&
    typeof audit.projectId === 'string' &&
    !!audit.projectId &&
    Number.isInteger(audit.beforeRevision) &&
    audit.beforeRevision >= 0 &&
    Number.isInteger(audit.afterRevision) &&
    audit.afterRevision >= 0 &&
    (audit.result === 'applied' || audit.result === 'failed') &&
    (audit.result !== 'failed' || (typeof audit.errorCode === 'string' && !!audit.errorCode)) &&
    (audit.result !== 'applied' || audit.errorCode === undefined) &&
    (audit.pendingWriteReason === undefined ||
      (typeof audit.pendingWriteReason === 'string' && audit.pendingWriteReason.length <= 500)) &&
    (audit.pendingWriteConfirmations === undefined ||
      (Array.isArray(audit.pendingWriteConfirmations) &&
        audit.pendingWriteConfirmations.every(validatePendingWriteAudit))) &&
    typeof audit.createdAt === 'string' &&
    !!audit.createdAt
  );
}

function validatePendingWriteAudit(
  value: TeambitionManagementMigrationPendingWriteAudit,
): boolean {
  return (
    !!value &&
    typeof value.project_id === 'string' &&
    !!value.project_id &&
    typeof value.confirmation_id === 'string' &&
    !!value.confirmation_id &&
    typeof value.confirmation_request_id === 'string' &&
    !!value.confirmation_request_id &&
    (value.reason === null || typeof value.reason === 'string') &&
    typeof value.state_digest === 'string' &&
    !!value.state_digest &&
    typeof value.claim_digest === 'string' &&
    !!value.claim_digest &&
    typeof value.pending_digest === 'string' &&
    !!value.pending_digest &&
    typeof value.confirmed_at === 'string' &&
    !!value.confirmed_at &&
    Array.isArray(value.pending_writes) &&
    value.pending_writes.every((write) =>
      !!write &&
      typeof write.confirmation_id === 'string' &&
      write.confirmation_id === value.confirmation_id &&
      typeof write.request_id === 'string' &&
      !!write.request_id &&
      PENDING_WRITE_OPERATIONS.has(write.operation) &&
      (write.task_id === null || typeof write.task_id === 'string') &&
      typeof write.agent_id === 'string' &&
      !!write.agent_id &&
      typeof write.user_id === 'string' &&
      !!write.user_id &&
      (write.state === 'pending' || write.state === 'indeterminate') &&
      typeof write.updated_at === 'string' &&
      !!write.updated_at &&
      !!write.reconciliation &&
      ['verified', 'unknown', 'not_attempted'].includes(write.reconciliation.state) &&
      (write.reconciliation.reason === undefined ||
        typeof write.reconciliation.reason === 'string'),
    )
  );
}

function validateFailureAudit(audit: TeambitionConfigurationAuditRecord): boolean {
  return (
    validateAudit(audit) &&
    audit.result === 'failed' &&
    typeof audit.errorCode === 'string' &&
    !!audit.errorCode
  );
}

function requireUnlink(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Cleanup must not hide the original rename error.
  }
}
