import { getActiveMeshNode } from './tools.js';
import { deactivateFixedDock, restoreTerminalViewport } from './prompt.js';

function cleanupTerminalAndMesh(): void {
  getActiveMeshNode()?.stop();
  deactivateFixedDock();
  restoreTerminalViewport();
}

// Ensure terminal viewport & mesh connections are cleanly restored on process exit
// terminal View port ristore via this Point 
export function gracefulExit(code = 0): void {
  process.exitCode = code;
  try {
    cleanupTerminalAndMesh();
    process.stdin.pause();
    (process.stdin as any).unref?.();
  } catch {}
  setTimeout(() => process.exit(code), 40);
}

export function registerProcessExitHandlers(): void {
  process.on('exit', () => {
    cleanupTerminalAndMesh();
  });
  process.on('SIGINT', () => {
    cleanupTerminalAndMesh();
    process.exit(0);
  });
  process.on('SIGTERM', () => {
    cleanupTerminalAndMesh();
    process.exit(0);
  });
}
