import {
  enterRawStdin,
  isInteractivePromptActive,
  parseTerminalEscape,
  wasInteractivePromptRecentlyActive,
} from './prompt.js';

/**
 * Real-time Escape key listener during agent thinking / tool execution.
 * When user presses Escape, invokes onEscape() to abort cleanly.
 */
export function attachEscapeListener(onEscape: () => void): () => void {
  if (!process.stdin.isTTY) {
    return () => {};
  }

  const wasRaw = enterRawStdin();

  let triggered = false;
  let escBuffer = '';
  let escTimer: NodeJS.Timeout | null = null;
  const triggerEscape = () => {
    if (triggered) return;
    triggered = true;
    escBuffer = '';
    if (escTimer) {
      clearTimeout(escTimer);
      escTimer = null;
    }
    onEscape();
  };

  const onData = (chunk: Buffer | string) => {
    if (escTimer) {
      clearTimeout(escTimer);
      escTimer = null;
    }
    if (isInteractivePromptActive() || wasInteractivePromptRecentlyActive(600)) {
      escBuffer = '';
      return;
    }

    const incoming = typeof chunk === 'string' ? chunk : chunk.toString('utf-8');
    const str = escBuffer + incoming;
    escBuffer = '';
    if (!str) return;

    let idx = 0;
    while (idx < str.length) {
      const rest = str.slice(idx);
      if (rest.startsWith('\x03')) {
        process.exit(0);
      }
      if (rest[0] === '\x1b') {
        const parsed = parseTerminalEscape(rest);
        if (parsed === null) {
          escBuffer = rest;
          escTimer = setTimeout(() => {
            escBuffer = '';
            escTimer = null;
            if (!isInteractivePromptActive() && !wasInteractivePromptRecentlyActive(600)) {
              triggerEscape();
            }
          }, 60);
          return;
        }
        if (parsed.type === 'ctrl_c') {
          process.exit(0);
        }
        if (parsed.type === 'escape') {
          triggerEscape();
          return;
        }
        idx += parsed.length;
        continue;
      }
      idx += 1;
    }
  };

  process.stdin.on('data', onData);

  return () => {
    escBuffer = '';
    if (escTimer) {
      clearTimeout(escTimer);
      escTimer = null;
    }
    process.stdin.removeListener('data', onData);
    try {
      if (!wasRaw && process.stdin.isTTY) {
        process.stdin.setRawMode(false);
      }
    } catch {}
  };
}
