import { getActiveMeshNode } from './tools.js';
import { deactivateFixedDock, restoreTerminalViewport } from './prompt.js';
import { installCrashLogHandlers, logEvent } from './crashlog.js';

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
  installCrashLogHandlers();
  logEvent('process_start', { argv: process.argv.slice(2), node: process.version }, 'info');
  process.on('exit', (code) => {
    logEvent('process_exit', { code }, 'info');
    cleanupTerminalAndMesh();
  });
  process.on('SIGINT', () => {
    logEvent('process_signal', { signal: 'SIGINT' }, 'warn');
    cleanupTerminalAndMesh();
    process.exit(0);
  });
  process.on('SIGTERM', () => {
    logEvent('process_signal', { signal: 'SIGTERM' }, 'warn');
    cleanupTerminalAndMesh();
    process.exit(0);
  });
}
