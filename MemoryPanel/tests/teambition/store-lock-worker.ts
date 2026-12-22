import fs from 'node:fs';
import { existsSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

interface StartMessage {
  type: 'start';
  role: string;
  filePath: string;
  lockPath: string;
  resumePath?: string;
  afterResumePath?: string;
  releasePath: string;
}

process.once('message', async (message: StartMessage) => {
  try {
    if (message.role === 'late') {
      const originalRename = fs.renameSync;
      const fileSystem: typeof fs = fs;
      let pauseCount = 0;
      fileSystem.renameSync = ((source: fs.PathLike, target: fs.PathLike) => {
        const sourcePath = String(source);
        if (
          pauseCount === 0 &&
          (sourcePath === message.lockPath || sourcePath.startsWith(`${message.lockPath}/`))
        ) {
          pauseCount = 1;
          process.send?.({ type: 'paused' });
          waitForFile(message.resumePath!);
          let result: void;
          try {
            result = originalRename(source, target);
          } finally {
            // Report the attempt even when the lock no longer belongs to the observed owner.
            process.send?.({ type: 'paused-after-move' });
          }
          waitForFile(message.afterResumePath!);
          return result;
        }
        return originalRename(source, target);
      }) as typeof fs.renameSync;
      syncBuiltinESMExports();
    }

    const { withStoreFileLock } = await import(
      '../../src/panel/teambition/store-file-lock.js'
    );
    process.send?.({ type: 'ready' });
    await withStoreFileLock(message.filePath, message.lockPath, () => {
      process.send?.({ type: 'entered' });
      waitForFile(message.releasePath);
    });
    process.send?.({ type: 'finished' });
    process.disconnect();
  } catch (error) {
    process.send?.({
      type: 'error',
      message: error instanceof Error ? error.stack ?? error.message : String(error),
    });
    process.exitCode = 1;
    process.disconnect();
  }
});

function waitForFile(path: string): void {
  const waitArray = new Int32Array(new SharedArrayBuffer(4));
  while (!existsSync(path)) Atomics.wait(waitArray, 0, 0, 5);
}
