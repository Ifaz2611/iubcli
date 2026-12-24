import type { IUBCLIConfig } from '../src/config.js';
import { exploreAndSelectFreeModel } from '../src/explorer.js';
import { expandOpenCodeMentions } from '../src/prompt.js';

/**
 * Regression tests for Escape-key abort propagation.
 *
 * The "Press Esc to abort." notice appears while IUB CLI probes model
 * endpoints. That exploration used to ignore the AbortSignal entirely, so
 * Escape was silently dropped until every 5s probe timeout expired. These
 * tests fail if the signal stops being honored.
 *
 * Run with: npx tsx scripts/test-abort.ts
 */

let failures = 0;

function check(name: string, ok: boolean, detail?: unknown): void {
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'} - ${name}\n`);
  if (!ok) {
    failures++;
    if (detail !== undefined) {
      process.stdout.write(
        `        ${typeof detail === 'string' ? detail : JSON.stringify(detail)}\n`
      );
    }
  }
}

const realFetch = globalThis.fetch;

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

async function main(): Promise<void> {
  (globalThis as any).fetch = hangingFetch;

  // 1. Abort already requested before the scan starts.
  const preAborted = new AbortController();
  preAborted.abort();
  let started = Date.now();
  const preResult = await exploreAndSelectFreeModel(
    makeConfig(),
    new Set(),
    true,
    false,
    preAborted.signal
  );
  check(
    'already-aborted signal skips model exploration',
    preResult === null && Date.now() - started < 100,
    { result: preResult, elapsedMs: Date.now() - started }
  );

  // 2. Abort fired while probes are in flight (after the ~500ms local Ollama
  //    detection window, which has its own short timeout).
  //  adding the flight for the Time out senerio 
  const midScan = new AbortController();
  const config = makeConfig();
  const abortTimer = setTimeout(() => midScan.abort(), 700);
  started = Date.now();
  const midResult = await exploreAndSelectFreeModel(config, new Set(), true, false, midScan.signal);
  const midElapsed = Date.now() - started;
  clearTimeout(abortTimer);
  check(
    'Escape aborts an in-flight model exploration promptly',
    midResult === null && midElapsed < 2000,
    { result: midResult, elapsedMs: midElapsed }
  );

  // 3. Prompt URL ingestion must also stop when Escape is pressed during it.
  const ingest = new AbortController();
  const ingestTimer = setTimeout(() => ingest.abort(), 50);
  started = Date.now();
  const expanded = await expandOpenCodeMentions(
    'summarize https://example.invalid/slow-page',
    ingest.signal
  );
  const ingestElapsed = Date.now() - started;
  clearTimeout(ingestTimer);
  check(
    'Escape aborts @-mention / URL ingestion promptly',
    expanded.expandedPrompt.includes('https://example.invalid/slow-page') && ingestElapsed < 1000,
    { elapsedMs: ingestElapsed }
  );

  globalThis.fetch = realFetch;

  if (failures === 0) {
    process.stdout.write('\nAll Escape-abort propagation tests passed!\n');
  } else {
    process.stderr.write(`\n${failures} Escape-abort test(s) failed.\n`);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  globalThis.fetch = realFetch;
  process.stderr.write(`Escape-abort tests crashed: ${err?.stack || err}\n`);
  process.exitCode = 1;
});
