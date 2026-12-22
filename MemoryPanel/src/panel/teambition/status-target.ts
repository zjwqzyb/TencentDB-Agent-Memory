import { PanelTeambitionError, type TeambitionIssueStage } from './contracts.js';

/**
 * TB taskflow status id -> Memhub stage, as shared by every team on one
 * project. Values stay strings until checked, like the deployment config.
 */
export type TeambitionStatusMapping = Readonly<Record<string, string>>;

const STAGES = new Set<TeambitionIssueStage>([
  'backlog',
  'todo',
  'in_progress',
  'in_review',
  'done',
  'cancelled',
]);

export type TeambitionStatusTargetSource = 'explicit' | 'team_default' | 'unique_candidate';

export interface TeambitionStatusTarget {
  statusId: string;
  stage: TeambitionIssueStage;
  source: TeambitionStatusTargetSource;
}

/** Every status of the mapping that means `stage`, in mapping order. */
export function statusCandidates(
  mapping: TeambitionStatusMapping,
  stage: TeambitionIssueStage,
): string[] {
  return Object.entries(mapping)
    .filter(([, value]) => value === stage && STAGES.has(value as TeambitionIssueStage))
    .map(([statusId]) => statusId);
}

/**
 * Decides which TB status one write may use. An explicit target is validated
 * and never replaced by a default. Without one, the team default wins, then
 * the only candidate. For an existing task, the caller may narrow multiple
 * candidates to the statuses that operator can currently move the task to.
 * Nothing is ever chosen by mapping order.
 *
 * Returns null when the request names neither a stage nor a status, which
 * means the write does not touch the status at all.
 */
export function resolveStatusTarget(input: {
  mapping: TeambitionStatusMapping;
  stage?: TeambitionIssueStage;
  explicitStatusId?: string;
  teamDefaultStatusId?: string | null;
  availableStatusIds?: string[];
}): TeambitionStatusTarget | null {
  const { mapping } = input;
  if (input.explicitStatusId !== undefined) {
    const mappedStage = mapping[input.explicitStatusId];
    if (
      !mappedStage ||
      !STAGES.has(mappedStage as TeambitionIssueStage) ||
      (input.stage !== undefined && mappedStage !== input.stage)
    ) {
      throw new PanelTeambitionError('TB_STATUS_TARGET_INVALID', 409, 'request_failed', {
        stage: input.stage ?? null,
        status_id: input.explicitStatusId,
        candidates: input.stage === undefined ? [] : statusCandidates(mapping, input.stage),
      });
    }
    return {
      statusId: input.explicitStatusId,
      stage: mappedStage as TeambitionIssueStage,
      source: 'explicit',
    };
  }
  if (input.stage === undefined) return null;
  const candidates = statusCandidates(mapping, input.stage);
  if (input.teamDefaultStatusId && candidates.includes(input.teamDefaultStatusId)) {
    return { statusId: input.teamDefaultStatusId, stage: input.stage, source: 'team_default' };
  }
  if (candidates.length === 1) {
    return { statusId: candidates[0]!, stage: input.stage, source: 'unique_candidate' };
  }
  if (!candidates.length) {
    throw new PanelTeambitionError('TB_STATUS_MAPPING_UNAVAILABLE', 409, 'request_failed', {
      stage: input.stage,
    });
  }
  const availableStatusIds = input.availableStatusIds;
  if (availableStatusIds !== undefined) {
    const currentCandidates = candidates.filter((statusId) =>
      availableStatusIds.includes(statusId),
    );
    if (currentCandidates.length === 1) {
      return {
        statusId: currentCandidates[0]!,
        stage: input.stage,
        source: 'unique_candidate',
      };
    }
    if (!currentCandidates.length) {
      throw new PanelTeambitionError('TB_STATUS_TARGET_UNAVAILABLE', 409, 'request_failed', {
        stage: input.stage,
        status_id: null,
        candidates: [],
      });
    }
    throw new PanelTeambitionError('TB_STATUS_AMBIGUOUS', 409, 'request_failed', {
      stage: input.stage,
      candidates: currentCandidates,
      ...(input.teamDefaultStatusId ? { inactive_default: input.teamDefaultStatusId } : {}),
    });
  }
  throw new PanelTeambitionError('TB_STATUS_AMBIGUOUS', 409, 'request_failed', {
    stage: input.stage,
    candidates,
    ...(input.teamDefaultStatusId ? { inactive_default: input.teamDefaultStatusId } : {}),
  });
}

/**
 * Reads `teambition.task.tfs-available` as answered through the operator's
 * own grant, so the options already reflect the workflow and that person's
 * permission. The read-only pilot confirmed a current status plus a list of
 * options but did not record the option field names, so ids are read from
 * the names the write tool (`taskflowstatusId`) and the task read (`tfsId`)
 * use, then `id`. Returns null when nothing recognisable is found; callers
 * must then refuse instead of trusting the mapping alone.
 */
export function availableStatusIds(
  payload: Record<string, unknown>,
): { current: string | null; options: string[] } | null {
  const result: unknown = payload.result;
  const container = isRecord(result) ? result : payload;
  const rawOptions: unknown[] | null = Array.isArray(result)
    ? result
    : isRecord(result) && Array.isArray(result.options)
      ? result.options
      : Array.isArray(container.options)
        ? container.options
        : null;
  if (!rawOptions) return null;
  const options = rawOptions.flatMap((option) => {
    if (!isRecord(option)) return [];
    const id = option.taskflowstatusId ?? option.tfsId ?? option.id;
    return typeof id === 'string' && id ? [id] : [];
  });
  if (!options.length && rawOptions.length) return null;
  const current = container.currentStatus ?? container.tfsId ?? container.taskflowstatusId;
  return { current: typeof current === 'string' ? current : null, options };
}

/** Key names only, so an unrecognised live shape can be corrected without leaking content. */
export function describeStatusShape(payload: Record<string, unknown>): Record<string, unknown> {
  const result: unknown = payload.result;
  const first: unknown = Array.isArray(result)
    ? result[0]
    : isRecord(result) && Array.isArray(result.options)
      ? result.options[0]
      : Array.isArray(payload.options)
        ? payload.options[0]
        : undefined;
  return {
    payload_keys: Object.keys(payload),
    result: isRecord(result) ? Object.keys(result) : Array.isArray(result) ? 'array' : typeof result,
    option_keys: isRecord(first) ? Object.keys(first) : typeof first,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
