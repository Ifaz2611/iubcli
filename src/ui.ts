import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import chalk from 'chalk';
import { marked } from 'marked';
import { markedTerminal } from 'marked-terminal';
import { interactiveSelect } from './prompt.js';
import { getAppVersion } from './config.js';
import ora, { Ora } from 'ora';
import {
  accent,
  c,
  clip,
  fit,
  g,
  indentBlock,
  kv,
  mark,
  measure,
  note,
  renderTable,
  rule,
  section,
  width,
  wrapText,
  group,
  type Mode,
} from './theme.js';

// Initialize terminal markdown renderer with the Prompt Glyph palette.
// Syntax highlighting keeps its own hues; prose, headings, links and inline
// code are brought back to the blue/ink system.
marked.use(
  markedTerminal({
    width: Math.min(process.stdout.columns || 100, 100),
    reflowText: true,
    showSectionPrefix: false,
    unescape: true,
    tab: 2,
    emoji: false,
    heading: (s: string) => c.ink.bold(s),
    firstHeading: (s: string) => c.ink.bold(s),
    strong: (s: string) => c.ink.bold(s),
    em: (s: string) => c.muted.italic(s),
    codespan: (s: string) => c.brandSoft(s),
    blockquote: (s: string) => c.dim(s),
    link: (s: string) => c.brandSoft.underline(s),
    href: (s: string) => c.faint(s),
    hr: (s: string) => c.faint(s),
    tableOptions: {
      style: { head: [], border: [] },
      chars: {
        top: '',
        'top-mid': '',
        'top-left': '',
        'top-right': '',
        bottom: '',
        'bottom-mid': '',
        'bottom-left': '',
        'bottom-right': '',
        left: '',
        'left-mid': '',
        mid: '',
        'mid-mid': '',
        right: '',
        'right-mid': '',
        middle: '  ',
      },
    },
  })
);

/**
 * Render Markdown content for console output.
 */
export function renderMarkdown(content: string): string {
  try {
    return marked(content).toString().trim();
  } catch {
    return content;
  }
}

/** Shorten a path from the left so the leaf stays visible. */
function shortPath(input: string, max: number): string {
  if (width(input) <= max) return input;
  return g.ellipsis + input.slice(Math.max(0, input.length - (max - 1)));
}

/**
 * A margin annotation. One glyph, one tone, no box.
 */
function notice(tone: (s: string) => string, title: string, lines: string[]): void {
  const bar = tone('▌');
  console.log('');
  console.log(`${'  '}${bar} ${tone(title)}`);
  for (const line of lines) {
    console.log(`${'  '}${bar} ${line}`);
  }
  console.log('');
}

/**
 * Print the wordmark and the session ledger.
 */
export function printBanner(
  provider?: string,
  model?: string,
  workspace?: string,
  mode: Mode = 'build'
): void {
  const target = measure(74);
  const version = c.faint(`v${getAppVersion()}`);

  console.log('');
  const wordmark = `${'  '}${c.brand(`${g.chevron}${g.markBuild}`)}  ${c.ink.bold('iub cli')}`;
  const gap = Math.max(2, target - width(wordmark) - width(version));
  console.log(wordmark + ' '.repeat(gap) + version);
  console.log(`${'      '}${c.dim('autonomous terminal coding agent')}`);

  if (provider && model) {
    const tone = accent(mode);
    const detail = [
      `${tone(mark(mode))} ${tone(mode)}`,
      c.ink(model),
      c.dim(provider),
    ].join(` ${c.faint(g.dot)} `);
    console.log('');
    console.log(`${'  '}${clip(detail, target)}`);
  }

  const cwd = workspace || process.cwd();
  console.log(`${'  '}${c.faint('in')} ${c.muted(shortPath(cwd, target - 5))}`);

  const commands =
    target >= 66
      ? [
          [c.brand('/help'), 'commands'],
          [c.brand('/mode'), 'switch'],
          [c.brand('/agent'), 'models'],
          [c.brand('/exit'), 'quit'],
        ]
      : [
          [c.brand('/help'), 'commands'],
          [c.brand('/exit'), 'quit'],
        ];

  console.log('');
  console.log(
    `${'  '}${commands.map(([cmd, label]) => `${cmd} ${c.dim(label)}`).join(` ${c.faint(g.dot)} `)}`
  );
  console.log(`${'  '}${rule(target)}`);
  console.log('');
}

/**
 * Compact one-line state (used by hosts that pin a footer).
 */
export function renderStatusBar(mode: Mode, model: string, provider?: string): void {
  const tone = accent(mode);
  const parts = [
    `${tone(mark(mode))} ${tone(mode)}`,
    c.ink(model),
    provider ? c.dim(provider) : '',
  ].filter(Boolean);
  console.log(`\n${'  '}${parts.join(` ${c.faint(g.dot)} `)}`);
}

/**
 * Auto-cascade notification when a model hits a token or rate limit.
 */
export function renderCascadeNotice(fromModel: string, toModel: string, reason: string): void {
  notice(c.brand, 'auto-cascade', [
    `${c.dim('limit reached on')} ${c.muted(fromModel)}`,
    `${c.dim('continuing with')} ${c.brandSoft(toModel)} ${c.faint(`(${reason})`)}`,
    c.dim('context preserved · task resumes automatically'),
  ]);
}

/**
 * Notification when the explorer finds a working free model.
 */
export function renderModelExplorationNotice(
  model: string,
  provider: string,
  testedCount: number
): void {
  notice(c.brand, 'model explorer', [
    `${c.dim('scanned')} ${c.muted(`${testedCount} model${testedCount === 1 ? '' : 's'}`)}`,
    `${c.dim('active')} ${c.brandSoft(model)} ${c.faint(provider.toUpperCase())}`,
    c.dim('free tokens verified · continuing'),
  ]);
}

/**
 * Never-Stop rolling cooldown banner.
 */
export function renderRollingRateLimitNotice(model: string, seconds: number, reason?: string): void {
  notice(c.warn, 'cooling down', [
    `${c.muted(model)} ${c.dim(`is rate limited · retrying in ${seconds}s automatically`)}`,
    `${c.dim(reason ? reason : 'esc stops the run')}`,
  ]);
}

/**
 * Approval gate before a write/edit/shell action.
 */
export async function askToolConfirmation(
  toolName: 'write_file' | 'run_command' | 'edit_file',
  summary: string
): Promise<'yes' | 'no' | 'all'> {
  console.log('');
  console.log(`${'  '}${c.brand(g.markBuild)} ${c.ink.bold('approval needed')} ${c.faint(g.dot)} ${c.brandSoft(toolName)}`);
  console.log(indentBlock(summary.trim(), 4));

  const choice = await interactiveSelect<'yes' | 'no' | 'all'>({
    message: 'run this action?',
    options: [
      { value: 'yes', label: 'run it', hint: 'execute once' },
      {
        value: 'all',
        label: 'run everything this session',
        hint: 'auto-approve writes and shell commands until you exit',
      },
      { value: 'no', label: 'cancel', hint: 'leave the workspace untouched' },
    ],
  });

  if (!choice) return 'no';
  return choice;
}

/** Inline argument detail for a tool call. */
function toolDetail(toolName: string, args: Record<string, any>): string {
  switch (toolName) {
    case 'write_file': {
      const lines = typeof args.content === 'string' ? args.content.split('\n').length : 0;
      return `${args.filePath ?? ''} ${c.faint(`${g.dot} ${lines} lines`)}`;
    }
    case 'edit_file':
    case 'read_file':
      return String(args.filePath ?? '');
    case 'run_command':
      return `${c.brandSoft('$')} ${args.command ?? ''}`;
    case 'list_files':
      return String(args.dirPath || '.');
    case 'grep_search':
      return `"${args.query ?? ''}"${args.filePattern ? ` ${c.faint(`in ${args.filePattern}`)}` : ''}`;
    case 'find_files':
      return String(args.pattern ?? '');
    case 'fetch_url':
      return String(args.url ?? '');
    case 'web_search':
      return String(args.query ?? '');
    case 'peer_call_tool':
      return `${args.peer ?? ''} ${c.faint(g.arrow)} ${args.tool ?? ''}`;
    case 'peer_send_message':
      return String(args.peer ?? '');
    default:
      return '';
  }
}

/**
 * Render a tool invocation as one ledger row.
 */
export function renderToolCall(toolName: string, args: Record<string, any>): void {
  const detail = toolDetail(toolName, args);
  const head = `${'  '}${c.brand('▸')} ${c.ink(toolName)}`;
  const line = detail ? `${head}  ${c.muted(clip(detail, Math.max(20, measure(84) - width(toolName) - 8)))}` : head;
  console.log(`\n${line}`);
}

/**
 * Render a tool result underneath its call.
 */
export function renderToolResult(toolName: string, result: string, isError = false): void {
  const body = result.trim();
  if (isError) {
    const lines = body.split('\n').filter(Boolean);
    console.log(`${'  '}${c.danger(g.cross)} ${c.danger(toolName)} ${c.dim(g.dot)} ${c.muted(clip(lines[0] || 'failed', measure(84) - 6))}`);
    for (const line of lines.slice(1, 5)) {
      console.log(`${'  '}  ${c.danger(clip(line, measure(84) - 4))}`);
    }
    return;
  }

  const lines = body.split('\n').filter((l) => l.trim().length > 0);
  if (lines.length <= 1 && width(body) <= Math.min(96, measure(96))) {
    console.log(`${'  '}${c.brand(g.tick)} ${c.muted(clip(body || 'done', Math.min(96, measure(96)) - 4))}`);
    return;
  }

  console.log(
    `${'  '}${c.brand(g.tick)} ${c.ink(toolName)} ${c.faint(`${g.dot} ${lines.length} lines`)}`
  );
  for (const line of lines.slice(0, 6)) {
    console.log(`${'  '}${c.faint(g.rail)} ${c.dim(clip(line, measure(84) - 4))}`);
  }
  if (lines.length > 6) {
    console.log(`${'  '}${c.faint(g.rail)} ${c.faint(`${g.ellipsis} ${lines.length - 6} more`)}`);
  }
}

/**
 * A cursor-block spinner: the icon's block blinking in place.
 */
export function createSpinner(text: string): Ora {
  return ora({
    text: c.muted(text),
    color: 'blue',
    spinner: {
      interval: 120,
      frames: ['▰', '▱', '▯', '▱'],
    },
    stream: process.stdout,
    discardStdin: false,
  });
}

/**
 * Priority task dispatch.
 */
export function renderPriorityTaskBanner(task: string, model: string, mode: Mode): void {
  const tone = accent(mode);
  console.log('');
  console.log(`${'  '}${c.brand('▸')} ${c.ink.bold('priority task')}`);
  console.log(kv('task', c.muted(wrapText(task, measure(84) - 16)[0] || task)));
  console.log(kv('model', `${tone(model)} ${c.faint(g.dot)} ${tone(mode)} mode`));
  console.log(kv('stop', `${c.dim('esc')} ${c.faint('stops the run cleanly')}`));
  console.log('');
}

/**
 * Escape-key interruption.
 */
export function renderInterruptedNotice(): void {
  notice(c.danger, 'stopped', [
    c.dim('escape pressed · generation halted · subprocesses terminated'),
    c.faint('returned to the prompt'),
  ]);
}

/**
 * System health report.
 */
export function renderDoctorReport(
  checks: { name: string; status: 'ok' | 'warn' | 'error'; detail: string }[]
): void {
  section('system check', 'runtime, workspace, tools and provider');
  const nameWidth = Math.max(...checks.map((x) => width(x.name)), 10) + 2;
  for (const check of checks) {
    const glyph =
      check.status === 'ok' ? c.brand(g.tick) : check.status === 'warn' ? c.warn(g.warn) : c.danger(g.cross);
    const name = check.status === 'error' ? c.danger(check.name) : c.muted(check.name);
    const detailRoom = Math.max(12, measure(90) - nameWidth - 6);
    console.log(`${'  '}${glyph} ${fit(name, nameWidth)} ${c.dim(clip(check.detail, detailRoom))}`);
  }
  const passed = checks.filter((x) => x.status === 'ok').length;
  const warned = checks.filter((x) => x.status === 'warn').length;
  const failed = checks.filter((x) => x.status === 'error').length;
  console.log('');
  console.log(
    `${'  '}${c.dim(`${checks.length} checks`)} ${c.faint(g.dot)} ${c.brand(`${passed} pass`)}` +
      (warned ? ` ${c.faint(g.dot)} ${c.warn(`${warned} warn`)}` : '') +
      (failed ? ` ${c.faint(g.dot)} ${c.danger(`${failed} fail`)}` : '') +
      (failed ? `  ${c.dim('· run /config to repair provider settings')}` : '')
  );
  console.log('');
}

/**
 * Live session intelligence.
 */
export function renderSessionStats(stats: {
  model: string;
  provider: string;
  mode: string;
  totalTokens: number;
  promptTokens: number;
  completionTokens: number;
  totalRequests: number;
  estimatedCostSavedUsd: number;
  filesTouched: number;
}): void {
  section('session');
  const tone = stats.mode === 'plan' ? accent('plan') : accent('build');
  console.log(kv('provider', c.muted(stats.provider)));
  console.log(kv('model', c.ink(stats.model)));
  console.log(kv('mode', tone(stats.mode)));
  console.log(kv('calls', c.muted(String(stats.totalRequests))));
  console.log(
    kv(
      'tokens',
      `${c.ink(stats.totalTokens.toLocaleString())} ${c.dim(
        `prompt ${stats.promptTokens.toLocaleString()} ${g.dot} completion ${stats.completionTokens.toLocaleString()}`
      )}`
    )
  );
  console.log(kv('saved', `${c.brand(`$${stats.estimatedCostSavedUsd.toFixed(3)}`)} ${c.faint('vs commercial APIs')}`));
  console.log(kv('files', c.muted(`${stats.filesTouched} touched`)));
  console.log(`${'  '}${rule(measure(58))}`);
  console.log('');
}

/** Two-column command ledger. */
function commandRows(rows: Array<[string, string]>, indent = 2): void {
  const widthCmd = Math.max(...rows.map(([cmd]) => width(cmd))) + 2;
  for (const [cmd, desc] of rows) {
    console.log(`${' '.repeat(indent)}${c.brand(fit(cmd, widthCmd))}${c.muted(desc)}`);
  }
}

/**
 * Help manual.
 */
export function showHelp(): void {
  section('help', 'everything this terminal can do');

  group('modes');
  console.log(`${'  '}${accent('build')(`${g.markBuild} build`)} ${c.dim('full tool access · writes files · runs commands')}`);
  console.log(`${'  '}${accent('plan')(`${g.markPlan} plan`)}  ${c.dim('read-only · investigates the codebase · proposes a plan')}`);

  group('model and session');
  commandRows([
    ['/agent', 'open the model selector (alias /model, /m)'],
    ['/model <name>', 'switch model directly'],
    ['/provider', 'switch provider'],
    ['/explore', 'scan for a free model with live tokens'],
    ['/mode', 'choose build or plan'],
    ['/plan, /build', 'jump straight to a mode'],
    ['/compact', 'compress conversation history'],
    ['/session', 'session status, files touched, memory'],
    ['/clear', 'reset conversation memory'],
    ['/image', 'attach a clipboard screenshot or image file'],
    ['/task <text>', 'run one task first (alias /urgent)'],
  ]);

  group('workspace');
  commandRows([
    ['/diff', 'files changed in this session'],
    ['/undo', 'revert the last agent change'],
    ['/git', 'branch, working tree, recent commits'],
    ['/tree [dir]', 'Unicode directory tree'],
    ['/detect', 'project stack, package manager, scripts'],
  ]);

  group('diagnostics');
  commandRows([
    ['/doctor', 'environment and provider health check'],
    ['/stats', 'tokens, calls, estimated savings'],
    ['/limits', 'context windows, rate limits, quotas'],
    ['/renewal', 'next quota reset and provider schedule'],
  ]);

  group('workspace mesh');
  commandRows([
    ['/peers', 'connected CLI instances'],
    ['/role [name]', 'set this instance role'],
    ['/send <peer> <msg>', 'message another instance'],
  ]);

  group('input');
  const inputLines = [
    `${c.brand('@path')} ${c.dim('ingests a file or directory into the prompt')}`,
    `${c.brand('https://…')} ${c.dim('fetches a page and attaches it')}`,
    `${c.brand('shift+enter')} ${c.dim('newline · alt+enter and ctrl+j also work')}`,
    `${c.brand('↑ / ↓')} ${c.dim('walk command history')}`,
    `${c.brand('tab')} ${c.dim('open the model selector')}`,
    `${c.brand('esc')} ${c.dim('clear the input, or stop a running agent')}`,
    `${c.brand('ctrl+c')} ${c.dim('exit')}`,
  ];
  for (const line of inputLines) console.log(`${'  '}${line}`);

  group('tools');
  const tools: Array<[string, string]> = [
    ['list_files', 'list workspace files'],
    ['read_file', 'read any file in the workspace'],
    ['write_file', 'create a file (build mode)'],
    ['edit_file', 'surgical replacement (build mode)'],
    ['run_command', 'execute shell commands (build mode)'],
    ['grep_search', 'text or regex search'],
    ['find_files', 'wildcard file lookup'],
    ['fetch_url', 'fetch docs or an API'],
    ['web_search', 'search the web'],
    ['list_peers', 'discover mesh instances'],
    ['peer_call_tool', 'run a tool on a peer'],
    ['peer_send_message', 'send a contract to a peer'],
  ];
  const toolWidth = Math.max(...tools.map(([name]) => width(name))) + 2;
  for (const [name, desc] of tools) {
    console.log(`${'  '}${c.ink(fit(name, toolWidth))}${c.dim(desc)}`);
  }

  group('try');
  console.log(`${'  '}${c.muted('build a Next.js portfolio site')}`);
  console.log(`${'  '}${c.muted('create an Express API with JWT auth')}`);
  console.log(`${'  '}${c.muted('review this repo and write the plan first')}`);

  console.log('');
  console.log(`${'  '}${rule(measure(74))}`);
  console.log(
    `${'  '}${c.dim('system')} ${c.brand('/guide')} ${c.dim('free keys')} ${c.faint(g.dot)} ${c.brand('/config')} ${c.dim('setup')} ${c.faint(g.dot)} ${c.brand('/about')} ${c.dim('credits')}`
  );
  console.log(`${'  '}${c.faint('IMZ · github.com/Ifaz2611')}`);
  console.log('');
}

/**
 * Free API key guide.
 */
export function showFreeApiKeyGuide(): void {
  const target = measure(80);
  section('free api keys', 'no credit card · published free tiers');

  const entry = (
    index: string,
    title: string,
    link: string,
    rows: Array<[string, string]>,
    models: string[]
  ): void => {
    console.log('');
    console.log(`${'  '}${c.faint(index)}  ${c.ink.bold(title)}`);
    console.log(kv('link', c.brandSoft.underline(link), 10));
    for (const [label, value] of rows) console.log(kv(label, value, 10));
    if (models.length) {
      console.log(`${'  '}  ${c.dim('models')}`);
      for (const model of models) console.log(`${'  '}    ${c.muted(model)}`);
    }
  };

  entry(
    '01',
    'google gemini',
    'https://aistudio.google.com/apikey',
    [
      ['steps', c.muted('sign in with google → create api key → copy')],
      ['quota', c.muted('15 requests/min · 1,500 requests/day')],
      ['note', c.dim('best free default for this agent')],
    ],
    ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemma-4-31b-it', 'gemini-3.5-flash']
  );

  entry(
    '02',
    'openrouter',
    'https://openrouter.ai/keys',
    [
      ['steps', c.muted('sign in with github or google → create key → copy')],
      ['quota', c.muted('100% free routes · no card required')],
    ],
    [
      'openrouter/free',
      'particle-ai/particle-1:free',
      'nvidia/nemotron-3-ultra-550b-a55b:free',
      'google/gemma-4-31b-it:free',
      'google/gemma-4-26b-a4b-it:free',
      'nvidia/nemotron-3.5-lightning:free',
      'baidu/ernie-5.5-flash-preview:free',
      'inclusionai/ling-3.2-flash:free',
    ]
  );

  entry(
    '03',
    'deepseek platform',
    'https://platform.deepseek.com',
    [
      ['steps', c.muted('sign up → create api key → 5M tokens credited')],
      ['in iubcli', c.muted('choose "custom openai-compatible"')],
      ['base url', c.muted('https://api.deepseek.com/v1')],
      ['quota', c.muted('5,000,000 starter tokens')],
    ],
    ['deepseek-chat', 'deepseek-reasoner']
  );

  entry(
    '04',
    'groq cloud',
    'https://console.groq.com/keys',
    [
      ['in iubcli', c.muted('choose "custom openai-compatible"')],
      ['base url', c.muted('https://api.groq.com/openai/v1')],
      ['quota', c.muted('14,400 requests/day · 500+ tokens/sec')],
    ],
    ['deepseek-r1-distill-llama-70b', 'llama-3.3-70b-versatile', 'qwen-2.5-coder-32b']
  );

  entry(
    '05',
    'cerebras cloud',
    'https://cloud.cerebras.ai',
    [
      ['in iubcli', c.muted('choose "custom openai-compatible"')],
      ['base url', c.muted('https://api.cerebras.ai/v1')],
      ['quota', c.muted('free tier · 1,800+ tokens/sec')],
    ],
    ['llama3.3-70b', 'llama3.1-8b']
  );

  entry(
    '06',
    'local ollama',
    'https://ollama.com',
    [
      ['run', c.muted('ollama run qwen2.5-coder')],
      ['in iubcli', c.muted('choose "custom openai-compatible"')],
      ['base url', c.muted('http://localhost:11434/v1')],
      ['api key', c.muted('any text, e.g. "ollama"')],
      ['quota', c.muted('unlimited · private · offline')],
    ],
    []
  );

  console.log('');
  console.log(`${'  '}${rule(target)}`);
  console.log(`${'  '}${c.dim('switch anytime with')} ${c.brand('/provider')} ${c.dim('or')} ${c.brand('/config')}`);
  console.log('');
}

/**
 * Token limits and rate limits for every supported model family.
 */
export function showTokenLimitsGuide(): void {
  const target = measure(92);
  section('limits', 'context windows, rate limits and daily quotas');

  group('google gemini · free tier');
  for (const line of renderTable(
    ['model', 'context', 'req/min', 'tokens/min', 'daily'],
    [
      ['gemini-3.5-flash-lite', '1,048,576', '15', '1,000,000', '1,500'],
      ['gemini-3.5-flash', '1,048,576', '15', '1,000,000', '1,500'],
      ['gemini-3.8-flash', '1,048,576', '15', '1,000,000', '1,500'],
      ['gemini-3.1-flash-lite', '1,048,576', '30', '1,000,000', '1,500'],
      ['gemini-2.0-flash', '1,048,576', '15', '1,000,000', 'auto→3.5'],
      ['gemini-1.5-pro', '2,097,152', '5', '1,000,000', '50'],
    ],
    [22, 11, 8, 12, 10],
    { align: ['left', 'right', 'right', 'right', 'right'] }
  )) {
    console.log(line);
  }
  console.log(note('daily reset at 00:00 UTC · gemini 3.5 flash lite is the default agent'));

  group('openrouter · free fleet');
  for (const line of renderTable(
    ['model', 'context', 'rate', 'tier'],
    [
      ['openrouter/free', '200,000', '20 rpm', 'auto router'],
      ['particle-ai/particle-1:free', '1,048,576', '20 rpm', '1M free'],
      ['nvidia/nemotron-3-ultra-550b-a55b:free', '1,000,000', '20 rpm', '1M free'],
      ['google/gemma-4-31b-it:free', '262,144', '20 rpm', '256K free'],
      ['google/gemma-4-26b-a4b-it:free', '262,144', '20 rpm', 'MoE free'],
      ['nvidia/nemotron-3.5-lightning:free', '1,000,000', '20 rpm', 'fast 1M'],
      ['nvidia/nemotron-3.5-super-vl:free', '1,000,000', '20 rpm', 'vision 1M'],
      ['nvidia/nemotron-3-nano-omni-30b-a3b:free', '256,000', '20 rpm', 'reasoning'],
      ['baidu/ernie-5.5-flash-preview:free', '1,024,000', '20 rpm', '1M free'],
      ['inclusionai/ling-3.2-flash:free', '1,048,576', '20 rpm', '1M free'],
      ['meta-llama/llama-3.3-70b-instruct:free', '131,072', '20 rpm', '128K free'],
      ['qwen/qwen-2.5-coder-32b-instruct:free', '32,768', '20 rpm', 'code 32K'],
      ['mistralai/mistral-small-24b-instruct-2501:free', '32,768', '20 rpm', 'small 32K'],
      ['deepseek/deepseek-r1:free', '163,840', '20 rpm', 'R1 free'],
      ['deepseek/deepseek-chat:free', '64,000', '20 rpm', 'chat free'],
      ['mistralai/devstral-2512:free', '131,072', '20 rpm', '128K free'],
      ['liquid/lfm-3-1.7b:free', '32,768', '20 rpm', 'edge free'],
      ['recursive/flint-v1.0:free', '131,072', '20 rpm', '128K free'],
    ],
    [44, 11, 8, 12],
    { align: ['left', 'right', 'right', 'left'] }
  )) {
    console.log(line);
  }
  console.log(note('free routes · no credit card · limits reset daily'));

  group('deepseek platform');
  for (const line of renderTable(
    ['model', 'context', 'note'],
    [
      ['deepseek-chat', '128,000', 'V3/V2.5 coding'],
      ['deepseek-reasoner', '128,000', 'R1 chain-of-thought'],
      ['deepseek-coder', '128,000', 'specialised coding'],
    ],
    [22, 11, 28],
    { align: ['left', 'right', 'left'] }
  )) {
    console.log(line);
  }
  console.log(note('rolling rpm · 5,000,000 free starter tokens'));

  group('groq cloud · free tier');
  for (const line of renderTable(
    ['model', 'context', 'req/min', 'tokens/min', 'daily'],
    [
      ['llama-3.3-70b-versatile', '128,000', '30', '6,000', '14,400'],
      ['qwen-2.5-coder-32b', '128,000', '30', '6,000', '14,400'],
      ['llama-3.1-8b-instant', '128,000', '30', '20,000', '14,400'],
      ['mixtral-8x7b-32768', '32,768', '30', '5,000', '14,400'],
      ['gemma2-9b-it', '8,192', '30', '15,000', '14,400'],
    ],
    [24, 11, 8, 12, 10],
    { align: ['left', 'right', 'right', 'right', 'right'] }
  )) {
    console.log(line);
  }

  group('frontier · byok');
  for (const line of renderTable(
    ['model', 'context', 'note'],
    [
      ['anthropic/claude-3.5-sonnet', '200,000', 'top coding benchmark'],
      ['openai/gpt-4o', '128,000', 'flagship multimodal'],
      ['openai/o3-mini', '200,000', 'STEM reasoning'],
      ['mistralai/codestral-2501', '256,000', '256K software engineering'],
      ['google/gemini-2.5-pro', '2,097,152', '2M long context'],
    ],
    [30, 12, 28],
    { align: ['left', 'right', 'left'] }
  )) {
    console.log(line);
  }

  group('local ollama · no limits');
  console.log(`${'  '}${c.muted('deepseek-r1 · qwen2.5-coder')} ${c.dim('→ unlimited tokens, zero rate limits, fully offline')}`);

  console.log('');
  console.log(`${'  '}${rule(target)}`);
  console.log(
    `${'  '}${c.dim('switch model')} ${c.brand('/agent')} ${c.faint(g.dot)} ${c.dim('countdown')} ${c.brand('/renewal')}`
  );
  console.log('');
}

/**
 * Git status.
 */
export function renderGitStatus(): void {
  section('git');
  try {
    let branch = '';
    try {
      branch = execSync('git rev-parse --abbrev-ref HEAD', {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    } catch {
      branch = execSync('git branch --show-current', {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    }

    const status = execSync('git status --short', {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trimEnd();

    let log = '';
    try {
      log = execSync('git log -3 --oneline', {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    } catch {}

    console.log(kv('branch', c.brandSoft(branch || 'detached')));
    const statusLines = status.split(/\r?\n/).filter(Boolean);
    if (statusLines.length === 0) {
      console.log(kv('tree', c.muted('clean')));
    } else {
      console.log(kv('tree', c.warn(`${statusLines.length} changed`)));
      for (const line of statusLines.slice(0, 10)) {
        const match = line.match(/^(.{2})\s+(.*)$/);
        const flag = match ? match[1].trim() : '?';
        const file = match ? match[2].trim() : line.trim();
        const tone = flag === 'M' ? c.warn : flag === '??' ? c.brand : c.brandSoft;
        console.log(`${'  '}  ${tone(fit(flag || '?', 3))} ${c.muted(file)}`);
      }
      if (statusLines.length > 10) {
        console.log(`${'  '}  ${c.faint(`${g.ellipsis} ${statusLines.length - 10} more`)}`);
      }
    }

    if (log.length > 0) {
      group('recent');
      for (const commit of log.split('\n')) {
        const [hash, ...rest] = commit.split(' ');
        console.log(`${'  '}  ${c.faint(hash)} ${c.dim(rest.join(' '))}`);
      }
    }
  } catch {
    console.log(kv('error', c.warn('not a git repository, or git is not on PATH')));
  }
  console.log('');
}

/**
 * Workspace tree.
 */
export function renderDirectoryTree(dirPath = '.', maxDepth = 2): void {
  const resolvedRoot = path.resolve(dirPath);
  section('workspace', shortPath(resolvedRoot, measure(80) - 12));

  if (!fs.existsSync(resolvedRoot) || !fs.statSync(resolvedRoot).isDirectory()) {
    console.log(`${'  '}${c.danger(g.cross)} ${c.muted(`directory not found: ${dirPath}`)}`);
    console.log('');
    return;
  }

  const IGNORED = new Set(['node_modules', '.git', '.next', 'dist', 'build', '.cache', 'coverage']);

  function printTree(currentDir: string, prefix = '', depth = 0) {
    if (depth >= maxDepth) return;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    const filtered = entries.filter((e) => !IGNORED.has(e.name) && !e.name.startsWith('.'));
    filtered.sort((a, b) => {
      if (a.isDirectory() === b.isDirectory()) return a.name.localeCompare(b.name);
      return a.isDirectory() ? -1 : 1;
    });

    for (let i = 0; i < filtered.length; i++) {
      const entry = filtered[i];
      const isLast = i === filtered.length - 1;
      const pointer = isLast ? '└─ ' : '├─ ';
      const nextPrefix = prefix + (isLast ? '   ' : '│  ');

      if (entry.isDirectory()) {
        console.log(`${'  '}${c.faint(prefix + pointer)}${c.brand(entry.name)}${c.faint('/')}`);
        printTree(path.join(currentDir, entry.name), nextPrefix, depth + 1);
      } else {
        console.log(`${'  '}${c.faint(prefix + pointer)}${c.muted(entry.name)}`);
      }
    }
  }

  printTree(resolvedRoot);
  console.log('');
}

/**
 * About / credits.
 */
export function showAbout(): void {
  const target = measure(74);
  console.log('');
  console.log(`${'  '}${c.brand(`${g.chevron}${g.markBuild}`)}  ${c.ink.bold('iub cli')}  ${c.faint(`v${getAppVersion()}`)}`);
  console.log(`${'      '}${c.dim('autonomous terminal coding agent')}`);
  console.log('');

  console.log(kv('author', c.ink('IMZ')));
  console.log(kv('github', c.brandSoft.underline('github.com/Ifaz2611')));
  console.log(kv('repo', c.brandSoft.underline('github.com/Ifaz2611/iubcli')));
  console.log(kv('site', c.brandSoft.underline('iubcli.vercel.app')));
  console.log(kv('license', c.muted('MIT')));

  group('what it does');
  const capabilities: Array<[string, string]> = [
    ['autonomous coding', 'inspects, creates, edits files and runs shell commands'],
    ['dual modes', 'build writes · plan stays read-only and proposes'],
    ['workspace mesh', 'peer-to-peer RPC between terminals on one machine'],
    ['instant abort', 'escape halts generation and child processes'],
    ['resilient models', 'auto-cascade across free providers when quotas run out'],
    ['bring your own key', 'gemini, openrouter, deepseek, groq, cerebras, ollama'],
  ];
  const capWidth = Math.max(...capabilities.map(([name]) => width(name))) + 2;
  for (const [name, desc] of capabilities) {
    console.log(`${'  '}${c.ink(fit(name, capWidth))}${c.dim(desc)}`);
  }

  console.log('');
  console.log(`${'  '}${rule(target)}`);
  console.log(`${'  '}${c.dim('built in the open · issues and pull requests welcome')}`);
  console.log('');
}

/**
 * Quota renewal countdown and reset schedule.
 */
export function renderAllTokensExhaustedReport(): void {
  const now = new Date();

  const nextReset = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0, 0)
  );

  const diffMs = nextReset.getTime() - now.getTime();
  const hours = Math.floor(diffMs / (1000 * 60 * 60));
  const minutes = Math.floor((diffMs % (1000 * 60 * 60)) / (1000 * 60));
  const seconds = Math.floor((diffMs % (1000 * 60)) / 1000);

  const localReset = nextReset.toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    timeZoneName: 'short',
  });

  section('token renewal', 'free quotas reset on a daily clock');
  console.log(kv('next reset', `${c.ink(`${hours}h ${minutes}m ${seconds}s`)} ${c.dim('from now')}`, 12));
  console.log(kv('utc', c.muted('00:00:00 UTC'), 12));
  console.log(kv('local', c.muted(localReset), 12));

  group('reset schedule');
  for (const line of renderTable(
    ['provider', 'resets', 'grant'],
    [
      ['google gemini', '00:00 UTC', '1,500 requests/day · 1M TPM'],
      ['openrouter', '00:00 UTC', 'daily free route limits'],
      ['groq cloud', '00:00 UTC', '14,400 requests/day'],
      ['deepseek', 'rolling + 00:00 UTC', 'rpm per minute · daily grant'],
    ],
    [18, 20, 34],
    { indent: 2 }
  )) {
    console.log(line);
  }

  group('if you are out of quota now');
  for (const line of [
    `${c.brand('/local')} ${c.dim('for ollama · unlimited, offline, private')}`,
    `${c.brand('/config')} ${c.dim('add a byok key with its own quota')}`,
    `${c.brand('/explore')} ${c.dim('scan every free model for live tokens')}`,
    `${c.brand('/renewal')} ${c.dim('check this countdown again')}`,
  ]) {
    console.log(`${'  '}${line}`);
  }
  console.log('');
}
