import { describe, expect, it } from 'vitest';
import { IUBAgent } from '../src/agent.js';

function makeAgent(provider: 'gemini' | 'openrouter' | 'custom', model: string): IUBAgent {
  return new IUBAgent(
    {
      provider,
      apiKey: provider === 'gemini' ? 'AIzaFAKEKEY' : 'sk-or-fake',
      model,
      ...(provider === 'openrouter' ? { baseURL: 'https://openrouter.ai/api/v1' } : {}),
    } as any,
    'build'
  );
}

describe('agent loop and auto-cascade history handling', () => {
  it('gemini -> gemini cascade preserves history', async () => {
    const agent = makeAgent('gemini', 'gemini-3.5-flash-lite');
    (agent as any).openAIMessages = [{ role: 'system', content: 'system prompt' }];
    (agent as any).geminiContents = [
      { role: 'user', parts: [{ text: 'hello from user' }] },
      { role: 'model', parts: [{ text: 'hello from model' }] },
    ];
    const before = JSON.stringify((agent as any).geminiContents);
    const next = await (agent as any).cascadeModel('gemini-3.5-flash-lite', '429 rate limit');
    const after = JSON.stringify((agent as any).geminiContents);

    expect(Boolean(next)).toBe(true);
    expect(after).toBe(before);
  });

  it('gemini -> openrouter cascade converts history', () => {
    const agent = makeAgent('gemini', 'gemini-3.5-flash-lite');
    (agent as any).openAIMessages = [{ role: 'system', content: 'system prompt' }];
    (agent as any).geminiContents = [
      { role: 'user', parts: [{ text: 'hello from user' }] },
      { role: 'model', parts: [{ text: 'hello from model' }] },
    ];

    (agent as any).syncHistoryForProviderChange('gemini', 'openrouter');
    const msgs = (agent as any).openAIMessages;

    expect(msgs).toHaveLength(3);
    expect(msgs[1].content).toBe('hello from user');
    expect(msgs[2].content).toBe('hello from model');
  });

  it('openai -> openai switch keeps live history', () => {
    const agent = makeAgent('openrouter', 'openrouter/free');
    (agent as any).geminiContents = [
      { role: 'user', parts: [{ text: 'stale old message' }] },
      { role: 'model', parts: [{ text: 'stale old reply' }] },
    ];
    (agent as any).openAIMessages = [
      { role: 'system', content: 'system prompt' },
      { role: 'user', content: 'live message' },
      { role: 'assistant', content: 'live reply' },
    ];

    (agent as any).syncHistoryForProviderChange('openrouter', 'custom');
    const msgs = (agent as any).openAIMessages;

    expect(msgs.some((m: any) => m.content === 'live message')).toBe(true);
    expect(msgs.some((m: any) => m.content === 'stale old message')).toBe(false);
  });

  it('openai sanitize fills missing tool responses', () => {
    const agent = makeAgent('openrouter', 'openrouter/free');
    (agent as any).openAIMessages = [
      { role: 'system', content: 'system prompt' },
      { role: 'user', content: 'do three things' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'call_a', type: 'function', function: { name: 'a', arguments: '{}' } },
          { id: 'call_b', type: 'function', function: { name: 'b', arguments: '{}' } },
          { id: 'call_c', type: 'function', function: { name: 'c', arguments: '{}' } },
        ],
      },
      { role: 'tool', tool_call_id: 'call_a', content: 'done a' },
    ];

    (agent as any).sanitizeDanglingHistory();
    const msgs = (agent as any).openAIMessages;
    const ids = msgs.filter((m: any) => m.role === 'tool').map((m: any) => m.tool_call_id);

    expect(ids).toHaveLength(3);
    expect(ids).toEqual(expect.arrayContaining(['call_b', 'call_c']));
  });

  it('gemini sanitize fills dangling function response', () => {
    const agent = makeAgent('gemini', 'gemini-3.5-flash-lite');
    (agent as any).geminiContents = [
      { role: 'user', parts: [{ text: 'do it' }] },
      { role: 'model', parts: [{ functionCall: { name: 'write_file', id: 'fn_1', args: {} } }] },
    ];

    (agent as any).sanitizeDanglingHistory();
    const contents = (agent as any).geminiContents;
    const hasResponse = contents.some((c: any) =>
      c.parts?.some((p: any) => p.functionResponse?.id === 'fn_1')
    );

    expect(hasResponse).toBe(true);
    expect(contents[contents.length - 1].role).toBe('model');
  });

  it('gemini sanitize closes interrupted user turn', () => {
    const agent = makeAgent('gemini', 'gemini-3.5-flash-lite');
    (agent as any).geminiContents = [{ role: 'user', parts: [{ text: 'hello' }] }];

    (agent as any).sanitizeDanglingHistory();
    const contents = (agent as any).geminiContents;

    expect(contents).toHaveLength(2);
    expect(contents[1].role).toBe('model');
  });
});
