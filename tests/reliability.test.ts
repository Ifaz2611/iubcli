import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ErrorCode,
  classifyProviderError,
  getErrorCode,
  isProviderDeadError,
  toIUBError,
} from '../src/errors.js';
import { withRetryAndTimeout } from '../src/retry.js';
import { IUBAgent } from '../src/agent.js';
import { logEvent, readRecentLogEntries } from '../src/crashlog.js';

describe('structured provider error codes', () => {
  it('classifies HTTP status codes and provider markers', () => {
    expect(classifyProviderError({ status: 401, message: 'nope' }).code).toBe(ErrorCode.AUTH);
    expect(classifyProviderError({ status: 402, message: 'nope' }).code).toBe(
      ErrorCode.QUOTA_EXHAUSTED
    );
    expect(classifyProviderError({ status: 404, message: 'nope' }).code).toBe(
      ErrorCode.MODEL_UNAVAILABLE
    );
    expect(classifyProviderError({ status: 429, message: 'nope' }).code).toBe(ErrorCode.RATE_LIMIT);
    expect(classifyProviderError({ status: 503, message: 'nope' }).code).toBe(
      ErrorCode.SERVER_ERROR
    );
    expect(classifyProviderError(new Error('Request timed out')).code).toBe(ErrorCode.TIMEOUT);
    expect(classifyProviderError(new Error('RESOURCE_EXHAUSTED')).code).toBe(ErrorCode.RATE_LIMIT);
    expect(classifyProviderError(new Error('free-models-per-day limit')).code).toBe(
      ErrorCode.QUOTA_EXHAUSTED
    );
  });

  it('parses retry-after hints and identifies dead providers', () => {
    const rateLimited = classifyProviderError({
      status: 429,
      message: 'Too many requests, try again in 7s',
    });
    expect(rateLimited.code).toBe(ErrorCode.RATE_LIMIT);
    expect(rateLimited.retryable).toBe(true);
    expect(rateLimited.retryAfterMs).toBe(7000);

    expect(isProviderDeadError(ErrorCode.AUTH)).toBe(true);
    expect(isProviderDeadError(ErrorCode.QUOTA_EXHAUSTED)).toBe(true);
    expect(isProviderDeadError(ErrorCode.RATE_LIMIT)).toBe(false);
    expect(getErrorCode({ status: 403 })).toBe(ErrorCode.AUTH);
    expect(toIUBError(new Error('boom')).message).toContain('boom');
  });
});

describe('retry and timeout wrapper', () => {
  it('retries transient failures with backoff and succeeds', async () => {
    let calls = 0;
    const result = await withRetryAndTimeout(
      async () => {
        calls++;
        if (calls < 3) {
          const err: any = new Error('503 service unavailable');
          err.status = 503;
          throw err;
        }
        return 'ok';
      },
      { label: 'test-call', timeoutMs: 500, maxAttempts: 3, baseDelayMs: 5, maxDelayMs: 10 }
    );
    expect(result).toBe('ok');
    expect(calls).toBe(3);
  });

  it('does not retry non-retryable auth failures', async () => {
    let calls = 0;
    await expect(
      withRetryAndTimeout(
        async () => {
          calls++;
          const err: any = new Error('invalid key');
          err.status = 401;
          throw err;
        },
        { label: 'auth-call', timeoutMs: 500, maxAttempts: 3, baseDelayMs: 5 }
      )
    ).rejects.toMatchObject({ code: ErrorCode.AUTH });
    expect(calls).toBe(1);
  });

  it('times out slow calls with a structured TIMEOUT error', async () => {
    await expect(
      withRetryAndTimeout(() => new Promise(() => {}), {
        label: 'slow-call',
        timeoutMs: 30,
        maxAttempts: 1,
      })
    ).rejects.toMatchObject({ code: ErrorCode.TIMEOUT });
  });

  it('aborts promptly when the abort signal fires', async () => {
    const controller = new AbortController();
    const started = Date.now();
    const pending = withRetryAndTimeout((_signal) => new Promise(() => {}), {
      label: 'abort-call',
      signal: controller.signal,
      timeoutMs: 5000,
      maxAttempts: 3,
    });
    setTimeout(() => controller.abort(), 20);
    await expect(pending).rejects.toMatchObject({ code: ErrorCode.ABORTED });
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe('session persistence and crash log', () => {
  const originalCwd = process.cwd();
  let tempDir: string | null = null;

  afterEach(() => {
    process.chdir(originalCwd);
    if (tempDir) {
      fs.rmSync(tempDir, { recursive: true, force: true });
      tempDir = null;
    }
  });

  it('persists history per session and restores it into a fresh agent', () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'iubcli-session-test-'));
    process.chdir(tempDir);

    const first = new IUBAgent(
      { provider: 'gemini', apiKey: 'AIzaTestKey123456', model: 'gemini-3.5-flash-lite' },
      'plan',
      { persistence: true }
    );
    (first as any).geminiContents = [
      { role: 'user', parts: [{ text: 'remember this context' }] },
      { role: 'model', parts: [{ text: 'remembered' }] },
    ];
    (first as any).openAIMessages.push({ role: 'user', content: 'remember this context' });
    first.saveSessionState();

    const second = new IUBAgent(
      { provider: 'gemini', apiKey: 'AIzaTestKey123456', model: 'gemini-3.5-flash-lite' },
      'build',
      { persistence: true }
    );
    const restored = second.restoreLatestSession();

    expect(restored?.id).toBe(first.getSessionId());
    expect(restored?.mode).toBe('plan');
    expect(second.getMode()).toBe('plan');
    expect(second.getHistoryStats().geminiTurnCount).toBe(2);
    expect(second.listSavedSessions().some((s) => s.id === first.getSessionId())).toBe(true);

    const sessionFile = path.join(tempDir, '.iubcli', 'sessions', `${first.getSessionId()}.json`);
    expect(fs.existsSync(sessionFile)).toBe(true);
  });

  it('writes redacted JSONL crash-log entries to .iubcli/log', () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'iubcli-log-test-'));
    process.chdir(tempDir);

    logEvent('test_event', {
      apiKey: 'AIzaSuperSecretKey123456',
      message: 'Bearer abc.def.ghi',
      status: 500,
    });
    logEvent('test_error', { error: { message: 'sk-or-secret-token-oops' } }, 'error');

    const logPath = path.join(tempDir, '.iubcli', 'log');
    expect(fs.existsSync(logPath)).toBe(true);
    const raw = fs.readFileSync(logPath, 'utf8');
    expect(raw).toContain('test_event');
    expect(raw).toContain('[REDACTED]');
    expect(raw).not.toContain('AIzaSuperSecretKey123456');
    expect(raw).not.toContain('sk-or-secret-token-oops');

    const entries = readRecentLogEntries(10);
    expect(entries.length).toBeGreaterThanOrEqual(2);
  });
});

describe('agent API retry integration', () => {
  it('retries a transient Gemini failure and returns the successful reply', async () => {
    const agent = new IUBAgent(
      { provider: 'gemini', apiKey: 'AIzaTestKey123456', model: 'gemini-3.5-flash-lite' },
      'build',
      { persistence: false }
    );
    (agent as any).persistVerifiedActiveModel = () => {};

    let calls = 0;
    const generateContent = vi.fn(async () => {
      calls++;
      if (calls === 1) {
        const err: any = new Error('503 service unavailable');
        err.status = 503;
        throw err;
      }
      return {
        candidates: [{ content: { role: 'model', parts: [{ text: 'Recovered reply' }] } }],
        usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
      };
    });
    (agent as any).geminiClient = { models: { generateContent } };

    const reply = await agent.chat('say hi');
    expect(reply).toBe('Recovered reply');
    expect(calls).toBe(2);
  });
});
