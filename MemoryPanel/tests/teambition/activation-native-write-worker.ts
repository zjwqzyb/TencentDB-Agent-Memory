import {
  ORG,
  PROJECT,
  createTeambitionHarness,
  type TeambitionHarness,
} from './harness.js';
import { FileTeambitionTeamConfigurationStore } from '../../src/panel/teambition/team-configuration-store.js';

interface StartMessage {
  type: 'start';
  role: 'activation' | 'native';
  configurationStorePath: string;
}

type WorkerMessage =
  | StartMessage
  | { type: 'activate' }
  | { type: 'native-write'; title: string }
  | { type: 'status' }
  | { type: 'resume' }
  | { type: 'stop' };

interface WorkerResponse {
  type: string;
  status?: number;
  body?: { data?: Record<string, unknown>; message?: string };
  message?: string;
}

let harness: TeambitionHarness | undefined;
let candidateId = '';
let candidateVersion = 0;
let resumeActivation: (() => void) | undefined;
let queue = Promise.resolve();

process.on('message', (message: WorkerMessage) => {
  if (message.type === 'resume') {
    resumeActivation?.();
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
    harness = createTeambitionHarness({
      scopes: [],
      writeEnabled: message.role === 'activation',
      configurationStorePath: message.configurationStorePath,
    });
    if (message.role === 'activation') {
      await prepareActivation();
    }
    process.send?.({ type: 'ready' });
    return;
  }
  if (!harness) throw new Error('worker not started');
  if (message.type === 'activate') {
    const result = await harness.post('admin/activation/activate', 'a', {
      candidate_id: candidateId,
      version: candidateVersion,
      expected_revision: 0,
    });
    process.send?.({
      type: 'activation-result',
      status: result.response.status,
      body: result.body,
    });
    return;
  }
  if (message.type === 'native-write') {
    process.send?.({ type: 'native-write-started' });
    const response = await harness.app.request('/api/v1/meta/issue/create', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Tdai-Service-Id': 'instance-a',
        'X-Tdai-User-Key': 'key-a',
      },
      body: JSON.stringify({
        team_id: 'team-a',
        title: message.title,
        issue: { stage: 'todo' },
      }),
    });
    process.send?.({
      type: 'native-write-result',
      status: response.status,
      body: await response.json(),
    });
    return;
  }
  if (message.type === 'status') {
    const result = await harness.post('admin/status', 'a', {});
    process.send?.({
      type: 'status-result',
      status: result.response.status,
      body: result.body,
    });
    return;
  }
  harness.dispose();
  process.exit(0);
}

async function prepareActivation(): Promise<void> {
  const pending = await harness!.startCandidate('a', PROJECT, { organizationId: ORG });
  await harness!.callback(pending);
  const confirmed = await harness!.post('admin/candidates/confirm', 'a', {
    candidate_id: pending.candidateId,
    version: pending.version,
  });
  if (confirmed.response.status !== 200) {
    throw new Error(`candidate confirmation failed: ${confirmed.body.message}`);
  }
  candidateId = pending.candidateId;
  candidateVersion = pending.version;
  pauseActivationAfterClaimRecheck();
}

function pauseActivationAfterClaimRecheck(): void {
  const service = harness!.service as unknown as {
    configurationStore: FileTeambitionTeamConfigurationStore;
  };
  const store = service.configurationStore;
  const activate = store.activate.bind(store);
  type ActivationInput = Parameters<typeof activate>[0];
  store.activate = async (input: ActivationInput) => activate({
    ...input,
    beforeCommit: async () => {
      await input.beforeCommit?.();
      process.send?.({ type: 'activation-paused' });
      await new Promise<void>((resolve) => {
        resumeActivation = resolve;
      });
    },
  });
}
