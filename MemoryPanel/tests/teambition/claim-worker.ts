import {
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
}

interface ClaimMessage {
  type: 'claim';
  requestId: string;
}

type WorkerMessage = StartMessage | ClaimMessage | { type: 'get' } | { type: 'stop' };

let harness: TeambitionHarness | undefined;
let taskId = '';
let agentId = '';
let user: HarnessUser = 'a';
let queue = Promise.resolve();

process.on('message', (message: WorkerMessage) => {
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
        statusMap: { start: 'todo', done: 'done', cancelled: 'cancelled' },
      }],
      sharedStoreDirectory: message.sharedStoreDirectory,
      sharedTasks: [taskFixture({ id: externalId, projectId, tfsId: 'start' })],
    };
    harness = createTeambitionHarness(options);
    const connected = await harness.callback(await harness.start(user));
    if (connected.headers.get('location') !== '/#/?teambition=connected') {
      throw new Error('worker authorization failed');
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
  if (message.type === 'claim') {
    const result = await harness.post('issue', user, {
      operation: 'claim',
      agent_id: agentId,
      task_id: taskId,
      expected_revision: 0,
      request_id: message.requestId,
    });
    process.send?.({
      type: 'claim-result',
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
