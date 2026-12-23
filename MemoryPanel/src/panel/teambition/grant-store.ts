import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { withStoreFileLock } from './store-file-lock.js';

export interface TeambitionGrantRecord {
  key: string;
  grantId: string;
  instanceId: string;
  teamId: string;
  memhubUserId: string;
  organizationId: string;
  encryptedGrant: string;
  createdAt: string;
  updatedAt: string;
}

export interface TeambitionGrantSecret {
  version: 1;
  instanceId: string;
  teamId: string;
  memhubUserId: string;
  organizationId: string;
  tbUserId: string;
  accessToken: string;
  refreshToken: string | null;
  expiresAt: number;
  scopes: string[];
}

export interface TeambitionGrantStore {
  get(key: string): TeambitionGrantRecord | null;
  save(record: TeambitionGrantRecord, expectedGrantId?: string): void;
  delete(key: string, expectedGrantId?: string): boolean;
  listForTeam(instanceId: string, teamId: string): TeambitionGrantRecord[];
  removeForTeam(instanceId: string, teamId: string): Promise<TeambitionGrantRecord[]>;
  restoreRecords(records: readonly TeambitionGrantRecord[]): Promise<number>;
}

export function teambitionGrantKey(scope: TeambitionQueryScopeLike): string {
  const value = JSON.stringify([scope.instanceId, scope.teamId, scope.memhubUserId]);
  return createHash('sha256').update(value).digest('base64url');
}

interface TeambitionQueryScopeLike {
  instanceId: string;
  teamId: string;
  memhubUserId: string;
}

interface GrantFile {
  version: 1;
  grants: TeambitionGrantRecord[];
}

/**
 * Single-process personal grant store. Tokens exist only in encryptedGrant.
 * Identity is also inside the encrypted payload for tamper checks.
 * Memory changes become visible only after the atomic file replacement succeeds.
 */
export class FileTeambitionGrantStore implements TeambitionGrantStore {
  private grants = new Map<string, TeambitionGrantRecord>();

  constructor(private readonly filePath: string) {
    this.load();
  }

  get(key: string): TeambitionGrantRecord | null {
    return this.grants.get(key) ?? null;
  }

  save(record: TeambitionGrantRecord, expectedGrantId?: string): void {
    if (expectedGrantId !== undefined) {
      const current = this.grants.get(record.key);
      if (!current || current.grantId !== expectedGrantId) {
        throw new Error('Teambition grant changed during an update');
      }
    }
    const updated = new Map(this.grants);
    updated.set(record.key, record);
    this.flush(updated.values());
    this.grants = updated;
  }

  delete(key: string, expectedGrantId?: string): boolean {
    const current = this.grants.get(key);
    if (!current || (expectedGrantId !== undefined && current.grantId !== expectedGrantId)) {
      return false;
    }
    const updated = new Map(this.grants);
    updated.delete(key);
    this.flush(updated.values());
    this.grants = updated;
    return true;
  }

  listForTeam(instanceId: string, teamId: string): TeambitionGrantRecord[] {
    return [...this.grants.values()].filter(
      (record) => record.instanceId === instanceId && record.teamId === teamId,
    );
  }

  async removeForTeam(instanceId: string, teamId: string): Promise<TeambitionGrantRecord[]> {
    return withStoreFileLock(this.filePath, `${this.filePath}.lock`, async () => {
      this.reload();
      const removed = this.listForTeam(instanceId, teamId);
      if (removed.length === 0) return [];
      const updated = new Map(this.grants);
      for (const record of removed) updated.delete(record.key);
      this.flush(updated.values());
      this.grants = updated;
      return removed;
    });
  }

  async restoreRecords(records: readonly TeambitionGrantRecord[]): Promise<number> {
    if (records.length === 0) return 0;
    return withStoreFileLock(this.filePath, `${this.filePath}.lock`, async () => {
      this.reload();
      const updated = new Map(this.grants);
      let restored = 0;
      for (const record of records) {
        if (updated.has(record.key)) continue;
        updated.set(record.key, record);
        restored += 1;
      }
      if (restored > 0) {
        this.flush(updated.values());
        this.grants = updated;
      }
      return restored;
    });
  }

  private load(): void {
    if (!existsSync(this.filePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<GrantFile>;
      if (parsed.version !== 1 || !Array.isArray(parsed.grants)) return;
      for (const grant of parsed.grants) {
        if (
          grant &&
          typeof grant.key === 'string' &&
          typeof grant.grantId === 'string' &&
          typeof grant.encryptedGrant === 'string'
        ) {
          this.grants.set(grant.key, grant);
        }
      }
    } catch {
      throw new Error(`invalid Teambition grant store: ${this.filePath}`);
    }
  }

  private reload(): void {
    this.grants = new Map<string, TeambitionGrantRecord>();
    if (!existsSync(this.filePath)) return;
    const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<GrantFile>;
    if (parsed.version !== 1 || !Array.isArray(parsed.grants)) {
      throw new Error(`invalid Teambition grant store: ${this.filePath}`);
    }
    for (const grant of parsed.grants) {
      if (
        grant &&
        typeof grant.key === 'string' &&
        typeof grant.grantId === 'string' &&
        typeof grant.encryptedGrant === 'string'
      ) {
        this.grants.set(grant.key, grant);
      }
    }
  }

  private flush(records: Iterable<TeambitionGrantRecord>): void {
    mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
    const temporaryPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    writeFileSync(
      temporaryPath,
      JSON.stringify({ version: 1, grants: [...records] }, null, 2),
      { encoding: 'utf8', mode: 0o600 },
    );
    chmodSync(temporaryPath, 0o600);
    renameSync(temporaryPath, this.filePath);
  }
}
