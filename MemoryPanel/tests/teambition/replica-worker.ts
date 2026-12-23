import {
  API_PREFIX,
  INSTANCE,
  ORG,
  PROJECT,
  createTeambitionHarness,
  taskFixture,
  type TeambitionHarness,
} from './harness.js';
import type { AddressInfo } from 'node:net';
import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { registerTeambitionChangePreviewRoutes } from '../../src/panel/http/routes/teambition-change-preview.js';
import type { PanelDeps } from '../../src/panel/panel-deps.js';

const TARGET_PROJECT = 'project-replica-target';

interface StartMessage {
  type: 'start';
  teamId: string;
  configurationStorePath: string;
  sharedStoreDirectory: string;
  externalId: string;
}

type WorkerMessage =
  | StartMessage
  | { type: 'connect' }
  | { type: 'stop' };

interface ReadyMessage {
  type: 'ready';
  baseUrl: string;
  candidateId: string;
  candidateVersion: number;
}

let harness: TeambitionHarness | undefined;
let httpServer: ReturnType<typeof serve> | undefined;

process.on('message', (message: WorkerMessage) => {
  void handle(message).catch((error: unknown) => {
    process.send?.({
      type: 'error',
      message: error instanceof Error ? error.message : String(error),
    });
  });
});

async function handle(message: WorkerMessage): Promise<void> {
  if (message.type === 'start') {
    harness = createTeambitionHarness({
      writeEnabled: true,
      instanceId: INSTANCE,
      teamId: message.teamId,
      scopes: [],
      projectManagers: { 'tb-a': [PROJECT] },
      configurationStorePath: message.configurationStorePath,
      sharedStoreDirectory: message.sharedStoreDirectory,
      sharedTasks: [
        taskFixture({ id: message.externalId, projectId: PROJECT, tfsId: 'start' }),
      ],
    });
    harness.setAvailableStatuses('task-tb-a', ['start', 'done', 'cancelled']);
    harness.setAvailableStatuses(message.externalId, ['start', 'done', 'cancelled']);

    harness.projects.set(TARGET_PROJECT, {
      name: 'Replica Target Project',
      isArchived: false,
      isSuspended: false,
    });
    const changeRoutes = new Hono();
    const changeDeps = {
      config: {
        auth: { sessionSecure: true },
        teambition: harness.config,
      },
      instanceRegistry: harness.instanceRegistry,
      auth: { resolveSession: () => null },
      teambition: harness.service,
    } as unknown as PanelDeps;
    registerTeambitionChangePreviewRoutes(changeRoutes, changeDeps);
    harness.app.route(API_PREFIX, changeRoutes);

    const candidate = await harness.startCandidate('a', PROJECT, {
      teamId: message.teamId,
      organizationId: ORG,
    });
    await harness.callback(candidate);
    const confirmed = await harness.post('admin/candidates/confirm', 'a', {
      candidate_id: candidate.candidateId,
      version: candidate.version,
    });
    if (confirmed.response.status !== 200) {
      throw new Error(`candidate confirmation failed: ${confirmed.body.message}`);
    }

    const proxy = new Hono<{ Variables: { reqId: string } }>();
    proxy.use(async (context, next) => {
      context.set('reqId', context.req.header('x-request-id') ?? '');
      await next();
    });
    proxy.route('/', harness.app);
    const started = serve({
      fetch: (request) => proxy.fetch(request),
      hostname: '127.0.0.1',
      port: 0,
    });
    await new Promise<void>((resolve, reject) => {
      started.once('listening', () => resolve());
      started.once('error', reject);
    });
    httpServer = started;
    const { port } = started.address() as AddressInfo;
    const ready: ReadyMessage = {
      type: 'ready',
      baseUrl: `http://127.0.0.1:${port}`,
      candidateId: candidate.candidateId,
      candidateVersion: candidate.version,
    };
    process.send?.(ready);
    return;
  }

  if (!harness) throw new Error('worker not started');
  if (message.type === 'connect') {
    const connected = await harness.callback(await harness.start('a'));
    if (connected.headers.get('location') !== '/#/?teambition=connected') {
      throw new Error('worker authorization failed');
    }
    process.send?.({ type: 'connected' });
    return;
  }

  const currentServer = httpServer;
  httpServer = undefined;
  if (currentServer) {
    (currentServer as unknown as import('node:http').Server).closeAllConnections?.();
    await new Promise<void>((resolve) => currentServer.close(() => resolve()));
  }
  await harness.closeServer();
  harness.dispose();
  process.exit(0);
}
