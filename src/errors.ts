/**
 * Structured error codes and provider error classification.
 *
 * All API failures are normalized into an `IUBError` with a stable `code` so
 * callers never have to sniff provider-specific error message strings.
 */

export const ErrorCode = {
  ABORTED: 'ABORTED',
  TIMEOUT: 'TIMEOUT',
  NETWORK: 'NETWORK',
  AUTH: 'AUTH',
  RATE_LIMIT: 'RATE_LIMIT',
  QUOTA_EXHAUSTED: 'QUOTA_EXHAUSTED',
  MODEL_UNAVAILABLE: 'MODEL_UNAVAILABLE',
  SERVER_ERROR: 'SERVER_ERROR',
  INVALID_REQUEST: 'INVALID_REQUEST',
  EMPTY_RESPONSE: 'EMPTY_RESPONSE',
  CLIENT_NOT_INITIALIZED: 'CLIENT_NOT_INITIALIZED',
  UNKNOWN: 'UNKNOWN',
} as const;

export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

export interface IUBErrorOptions {
  code: ErrorCode;
  cause?: unknown;
  retryable?: boolean;
  status?: number;
  retryAfterMs?: number;
  provider?: string;
  details?: Record<string, unknown>;
}

const RETRYABLE_CODES: ReadonlySet<ErrorCode> = new Set<ErrorCode>([
  ErrorCode.TIMEOUT,
  ErrorCode.NETWORK,
  ErrorCode.RATE_LIMIT,
  ErrorCode.SERVER_ERROR,
]);

export function isRetryableCode(code: ErrorCode): boolean {
  return RETRYABLE_CODES.has(code);
}

export class IUBError extends Error {
  public readonly code: ErrorCode;
  public readonly retryable: boolean;
  public readonly status?: number;
  public readonly retryAfterMs?: number;
  public readonly provider?: string;
  public readonly details?: Record<string, unknown>;
  public readonly isIUBError = true;

  constructor(message: string, options: IUBErrorOptions) {
    super(message);
    this.name = 'IUBError';
    this.code = options.code;
    this.retryable = options.retryable ?? isRetryableCode(options.code);
    this.status = options.status;
    this.retryAfterMs = options.retryAfterMs;
    this.provider = options.provider;
    this.details = options.details;
    if (options.cause !== undefined) {
      (this as { cause?: unknown }).cause = options.cause;
    }
  }
}

export function isIUBError(err: unknown): err is IUBError {
  return (
    Boolean(err) &&
    typeof err === 'object' &&
    ((err as { isIUBError?: boolean }).isIUBError === true ||
      (err instanceof Error && err.name === 'IUBError' && 'code' in err))
  );
}

function getNumericStatus(err: any): number | undefined {
  const candidates = [
    err?.status,
    err?.statusCode,
    err?.response?.status,
    err?.response?.statusCode,
    err?.error?.status,
    err?.error?.code,
  ];
  for (const candidate of candidates) {
    const parsed = typeof candidate === 'string' ? Number(candidate) : candidate;
    if (typeof parsed === 'number' && Number.isFinite(parsed) && parsed >= 100 && parsed < 600) {
      return parsed;
    }
  }
  return undefined;
}

function collectErrorText(err: any): string {
  if (typeof err === 'string') return err;
  const parts: string[] = [];
  const push = (value: unknown) => {
    if (typeof value === 'string' && value.trim()) parts.push(value);
  };
  push(err?.message);
  push(err?.error?.message);
  push(err?.response?.data?.error?.message);
  push(err?.response?.data?.message);
  push(err?.response?.statusText);
  try {
    if (err && typeof err === 'object' && !(err instanceof Error)) {
      const serialized = JSON.stringify(err);
      if (serialized && serialized !== '{}') parts.push(serialized);
    }
  } catch {}
  return parts.join(' ');
}

function parseRetryAfterSeconds(value: unknown, now = Date.now()): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value >= 0 ? value * 1000 : undefined;
  }
  const text = String(value).trim();
  if (!text) return undefined;
  const asNumber = Number(text);
  if (Number.isFinite(asNumber) && asNumber >= 0) {
    return asNumber * 1000;
  }
  const dateMs = Date.parse(text);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - now);
  }
  return undefined;
}

function extractRetryAfterMs(err: any, message: string): number | undefined {
  const headerSources = [err?.headers, err?.response?.headers];
  for (const headers of headerSources) {
    if (!headers) continue;
    let raw: unknown;
    if (typeof headers.get === 'function') {
      raw = headers.get('retry-after') ?? headers.get('Retry-After');
    } else if (typeof headers === 'object') {
      const key = Object.keys(headers).find((k) => k.toLowerCase() === 'retry-after');
      if (key) raw = headers[key];
    }
    const parsed = parseRetryAfterSeconds(raw);
    if (parsed !== undefined) return parsed;
  }

  if (typeof err?.retryAfterMs === 'number' && Number.isFinite(err.retryAfterMs)) {
    return Math.max(0, err.retryAfterMs);
  }
  if (typeof err?.retryAfter === 'number' && Number.isFinite(err.retryAfter)) {
    return Math.max(0, err.retryAfter * 1000);
  }

  const text = message.toLowerCase();
  const patterns: Array<{ regex: RegExp; unit: 'ms' | 's' }> = [
    { regex: /try again in\s+([0-9.]+)\s*(ms|s|seconds?|minutes?)/i, unit: 's' },
    { regex: /retry after\s+([0-9.]+)\s*(ms|s|seconds?|minutes?)?/i, unit: 's' },
    { regex: /in\s+([0-9.]+)\s*(ms|seconds?|minutes?)/i, unit: 's' },
  ];
  for (const { regex } of patterns) {
    const match = text.match(regex);
    if (!match) continue;
    const amount = parseFloat(match[1]);
    if (!Number.isFinite(amount)) continue;
    const unitRaw = (match[2] || 's').toLowerCase();
    if (unitRaw === 'ms') return Math.max(0, amount);
    if (unitRaw.startsWith('min')) return Math.max(0, amount * 60_000);
    return Math.max(0, amount * 1000);
  }
  return undefined;
}

const QUOTA_MARKERS = [
  'free-models-per-day',
  'free_daily_limit',
  'daily free limit',
  'daily free quota',
  'insufficient_quota',
  'insufficient balance',
  'insufficient_balance',
  'billing hard limit',
  'credit balance is too low',
  'out of credits',
  'provider unusable',
];

// Strong markers unambiguously indicate bad credentials. Weak markers like
// "api key"/"forbidden" also appear in quota and rate-limit messages, so they
// only classify as AUTH when no quota/rate-limit signal is present.
const AUTH_STRONG_MARKERS = [
  'api_key_invalid',
  'invalid_api_key',
  'incorrect api key',
  'invalid api key',
  'authentication failed',
  'auth error',
];

const AUTH_WEAK_MARKERS = ['user not found', 'unauthorized', 'forbidden', 'api key'];

const RATE_LIMIT_MARKERS = [
  'resource_exhausted',
  'exceeded your current quota',
  'free_tier',
  'rate limit',
  'rate_limit',
  'rate-limited',
  'too many requests',
  'requests per minute',
  'tokens per minute',
  'tokens per day',
  'requests per day',
  'retry after',
  'try again in',
  'free_limit',
];

const MODEL_UNAVAILABLE_MARKERS = [
  'not_found',
  'model not found',
  'model_not_found',
  'no longer available',
  'does not exist',
  'unknown model',
  'not found',
];

const SERVER_ERROR_MARKERS = [
  'unavailable',
  'high demand',
  'overloaded',
  'service unavailable',
  'internal server error',
  'bad gateway',
  'gateway timeout',
  'server error',
];

const NETWORK_MARKERS = [
  'econnreset',
  'enotfound',
  'eai_again',
  'econnrefused',
  'fetch failed',
  'socket hang up',
  'network error',
  'epipe',
];

const INVALID_REQUEST_MARKERS = [
  'invalid_argument',
  'invalid argument',
  'bad request',
  'malformed',
  'request too large',
  'context length',
];

function hasAnyMarker(haystack: string, markers: string[]): boolean {
  return markers.some((marker) => haystack.includes(marker));
}

function hasStatusToken(haystack: string, code: number): boolean {
  return new RegExp(`(^|[^0-9])${code}([^0-9]|$)`).test(haystack);
}

function classifyProviderError(err: any): IUBError {
  if (isIUBError(err)) return err;

  const status = getNumericStatus(err);
  const message = collectErrorText(err) || 'Unknown provider error';
  const lower = message.toLowerCase();
  const errName = String(err?.name || '').toLowerCase();
  const errCode = String(err?.code || err?.error?.code || '').toLowerCase();
  const retryAfterMs = extractRetryAfterMs(err, message);
  const baseOptions = { cause: err, status, retryAfterMs };

  if (errName === 'abort_error' || errCode === 'abort_err' || message === 'ABORTED_BY_USER') {
    return new IUBError(message, { ...baseOptions, code: ErrorCode.ABORTED, retryable: false });
  }

  const isTimeout =
    status === 408 ||
    hasStatusToken(lower, 408) ||
    errName === 'timeouterror' ||
    errCode === 'etimedout' ||
    errCode === 'econnaborted' ||
    lower.includes('timed out') ||
    lower.includes('timeout');
  if (isTimeout) {
    return new IUBError(message, { ...baseOptions, code: ErrorCode.TIMEOUT, retryable: true });
  }

  if (
    errName === 'aborterror' ||
    errCode === 'aborted' ||
    message === 'PROBE_ABORTED' ||
    lower.includes('operation was aborted') ||
    lower.includes('aborted by user') ||
    lower === 'aborted'
  ) {
    return new IUBError(message, { ...baseOptions, code: ErrorCode.ABORTED, retryable: false });
  }

  const quotaHit =
    status === 402 ||
    hasAnyMarker(lower, QUOTA_MARKERS) ||
    hasStatusToken(lower, 402) ||
    errCode === 'insufficient_quota';

  const rateLimitHit =
    status === 429 ||
    hasStatusToken(lower, 429) ||
    hasAnyMarker(lower, RATE_LIMIT_MARKERS) ||
    /\b(tpm|rpm)\b/i.test(lower) ||
    (errCode === 'resource_exhausted' && lower.includes('quota'));

  const authHit =
    status === 401 ||
    status === 403 ||
    hasStatusToken(lower, 401) ||
    hasStatusToken(lower, 403) ||
    hasAnyMarker(lower, AUTH_STRONG_MARKERS) ||
    (hasAnyMarker(lower, AUTH_WEAK_MARKERS) && !quotaHit && !rateLimitHit);

  if (authHit) {
    return new IUBError(message, { ...baseOptions, code: ErrorCode.AUTH, retryable: false });
  }

  if (quotaHit) {
    return new IUBError(message, {
      ...baseOptions,
      code: ErrorCode.QUOTA_EXHAUSTED,
      retryable: false,
    });
  }

  if (
    status === 404 ||
    errCode === 'model_not_found' ||
    hasAnyMarker(lower, MODEL_UNAVAILABLE_MARKERS) ||
    hasStatusToken(lower, 404)
  ) {
    return new IUBError(message, {
      ...baseOptions,
      code: ErrorCode.MODEL_UNAVAILABLE,
      retryable: false,
    });
  }

  if (rateLimitHit) {
    return new IUBError(message, { ...baseOptions, code: ErrorCode.RATE_LIMIT, retryable: true });
  }

  if (
    (typeof status === 'number' && status >= 500) ||
    hasAnyMarker(lower, SERVER_ERROR_MARKERS) ||
    hasStatusToken(lower, 500) ||
    hasStatusToken(lower, 502) ||
    hasStatusToken(lower, 503) ||
    hasStatusToken(lower, 504)
  ) {
    return new IUBError(message, {
      ...baseOptions,
      code: ErrorCode.SERVER_ERROR,
      retryable: true,
    });
  }

  if (errCode === 'resource_exhausted') {
    return new IUBError(message, { ...baseOptions, code: ErrorCode.RATE_LIMIT, retryable: true });
  }

  if (hasAnyMarker(lower, NETWORK_MARKERS) || errCode === 'econnreset' || errCode === 'eai_again') {
    return new IUBError(message, { ...baseOptions, code: ErrorCode.NETWORK, retryable: true });
  }

  if (
    status === 400 ||
    status === 422 ||
    errCode === 'invalid_argument' ||
    hasAnyMarker(lower, INVALID_REQUEST_MARKERS)
  ) {
    return new IUBError(message, {
      ...baseOptions,
      code: ErrorCode.INVALID_REQUEST,
      retryable: false,
    });
  }

  return new IUBError(message, { ...baseOptions, code: ErrorCode.UNKNOWN, retryable: false });
}

export { classifyProviderError };

export function toIUBError(err: unknown, label?: string): IUBError {
  if (isIUBError(err)) return err;
  const classified = classifyProviderError(err);
  const message = label
    ? classified.message.includes(label)
      ? classified.message
      : `${label}: ${classified.message}`
    : classified.message;
  return new IUBError(message, {
    code: classified.code,
    cause: classified.cause ?? err,
    retryable: classified.retryable,
    status: classified.status,
    retryAfterMs: classified.retryAfterMs,
    provider: classified.provider,
  });
}

export function classifyReasonString(reason: string): ErrorCode {
  return classifyProviderError(new Error(reason)).code;
}

export function getErrorCode(err: unknown): ErrorCode {
  return isIUBError(err) ? err.code : classifyProviderError(err).code;
}

export function isAbortError(err: unknown): boolean {
  return getErrorCode(err) === ErrorCode.ABORTED;
}

export function isAuthError(errOrCode: unknown): boolean {
  const code = typeof errOrCode === 'string' ? (errOrCode as ErrorCode) : getErrorCode(errOrCode);
  return code === ErrorCode.AUTH;
}

export function isRateLimitError(errOrCode: unknown): boolean {
  const code = typeof errOrCode === 'string' ? (errOrCode as ErrorCode) : getErrorCode(errOrCode);
  return code === ErrorCode.RATE_LIMIT;
}

/**
 * True when the provider itself cannot be used for the rest of this turn
 * (bad credentials, exhausted daily quota / balance) and should be marked dead.
 */
export function isProviderDeadError(errOrCode: unknown): boolean {
  const code = typeof errOrCode === 'string' ? (errOrCode as ErrorCode) : getErrorCode(errOrCode);
  return code === ErrorCode.AUTH || code === ErrorCode.QUOTA_EXHAUSTED;
}

export function formatErrorForUser(err: unknown): string {
  const e = toIUBError(err);
  return `[${e.code}] ${e.message}`;
}
