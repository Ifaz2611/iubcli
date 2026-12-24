import { GoogleGenAI } from '@google/genai';
import {
  IUBCLIConfig,
  detectLocalOllamaModels,
  getEnvProviderKey,
  POLLINATIONS_BASE_URL,
  POLLINATIONS_DEFAULT_MODEL,
  POLLINATIONS_FREE_API_KEY,
  saveConfig,
} from './config.js';
import {
  AGENT_MODELS,
  fetchLiveOpenRouterFreeModels,
  normalizeGeminiModel,
  GEMINI_CASCADE_CHAIN,
  OPENROUTER_FREE_CASCADE_CHAIN,
  GROQ_CASCADE_CHAIN,
  DEEPSEEK_CASCADE_CHAIN,
  POLLINATIONS_CASCADE_CHAIN,
} from './models.js';
import { renderModelExplorationNotice } from './ui.js';
import chalk from 'chalk';

export interface FreeModelCandidate {
  id: string;
  name: string;
  provider: 'gemini' | 'openrouter' | 'custom';
  apiKey: string;
  baseURL?: string;
}

/**
 * Creates a probe-level AbortController that triggers on the probe timeout or
 * whenever the caller's Escape/abort signal fires. Clean up with `cleanup()`.
 */
function probeAbortSignal(
  timeoutMs: number,
  signal?: AbortSignal
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) {
      controller.abort();
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    },
  };
}

/**
 * Ultra-fast probe to test if a candidate model has active free tokens and returns 200 OK.
 * Stops immediately when the user presses Escape during a model exploration scan.
 */
async function probeCandidate(
  candidate: FreeModelCandidate,
  signal?: AbortSignal
): Promise<boolean> {
  const timeoutMs = 5000;
  if (signal?.aborted) return false;

  if (
    candidate.provider === 'custom' &&
    candidate.baseURL?.toLowerCase().includes('pollinations.ai')
  ) {
    // Check health via /models without consuming the 1-per-45s anonymous inference cooldown
    const gate = probeAbortSignal(timeoutMs, signal);
    try {
      const res = await fetch('https://text.pollinations.ai/models', { signal: gate.signal });
      return res.ok;
    } catch {
      return false;
    } finally {
      gate.cleanup();
    }
  }

  if (candidate.provider === 'gemini') {
    const gate = probeAbortSignal(timeoutMs, signal);
    try {
      const ai = new GoogleGenAI({ apiKey: candidate.apiKey });
      const normalized = normalizeGeminiModel(candidate.id);

      const res = await Promise.race([
        ai.models.generateContent({
          model: normalized,
          contents: [{ role: 'user', parts: [{ text: 'Say OK' }] }],
          config: { maxOutputTokens: 10 },
        }),
        new Promise<never>((_, reject) => {
          const fail = () => reject(new Error('PROBE_ABORTED'));
          if (gate.signal.aborted) fail();
          else gate.signal.addEventListener('abort', fail, { once: true });
        }),
      ]);
      return Boolean(
        res && (res.text !== undefined || (res.candidates && res.candidates.length > 0))
      );
    } catch {
      return false;
    } finally {
      gate.cleanup();
    }
  }

  // OpenRouter / Custom / Groq / Local
  const gate = probeAbortSignal(timeoutMs, signal);
  try {
    const targetUrl = candidate.baseURL
      ? candidate.baseURL.replace(/\/+$/, '') + '/chat/completions'
      : 'https://openrouter.ai/api/v1/chat/completions';

    const res = await fetch(targetUrl, {
      method: 'POST',
      signal: gate.signal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${candidate.apiKey}`,
        'HTTP-Referer': 'https://iubcli.vercel.app',
        'X-Title': 'IUB CLI',
      },
      body: JSON.stringify({
        model: candidate.id,
        messages: [{ role: 'user', content: 'Say OK' }],
        max_tokens: 10,
      }),
    });

    if (!res.ok) {
      return false;
    }

    const rawText = await res.text();
    let data: any = null;
    try {
      data = JSON.parse(rawText.trim());
    } catch {
      return false;
    }
    if (data?.error) {
      return false;
    }
    return Boolean(data?.choices && data.choices.length > 0);
  } catch {
    return false;
  } finally {
    gate.cleanup();
  }
}

/**
 * Explore all models across all providers to discover and select an active model with free tokens.
 * Probes candidates in parallel batches so detection completes within 2-4 seconds.
 */
export async function exploreAndSelectFreeModel(
  config: IUBCLIConfig,
  excludedModels: Set<string> = new Set(),
  silent: boolean = false,
  persist: boolean = true,
  signal?: AbortSignal
): Promise<FreeModelCandidate | null> {
  if (signal?.aborted) {
    return null;
  }

  if (!silent) {
    process.stdout.write(
      chalk.cyan(
        '\nExploring all available models across providers to find active free tokens...\n'
      )
    );
  }

  const geminiKey =
    config.savedProviders?.gemini?.apiKey ||
    (config.provider === 'gemini' ? config.apiKey : undefined) ||
    getEnvProviderKey('gemini');

  const openRouterKey =
    config.savedProviders?.openrouter?.apiKey ||
    (config.provider === 'openrouter' ? config.apiKey : undefined) ||
    getEnvProviderKey('openrouter');

  const customKey =
    config.savedProviders?.custom?.apiKey ||
    (config.provider === 'custom' ? config.apiKey : undefined);
  const customBaseURL =
    config.savedProviders?.custom?.baseURL ||
    (config.provider === 'custom' ? config.baseURL : undefined);

  const candidatePool: FreeModelCandidate[] = [];
  const seenKeys = new Set<string>();

  const pushCandidate = (c: FreeModelCandidate) => {
    const dedupeKey = `${c.provider}:${c.id}`;
    if (!seenKeys.has(dedupeKey) && !excludedModels.has(c.id)) {
      seenKeys.add(dedupeKey);
      candidatePool.push(c);
    }
  };

  // 1. Google Gemini free candidates (highest reliability, 1,500 RPD)
  if (geminiKey) {
    for (const m of GEMINI_CASCADE_CHAIN) {
      const norm = normalizeGeminiModel(m);
      if (!excludedModels.has(norm) && !excludedModels.has(m)) {
        pushCandidate({
          id: norm,
          name: norm,
          provider: 'gemini',
          apiKey: geminiKey,
        });
      }
    }
  }

  // 2. OpenRouter verified free tool-capable candidates
  if (openRouterKey) {
    for (const m of OPENROUTER_FREE_CASCADE_CHAIN) {
      pushCandidate({
        id: m,
        name: m,
        provider: 'openrouter',
        apiKey: openRouterKey,
        baseURL: 'https://openrouter.ai/api/v1',
      });
    }

    for (const p of AGENT_MODELS) {
      if (
        p.provider === 'openrouter' &&
        (p.id === 'openrouter/free' || p.id.endsWith(':free')) &&
        !p.id.includes('lyria')
      ) {
        pushCandidate({
          id: p.id,
          name: p.name || p.id,
          provider: 'openrouter',
          apiKey: openRouterKey,
          baseURL: 'https://openrouter.ai/api/v1',
        });
      }
    }

    // 3. Live tool-capable free models from OpenRouter API
    if (signal?.aborted) return null;
    try {
      const liveFree = await fetchLiveOpenRouterFreeModels();
      if (signal?.aborted) return null;
      for (const m of liveFree) {
        pushCandidate({
          id: m.id,
          name: m.name,
          provider: 'openrouter',
          apiKey: openRouterKey,
          baseURL: 'https://openrouter.ai/api/v1',
        });
      }
    } catch {}
  }

  // 4. Custom endpoint candidates matching configured baseURL
  if (customKey && customBaseURL && !customBaseURL.includes('pollinations.ai')) {
    if (customBaseURL.includes('groq.com')) {
      for (const g of GROQ_CASCADE_CHAIN) {
        pushCandidate({
          id: g,
          name: `Groq (${g})`,
          provider: 'custom',
          apiKey: customKey,
          baseURL: customBaseURL,
        });
      }
    } else if (customBaseURL.includes('deepseek.com')) {
      for (const d of DEEPSEEK_CASCADE_CHAIN) {
        pushCandidate({
          id: d,
          name: `DeepSeek (${d})`,
          provider: 'custom',
          apiKey: customKey,
          baseURL: customBaseURL,
        });
      }
    } else if (config.savedProviders?.custom?.model) {
      const m = config.savedProviders.custom.model;
      pushCandidate({
        id: m,
        name: m,
        provider: 'custom',
        apiKey: customKey,
        baseURL: customBaseURL,
      });
    }
  }

  // 5. Local Ollama auto-discovered offline models (zero key)
  if (signal?.aborted) return null;
  try {
    const localOllama = await detectLocalOllamaModels(500);
    for (const m of localOllama) {
      pushCandidate({
        id: m,
        name: `Ollama (${m})`,
        provider: 'custom',
        apiKey: 'ollama',
        baseURL: 'http://localhost:11434/v1',
      });
    }
  } catch {}

  // 6. Built-in Zero-Key Pollinations AI candidates (guaranteed fallback)
  for (const polModel of POLLINATIONS_CASCADE_CHAIN) {
    if (!excludedModels.has(polModel)) {
      pushCandidate({
        id: polModel,
        name: `Zero-Key Free AI (${polModel})`,
        provider: 'custom',
        apiKey: POLLINATIONS_FREE_API_KEY,
        baseURL: POLLINATIONS_BASE_URL,
      });
    }
  }

  if (candidatePool.length === 0) {
    return null;
  }

  // Probe in fast parallel chunks of 4 models
  const chunkSize = 4;
  let testedCount = 0;

  for (let i = 0; i < candidatePool.length; i += chunkSize) {
    if (signal?.aborted) return null;
    const chunk = candidatePool.slice(i, i + chunkSize);
    testedCount += chunk.length;

    const probePromises = chunk.map(async (candidate) => {
      const ok = await probeCandidate(candidate, signal);
      return ok ? candidate : null;
    });

    const results = await Promise.all(probePromises);
    if (signal?.aborted) return null;
    const winner = results.find((r): r is FreeModelCandidate => r !== null);

    if (winner) {
      config.model = winner.id;
      config.provider = winner.provider;
      config.apiKey = winner.apiKey;
      if (winner.baseURL) {
        config.baseURL = winner.baseURL;
      } else {
        delete (config as any).baseURL;
      }

      if (persist) {
        saveConfig(config);
      }

      if (!silent) {
        renderModelExplorationNotice(winner.id, winner.provider, testedCount);
      }

      return winner;
    }
  }

  return null;
}
