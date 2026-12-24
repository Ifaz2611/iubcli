import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IUBCLIConfig } from '../src/config.js';
import { exploreAndSelectFreeModel } from '../src/explorer.js';
import { expandOpenCodeMentions } from '../src/prompt.js';

/**
 * Simulates a slow/unreachable endpoint: the request only settles when its
 * AbortSignal fires (timeout or user Escape), like a real fetch would.
 */
function hangingFetch(_input: any, init?: any): Promise<Response> {
  const signal: AbortSignal | undefined = init?.signal;
  return new Promise((_resolve, reject) => {
    const fail = () => reject(new Error('aborted'));
    if (!signal) return; // never settles, mirrors a dead endpoint
    if (signal.aborted) return fail();
    signal.addEventListener('abort', fail, { once: true });
  });
}

function makeConfig(): IUBCLIConfig {
  return {
    provider: 'custom',
    apiKey: 'test-key',
    model: 'abort-probe-model',
    baseURL: 'http://127.0.0.1:9/v1',
    savedProviders: {
      custom: {
        apiKey: 'test-key',
        model: 'abort-probe-model',
        baseURL: 'http://127.0.0.1:9/v1',
      },
    },
  } as IUBCLIConfig;
}

describe('Escape-key abort propagation', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', hangingFetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('already-aborted signal skips model exploration', async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    const started = Date.now();

    const result = await exploreAndSelectFreeModel(
      makeConfig(),
      new Set(),
      true,
      false,
      preAborted.signal
    );

    expect(result).toBeNull();
    expect(Date.now() - started).toBeLessThan(100);
  });

  it('Escape aborts an in-flight model exploration promptly', async () => {
    const midScan = new AbortController();
    const abortTimer = setTimeout(() => midScan.abort(), 700);
    const started = Date.now();
    try {
      const result = await exploreAndSelectFreeModel(
        makeConfig(),
        new Set(),
        true,
        false,
        midScan.signal
      );

      expect(result).toBeNull();
      expect(Date.now() - started).toBeLessThan(2000);
    } finally {
      clearTimeout(abortTimer);
    }
  });

  it('Escape aborts @-mention / URL ingestion promptly', async () => {
    const ingest = new AbortController();
    const ingestTimer = setTimeout(() => ingest.abort(), 50);
    const started = Date.now();
    try {
      const expanded = await expandOpenCodeMentions(
        'summarize https://example.invalid/slow-page',
        ingest.signal
      );

      expect(expanded.expandedPrompt).toContain('https://example.invalid/slow-page');
      expect(Date.now() - started).toBeLessThan(1000);
    } finally {
      clearTimeout(ingestTimer);
    }
  });
});
