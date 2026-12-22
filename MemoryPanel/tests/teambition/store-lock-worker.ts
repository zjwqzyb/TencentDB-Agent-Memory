import fs from 'node:fs';
import { existsSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

interface StartMessage {
  type: 'start';
  role: string;
  /** Pauses the first change to the visible lock before or after that change. */
  pause?: 'before' | 'after';
  filePath: string;
  lockPath: string;
  resumePath?: string;
  afterResumePath?: string;
  releasePath: string;
}

process.once('message', async (message: StartMessage) => {
  try {
    if (message.pause) {
      const originalRename = fs.renameSync;
      const originalUnlink = fs.unlinkSync;
      const fileSystem: typeof fs = fs;
      let pauseCount = 0;
      // Pause the first attempt to change the visible lock or anything inside it.
      const pauseAround = (action: () => void, source: fs.PathLike) => {
        const sourcePath = String(source);
        const touchesLock =
          sourcePath === message.lockPath || sourcePath.startsWith(`${message.lockPath}/`);
        if (pauseCount === 0 && touchesLock) {
          pauseCount = 1;
          if (message.pause === 'before') {
            process.send?.({ type: 'paused' });
            waitForFile(message.resumePath!);
          }
          try {
            action();
          } finally {
            // Report the attempt even when the lock no longer belongs to the observed owner.
            process.send?.({ type: 'resumed-after-removal' });
          }
          waitForFile(message.afterResumePath!);
          return;
        }
        action();
      };
      fileSystem.renameSync = ((source: fs.PathLike, target: fs.PathLike) => {
        pauseAround(() => originalRename(source, target), source);
      }) as typeof fs.renameSync;
      fileSystem.unlinkSync = ((path: fs.PathLike) => {
        pauseAround(() => originalUnlink(path), path);
      }) as typeof fs.unlinkSync;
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
