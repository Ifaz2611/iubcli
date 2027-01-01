import fs from 'node:fs';
import path from 'node:path';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'fatal';

const MAX_LOG_BYTES = 2 * 1024 * 1024;

const SECRET_PATTERNS: RegExp[] = [
  /AIza[0-9A-Za-z_-]{6,}/g,
  /sk-or-[A-Za-z0-9_-]{4,}/g,
  /sk-[A-Za-z0-9_-]{6,}/g,
  /gsk_[A-Za-z0-9_-]{4,}/g,
  /ghp_[A-Za-z0-9]{10,}/g,
  /github_pat_[A-Za-z0-9_]{10,}/g,
  /xox[baprs]-[A-Za-z0-9-]{4,}/g,
  /Bearer\s+[A-Za-z0-9._-]+/gi,
];

const SECRET_KEY_PATTERN = /(api[_-]?key|token|secret|authorization|password|credential)/i;

// Token-usage metric keys contain "token" but are not secrets.
const NON_SECRET_TOKEN_KEYS = new Set([
  'totaltokens',
  'prompttokens',
  'completiontokens',
  'cachedtokens',
]);

function isSecretKey(key: string): boolean {
  if (NON_SECRET_TOKEN_KEYS.has(key.toLowerCase())) return false;
  return SECRET_KEY_PATTERN.test(key);
}

let crashHandlersInstalled = false;
let activeSessionId: string | undefined;

export function setActiveSessionId(sessionId: string | undefined): void {
  activeSessionId = sessionId;
}

export function getActiveSessionId(): string | undefined {
  return activeSessionId;
}

/**
 * Workspace-local state directory (ignored by git and excluded from tool reads).
 */
export function getIubcliDir(): string {
  return path.join(process.cwd(), '.iubcli');
}

export function getCrashLogPath(): string {
  return path.join(getIubcliDir(), 'log');
}

export function redactSecrets(text: string): string {
  let result = text;
  for (const pattern of SECRET_PATTERNS) {
    result = result.replace(pattern, '[REDACTED]');
  }
  return result;
}

function redactValue(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactSecrets(value);
  if (typeof value !== 'object') return value;
  if (depth > 6) return '[Truncated]';
  if (seen.has(value as object)) return '[Circular]';
  seen.add(value as object);

  if (Array.isArray(value)) {
    const result = value.map((item) => redactValue(item, depth + 1, seen));
    seen.delete(value as object);
    return result;
  }
  if (value instanceof Error) {
    seen.delete(value as object);
    return formatError(value);
  }

  const output: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (isSecretKey(key)) {
      output[key] = '[REDACTED]';
    } else {
      output[key] = redactValue(entry, depth + 1, seen);
    }
  }
  seen.delete(value as object);
  return output;
}

export function formatError(err: unknown, depth = 0): Record<string, unknown> {
  if (!err || typeof err !== 'object') {
    return { message: redactSecrets(String(err)) };
  }
  if (depth > 4) {
    return { message: '[MaxDepth]' };
  }
  const e = err as any;
  const result: Record<string, unknown> = {
    name: e.name || 'Error',
    message: redactSecrets(String(e.message || e)),
  };
  if (e.code !== undefined) result.code = redactValue(e.code);
  if (e.status !== undefined) result.status = e.status;
  if (e.retryable !== undefined) result.retryable = e.retryable;
  if (e.retryAfterMs !== undefined) result.retryAfterMs = e.retryAfterMs;
  if (e.provider !== undefined) result.provider = e.provider;
  if (e.details !== undefined) result.details = redactValue(e.details);
  if (typeof e.stack === 'string') {
    result.stack = redactSecrets(e.stack);
  }
  if (e.cause !== undefined) {
    result.cause = formatError(e.cause, depth + 1);
  }
  return result;
}

function rotateLogIfNeeded(logPath: string): void {
  try {
    if (!fs.existsSync(logPath)) return;
    const stat = fs.statSync(logPath);
    if (stat.size < MAX_LOG_BYTES) return;
    const rotated = `${logPath}.1`;
    try {
      if (fs.existsSync(rotated)) fs.unlinkSync(rotated);
    } catch {}
    fs.renameSync(logPath, rotated);
  } catch {}
}

/**
 * Append a structured single-line JSON entry to `.iubcli/log`.
 * Never throws: logging must not crash the CLI.
 */
export function logEvent(
  event: string,
  data: Record<string, unknown> = {},
  level: LogLevel = 'info',
  sessionId?: string
): void {
  try {
    const dir = getIubcliDir();
    fs.mkdirSync(dir, { recursive: true });
    const logPath = getCrashLogPath();
    rotateLogIfNeeded(logPath);
    const safeData = redactValue(data) as Record<string, unknown>;
    const resolvedSessionId = sessionId ?? activeSessionId;
    const entry: Record<string, unknown> = {
      // Caller-supplied data first so it can never spoof log metadata fields.
      ...(safeData && typeof safeData === 'object' ? safeData : { data: safeData }),
      ts: new Date().toISOString(),
      level,
      event,
      pid: process.pid,
      ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
    };
    fs.appendFileSync(logPath, JSON.stringify(entry) + '\n', 'utf8');
  } catch {}
}

export function logError(
  event: string,
  err: unknown,
  data: Record<string, unknown> = {},
  sessionId?: string
): void {
  logEvent(event, { ...data, error: formatError(err) }, 'error', sessionId);
}

export function readRecentLogEntries(limit = 50): Array<Record<string, unknown>> {
  try {
    const logPath = getCrashLogPath();
    if (!fs.existsSync(logPath)) return [];
    const lines = fs
      .readFileSync(logPath, 'utf8')
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0);
    const slice = lines.slice(-Math.max(1, limit));
    const entries: Array<Record<string, unknown>> = [];
    for (const line of slice) {
      try {
        entries.push(JSON.parse(line));
      } catch {}
    }
    return entries;
  } catch {
    return [];
  }
}

/**
 * Install crash handlers that persist uncaught exceptions / unhandled rejections
 * to `.iubcli/log` before Node exits. Uses `uncaughtExceptionMonitor` so default
 * crash/exit behavior is preserved.
 */
export function installCrashLogHandlers(getSessionId?: () => string | undefined): void {
  if (crashHandlersInstalled) return;
  crashHandlersInstalled = true;
  process.on('uncaughtExceptionMonitor', (err, origin) => {
    logEvent(
      'process_crash',
      {
        origin,
        error: formatError(err),
      },
      'fatal',
      getSessionId?.() ?? getActiveSessionId()
    );
  });
}
