/**
 * Standalone Teambition harness for later tests, including the Python MCP adapter.
 *
 *   cd MemoryPanel
 *   npx tsx tests/teambition/start-harness.ts --out /tmp/tb-harness/connection.json
 *
 * The server listens on 127.0.0.1 with a free port and keeps running until
 * SIGINT/SIGTERM. Both simulated users are authorized before the connection
 * file is written, so `teambition/status` reports `connected: true` for them.
 * Without `--authorize`, status stays `connected: false` until the browser
 * callback completes; that is the real authorization flow, not a harness error.
 */
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  createTeambitionHarness,
  taskFixture,
  type HarnessUser,
} from './harness.js';

const { values } = parseArgs({
  options: {
    out: { type: 'string' },
    authorize: { type: 'string', default: 'a,b' },
    'shared-task': { type: 'boolean', default: true },
    help: { type: 'boolean', default: false },
  },
});

if (values.help || !values.out) {
  console.error('usage: npx tsx tests/teambition/start-harness.ts --out <connection.json> [--authorize a,b|none] [--no-shared-task]');
  process.exit(2);
}

const outFile = resolve(values.out);
mkdirSync(dirname(outFile), { recursive: true });

const harness = createTeambitionHarness({
  sharedTasks: values['shared-task']
    ? [taskFixture({ id: 'task-shared', content: 'Shared task title', note: 'Shared task body' })]
    : [],
});
const authorize = (values.authorize ?? '')
  .split(',')
  .map((item) => item.trim())
  .filter((item): item is HarnessUser => item === 'a' || item === 'b');
const server = await harness.startServer({ connectionFile: outFile, authorize });

console.log(JSON.stringify({
  event: 'listening',
  base_url: server.baseUrl,
  connection_file: outFile,
  authorized_users: authorize,
  status_route: '/api/v1/teambition/status',
}));

let stopping = false;
async function shutdown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  await harness.closeServer();
  harness.dispose();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
