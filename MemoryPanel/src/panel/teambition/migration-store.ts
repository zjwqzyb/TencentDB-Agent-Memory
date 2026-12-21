import { readFileSync } from 'node:fs';
import type { PanelTeambitionTeamScope } from '../config/panel-config.js';

const LEGACY_TASK_ID_PATTERN = /^task-(?!tb-)[A-Za-z0-9_-]{1,100}$/;

/**
 * One row of the migration tool's output. `memhubTaskId` is the historical
 * identity that sessions, memories and evaluations still reference;
 * `tbTaskId` is the Teambition task that replaced it inside `projectId`.
 * The row holds identifiers only.
 */
export interface TeambitionMigrationLink {
  teamId: string;
  organizationId: string;
  projectId: string;
  memhubTaskId: string;
  tbTaskId: string;
}

export interface TeambitionMigrationStore {
  /** The mapping for one historical identity in one team, or null when none was imported. */
  get(teamId: string, legacyTaskId: string): TeambitionMigrationLink | null;
  list(): readonly TeambitionMigrationLink[];
  readonly size: number;
}

/** Messages name the entry and the rule only; they never echo tenant identifiers. */
export class TeambitionMigrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TeambitionMigrationError';
  }
}

/**
 * Reads the migration file once and refuses to serve anything from a mapping
 * that contradicts itself or the configured team scopes. Every row must name
 * a configured team, that team's organization and a project inside its scope
 * (the default project when the team has one). One historical identity maps
 * to exactly one Teambition task and one Teambition task to exactly one
 * historical identity within a team.
 */
export function loadTeambitionMigrationStore(
  filePath: string,
  teamScopes: ReadonlyMap<string, PanelTeambitionTeamScope>,
): TeambitionMigrationStore {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
  } catch {
    throw new TeambitionMigrationError(
      `Teambition migration mapping is unreadable: ${filePath}`,
    );
  }
  if (!Array.isArray(parsed)) {
    throw new TeambitionMigrationError('Teambition migration mapping must be a JSON array');
  }
  const links: TeambitionMigrationLink[] = [];
  const byLegacyTask = new Map<string, TeambitionMigrationLink>();
  const byTeambitionTask = new Map<string, string>();
  parsed.forEach((row, index) => {
    const position = index + 1;
    const invalid = (reason: string) =>
      new TeambitionMigrationError(`Teambition migration mapping entry ${position} ${reason}`);
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      throw invalid('is not an object');
    }
    const link = row as Partial<TeambitionMigrationLink>;
    if (
      !isResourceId(link.teamId) ||
      !isResourceId(link.organizationId) ||
      !isResourceId(link.projectId) ||
      !isResourceId(link.memhubTaskId) ||
      !isResourceId(link.tbTaskId)
    ) {
      throw invalid('is missing a non-empty identifier');
    }
    if (!LEGACY_TASK_ID_PATTERN.test(link.memhubTaskId)) {
      throw invalid('does not name a historical task-* identity');
    }
    const scope = teamScopes.get(link.teamId);
    if (!scope) throw invalid('names a team that is not configured for Teambition');
    if (scope.organizationId !== link.organizationId) {
      throw invalid('does not match the organization configured for its team');
    }
    if (!scope.projectIds.includes(link.projectId)) {
      throw invalid('names a project outside the scope configured for its team');
    }
    if (scope.defaultProjectId !== undefined && scope.defaultProjectId !== link.projectId) {
      throw invalid('names a project other than the default project configured for its team');
    }
    const legacyKey = `${link.teamId}\n${link.memhubTaskId}`;
    const earlier = byLegacyTask.get(legacyKey);
    if (earlier) {
      if (earlier.projectId !== link.projectId || earlier.tbTaskId !== link.tbTaskId) {
        throw invalid('conflicts with an earlier mapping for the same historical task_id');
      }
      return;
    }
    const teambitionKey = `${link.teamId}\n${link.projectId}\n${link.tbTaskId}`;
    const earlierLegacyTask = byTeambitionTask.get(teambitionKey);
    if (earlierLegacyTask !== undefined && earlierLegacyTask !== link.memhubTaskId) {
      throw invalid('maps a Teambition task that an earlier entry maps to another historical task_id');
    }
    const frozen = Object.freeze({
      teamId: link.teamId,
      organizationId: link.organizationId,
      projectId: link.projectId,
      memhubTaskId: link.memhubTaskId,
      tbTaskId: link.tbTaskId,
    });
    byLegacyTask.set(legacyKey, frozen);
    byTeambitionTask.set(teambitionKey, link.memhubTaskId);
    links.push(frozen);
  });
  return {
    get: (teamId, legacyTaskId) => byLegacyTask.get(`${teamId}\n${legacyTaskId}`) ?? null,
    list: () => links,
    get size() {
      return links.length;
    },
  };
}

function isResourceId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 200 &&
    !/[\s\u0000-\u001f\u007f]/.test(value)
  );
}
