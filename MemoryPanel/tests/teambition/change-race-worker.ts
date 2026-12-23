import {
  ORG,
  PROJECT,
  TEAM,
  createTeambitionHarness,
  taskFixture,
  type TeambitionHarness,
} from './harness.js';

interface StartMessage {
  type: 'start';
  configurationStorePath: string;
  sharedStoreDirectory: string;
  teamId?: string;
  deployment?: boolean;
  externalId?: string;
}

type WorkerMessage =
  | StartMessage
  | { type: 'claim'; requestId: string }
  | { type: 'comment'; requestId: string }
  | { type: 'stop' };

interface WorkerResponse {
  type: string;
  status?: number;
  body?: { data?: Record<string, unknown>; message?: string };
  taskId?: string;
  writeToolCount?: number;
  message?: string;
}

let harness: TeambitionHarness | undefined;
let taskId = '';
let teamId = TEAM;
let externalId = 'task-race';
let queue = Promise.resolve();

process.on('message', (message: WorkerMessage) => {
  queue = queue
    .then(() => handle(message))
    .catch((error: unknown) => {
      process.send?.({
        type: 'error',
        message: error instanceof Error ? error.message : String(error),
      } satisfies WorkerResponse);
    });
});

async function handle(message: WorkerMessage): Promise<void> {
  if (message.type === 'start') {
    teamId = message.teamId ?? TEAM;
    externalId = message.externalId ?? 'task-race';
    harness = createTeambitionHarness({
      writeEnabled: true,
      teamId,
      scopes: message.deployment
        ? [{
          teamId,
          organizationId: ORG,
          projectIds: [PROJECT],
          defaultProjectId: PROJECT,
          statusMap: { start: 'todo', done: 'done', cancelled: 'cancelled' },
        }]
        : [],
      configurationStorePath: message.configurationStorePath,
      sharedStoreDirectory: message.sharedStoreDirectory,
      sharedTasks: [taskFixture({ id: externalId, projectId: PROJECT, tfsId: 'start' })],
    });
    const connected = await harness.callback(await harness.start('a'));
    if (connected.headers.get('location') !== '/#/?teambition=connected') {
      throw new Error('writer authorization failed');
    }
    const prepared = await harness.post('issue', 'a', {
      operation: 'prepare',
      agent_id: 'agent-a',
      teambition: { project_id: PROJECT, external_id: externalId },
      issue: {
        kind: 'enhancement',
        triage: 'ready-for-agent',
        stage: 'todo',
        acceptance: [{ text: 'Race regression', done: false }],
      },
      request_id: `prepare-${teamId}-${externalId}`,
    });
    if (prepared.response.status !== 200) {
      throw new Error(`writer prepare failed: ${prepared.body.message ?? prepared.response.status}`);
    }
    taskId = prepared.body.data!.task_id as string;
    process.send?.({ type: 'ready', taskId } satisfies WorkerResponse);
    return;
  }
  if (!harness) throw new Error('writer not started');
  if (message.type === 'claim') {
    process.send?.({ type: 'writer-started' } satisfies WorkerResponse);
    const result = await harness.post('issue', 'a', {
      operation: 'claim',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: 0,
      request_id: message.requestId,
    });
    process.send?.({
      type: 'writer-result',
      status: result.response.status,
      body: result.body,
    } satisfies WorkerResponse);
    return;
  }
  if (message.type === 'comment') {
    process.send?.({ type: 'writer-started' } satisfies WorkerResponse);
    const result = await harness.post('issue', 'a', {
      operation: 'comment',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: 0,
      body: 'Queued before the source change',
      request_id: message.requestId,
    });
    process.send?.({
      type: 'writer-result',
      status: result.response.status,
      body: result.body,
      writeToolCount: harness.mcpCalls.filter((call) => call.tool === 'teambition.task.comment').length,
    } satisfies WorkerResponse);
    return;
  }
  harness.dispose();
  process.exit(0);
}
