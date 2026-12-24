import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import type { Logger } from '../infra/logger.js';
import type { TeambitionBindingRecord } from './binding-store.js';
import { PanelTeambitionError, type TeambitionCaller } from './contracts.js';
import type { PanelTeambitionService } from './service.js';
import { withStoreFileLock } from './store-file-lock.js';

interface WatcherOptions {
  service: PanelTeambitionService;
  caller: TeambitionCaller;
  projectIds: readonly string[];
  taskIds: readonly string[];
  intervalMs: number;
  stateStorePath: string;
  logger: Logger;
  now?: () => number;
}

interface TaskState {
  // Only a newer native completion can start another write, even when a
  // reopen and a second completion both happened between consecutive polls.
  through: number;
  dueDate: string | null;
  pending?: { statusId: string; startDate: string | null };
}

interface WatcherState {
  version: 1;
  tasks: Record<string, TaskState>;
}

function loadState(path: string): WatcherState {
  if (!existsSync(path)) return { version: 1, tasks: {} };
  const state = JSON.parse(readFileSync(path, 'utf8')) as WatcherState;
  if (state?.version !== 1 || !state.tasks || typeof state.tasks !== 'object' ||
      Array.isArray(state.tasks)) throw new Error('Invalid TB watcher store');
  for (const task of Object.values(state.tasks)) {
    if (!Number.isFinite(task?.through) ||
        !(task.dueDate === null || typeof task.dueDate === 'string') ||
        (task.pending !== undefined &&
          (typeof task.pending?.statusId !== 'string' ||
            !(task.pending.startDate === null || typeof task.pending.startDate === 'string')))) {
      throw new Error('Invalid TB watcher task');
    }
  }
  return state;
}

function saveState(path: string, state: WatcherState): void {
  const temp = path + '.' + randomUUID() + '.tmp';
  writeFileSync(temp, JSON.stringify(state), { mode: 0o600, flag: 'wx' });
  renameSync(temp, path);
}

function failureCode(error: unknown): string {
  return error instanceof PanelTeambitionError ? error.code : 'watcher_error';
}

/** Optional worker. Reading a task through get/trace never starts a date write. */
export class TeambitionStatusWatcher {
  private timer?: ReturnType<typeof setInterval>;
  private polling = false;

  constructor(private readonly options: WatcherOptions) {}

  start(): void {
    if (this.timer) return;
    const tick = () => {
      void this.pollOnce().catch((error) => {
        this.options.logger.error('Teambition completion observation failed', {
          code: failureCode(error),
        });
      });
    };
    this.timer = setInterval(tick, this.options.intervalMs);
    this.timer.unref();
    tick();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  async pollOnce(): Promise<Array<{ taskId: string; state: string }>> {
    if (this.polling) return [];
    this.polling = true;
    const { service, caller, stateStorePath, logger } = this.options;
    try {
      return await withStoreFileLock(stateStorePath, stateStorePath + '.lock', async () => {
        const state = loadState(stateStorePath);
        const targets = await service.statusWatcherTargets(caller, this.options);
        const results = [];
        for (const record of targets) {
          try {
            const outcome = await service.collaboration.withTeamSourceLock(
              caller, () => this.observe(record, state),
            );
            results.push({ taskId: record.taskId, state: outcome });
            if (outcome === 'failed' || outcome === 'indeterminate') {
              logger.warn('Teambition due date not confirmed', { taskId: record.taskId, outcome });
            }
          } catch (error) {
            const code = failureCode(error);
            results.push({ taskId: record.taskId, state: code });
            logger.warn('Teambition completion check failed', { taskId: record.taskId, code });
          }
        }
        saveState(stateStorePath, state);
        return results;
      });
    } finally {
      this.polling = false;
    }
  }

  private async observe(record: TeambitionBindingRecord, state: WatcherState): Promise<string> {
    const { service, caller, stateStorePath, now = Date.now } = this.options;
    // Re-check the account, binding and scope after waiting for a team write.
    const access = await service.authorizedAccess(caller);
    access.projectAllowed(record.projectId);
    const binding = access.binding(record.taskId);
    const { tbUserId } = access.authorization;
    if (!binding || binding.instanceId !== caller.instanceId || binding.teamId !== caller.teamId ||
        binding.organizationId !== access.scope.organizationId ||
        binding.projectId !== record.projectId || binding.externalId !== record.externalId ||
        !binding.links.some((link) => link.userId === access.memhubUserId && link.tbUserId === tbUserId)) {
      return 'binding_changed';
    }
    const detail = await access.readTask(record.externalId, {
      taskId: record.externalId, projectId: record.projectId,
    });
    access.assertGrantUnchanged();
    access.assertSourceUnchanged();
    if (detail.projectId !== record.projectId || detail.id !== record.externalId) return 'task_changed';

    const key = createHash('sha256')
      .update(JSON.stringify([record.taskId, access.memhubUserId, tbUserId]))
      .digest('hex');
    const observedAt = now();
    const completion = service.collaboration.observeAccomplishTime(
      detail, new Date(observedAt).toISOString(), null,
    );
    const completedAt = completion.state === 'observed' && completion.value
      ? Date.parse(completion.value) : null;
    const currentDue = detail.dueDate ?? null;
    const previous = state.tasks[key];
    if (!previous) {
      state.tasks[key] = {
        through: Math.max(observedAt, completedAt ?? 0),
        dueDate: currentDue,
      };
      return 'baseline';
    }
    const status = detail.tfsId;
    if (detail.isArchived || detail.isDone !== true || !status ||
        access.scope.statusMap?.[status] !== 'done') {
      previous.dueDate = currentDue;
      if (completedAt !== null && completedAt > previous.through) {
        state.tasks[key] = { through: completedAt, dueDate: currentDue };
      }
      return 'not_completed';
    }
    if (completedAt === null) return 'completion_time_unavailable';
    if (completedAt === previous.through && previous.pending) {
      if (previous.pending.statusId !== status ||
          previous.pending.startDate !== (detail.startDate ?? null) ||
          Date.parse(currentDue ?? '') !== completedAt) return 'indeterminate';
      delete previous.pending;
      previous.dueDate = currentDue;
      return 'reconciled';
    }
    if (completedAt <= previous.through) return 'already_observed';

    const next: TaskState = { through: completedAt, dueDate: currentDue };
    state.tasks[key] = next;
    if (Date.parse(currentDue ?? '') === completedAt) return 'already_assigned';
    // A simultaneous manual reschedule and completion cannot be safely ordered
    // from a snapshot. Keep the newer edit when the task changed after completion.
    if (currentDue !== previous.dueDate && Date.parse(detail.updated ?? '') > completedAt) {
      return 'schedule_changed';
    }
    if (!access.write) return 'write_disabled';
    const sync = await service.collaboration.syncDueDateAfterCompletion(access, detail, status, {
      watchedTaskId: record.taskId,
      beforeWrite: () => {
        next.pending = { statusId: status, startDate: detail.startDate ?? null };
        saveState(stateStorePath, state);
      },
    });
    if (sync.assignment.state !== 'indeterminate') delete next.pending;
    next.dueDate = sync.detail.dueDate ?? null;
    return sync.assignment.state;
  }
}
