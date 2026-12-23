import {
  DEFAULT_UPDATED,
  ORG,
  PROJECT,
  createTeambitionHarness,
  taskFixture,
  type HarnessOptions,
  type HarnessUser,
  type TeambitionHarness,
} from './harness.js';

interface StartMessage {
  type: 'start';
  teamId: string;
  agentId: string;
  user: HarnessUser;
  sharedStoreDirectory: string;
  externalId?: string;
  projectId?: string;
  instanceId?: string;
  prepare?: boolean;
  sharedExternalIds?: string[];
}

interface ClaimMessage {
  type: 'claim';
  requestId: string;
  expectedRevision?: number;
  mutateAfterInitialRead?: 'task_done' | 'dependency_open';
}

interface CompleteMessage {
  type: 'complete';
  requestId: string;
  expectedRevision: number;
  pauseBeforeWrite?: boolean;
  pauseBeforeReconcile?: boolean;
}

interface ReleaseMessage {
  type: 'release';
  requestId: string;
  expectedRevision: number;
  reason?: string;
}

interface CommentMessage {
  type: 'comment';
  requestId: string;
  pauseBeforeWrite?: boolean;
}

interface UpdateMessage {
  type: 'update';
  requestId: string;
  stage: 'in_progress';
  expectedRevision?: number;
  pauseBeforeWrite?: boolean;
}

interface BindMessage {
  type: 'bind';
  externalId: string;
  pauseBeforeBind?: boolean;
}

type WorkerMessage =
  | StartMessage
  | ClaimMessage
  | CompleteMessage
  | ReleaseMessage
  | CommentMessage
  | UpdateMessage
  | BindMessage
  | { type: 'get' }
  | { type: 'context' }
  | { type: 'restart' }
  | { type: 'resume' }
  | { type: 'stop' };

let harness: TeambitionHarness | undefined;
let taskId = '';
let externalTaskId = 'task-cross-team-process';
let workerProjectId = PROJECT;
let agentId = '';
let user: HarnessUser = 'a';
let queue = Promise.resolve();
let resumeRead: (() => void) | undefined;

process.on('message', (message: WorkerMessage) => {
  if (message.type === 'resume') {
    resumeRead?.();
    return;
  }
  queue = queue
    .then(() => handle(message))
    .catch((error: unknown) => {
      process.send?.({
        type: 'error',
        message: error instanceof Error ? error.message : String(error),
      });
    });
});

async function handle(message: WorkerMessage): Promise<void> {
  if (message.type === 'start') {
    const projectId = message.projectId ?? PROJECT;
    const externalId = message.externalId ?? 'task-cross-team-process';
    externalTaskId = externalId;
    workerProjectId = projectId;
    agentId = message.agentId;
    user = message.user;
    const options: HarnessOptions = {
      writeEnabled: true,
      instanceId: message.instanceId,
      teamId: message.teamId,
      scopes: [{
        teamId: message.teamId,
        organizationId: ORG,
        projectIds: [projectId],
        statusMap: { start: 'todo', doing: 'in_progress', done: 'done', cancelled: 'cancelled' },
      }],
      sharedStoreDirectory: message.sharedStoreDirectory,
      sharedTasks: (message.sharedExternalIds ?? [externalId]).map((id) =>
        taskFixture({ id, projectId, tfsId: 'start' })
      ),
    };
    harness = createTeambitionHarness(options);
    const connected = await harness.callback(await harness.start(user));
    if (connected.headers.get('location') !== '/#/?teambition=connected') {
      throw new Error('worker authorization failed');
    }
    if (message.prepare === false) {
      process.send?.({ type: 'ready', taskId: '' });
      return;
    }
    const prepared = await harness.post('issue', user, {
      operation: 'prepare',
      agent_id: agentId,
      teambition: { project_id: projectId, external_id: externalId },
      issue: {
        kind: 'enhancement',
        triage: 'ready-for-agent',
        stage: 'todo',
        acceptance: [{ text: 'A', done: false }],
      },
      request_id: `prepare-${message.teamId}`,
    });
    if (prepared.response.status !== 200) {
      throw new Error(`worker prepare failed: ${prepared.body.message ?? prepared.response.status}`);
    }
    taskId = prepared.body.data!.task_id as string;
    process.send?.({ type: 'ready', taskId });
    return;
  }
  if (!harness) throw new Error('worker not started');
  if (message.type === 'bind') {
    if (message.pauseBeforeBind) {
      harness.beforeTool.set('teambition.task.query', () => {
        process.send?.({ type: 'paused' });
        return new Promise<void>((resolve) => {
          resumeRead = resolve;
        });
      });
    }
    const result = await harness.post('bind', user, {
      agent_id: agentId,
      project_id: PROJECT,
      external_id: message.externalId,
      updated: DEFAULT_UPDATED,
    });
    taskId = result.body.data?.task_id as string ?? taskId;
    process.send?.({
      type: 'bind-result',
      status: result.response.status,
      body: result.body,
    });
    return;
  }
  if (message.type === 'context') {
    const result = await harness.post('context', user, {
      agent_id: agentId,
      task_id: taskId,
    });
    process.send?.({
      type: 'context-result',
      status: result.response.status,
      body: result.body,
    });
    return;
  }
  if (message.type === 'restart') {
    harness.restart();
    process.send?.({ type: 'restarted' });
    return;
  }
  if (message.type === 'claim') {
    if (message.mutateAfterInitialRead) {
      harness.beforeTool.set('teambition.task.dependency-query', () => {
        process.send?.({ type: 'paused' });
        return new Promise<void>((resolve) => {
          resumeRead = () => {
            harness.beforeTool.set('teambition.task.query', () => {
              if (message.mutateAfterInitialRead === 'task_done') {
                harness.setTaskStatus(externalTaskId, {
                  tfsId: 'done',
                  isDone: true,
                });
                return;
              }
              harness.upsertTask(
                taskFixture({
                  id: 'remote-blocker-late',
                  projectId: workerProjectId,
                  content: 'Remote blocker added after the first read',
                  tfsId: 'start',
                }),
              );
              harness.dependencies.set(externalTaskId, new Set(['remote-blocker-late']));
            });
            resolve();
          };
        });
      });
    }
    const result = await harness.post('issue', user, {
      operation: 'claim',
      agent_id: agentId,
      task_id: taskId,
      expected_revision: message.expectedRevision ?? 0,
      request_id: message.requestId,
    });
    process.send?.({
      type: 'claim-result',
      status: result.response.status,
      body: result.body,
    });
    return;
  }
  if (message.type === 'complete') {
    if (message.pauseBeforeReconcile) {
      harness.beforeTool.set('teambition.task.activity', () => {
        process.send?.({ type: 'paused' });
        return new Promise<void>((resolve) => {
          resumeRead = resolve;
        });
      });
    }
    if (message.pauseBeforeWrite) {
      harness.beforeTool.set('teambition.task.comment', () => {
        process.send?.({ type: 'paused' });
        return new Promise<void>((resolve) => {
          resumeRead = resolve;
        });
      });
    }
    const result = await harness.post('issue', user, {
      operation: 'complete',
      agent_id: agentId,
      task_id: taskId,
      expected_revision: message.expectedRevision,
      issue: {
        acceptance: [{ text: 'A', done: true }],
        evidence: 'verified',
      },
      request_id: message.requestId,
    });
    process.send?.({
      type: 'complete-result',
      status: result.response.status,
      body: result.body,
    });
    return;
  }
  if (message.type === 'release') {
    const result = await harness.post('issue', user, {
      operation: 'release',
      agent_id: agentId,
      task_id: taskId,
      expected_revision: message.expectedRevision,
      request_id: message.requestId,
      ...(message.reason ? { reason: message.reason } : {}),
    });
    process.send?.({
      type: 'release-result',
      status: result.response.status,
      body: result.body,
    });
    return;
  }
  if (message.type === 'comment') {
    if (message.pauseBeforeWrite) {
      harness.beforeTool.set('teambition.task.comment', () => {
        process.send?.({ type: 'paused' });
        return new Promise<void>((resolve) => {
          resumeRead = resolve;
        });
      });
    }
    const result = await harness.post('issue', user, {
      operation: 'comment',
      agent_id: agentId,
      task_id: taskId,
      body: 'progress from the second team',
      expected_revision: 0,
      request_id: message.requestId,
    });
    process.send?.({
      type: 'comment-result',
      status: result.response.status,
      body: result.body,
    });
    return;
  }
  if (message.type === 'update') {
    if (message.pauseBeforeWrite) {
      harness.beforeTool.set('teambition.task.query', () => {
        process.send?.({ type: 'paused' });
        return new Promise<void>((resolve) => {
          resumeRead = resolve;
        });
      });
    }
    const result = await harness.post('issue', user, {
      operation: 'update',
      agent_id: agentId,
      task_id: taskId,
      issue: { stage: message.stage },
      expected_revision: message.expectedRevision ?? 0,
      teambition: { updated: DEFAULT_UPDATED },
      request_id: message.requestId,
    });
    process.send?.({
      type: 'update-result',
      status: result.response.status,
      body: result.body,
    });
    return;
  }
  if (message.type === 'get') {
    const result = await harness.post('issue', user, {
      operation: 'get',
      agent_id: agentId,
      task_id: taskId,
    });
    process.send?.({
      type: 'get-result',
      status: result.response.status,
      body: result.body,
    });
    return;
  }
  harness.dispose();
  process.exit(0);
}
