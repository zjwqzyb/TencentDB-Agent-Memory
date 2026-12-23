import type { TeambitionIssueStage } from './contracts.js';
import type { TeambitionStatusMapping } from './status-target.js';

const STAGE_ORDER: readonly TeambitionIssueStage[] = [
  'backlog',
  'todo',
  'in_progress',
  'in_review',
  'done',
  'cancelled',
];

export type TeambitionStatusMappingDiffChange =
  | 'unchanged'
  | 'stage_changed'
  | 'legacy_only'
  | 'shared_only';

export interface TeambitionStatusMappingDiffEntry {
  statusId: string;
  legacyStage: TeambitionIssueStage | null;
  sharedStage: TeambitionIssueStage | null;
  change: TeambitionStatusMappingDiffChange;
}

export type TeambitionStatusDefaultImpactState =
  | 'valid'
  | 'stage_changed'
  | 'missing_in_shared';

export interface TeambitionStatusDefaultImpact {
  stage: TeambitionIssueStage;
  statusId: string;
  state: TeambitionStatusDefaultImpactState;
}

export type TeambitionStatusMappingMigrationAction =
  | 'use_shared'
  | 'save_draft'
  | 'recompare';

export interface TeambitionStatusMappingMigrationDecision {
  action: TeambitionStatusMappingMigrationAction;
  requiredPermission: 'team_management' | 'team_and_project_management';
  effectiveMapping: TeambitionStatusMapping | null;
  draftMapping: TeambitionStatusMapping | null;
  diff: TeambitionStatusMappingDiffEntry[];
  defaultImpact: TeambitionStatusDefaultImpact[];
}

/**
 * Compares a deployment mapping with the shared mapping that page-managed
 * teams already use for the same project. The result is deterministic and
 * contains no identity data, so it can be shown directly in a review step.
 */
export function statusMappingDiff(
  legacy: TeambitionStatusMapping,
  shared: TeambitionStatusMapping,
): TeambitionStatusMappingDiffEntry[] {
  const statusIds = [...new Set([
    ...Object.keys(legacy),
    ...Object.keys(shared),
  ])].sort((left, right) => left.localeCompare(right));

  return statusIds.map((statusId) => {
    const legacyStage = (legacy[statusId] as TeambitionIssueStage | undefined) ?? null;
    const sharedStage = (shared[statusId] as TeambitionIssueStage | undefined) ?? null;
    const change: TeambitionStatusMappingDiffChange =
      legacyStage === null
        ? 'shared_only'
        : sharedStage === null
          ? 'legacy_only'
          : legacyStage === sharedStage
            ? 'unchanged'
            : 'stage_changed';
    return {
      statusId,
      legacyStage,
      sharedStage,
      change,
    };
  });
}

/**
 * Reports which team defaults survive the shared mapping. A default remains
 * valid only when the same status still maps to the same Memhub stage.
 */
export function statusDefaultImpact(
  legacy: TeambitionStatusMapping,
  shared: TeambitionStatusMapping,
  defaults: Partial<Record<TeambitionIssueStage, string>>,
): TeambitionStatusDefaultImpact[] {
  return STAGE_ORDER
    .filter((stage) => defaults[stage] !== undefined)
    .map((stage) => {
      const statusId = defaults[stage]!;
      const sharedStage = shared[statusId] ?? null;
      const state: TeambitionStatusDefaultImpactState =
        sharedStage === null
          ? 'missing_in_shared'
          : sharedStage === stage
            ? 'valid'
            : 'stage_changed';
      return { stage, statusId, state };
    });
}

/**
 * Decides how a migration to page management should treat the status mapping.
 * A published shared mapping always wins; the legacy mapping is only a draft
 * while no shared mapping exists, and a draft that meets a later shared
 * mapping must be compared again instead of overwriting it.
 */
export function decideStatusMappingMigration(input: {
  legacy: TeambitionStatusMapping;
  shared: TeambitionStatusMapping | null;
  draft?: TeambitionStatusMapping | null;
  defaults?: Partial<Record<TeambitionIssueStage, string>>;
}): TeambitionStatusMappingMigrationDecision {
  const legacy = { ...input.legacy };
  const defaults = input.defaults ?? {};
  if (input.shared === null) {
    return {
      action: 'save_draft',
      requiredPermission: 'team_and_project_management',
      effectiveMapping: null,
      draftMapping: legacy,
      diff: [],
      defaultImpact: [],
    };
  }

  const shared = { ...input.shared };
  const draft = input.draft ?? null;
  return {
    action: draft === null ? 'use_shared' : 'recompare',
    requiredPermission: 'team_management',
    effectiveMapping: shared,
    draftMapping: null,
    diff: statusMappingDiff(legacy, shared),
    defaultImpact: statusDefaultImpact(legacy, shared, defaults),
  };
}
