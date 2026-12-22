import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { PanelTeambitionError } from './contracts.js';
import { withStoreFileLock } from './store-file-lock.js';

export interface TeambitionTeamConfigurationRecord {
  instanceId: string;
  teamId: string;
  revision: number;
  managementSource: 'page';
  state: 'active' | 'disconnected';
  organizationId: string;
  projectId: string;
  projectName: string;
  uniqueIdPrefix: string;
  statusMap: Record<string, string>;
  updatedByUserId: string;
  updatedAt: string;
}

export interface TeambitionConfigurationAuditRecord {
  requestId: string;
  instanceId: string;
  teamId: string;
  memhubUserId: string;
  action: 'activate';
  organizationId: string;
  projectId: string;
  beforeRevision: number;
  afterRevision: number;
  result: 'applied' | 'failed';
  errorCode?: string;
  createdAt: string;
}

interface ConfigurationFile {
  version: 1;
  configurations: TeambitionTeamConfigurationRecord[];
  audits: TeambitionConfigurationAuditRecord[];
}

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

  constructor(private readonly filePath: string) {
    this.backupPath = `${filePath}.last-good.json`;
    this.failurePath = `${filePath}.failures.jsonl`;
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
  }): void {
    const audit: TeambitionConfigurationAuditRecord = {
      requestId: input.requestId,
      instanceId: input.instanceId,
      teamId: input.teamId,
      memhubUserId: input.memhubUserId,
      action: 'activate',
      organizationId: input.organizationId,
      projectId: input.projectId,
      beforeRevision: input.beforeRevision,
      afterRevision: input.afterRevision,
      result: 'failed',
      errorCode: input.errorCode,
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
        createdAt: input.now,
      };
      this.configurations.set(key(input.instanceId, input.teamId), record);
      this.audits.push(audit);
      try {
        this.writeCurrentFile();
      } catch (error) {
        this.reload();
        throw new PanelTeambitionError('TB_CONFIGURATION_WRITE_FAILED', 409, 'request_failed', {
          reason: error instanceof Error ? error.name : 'write_failed',
        });
      }
      return { ...record, statusMap: {} };
    });
  }

  private assertReadable(): void {
    if (this.unavailable) {
      throw new PanelTeambitionError('TB_CONFIGURATION_UNAVAILABLE', 503);
    }
  }

  private writeCurrentFile(): void {
    const file: ConfigurationFile = {
      version: 1,
      configurations: [...this.configurations.values()],
      audits: this.audits,
    };
    validateFile(file);
    mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
    const primaryTemporary = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    const backupTemporary = `${this.backupPath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      writeFileSync(primaryTemporary, JSON.stringify(file, null, 2), { encoding: 'utf8', mode: 0o600 });
      writeFileSync(backupTemporary, JSON.stringify(file, null, 2), { encoding: 'utf8', mode: 0o600 });
      chmodSync(primaryTemporary, 0o600);
      chmodSync(backupTemporary, 0o600);
      renameSync(backupTemporary, this.backupPath);
      renameSync(primaryTemporary, this.filePath);
    } finally {
      if (existsSync(primaryTemporary)) requireUnlink(primaryTemporary);
      if (existsSync(backupTemporary)) requireUnlink(backupTemporary);
    }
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
    this.configurations.clear();
    this.audits = [];
    this.unavailable = false;
    this.degraded = false;
    if (!existsSync(this.filePath) && !existsSync(this.backupPath)) {
      this.fileState = 'missing';
      return;
    }
    let loaded = false;
    if (existsSync(this.filePath)) {
      try {
        this.loadFile(this.filePath, false);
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
        this.loadFile(this.backupPath, true);
        loaded = true;
      } catch {
        this.unavailable = true;
      }
    }
    if (!loaded) this.unavailable = true;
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
        if (validateAudit(audit)) this.failureAudits.push(audit);
      } catch {
        // Invalid best-effort audit lines are skipped, not treated as configuration damage.
      }
    }
  }

  private loadFile(path: string, fromBackup: boolean): void {
    const descriptor = openSync(path, 'r');
    let parsed: ConfigurationFile;
    try {
      const stats = fstatSync(descriptor, { bigint: true });
      parsed = JSON.parse(readFileSync(descriptor, 'utf8')) as ConfigurationFile;
      this.fileState = fromBackup ? `backup:${stats.ino}:${stats.size}:${stats.mtimeNs}` : `${stats.ino}:${stats.size}:${stats.mtimeNs}`;
    } catch {
      throw new Error('invalid Teambition team configuration store');
    } finally {
      closeSync(descriptor);
    }
    validateFile(parsed);
    for (const record of parsed.configurations) {
      this.configurations.set(key(record.instanceId, record.teamId), record);
    }
    this.audits = [...parsed.audits];
  }
}

function key(instanceId: string, teamId: string): string {
  return JSON.stringify([instanceId, teamId]);
}

function validateFile(file: ConfigurationFile): void {
  if (!file || file.version !== 1 || !Array.isArray(file.configurations) || !Array.isArray(file.audits)) {
    throw new Error('invalid Teambition team configuration store');
  }
  for (const record of file.configurations) {
    if (
      !record ||
      typeof record.instanceId !== 'string' ||
      typeof record.teamId !== 'string' ||
      !Number.isInteger(record.revision) ||
      record.revision < 1 ||
      record.managementSource !== 'page' ||
      !['active', 'disconnected'].includes(record.state) ||
      typeof record.organizationId !== 'string' ||
      typeof record.projectId !== 'string' ||
      typeof record.projectName !== 'string' ||
      typeof record.uniqueIdPrefix !== 'string' ||
      !record.statusMap ||
      typeof record.updatedByUserId !== 'string' ||
      typeof record.updatedAt !== 'string'
    ) {
      throw new Error('invalid Teambition team configuration record');
    }
  }
}

function validateAudit(audit: TeambitionConfigurationAuditRecord): boolean {
  return (
    !!audit &&
    typeof audit.requestId === 'string' &&
    typeof audit.instanceId === 'string' &&
    typeof audit.teamId === 'string' &&
    typeof audit.memhubUserId === 'string' &&
    audit.action === 'activate' &&
    typeof audit.organizationId === 'string' &&
    typeof audit.projectId === 'string' &&
    Number.isInteger(audit.beforeRevision) &&
    audit.beforeRevision >= 0 &&
    Number.isInteger(audit.afterRevision) &&
    audit.afterRevision >= 0 &&
    audit.result === 'failed' &&
    typeof audit.errorCode === 'string' &&
    typeof audit.createdAt === 'string'
  );
}

function requireUnlink(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Cleanup must not hide the original rename error.
  }
}
