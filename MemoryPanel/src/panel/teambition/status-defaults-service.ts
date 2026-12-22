import type { TeambitionCaller, TeambitionIssueStage } from './contracts.js';
import { PanelTeambitionError } from './contracts.js';
import type { FileTeambitionStatusDefaultsStore } from './status-defaults-store.js';
import { statusCandidates, type TeambitionStatusMapping } from './status-target.js';

const STAGES: readonly TeambitionIssueStage[] = [
  'backlog',
  'todo',
  'in_progress',
  'in_review',
  'done',
  'cancelled',
];

/** Live membership, role and effective mapping of the caller's team. */
export interface TeambitionStatusDefaultsContext {
  memhubUserId: string;
  canManage: boolean;
  scope: {
    /** The single project the team works in, or null while several are allowed. */
    projectId: string | null;
    statusMap: TeambitionStatusMapping;
  } | null;
}

export interface TeambitionStatusDefaultsView {
  configured: boolean;
  can_manage: boolean;
  project_id: string | null;
  stages: Array<{
    stage: TeambitionIssueStage;
    candidates: string[];
    default_status_id: string | null;
    /** False once the stored default no longer maps to the stage or project. */
    default_effective: boolean;
    resolution: 'team_default' | 'unique_candidate' | 'ambiguous' | 'unmapped';
  }>;
}

/**
 * Team-level default writeback statuses. Any member may look; only an
 * effective owner or administrator may change, and only within the statuses
 * the mapping currently offers for that stage.
 */
export class PanelTeambitionStatusDefaultsService {
  constructor(private readonly deps: {
    store: FileTeambitionStatusDefaultsStore;
    context: (caller: TeambitionCaller) => Promise<TeambitionStatusDefaultsContext>;
    /** Wall-clock milliseconds, like the other Teambition services. */
    now?: () => number;
  }) {}

  private nowIso(): string {
    return new Date((this.deps.now ?? Date.now)()).toISOString();
  }

  async view(caller: TeambitionCaller): Promise<TeambitionStatusDefaultsView> {
    const context = await this.deps.context(caller);
    if (!context.scope) {
      return { configured: false, can_manage: context.canManage, project_id: null, stages: [] };
    }
    return this.viewFor(caller, { ...context, scope: context.scope });
  }

  async set(
    caller: TeambitionCaller,
    input: { stage: TeambitionIssueStage; statusId: string },
  ): Promise<TeambitionStatusDefaultsView> {
    const context = await this.managerContext(caller);
    const candidates = statusCandidates(context.scope!.statusMap, input.stage);
    if (!candidates.includes(input.statusId)) {
      throw new PanelTeambitionError('TB_STATUS_TARGET_INVALID', 409, 'request_failed', {
        stage: input.stage,
        status_id: input.statusId,
        candidates,
      });
    }
    await this.deps.store.set({
      instanceId: caller.instanceId,
      teamId: caller.teamId,
      projectId: context.scope!.projectId!,
      stage: input.stage,
      statusId: input.statusId,
      userId: context.memhubUserId,
      now: this.nowIso(),
    });
    return this.viewFor(caller, context);
  }

  async clear(
    caller: TeambitionCaller,
    input: { stage: TeambitionIssueStage },
  ): Promise<TeambitionStatusDefaultsView> {
    const context = await this.managerContext(caller);
    await this.deps.store.clear({
      instanceId: caller.instanceId,
      teamId: caller.teamId,
      stage: input.stage,
      userId: context.memhubUserId,
      now: this.nowIso(),
    });
    return this.viewFor(caller, context);
  }

  private async managerContext(
    caller: TeambitionCaller,
  ): Promise<TeambitionStatusDefaultsContext & { scope: NonNullable<TeambitionStatusDefaultsContext['scope']> }> {
    const context = await this.deps.context(caller);
    if (!context.canManage) throw new PanelTeambitionError('TB_MANAGEMENT_FORBIDDEN', 403);
    if (!context.scope) throw new PanelTeambitionError('TB_NOT_CONFIGURED', 503);
    if (!context.scope.projectId) throw new PanelTeambitionError('TB_PROJECT_NOT_AUTHORIZED', 403);
    return { ...context, scope: context.scope };
  }

  private viewFor(
    caller: TeambitionCaller,
    context: TeambitionStatusDefaultsContext & { scope: NonNullable<TeambitionStatusDefaultsContext['scope']> },
  ): TeambitionStatusDefaultsView {
    const record = this.deps.store.get(caller.instanceId, caller.teamId);
    const sameProject = record?.projectId === context.scope.projectId;
    return {
      configured: true,
      can_manage: context.canManage,
      project_id: context.scope.projectId,
      stages: STAGES.map((stage) => {
        const candidates = statusCandidates(context.scope.statusMap, stage);
        const stored = sameProject ? record!.defaults[stage] : undefined;
        const effective = stored !== undefined && candidates.includes(stored);
        return {
          stage,
          candidates,
          default_status_id: stored ?? null,
          default_effective: effective,
          resolution:
            effective
              ? 'team_default'
              : candidates.length === 1
                ? 'unique_candidate'
                : candidates.length
                  ? 'ambiguous'
                  : 'unmapped',
        };
      }),
    };
  }
}
