import { ErrorCode, IUBError, isRetryableCode, toIUBError } from './errors.js';
import { logEvent } from './crashlog.js';

export interface RetryInfo {
  attempt: number;
  maxAttempts: number;
  delayMs: number;
  error: IUBError;
}

export interface WithRetryOptions {
  label: string;
  signal?: AbortSignal;
  timeoutMs: number;
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  maxRetryAfterMs?: number;
  jitter?: boolean;
  sessionId?: string;
  shouldRetry?: (error: IUBError) => boolean;
  onRetry?: (info: RetryInfo) => void;
}

function abortError(): IUBError {
  return new IUBError('ABORTED_BY_USER', { code: ErrorCode.ABORTED, retryable: false });
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.reject(abortError());
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

function computeDelayMs(attempt: number, error: IUBError, options: WithRetryOptions): number {
  const baseDelayMs = options.baseDelayMs ?? 500;
  const maxDelayMs = options.maxDelayMs ?? 8000;
  const useJitter = options.jitter !== false;

  const exponential = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, attempt - 1));
  const jitterFactor = useJitter ? 0.75 + Math.random() * 0.5 : 1;
  let delay = Math.round(exponential * jitterFactor);

  if (typeof error.retryAfterMs === 'number' && error.retryAfterMs > 0) {
    const cap = options.maxRetryAfterMs ?? maxDelayMs;
    delay = Math.max(delay, Math.min(cap, error.retryAfterMs));
  }
  return Math.max(0, delay);
}

/**
 * Execute an API call with a hard per-attempt timeout and exponential backoff
 * retries. Retries only retryable structured errors (timeout/network/rate-limit/server)
 * and always respects the caller's abort signal.
 */
export async function withRetryAndTimeout<T>(
  operation: (attemptSignal: AbortSignal, attempt: number) => Promise<T>,
  options: WithRetryOptions
): Promise<T> {
  const maxAttempts = Math.max(1, options.maxAttempts ?? 3);
  const { label, signal, timeoutMs, sessionId } = options;
  let lastError: IUBError | undefined;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (signal?.aborted) {
      throw abortError();
    }

    const attemptController = new AbortController();
    const onParentAbort = () => attemptController.abort();
    if (signal) {
      if (signal.aborted) throw abortError();
      signal.addEventListener('abort', onParentAbort, { once: true });
    }

    let timedOut = false;
    let timeoutId: NodeJS.Timeout | undefined;
    let onAbortReject: (() => void) | undefined;

    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutId = setTimeout(() => {
        timedOut = true;
        attemptController.abort();
        reject(
          new IUBError(`${label} timed out after ${timeoutMs}ms`, {
            code: ErrorCode.TIMEOUT,
            retryable: true,
            status: 408,
          })
        );
      }, timeoutMs);
    });

    const abortPromise = new Promise<never>((_, reject) => {
      if (!signal) return;
      onAbortReject = () => reject(abortError());
      if (signal.aborted) onAbortReject();
      else signal.addEventListener('abort', onAbortReject, { once: true });
    });

    let attemptError: IUBError | undefined;
    try {
      return await Promise.race([
        operation(attemptController.signal, attempt),
        timeoutPromise,
        abortPromise,
      ]);
    } catch (rawErr) {
      attemptError = toIUBError(rawErr, label);
      if (timedOut && attemptError.code === ErrorCode.ABORTED) {
        attemptError = new IUBError(`${label} timed out after ${timeoutMs}ms`, {
          code: ErrorCode.TIMEOUT,
          retryable: true,
          status: 408,
          cause: rawErr,
        });
      }
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
      if (signal) {
        signal.removeEventListener('abort', onParentAbort);
        if (onAbortReject) signal.removeEventListener('abort', onAbortReject);
      }
    }

    if (!attemptError) {
      throw new IUBError(`${label} failed without an error`, {
        code: ErrorCode.UNKNOWN,
        retryable: false,
      });
    }
    if (signal?.aborted) {
      throw abortError();
    }
    if (attemptError.code === ErrorCode.ABORTED) {
      throw attemptError;
    }

    lastError = attemptError;

    const retryAfterTooLong =
      typeof attemptError.retryAfterMs === 'number' &&
      options.maxRetryAfterMs !== undefined &&
      attemptError.retryAfterMs > options.maxRetryAfterMs;

    const retryable =
      attempt < maxAttempts &&
      isRetryableCode(attemptError.code) &&
      attemptError.retryable &&
      !retryAfterTooLong &&
      (options.shouldRetry ? options.shouldRetry(attemptError) : true);

    if (!retryable) {
      throw attemptError;
    }

    const delayMs = computeDelayMs(attempt, attemptError, options);
    const info: RetryInfo = { attempt, maxAttempts, delayMs, error: attemptError };
    logEvent(
      'api_retry',
      {
        label,
        attempt,
        maxAttempts,
        delayMs,
        code: attemptError.code,
        status: attemptError.status,
        retryAfterMs: attemptError.retryAfterMs,
        message: attemptError.message,
      },
      'warn',
      sessionId
    );
    options.onRetry?.(info);
    await sleepWithAbort(delayMs, signal);
  }

  throw (
    lastError ??
    new IUBError(`${label} failed after ${maxAttempts} attempts`, {
      code: ErrorCode.UNKNOWN,
      retryable: false,
    })
  );
}
