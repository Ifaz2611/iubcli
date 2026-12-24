import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import chalk from 'chalk';
import stringWidth from 'string-width';
import { marked, type MarkedExtension } from 'marked';
import { markedTerminal } from 'marked-terminal';
import { interactiveSelect, stripTerminalEscapes, truncateWithAnsi } from './prompt.js';
import { resolveWorkspacePath } from './tools.js';
import { getAppVersion } from './config.js';
import { isTermux } from './image.js';
import { isCompactLayout } from './platform.js';
import ora, { Ora } from 'ora';

// Initialize terminal markdown renderer
marked.use(
  markedTerminal({
    width: 100,
    reflowText: true,
    showSectionPrefix: false,
    unescape: true,
  }) as unknown as MarkedExtension
);

/**
 * Render Markdown content for console output.
 */
export function renderMarkdown(content: string): string {
  const safeContent = stripTerminalEscapes(content);
  try {
    return marked(safeContent).toString().trim();
  } catch {
    return safeContent;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Shared visual language
// ─────────────────────────────────────────────────────────────────────────────

type BannerMode = 'build' | 'plan';

const PALETTE = {
  blue: '#00A3FF',
  gold: '#FFC72C',
  navy: '#1A237E',
  deepNavy: '#003087',
  green: '#00C853',
  amber: '#FFB300',
  orange: '#FF9900',
  red: '#FF3366',
  cyan: '#00E5FF',
} as const;

function terminalColumns(): number {
  const cols = process.stdout.columns;
  return cols && Number.isFinite(cols) && cols > 0 ? cols : 80;
}

/** Safe content width: never wider than the terminal, never cramped below 24. */
function contentWidth(max = 78): number {
  return Math.max(12, Math.min(terminalColumns() - 2, max));
}

/** ANSI-aware clip so colours never leak past the right edge. */
function clip(value: string, maxWidth: number): string {
  return truncateWithAnsi(value, Math.max(1, maxWidth));
}

function horizontalRule(
  width: number,
  char = '─',
  paint: (s: string) => string = chalk.hex(PALETTE.blue).dim
): string {
  return paint(char.repeat(Math.max(1, width)));
}

// ─────────────────────────────────────────────────────────────────────────────
// Responsive quota tables (box table on wide screens, stacked rows on mobile/narrow)
// ─────────────────────────────────────────────────────────────────────────────

type CellPainter = 'green' | 'white' | 'yellow' | 'cyan' | 'bold' | 'gray';

const CELL_PAINTERS: Record<CellPainter, (s: string) => string> = {
  green: chalk.green,
  white: chalk.white,
  yellow: chalk.yellow,
  cyan: chalk.cyan,
  bold: chalk.bold,
  gray: chalk.gray,
};

interface QuotaTableRow {
  cells: string[];
  paints?: CellPainter[];
}

interface QuotaTableSpec {
  headers: string[];
  rows: QuotaTableRow[];
}

function renderStackedQuotaTable(spec: QuotaTableSpec, cols: number): void {
  const maxWidth = Math.max(20, Math.min(cols - 2, 78));
  const labelWidth = Math.max(...spec.headers.slice(1).map((header) => header.length));

  spec.rows.forEach((row, rowIndex) => {
    if (rowIndex > 0) console.log('');
    const model = row.cells[0] ?? '';
    const modelPainter = row.paints?.[0];
    const paintedModel = modelPainter ? CELL_PAINTERS[modelPainter](model) : model;
    console.log(clip(`  ▸ ${paintedModel}`, maxWidth));

    for (let i = 1; i < spec.headers.length; i++) {
      const value = row.cells[i] ?? '';
      const painter = row.paints?.[i];
      const paintedValue = painter ? CELL_PAINTERS[painter](value) : value;
      const label = `${spec.headers[i]}:`.padEnd(labelWidth + 1);
      console.log(clip(`      ${chalk.gray(label)} ${paintedValue}`, maxWidth));
    }
  });
}

function renderQuotaTable(spec: QuotaTableSpec, cols = terminalColumns()): void {
  const widths = spec.headers.map(
    (header, index) =>
      Math.max(
        stringWidth(header),
        ...spec.rows.map((row) => stringWidth(row.cells[index] ?? ''))
      ) + 2
  );
  const tableWidth = widths.reduce((sum, width) => sum + width, 0) + widths.length + 1;

  // Collapse to stacked key/value rows on narrow/mobile displays or when the table would overflow.
  if (isCompactLayout() || cols < 72 || tableWidth > cols) {
    renderStackedQuotaTable(spec, cols);
    return;
  }

  const rule = (left: string, mid: string, right: string) =>
    chalk.dim(left + widths.map((width) => '─'.repeat(width)).join(mid) + right);

  console.log(rule('┌', '┬', '┐'));
  console.log(
    chalk.dim('│') +
      spec.headers
        .map((header, index) => chalk.bold(` ${header.padEnd(widths[index] - 2)} `))
        .join(chalk.dim('│')) +
      chalk.dim('│')
  );
  console.log(rule('├', '┼', '┤'));
  for (const row of spec.rows) {
    const cells = widths.map((width, index) => {
      const value = row.cells[index] ?? '';
      const padded = ` ${value.padEnd(width - 2)} `;
      const painter = row.paints?.[index];
      return painter ? CELL_PAINTERS[painter](padded) : padded;
    });
    console.log(chalk.dim('│') + cells.join(chalk.dim('│')) + chalk.dim('│'));
  }
  console.log(rule('└', '┴', '┘'));
}

const WORDMARK = [
  '██╗ ██╗   ██╗ ██████╗   ██████╗ ██╗      ██╗',
  '██║ ██║   ██║ ██╔══██╗ ██╔════╝ ██║      ██║',
  '██║ ██║   ██║ ██████╔╝ ██║      ██║      ██║',
  '██║ ██║   ██║ ██╔══██╗ ██║      ██║      ██║',
  '██║ ╚██████╔╝ ██████╔╝ ╚██████╗ ███████╗ ██║',
  '╚═╝  ╚═════╝  ╚═════╝   ╚═════╝ ╚══════╝ ╚═╝',
];

function printWordmark(): void {
  const brand = chalk.hex(PALETTE.blue).bold;
  const gold = chalk.hex(PALETTE.gold).bold;
  WORDMARK.forEach((line, index) => {
    const paint = index < 3 ? brand : index < 5 ? gold : chalk.gray;
    console.log(`  ${paint(line)}`);
  });
}

/**
 * Print the stylized dark-themed ASCII banner.
 * Wide terminals get the full wordmark; narrow ones fall back to a compact lockup.
 */
export function printBanner(
  provider?: string,
  model?: string,
  workspace?: string,
  mode: BannerMode = 'build'
): void {
  const cols = terminalColumns();
  const width = contentWidth(78);
  const brand = chalk.hex(PALETTE.blue).bold;
  const gold = chalk.hex(PALETTE.gold).bold;
  const dim = chalk.gray;
  const versionBadge = chalk.bgHex(PALETTE.deepNavy).white.bold(` IUB CLI v${getAppVersion()} `);
  const shortVersionBadge = chalk.bgHex(PALETTE.deepNavy).white.bold(` v${getAppVersion()} `);
  const modeBadge =
    mode === 'build'
      ? chalk.bgHex(PALETTE.green).black.bold(' BUILD ')
      : chalk.bgHex(PALETTE.amber).black.bold(' PLAN ');

  console.log('');
  if (cols >= 62) {
    printWordmark();
    console.log('');
    const tagline =
      cols >= 76 ? 'Next-Gen Agentic Terminal Coding Agent' : 'Agentic Terminal Coding Agent';
    console.log(`  ${versionBadge} ${chalk.hex(PALETTE.blue)(tagline)} ${modeBadge}`);
  } else if (cols >= 40) {
    console.log(`  ${brand('IUB')} ${gold('CLI')}  ${shortVersionBadge} ${modeBadge}`);
    console.log(`  ${chalk.hex(PALETTE.blue)('Agentic terminal coding agent')}`);
  } else {
    console.log(`  ${brand('IUB')} ${gold('CLI')} ${dim(`v${getAppVersion()}`)}`);
  }

  console.log(`  ${dim('Developer:')} ${chalk.bold.hex(PALETTE.blue)('IMZ')}`);

  const labelWidth = 11;
  const row = (label: string, value: string, paint: (s: string) => string) => {
    const max = Math.max(8, width - labelWidth - 3);
    console.log(`  ${dim(label.padEnd(labelWidth))}${paint(clip(value, max))}`);
  };

  if (provider) row('Provider:', provider, chalk.bold.cyan);
  if (model) row('Model:', model, chalk.bold.hex(PALETTE.blue));
  row('Workspace:', workspace || process.cwd(), chalk.gray);

  const commandSets = [
    ['/mode', '/agent', '/peers', '/doctor', '/stats', '/limits', '/help', '/exit'],
    ['/mode', '/agent', '/doctor', '/stats', '/help', '/exit'],
    ['/mode', '/agent', '/help', '/exit'],
    ['/help'],
  ];
  const commands =
    commandSets.find((set) => set.join(' • ').length + 13 <= width) ||
    commandSets[commandSets.length - 1];
  console.log(
    `  ${dim('Commands:')} ` +
      commands.map((command) => chalk.hex(PALETTE.gold).bold(command)).join(dim(' • '))
  );
  if (isTermux()) {
    console.log(
      clip(
        `  ${dim('Termux:')} ${chalk.hex(PALETTE.gold).bold('Vol Down + E')} ${dim(
          '= Escape  •  /image <path> attaches /sdcard/Pictures images'
        )}`,
        width
      )
    );
  }
  console.log(horizontalRule(width));
}

/**
 * Render the bottom status bar displaying active mode, model, and quick shortcuts.
 */
export function renderStatusBar(mode: 'build' | 'plan', model: string, provider?: string): void {
  const isBuild = mode === 'build';
  const width = contentWidth(78);
  const modeBadge = isBuild
    ? chalk.bgHex(PALETTE.green).black.bold(' BUILD MODE ')
    : chalk.bgHex(PALETTE.amber).black.bold(' PLAN MODE ');

  const modeText = isBuild
    ? chalk.green.bold('Autonomous Coder')
    : chalk.yellow.bold('Architect (Read-Only)');

  const modelLabel = provider ? `${provider} / ${model}` : model;
  const modelBadge = chalk
    .bgHex(PALETTE.navy)
    .white.bold(` ${clip(modelLabel, Math.max(8, width - 46))} `);
  const cascadeBadge = chalk.bgHex('#002B5C').hex(PALETTE.blue).bold(' Auto-Cascade Active ');

  console.log(`\n${clip(`${modeBadge} ${modeText}  ${modelBadge}  ${cascadeBadge}`, width)}`);
  console.log(chalk.dim('  /mode • /agent • /limits • /help'));
}

/**
 * Shared responsive notice panel: coloured rule, badge title, clipped rows.
 */
function printNoticePanel(options: {
  tone: 'blue' | 'amber' | 'green' | 'red';
  title: string;
  rows: string[];
  width?: number;
}): void {
  const width = options.width ?? contentWidth(74);
  const toneColor = {
    blue: chalk.hex(PALETTE.blue),
    amber: chalk.hex(PALETTE.orange),
    green: chalk.hex(PALETTE.green),
    red: chalk.hex(PALETTE.red),
  }[options.tone];
  const rule = toneColor('─'.repeat(width));
  process.stdout.write('\r\x1b[2K\n');
  console.log(rule);
  console.log(clip(options.title, width));
  for (const row of options.rows) {
    console.log(clip(row, width));
  }
  console.log(rule + '\n');
}

/**
 * Render sleek auto-cascade notification when a model token limit is reached.
 */
export function renderCascadeNotice(fromModel: string, toModel: string, reason: string): void {
  printNoticePanel({
    tone: 'amber',
    title:
      chalk.bgHex(PALETTE.orange).black.bold(' AUTO-CASCADE ACTIVATED ') +
      ' ' +
      chalk.white.bold('Token / rate limit reached'),
    rows: [
      chalk.gray('From: ') +
        chalk.yellow(fromModel) +
        chalk.gray('  →  ') +
        chalk.hex(PALETTE.blue).bold('To: ') +
        chalk.bold.cyan(toModel),
      chalk.gray(`Reason: ${reason}`),
      chalk.gray('Your task and conversation continue without any loss of context.'),
    ],
  });
}

/**
 * Render sleek auto-exploration notice when a working model with free tokens is discovered.
 */
export function renderModelExplorationNotice(
  model: string,
  provider: string,
  testedCount: number
): void {
  printNoticePanel({
    tone: 'blue',
    title:
      chalk.bgHex('#002B5C').hex(PALETTE.blue).bold(' MODEL EXPLORER ') +
      ' ' +
      chalk.white.bold(`Free tokens discovered · scanned ${testedCount} model(s)`),
    rows: [
      chalk.green.bold('Selected active model: ') +
        chalk.bold.cyan(model) +
        chalk.gray(` [${provider.toUpperCase()}]`),
      chalk.gray('Active free tokens verified. Seamlessly continuing your coding task...'),
    ],
  });
}

/**
 * Render Never-Stop rolling rate limit cooldown banner.
 */
export function renderRollingRateLimitNotice(
  model: string,
  seconds: number,
  reason?: string
): void {
  printNoticePanel({
    tone: 'blue',
    title:
      chalk.bgHex('#1E40AF').white.bold(' ROLLING RATE LIMIT COOLDOWN ') +
      ' ' +
      chalk.white.bold(`[${chalk.yellow(model)}]`),
    rows: [
      chalk.cyan.bold(`Auto-cooling down for ${seconds}s before automatic retry...`) +
        chalk.gray(reason ? ` (${reason})` : ''),
      chalk.gray('IUB CLI will automatically resume. Press Esc to abort.'),
    ],
  });
}

/**
 * Display action details before executing a dangerous tool (write_file or run_command).
 */
export async function askToolConfirmation(
  toolName: 'write_file' | 'run_command' | 'edit_file',
  summary: string
): Promise<'yes' | 'no' | 'all'> {
  console.log('\n' + chalk.bgHex('#FF9900').black.bold('  SAFETY CONFIRMATION '));
  console.log(`${chalk.gray('Tool:')} ${chalk.cyan.bold(toolName)}`);
  console.log(`${chalk.gray('Details:')}\n${chalk.white(summary)}`);

  const choice = await interactiveSelect<'yes' | 'no' | 'all'>({
    message: 'Allow IUB CLI to execute this action?',
    options: [
      { value: 'yes', label: chalk.green('Yes, execute this action') },
      { value: 'all', label: chalk.cyan('Yes to ALL actions (Auto-approve for this session)') },
      { value: 'no', label: chalk.red('No, cancel / reject this action') },
    ],
  });

  if (!choice) {
    return 'no';
  }

  return choice;
}

/**
 * Render tool call badge.
 */
export function renderToolCall(toolName: string, args: Record<string, any>): void {
  const width = contentWidth(78);
  const safeToolName = stripTerminalEscapes(toolName);
  const badge = chalk.bgHex('#0047AB').white.bold(`  TOOL · ${safeToolName} `);
  const detail = (label: string, value: string, paint: (s: string) => string = chalk.cyan) => {
    const max = Math.max(8, width - label.length - 3);
    const safeValue = stripTerminalEscapes(String(value ?? ''));
    console.log(`${chalk.gray(label)}${paint(clip(safeValue, max))}`);
  };

  console.log(`\n${badge}`);
  if (toolName === 'write_file') {
    detail('Path: ', args.filePath);
    const lines = typeof args.content === 'string' ? args.content.split('\n').length : 0;
    detail('Lines: ', `${lines} lines`, chalk.yellow);
  } else if (toolName === 'edit_file') {
    detail('Editing: ', args.filePath);
  } else if (toolName === 'run_command') {
    detail('Command: ', args.command, chalk.magenta.bold);
  } else if (toolName === 'read_file') {
    detail('Reading: ', args.filePath);
  } else if (toolName === 'list_files') {
    detail('Directory: ', args.dirPath || '.');
  } else if (toolName === 'grep_search') {
    detail('Searching for: ', args.query, chalk.cyan.bold);
    if (args.filePattern) detail('In: ', args.filePattern, chalk.gray);
  } else if (toolName === 'find_files') {
    detail('Pattern: ', args.pattern, chalk.cyan.bold);
  } else if (toolName === 'fetch_url') {
    detail('Fetching URL: ', args.url, chalk.cyan.bold);
  } else if (toolName === 'web_search') {
    detail('Searching web: ', args.query, chalk.cyan.bold);
  } else if (toolName === 'peer_call_tool') {
    detail('Peer: ', args.peer, chalk.cyan.bold);
    detail('Tool: ', args.tool, chalk.yellow);
  } else if (toolName === 'peer_send_message') {
    detail('Peer: ', args.peer, chalk.cyan.bold);
  }
}

/**
 * Render tool completion result.
 */
export function renderToolResult(toolName: string, result: string, isError = false): void {
  const width = contentWidth(78);
  const safeToolName = stripTerminalEscapes(toolName);
  const body = stripTerminalEscapes(result).trimEnd();
  const lines = body.length > 0 ? body.split(/\r?\n/) : ['(no output)'];
  const maxLines = isError ? 10 : 8;
  const shown = lines.slice(0, maxLines).map((line) => clip(line, width - 2));

  if (isError) {
    console.log(chalk.red.bold(`[${safeToolName} error]`));
    for (const line of shown) console.log(chalk.red(`  ${line}`));
  } else {
    console.log(`${chalk.green.bold('✔')} ${chalk.green(`[${safeToolName} completed]`)}`);
    for (const line of shown) console.log(chalk.dim(`  ${line}`));
  }

  const hidden = lines.length - shown.length;
  if (hidden > 0) {
    console.log(chalk.dim(`  … ${hidden} more line${hidden === 1 ? '' : 's'}`));
  }
}

/**
 * Create an ora spinner instance.
 */
export function createSpinner(text: string): Ora {
  return ora({
    text: chalk.cyan(text),
    color: 'cyan',
    spinner: 'dots',
    stream: process.stdout,
    discardStdin: false,
  });
}

/**
 * Render Antigravity-style Priority Task Banner
 */
export function renderPriorityTaskBanner(
  task: string,
  model: string,
  mode: 'build' | 'plan'
): void {
  printNoticePanel({
    tone: 'blue',
    width: contentWidth(78),
    title:
      chalk.bgHex(PALETTE.blue).black.bold(' PRIORITY TASK DISPATCH ') +
      ' ' +
      chalk.white.bold('Executing this task first'),
    rows: [
      chalk.gray('Model: ') +
        chalk.bold.hex(PALETTE.blue)(model) +
        chalk.gray('  ·  Mode: ') +
        (mode === 'build' ? chalk.green.bold('BUILD') : chalk.yellow.bold('PLAN')) +
        chalk.gray('  ·  Esc stops execution'),
      chalk.gray('Task: ') + chalk.cyan.bold(task),
    ],
  });
}

/**
 * Render clean interruption notice when Escape key is pressed.
 */
export function renderInterruptedNotice(): void {
  console.log(
    '\n' +
      chalk.bgHex(PALETTE.red).white.bold('  EXECUTION STOPPED ') +
      ' ' +
      chalk.yellow.bold('Stopped by user (Escape key pressed).') +
      '\n' +
      chalk.gray('Processes terminated cleanly. Returned to the IUB CLI prompt.\n')
  );
}

/**
 * Render system diagnostic report (OpenCode /doctor style)
 */
export function renderDoctorReport(
  checks: { name: string; status: 'ok' | 'warn' | 'error'; detail: string }[]
): void {
  const width = contentWidth(82);
  const passed = checks.filter((check) => check.status === 'ok').length;
  const warnings = checks.filter((check) => check.status === 'warn').length;
  const failed = checks.filter((check) => check.status === 'error').length;

  console.log('\n' + horizontalRule(width, '═'));
  console.log(
    clip(
      chalk.bgHex(PALETTE.deepNavy).white.bold(' IUB CLI SYSTEM DOCTOR ') +
        (width >= 60 ? ' ' + chalk.dim('environment health report') : ''),
      width
    )
  );
  const summary = [
    chalk.green.bold(`${passed} passed`),
    warnings > 0 ? chalk.yellow.bold(`${warnings} warning${warnings === 1 ? '' : 's'}`) : '',
    failed > 0 ? chalk.red.bold(`${failed} failed`) : '',
  ]
    .filter(Boolean)
    .join(chalk.dim('  ·  '));
  console.log(`  ${summary}\n`);

  const nameWidth = Math.min(26, Math.max(16, ...checks.map((check) => check.name.length)));
  const detailWidth = Math.max(12, width - nameWidth - 10);
  for (const check of checks) {
    const tag =
      check.status === 'ok'
        ? chalk.bgHex(PALETTE.green).black.bold(' PASS ')
        : check.status === 'warn'
          ? chalk.bgHex(PALETTE.amber).black.bold(' WARN ')
          : chalk.bgHex(PALETTE.red).white.bold(' FAIL ');
    if (width < 60) {
      // Narrow terminals: keep the full detail readable on its own line.
      console.log(`  ${tag} ${chalk.white.bold(check.name)}`);
      console.log(chalk.gray(`         ${clip(check.detail, Math.max(12, width - 10))}`));
    } else {
      console.log(
        `  ${tag} ${chalk.white.bold(check.name.padEnd(nameWidth))} ${chalk.gray(clip(check.detail, detailWidth))}`
      );
    }
  }
  console.log(horizontalRule(width, '═') + '\n');
}

/**
 * Render Live Session Intelligence & Cost Tracker (/stats or /cost)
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
  const width = contentWidth(74);
  const label = (text: string) => chalk.gray(text.padEnd(20));
  const line = (text: string) => console.log(clip(`  ${text}`, width));

  console.log('\n' + horizontalRule(width));
  console.log(
    clip(
      chalk.bgHex(PALETTE.navy).white.bold(' LIVE SESSION INTELLIGENCE ') +
        (width >= 60 ? ' ' + chalk.dim('tokens · calls · savings') : ''),
      width
    )
  );
  console.log(horizontalRule(width) + '\n');
  line(`${label('Active provider:')}${chalk.bold.cyan(stats.provider)}`);
  line(`${label('Selected model:')}${chalk.bold.green(stats.model)}`);
  line(
    `${label('Current mode:')}${
      stats.mode === 'build' ? chalk.green.bold('BUILD') : chalk.yellow.bold('PLAN')
    }`
  );
  line(`${label('Total LLM calls:')}${chalk.bold.yellow(stats.totalRequests)} calls`);
  const tokenDetail =
    width >= 80
      ? chalk.dim(
          ` (prompt ${stats.promptTokens.toLocaleString()} · completion ${stats.completionTokens.toLocaleString()})`
        )
      : '';
  line(
    `${label('Total tokens:')}${chalk.bold.white(stats.totalTokens.toLocaleString())} tokens${tokenDetail}`
  );
  line(
    `${label('Estimated savings:')}${chalk.bold.hex(PALETTE.blue)(`$${stats.estimatedCostSavedUsd.toFixed(3)} USD`)}` +
      (width >= 60 ? chalk.dim(' vs commercial frontier models') : '')
  );
  line(`${label('Files touched:')}${chalk.bold.cyan(stats.filesTouched)} file(s)`);
  console.log(horizontalRule(width) + '\n');
}

/**
 * Show a styled help manual.
 */
export function showHelp(): void {
  const width = contentWidth(74);

  /** Wrap a description under a styled label, preserving alignment. */
  const wrapped = (prefixPlain: string, prefixStyled: string, text: string) => {
    const indent = ' '.repeat(prefixPlain.length);
    const max = Math.max(16, width - prefixPlain.length);
    const rows: string[] = [];
    let current = '';
    for (const word of text.split(/\s+/).filter(Boolean)) {
      const candidate = current ? `${current} ${word}` : word;
      if (candidate.length <= max) {
        current = candidate;
      } else {
        if (current) rows.push(current);
        current = word;
      }
    }
    if (current) rows.push(current);
    rows.forEach((row, index) => {
      console.log(`${index === 0 ? prefixStyled : indent}${chalk.gray(row)}`);
    });
  };

  const section = (title: string) => console.log(`\n${chalk.bold.hex(PALETTE.gold)(title)}`);

  console.log(
    '\n' +
      clip(
        chalk.bgHex(PALETTE.deepNavy).white.bold(' IUB CLI HELP ') +
          ' ' +
          chalk.dim(`v${getAppVersion()} · everything this terminal can do`),
        width
      )
  );
  console.log(horizontalRule(width));

  section('AGENT MODES');
  wrapped(
    `  ${'BUILD Mode'.padEnd(12)}`,
    `  ${chalk.green.bold('BUILD Mode'.padEnd(12))}`,
    'Autonomous full-stack coder. Creates and edits files and runs terminal commands.'
  );
  wrapped(
    `  ${'PLAN Mode'.padEnd(12)}`,
    `  ${chalk.yellow.bold('PLAN Mode'.padEnd(12))}`,
    'Senior architect. Read-only codebase investigation and step-by-step planning.'
  );

  section('SLASH COMMANDS');
  const commands: Array<[string, string]> = [
    [
      '/explore',
      'Explore all models and auto-select one with active free tokens (aliases: /find-model, /scan).',
    ],
    [
      '/image',
      'Paste a screenshot from the clipboard or stage an image (aliases: /screenshot, /pic).',
    ],
    ['/task <query>', 'Push and execute a specific task first with priority.'],
    ['/urgent <query>', 'Alias for priority task dispatch (also supports "urgent: <task>").'],
    ['/mode', 'Toggle or select between BUILD mode and PLAN mode.'],
    ['/plan', 'Switch instantly to PLAN mode (architectural read-only).'],
    ['/build', 'Switch instantly to BUILD mode (autonomous coding and execution).'],
    ['/agent', 'AI agent and model selector: free, Zen roster, Gemini, DeepSeek, HY4, GLM, Groq.'],
    ['/model [name]', 'Switch model anytime (aliases: /m, /models) or press Tab in the prompt.'],
    ['/provider', 'Switch AI provider (Gemini, OpenRouter, Custom).'],
    ['/doctor', 'Run an automated environment and configuration diagnostic health check.'],
    ['/stats', 'View live session tokens, LLM calls, and estimated dollar savings.'],
    ['/diff', 'Show files modified or created in this session.'],
    ['/undo', 'Revert the most recent file change made by the agent.'],
    ['/git', 'View the git branch, modified files, and recent commits.'],
    ['/tree', 'View a Unicode directory tree of the workspace.'],
    ['/detect', 'View the detected project stack, package manager, and scripts.'],
    ['/compact', 'Compact conversation history to free context window.'],
    ['/session', 'View active session status, files touched, and memory.'],
    ['/peers', 'View connected cross-instance mesh peers (for example backend, frontend).'],
    ['/role', 'View or change the instance role (/role frontend, /role backend).'],
    ['/send', 'Send a direct message to a peer (/send backend <message>).'],
    ['/limits', 'View context windows and rate limits for all models (aliases: /limit, /tokens).'],
    ['/renewal', 'Display the token renewal countdown and reset schedule (alias: /countdown).'],
    ['/guide', 'Open the free API keys and models guide.'],
    ['/config', 'Open the full interactive configuration wizard.'],
    ['/about', 'View developer information, GitHub account, and project details.'],
    ['/clear', 'Clear conversation history and reset memory.'],
    ['/exit', 'Exit the IUB CLI session.'],
  ];
  const commandWidth = Math.min(20, Math.max(...commands.map(([command]) => command.length)) + 1);
  for (const [command, description] of commands) {
    wrapped(
      `  ${command.padEnd(commandWidth)} `,
      `  ${chalk.cyan(command.padEnd(commandWidth))} `,
      description
    );
  }

  section('PROMPT CONTROLS');
  const controls: Array<[string, string]> = [
    [
      'Screenshot',
      'Run /image to paste from the clipboard, or mention @screenshot.png / drag-drop an image.',
    ],
    [
      'Paste safety',
      'Bracketed paste protection is enabled. Code, JSON, and multi-line logs capture cleanly and wait for Enter.',
    ],
    ['@ Mentions', 'Type @path/to/file (for example @package.json) or @dir/ to auto-ingest.'],
    ['Web links', 'Include any https://... link to auto-fetch documentation or APIs.'],
    ['Shift + Enter', 'Insert a new line (Alt+Enter or Ctrl+J also work) for multiline writing.'],
    ['Enter', 'Submit your prompt to the active AI agent.'],
    [
      'Escape',
      isTermux()
        ? 'Clear the input buffer while typing; stops the agent immediately while running. On Termux press Volume Down + E to send Escape.'
        : 'Clear the input buffer while typing; stops the agent immediately while running.',
    ],
    ...(isTermux()
      ? ([
          [
            'Termux keys',
            'Use the Termux extra keys row for Esc, Tab, Ctrl, and Alt. Ctrl+C still exits immediately.',
          ],
          [
            'Termux image',
            'Run pkg install termux-api for clipboard text, or /image /sdcard/Pictures/... after termux-setup-storage.',
          ],
        ] as Array<[string, string]>)
      : []),
  ];
  const controlWidth = 14;
  for (const [label, description] of controls) {
    wrapped(
      `  • ${label.padEnd(controlWidth)} `,
      `  • ${chalk.green.bold(label.padEnd(controlWidth))} `,
      description
    );
  }

  section('AUTONOMOUS TOOL CAPABILITIES');
  const tools: Array<[string, string]> = [
    ['list_files', 'Lists workspace files (ignoring node_modules and .git).'],
    ['read_file', 'Reads the contents of any file in the workspace.'],
    ['write_file', 'Creates directories and writes new files (BUILD mode).'],
    ['edit_file', 'Surgically replaces code blocks in existing files (BUILD mode).'],
    ['run_command', 'Runs commands sequentially, one by one (BUILD mode).'],
    ['grep_search', 'Fast text or regex search across workspace files.'],
    ['find_files', 'Finds files by wildcard patterns (for example "*.json").'],
    ['fetch_url', 'Fetches web or API documentation directly.'],
    ['web_search', 'Autonomous web search for docs, APIs, and solutions.'],
    ['list_peers', 'Discovers connected peer instances across the mesh.'],
    ['peer_call_tool', 'Triggers tools on peer instances across workspaces safely.'],
    ['peer_send_message', 'Sends structured messages and contracts to peer instances.'],
  ];
  const toolWidth = Math.min(19, Math.max(...tools.map(([name]) => name.length)) + 1);
  tools.forEach(([name, description], index) => {
    const number = `${index + 1}.`.padEnd(4);
    wrapped(
      `  ${number}${name.padEnd(toolWidth)} `,
      `  ${chalk.dim(number)}${chalk.bold(name.padEnd(toolWidth))} `,
      description
    );
  });

  section('EXAMPLE PROMPTS');
  for (const [label, example] of [
    ['Build', '"Build a full-stack Next.js portfolio website"'],
    ['API', '"Create an Express REST API with JWT authentication"'],
    ['UI', '"Create a responsive React counter component"'],
  ] as Array<[string, string]>) {
    wrapped(`  • ${label.padEnd(8)} `, `  • ${chalk.green.bold(label.padEnd(8))} `, example);
  }

  console.log(
    `\n  ${chalk.gray('Lead Developer & Creator:')} ${chalk.hex(PALETTE.blue).bold('IMZ')} ${chalk.dim(
      '(https://github.com/Ifaz2611)'
    )}`
  );
  console.log(horizontalRule(width) + '\n');
}

/**
 * Show a comprehensive guide with updated links for getting free API keys and models.
 */
export function showFreeApiKeyGuide(): void {
  const line = horizontalRule(contentWidth(78));
  console.log(
    '\n' +
      chalk.bgHex('#003087').white.bold(' FREE API KEYS & MODELS GUIDE ') +
      ' ' +
      chalk.dim('100% free coding tier')
  );
  console.log(
    chalk.gray('Get free API keys with generous quotas for IUB CLI - no credit card required!\n')
  );

  // 1. Google Gemini
  console.log(chalk.bold.hex('#00A3FF')('1. Google Gemini (Google AI Studio) - RECOMMENDED'));
  console.log(
    `   ${chalk.gray('Direct Link:')} ${chalk.bold.underline.cyan('https://aistudio.google.com/apikey')}`
  );
  console.log(
    `   ${chalk.gray('Steps:')} Sign in with Google -> Click "${chalk.white('Create API Key')}" -> Copy key.`
  );
  console.log(
    `   ${chalk.gray('Best Free Model:')} ${chalk.bold.yellow('gemini-3.5-flash-lite')} (100% Free, flagship speed & 1,500 RPD)`
  );
  console.log(
    `   ${chalk.gray('Alternative Free Models:')} ${chalk.white('gemini-3.1-flash-lite, gemma-4-31b-it, gemini-3.5-flash')}`
  );
  console.log(
    `   ${chalk.gray('Quota:')} Free tier gives 15 Requests/min & 1,500 Requests/day for free!\n`
  );

  // 2. OpenRouter Free Models
  console.log(chalk.bold.hex('#00A3FF')('2. OpenRouter (Access 14+ 100% Free Frontier Models)'));
  console.log(
    `   ${chalk.gray('Direct Link:')} ${chalk.bold.underline.cyan('https://openrouter.ai/keys')}`
  );
  console.log(
    `   ${chalk.gray('Steps:')} Sign in with GitHub/Google -> Click "${chalk.white('Create Key')}" -> Copy key.`
  );
  console.log(`   ${chalk.gray('Top Free Agent Models (Zero Cost):')}`);
  console.log(`     • ${chalk.yellow('openrouter/free')} (Auto Best Free Model - Zero downtime)`);
  console.log(
    `     • ${chalk.yellow('particle-ai/particle-1:free')} (1 Million token context agentic coding model)`
  );
  console.log(
    `     • ${chalk.yellow('nvidia/nemotron-3-ultra-550b-a55b:free')} (Massive 550B frontier model, 1M context)`
  );
  console.log(
    `     • ${chalk.yellow('google/gemma-4-31b-it:free')} (Google DeepMind 31B code instruction model)`
  );
  console.log(
    `     • ${chalk.yellow('google/gemma-4-26b-a4b-it:free')} (Google Gemma MoE coding model)`
  );
  console.log(
    `     • ${chalk.yellow('nvidia/nemotron-3.5-lightning:free')} (1M token context ultra-fast MoE)`
  );
  console.log(
    `     • ${chalk.yellow('baidu/ernie-5.5-flash-preview:free')} (1M token context foundation model)`
  );
  console.log(
    `     • ${chalk.yellow('inclusionai/ling-3.2-flash:free')} (1M token context hybrid reasoning)`
  );
  console.log(`   ${chalk.gray('Quota:')} 100% Free with zero payment or credit card needed!\n`);

  // 3. DeepSeek Platform
  console.log(
    chalk.bold.hex('#00D2FF')('3. DeepSeek Platform (5,000,000 Free Tokens - SOTA Coding)')
  );
  console.log(
    `   ${chalk.gray('Direct Link:')} ${chalk.bold.underline.cyan('https://platform.deepseek.com')}`
  );
  console.log(
    `   ${chalk.gray('Steps:')} Sign up with Email/Google -> Create API Key -> 5 Million free tokens credited.`
  );
  console.log(
    `   ${chalk.gray('In IUB CLI:')} Select "${chalk.white('Custom OpenAI-Compatible')}"`
  );
  console.log(`   ${chalk.gray('Base URL:')} ${chalk.cyan('https://api.deepseek.com/v1')}`);
  console.log(
    `   ${chalk.gray('Models:')} ${chalk.yellow('deepseek-chat')} (V3 Coding), ${chalk.yellow('deepseek-reasoner')} (R1 Chain-of-Thought)`
  );
  console.log(`   ${chalk.gray('Quota:')} 5,000,000 free tokens upon registration!\n`);

  // 4. Groq (Blazing Fast Inference)
  console.log(chalk.bold.hex('#00A3FF')('4. Groq Cloud (Ultra-Fast 500+ tokens/sec - Free Tier)'));
  console.log(
    `   ${chalk.gray('Direct Link:')} ${chalk.bold.underline.cyan('https://console.groq.com/keys')}`
  );
  console.log(
    `   ${chalk.gray('Steps:')} Select "${chalk.white('Custom OpenAI-Compatible')}" in IUB CLI.`
  );
  console.log(`   ${chalk.gray('Base URL:')} ${chalk.cyan('https://api.groq.com/openai/v1')}`);
  console.log(
    `   ${chalk.gray('Free Models:')} ${chalk.yellow('deepseek-r1-distill-llama-70b')}, ${chalk.yellow('llama-3.3-70b-versatile')}, ${chalk.yellow('qwen-2.5-coder-32b')}`
  );
  console.log(`   ${chalk.gray('Quota:')} 14,400 Requests per day free!\n`);

  // 5. Cerebras Cloud (1,800+ tokens/sec - Free Tier)
  console.log(
    chalk.bold.hex('#00A3FF')("5. Cerebras Cloud (World's Fastest 1,800+ tokens/sec - Free Tier)")
  );
  console.log(
    `   ${chalk.gray('Direct Link:')} ${chalk.bold.underline.cyan('https://cloud.cerebras.ai')}`
  );
  console.log(`   ${chalk.gray('Base URL:')} ${chalk.cyan('https://api.cerebras.ai/v1')}`);
  console.log(
    `   ${chalk.gray('Free Models:')} ${chalk.yellow('llama3.3-70b')}, ${chalk.yellow('llama3.1-8b')} (128k Context)`
  );
  console.log(`   ${chalk.gray('Quota:')} Free tier available with ultra-low latency!\n`);

  // 6. Local Offline Models (Ollama)
  console.log(
    chalk.bold.hex('#00A3FF')('6. Local Offline (100% Private, Free & Offline via Ollama)')
  );
  console.log(`   ${chalk.gray('Download:')} ${chalk.bold.underline.cyan('https://ollama.com')}`);
  console.log(`   ${chalk.gray('Run in Terminal:')} ${chalk.white('ollama run qwen2.5-coder')}`);
  console.log(
    `   ${chalk.gray('In IUB CLI:')} Choose "${chalk.white('Custom OpenAI-Compatible')}"`
  );
  console.log(`   ${chalk.gray('Base URL:')} ${chalk.cyan('http://localhost:11434/v1')}`);
  console.log(`   ${chalk.gray('API Key:')} Any text (e.g. ${chalk.white('ollama')})\n`);

  console.log(line);
  console.log(
    chalk.cyan(
      `Tip: Use ${chalk.yellow.bold('/provider')} or ${chalk.yellow.bold('/config')} in chat to switch anytime!\n`
    )
  );
}

/**
 * Show detailed token limits, context windows, and rate limits for ALL supported models across all providers.
 */
export function showTokenLimitsGuide(): void {
  const cols = terminalColumns();
  const line = horizontalRule(contentWidth(90));
  console.log(
    '\n' +
      chalk.bgHex('#0047AB').white.bold(' COMPLETE TOKEN LIMITS & RATE LIMITS GUIDE ') +
      ' ' +
      chalk.dim('all models')
  );
  console.log(
    chalk.gray(
      'Exact context windows, rate limits (RPM/TPM), and daily quotas for all 83+ models in IUB CLI.\n'
    )
  );
  if (cols < 96) {
    if (isCompactLayout()) {
      console.log(
        chalk.dim('Compact layout: quota details are shown as stacked key/value rows.\n')
      );
    } else {
      console.log(
        chalk.dim(
          'Tip: widen the terminal to 96+ columns to view the quota tables without wrapping.\n'
        )
      );
    }
  }

  // 1. Google Gemini Suite
  console.log(chalk.bold.hex('#00A3FF')('1. Google Gemini Suite (Google AI Studio Free Tier)'));
  renderQuotaTable(
    {
      headers: ['Model', 'Context Window', 'Req / Minute', 'Tokens / Min', 'Daily Quota'],
      rows: [
        {
          cells: [
            'gemini-3.5-flash-lite',
            '1,048,576 toks',
            '15 RPM',
            '1,000,000 TPM',
            '1,500 RPD',
          ],
          paints: ['green', 'white', 'yellow', 'cyan', 'green'],
        },
        {
          cells: ['gemini-3.5-flash', '1,048,576 toks', '15 RPM', '1,000,000 TPM', '1,500 RPD'],
          paints: ['green', 'white', 'yellow', 'cyan', 'green'],
        },
        {
          cells: ['gemini-3.8-flash', '1,048,576 toks', '15 RPM', '1,000,000 TPM', '1,500 RPD'],
          paints: ['green', 'white', 'yellow', 'cyan', 'green'],
        },
        {
          cells: [
            'gemini-3.1-flash-lite',
            '1,048,576 toks',
            '30 RPM',
            '1,000,000 TPM',
            '1,500 RPD',
          ],
          paints: ['green', 'white', 'yellow', 'cyan', 'green'],
        },
        {
          cells: ['gemini-2.0-flash', '1,048,576 toks', '15 RPM', '1,000,000 TPM', 'Auto->3.5'],
          paints: ['green', 'white', 'yellow', 'cyan', 'green'],
        },
        {
          cells: ['gemini-1.5-pro', '2,097,152 toks', '5 RPM', '1,000,000 TPM', '50 RPD'],
          paints: ['green', 'cyan', 'yellow', 'cyan', 'yellow'],
        },
      ],
    },
    cols
  );
  console.log(
    chalk.gray(
      'Daily resets at 00:00 UTC. Gemini 3.5 Flash Lite is the primary autonomous coding model.\n'
    )
  );

  // 2. OpenRouter 100% Free Suite
  console.log(chalk.bold.hex('#00A3FF')('2. 100% Free OpenRouter Models (Zero-Plan Coding Fleet)'));
  renderQuotaTable(
    {
      headers: ['Model', 'Context Window', 'Rate Limit', 'Free Tier'],
      rows: [
        {
          cells: ['openrouter/free', '200,000 toks', '20 RPM', '100% Free'],
          paints: ['green', 'white', 'yellow', 'green'],
        },
        {
          cells: ['particle-ai/particle-1:free', '1,048,576 toks', '20 RPM', '1M Free'],
          paints: ['green', 'cyan', 'yellow', 'green'],
        },
        {
          cells: ['nvidia/nemotron-3-ultra-550b:free', '1,000,000 toks', '20 RPM', '1M Free'],
          paints: ['green', 'cyan', 'yellow', 'green'],
        },
        {
          cells: ['google/gemma-4-31b-it:free', '262,144 toks', '20 RPM', '256K Free'],
          paints: ['green', 'white', 'yellow', 'green'],
        },
        {
          cells: ['google/gemma-4-26b-a4b-it:free', '262,144 toks', '20 RPM', 'MoE Free'],
          paints: ['green', 'white', 'yellow', 'green'],
        },
        {
          cells: ['nvidia/nemotron-3.5-lightning:free', '1,000,000 toks', '20 RPM', 'Fast 1M Free'],
          paints: ['green', 'cyan', 'yellow', 'green'],
        },
        {
          cells: ['nvidia/nemotron-3.5-super-vl:free', '1,000,000 toks', '20 RPM', 'Vision 1M'],
          paints: ['green', 'cyan', 'yellow', 'green'],
        },
        {
          cells: [
            'nvidia/nemotron-3-nano-omni-30b-a3b:free',
            '256,000 toks',
            '20 RPM',
            'Reasoning',
          ],
          paints: ['green', 'white', 'yellow', 'green'],
        },
        {
          cells: ['baidu/ernie-5.5-flash-preview:free', '1,024,000 toks', '20 RPM', '1M Free'],
          paints: ['green', 'cyan', 'yellow', 'green'],
        },
        {
          cells: ['inclusionai/ling-3.2-flash:free', '1,048,576 toks', '20 RPM', '1M Free'],
          paints: ['green', 'cyan', 'yellow', 'green'],
        },
        {
          cells: ['meta-llama/llama-3.3-70b-instruct:free', '131,072 toks', '20 RPM', '128K Free'],
          paints: ['green', 'white', 'yellow', 'green'],
        },
        {
          cells: ['qwen/qwen-2.5-coder-32b-instruct:free', '32,768 toks', '20 RPM', 'Code 32K'],
          paints: ['green', 'white', 'yellow', 'green'],
        },
        {
          cells: [
            'mistralai/mistral-small-24b-instruct-2501:free',
            '32,768 toks',
            '20 RPM',
            'Small 32K',
          ],
          paints: ['green', 'white', 'yellow', 'green'],
        },
        {
          cells: ['deepseek/deepseek-r1:free', '163,840 toks', '20 RPM', 'R1 Free'],
          paints: ['green', 'white', 'yellow', 'green'],
        },
        {
          cells: ['deepseek/deepseek-chat:free', '64,000 toks', '20 RPM', 'Chat Free'],
          paints: ['green', 'white', 'yellow', 'green'],
        },
        {
          cells: ['mistralai/devstral-2512:free', '131,072 toks', '20 RPM', '128K Free'],
          paints: ['green', 'white', 'yellow', 'green'],
        },
        {
          cells: ['liquid/lfm-3-1.7b:free', '32,768 toks', '20 RPM', 'Edge Free'],
          paints: ['green', 'white', 'yellow', 'green'],
        },
        {
          cells: ['recursive/flint-v1.0:free', '131,072 toks', '20 RPM', '128K Free'],
          paints: ['green', 'white', 'yellow', 'green'],
        },
      ],
    },
    cols
  );
  console.log(
    chalk.gray(
      '100% Free on OpenRouter with zero credit card required. Free tier rate limits reset daily.\n'
    )
  );

  // 3. DeepSeek Platform Frontier Models
  console.log(chalk.bold.hex('#00A3FF')('3. DeepSeek Platform Models (platform.deepseek.com)'));
  console.log(
    `   • ${chalk.white('deepseek-chat')} (V3/V2.5)  : ${chalk.cyan('128,000 tokens')} context | Rolling RPM | ${chalk.green('5,000,000 Free Starter Tokens')}`
  );
  console.log(
    `   • ${chalk.white('deepseek-reasoner')} (R1)   : ${chalk.cyan('128,000 tokens')} context | Deep CoT reasoning | ${chalk.green('5,000,000 Free Starter Tokens')}`
  );
  console.log(
    `   • ${chalk.white('deepseek-coder')}           : ${chalk.cyan('128,000 tokens')} context | Specialized coding engine | ${chalk.green('5,000,000 Free Starter Tokens')}\n`
  );

  // 4. Groq Cloud Ultra-Fast Free Suite
  console.log(chalk.bold.hex('#00A3FF')('4. Groq Cloud Free Tier (console.groq.com)'));
  renderQuotaTable(
    {
      headers: ['Model', 'Context Window', 'Req / Minute', 'Tokens / Min', 'Daily Quota'],
      rows: [
        {
          cells: ['llama-3.3-70b-versatile', '128,000 toks', '30 RPM', '6,000 TPM', '14,400 RPD'],
          paints: ['green', 'white', 'yellow', 'cyan', 'green'],
        },
        {
          cells: ['qwen-2.5-coder-32b', '128,000 toks', '30 RPM', '6,000 TPM', '14,400 RPD'],
          paints: ['green', 'white', 'yellow', 'cyan', 'green'],
        },
        {
          cells: ['llama-3.1-8b-instant', '128,000 toks', '30 RPM', '20,000 TPM', '14,400 RPD'],
          paints: ['green', 'white', 'yellow', 'cyan', 'green'],
        },
        {
          cells: ['mixtral-8x7b-32768', '32,768 toks', '30 RPM', '5,000 TPM', '14,400 RPD'],
          paints: ['green', 'white', 'yellow', 'cyan', 'green'],
        },
        {
          cells: ['gemma2-9b-it', '8,192 toks', '30 RPM', '15,000 TPM', '14,400 RPD'],
          paints: ['green', 'white', 'yellow', 'cyan', 'green'],
        },
      ],
    },
    cols
  );
  console.log(
    chalk.gray(
      'Groq delivers 500+ tokens/second inference with a generous 14,400 requests/day free quota!\n'
    )
  );

  // 5. Frontier Flagship Coding Agents (OpenRouter / custom endpoints)
  console.log(
    chalk.bold.hex('#00A3FF')('5. Frontier Flagship Coding Agents (OpenRouter / custom endpoints)')
  );
  console.log(
    `   • ${chalk.white('anthropic/claude-3.5-sonnet')} : ${chalk.cyan('200,000 tokens')} context | Top-ranked coding benchmark model`
  );
  console.log(
    `   • ${chalk.white('openai/gpt-4o')}               : ${chalk.cyan('128,000 tokens')} context | Flagship multimodal developer agent`
  );
  console.log(
    `   • ${chalk.white('openai/o3-mini')}             : ${chalk.cyan('200,000 tokens')} context | Deep STEM & competitive reasoning`
  );
  console.log(
    `   • ${chalk.white('mistralai/codestral-2501')}   : ${chalk.cyan('256,000 tokens')} context | Dedicated 256K software engineering model`
  );
  console.log(
    `   • ${chalk.white('google/gemini-2.5-pro')}       : ${chalk.cyan('2,097,152 tokens')} context | Massive 2 Million token long-context frontier\n`
  );

  // 6. Local Offline Models (Ollama)
  console.log(chalk.bold.hex('#00A3FF')('6. Local Offline Models (Ollama - localhost:11434)'));
  console.log(
    `   • ${chalk.white('deepseek-r1')} & ${chalk.white('qwen2.5-coder')} : ${chalk.green.bold('100% UNLIMITED TOKENS, ZERO RATE LIMITS')}`
  );
  console.log(
    `     Runs 100% private and offline on your local CPU/GPU with no internet required!\n`
  );

  console.log(line);
  console.log(
    chalk.cyan(
      `Switch Model Anytime: Run ${chalk.yellow.bold('/agent')} or ${chalk.yellow.bold('/model [name]')} | Check Token Renewal Countdown: ${chalk.yellow.bold('/renewal')}\n`
    )
  );
}

/**
 * Render visual Git status summary box (/git)
 */
export function renderGitStatus(): void {
  const width = contentWidth(74);
  const border = horizontalRule(width);
  console.log('\n' + border);
  console.log(
    chalk.bgHex(PALETTE.deepNavy).white.bold(' GIT REPOSITORY STATUS ') +
      ' ' +
      chalk.dim('branch · changes · commits')
  );
  console.log(horizontalRule(width));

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

    console.log(
      clip(
        `  ${chalk.gray('Current branch:')} ${chalk.cyan.bold(stripTerminalEscapes(branch) || 'detached / unknown')}`,
        width
      )
    );

    if (status.length === 0) {
      console.log(`  ${chalk.gray('Working tree:')}   ${chalk.green('clean')}`);
    } else {
      const statusLines = status.split(/\r?\n/).filter(Boolean);
      console.log(
        `  ${chalk.gray('Modified files:')} ${chalk.yellow(statusLines.length)} file(s):`
      );
      for (const line of statusLines.slice(0, 10)) {
        const match = line.match(/^(.{2})\s+(.*)$/);
        const flag = (match ? match[1] : '?').trim();
        const file = stripTerminalEscapes(match ? match[2].trim() : line.trim());
        const coloredFlag =
          flag === 'M' ? chalk.yellow('M') : flag === '??' ? chalk.green('??') : chalk.cyan(flag);
        console.log(clip(`    ${coloredFlag} ${file}`, width));
      }
      if (statusLines.length > 10) {
        console.log(`    ${chalk.dim(`… and ${statusLines.length - 10} more`)}`);
      }
    }

    if (log.length > 0) {
      console.log(`\n  ${chalk.gray('Recent commits:')}`);
      for (const commit of log.split('\n')) {
        const [hash, ...rest] = commit.split(' ');
        console.log(
          clip(
            `    ${chalk.yellow(stripTerminalEscapes(hash))} ${chalk.dim(stripTerminalEscapes(rest.join(' ')))}`,
            width
          )
        );
      }
    }
  } catch {
    console.log(`  ${chalk.yellow('Not a git repository or git is not installed in PATH.')}`);
  }
  console.log(border + '\n');
}

/**
 * Render visual Unicode directory tree (/tree)
 */
export function renderDirectoryTree(dirPath = '.', maxDepth = 2): void {
  const width = contentWidth(74);
  const border = horizontalRule(width);
  console.log('\n' + border);
  const confined = resolveWorkspacePath(dirPath);
  if (!confined.ok) {
    console.log(chalk.red(`  ${stripTerminalEscapes(confined.error)}`));
    console.log(border + '\n');
    return;
  }
  const resolvedRoot = confined.path;
  console.log(
    clip(
      chalk
        .bgHex(PALETTE.navy)
        .white.bold(` WORKSPACE TREE · ${stripTerminalEscapes(resolvedRoot)} `),
      width
    )
  );
  console.log(horizontalRule(width));

  if (!fs.existsSync(resolvedRoot) || !fs.statSync(resolvedRoot).isDirectory()) {
    console.log(chalk.red(`  Directory not found: ${stripTerminalEscapes(dirPath)}`));
    console.log(border + '\n');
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
      const pointer = isLast ? '└── ' : '├── ';
      const nextPrefix = prefix + (isLast ? '    ' : '│   ');

      const safeName = stripTerminalEscapes(entry.name);
      if (entry.isDirectory()) {
        console.log(clip(prefix + pointer + chalk.cyan.bold(safeName) + chalk.dim('/'), width));
        printTree(path.join(currentDir, entry.name), nextPrefix, depth + 1);
      } else {
        console.log(clip(prefix + pointer + chalk.white(safeName), width));
      }
    }
  }

  printTree(resolvedRoot);
  console.log(border + '\n');
}

/**
 * Display developer, project, and GitHub information (IUB CLI about / /about).
 */
export function showAbout(): void {
  const cols = terminalColumns();
  const width = contentWidth(76);
  const brand = chalk.hex(PALETTE.blue).bold;

  console.log('\n' + chalk.bgHex(PALETTE.deepNavy).white.bold(' ABOUT IUB CLI '));
  console.log(horizontalRule(width));
  if (cols >= 66) {
    printWordmark();
  } else {
    console.log(
      `  ${brand('IUB')} ${chalk.hex(PALETTE.gold).bold('CLI')} ${chalk.dim(`v${getAppVersion()}`)}`
    );
  }
  console.log('');

  const row = (label: string, value: string) => {
    const max = Math.max(10, width - 23);
    console.log(`  ${chalk.gray(label.padEnd(20))}${clip(value, max)}`);
  };

  row('Project:', brand(`IUB CLI v${getAppVersion()}`));
  row('Description:', chalk.white('Next-Gen Autonomous AI Terminal Coding Agent'));
  row('Architecture:', chalk.white('Dual-Engine (BUILD & PLAN) + Workspace Mesh RPC'));
  console.log(horizontalRule(width));

  console.log(`\n  ${chalk.bold.hex(PALETTE.blue)('CREATOR & LEAD DEVELOPER')}`);
  row('Developer name:', chalk.bold.hex(PALETTE.blue)('IMZ'));
  row(
    'GitHub account:',
    chalk.bold.underline.cyan('https://github.com/Ifaz2611') + chalk.dim(' (@Ifaz2611)')
  );
  row('GitHub repository:', chalk.bold.underline.cyan('https://github.com/Ifaz2611/iubcli'));
  row('Production URL:', chalk.bold.underline.cyan('https://iubcli.vercel.app'));

  console.log('\n' + horizontalRule(width));
  console.log(`  ${chalk.bold.yellow('Core capabilities')}`);
  const bullet = (label: string, text: string) =>
    console.log(clip(`  • ${chalk.green(label)} ${chalk.gray(text)}`, width));
  bullet(
    'Autonomous coding:',
    'Inspects, creates, surgically edits files, and runs shell commands.'
  );
  bullet(
    'Workspace mesh:',
    'Cross-instance peer-to-peer WebSocket RPC across terminal workspaces.'
  );
  bullet(
    'Instant abort:',
    'Real-time Escape key listener halts generation and subprocesses instantly.'
  );
  bullet('83+ models:', 'Google Gemini, DeepSeek, Groq, OpenRouter, and frontier models.');
  console.log(horizontalRule(width) + '\n');
}

/**
 * Render comprehensive Global Quota Exhaustion & Token Renewal Countdown Report.
 * Displays when all free agent models in the CLI have exhausted their quotas.
 */
export function renderAllTokensExhaustedReport(): void {
  const now = new Date();

  // Daily reset happens at 00:00:00 UTC
  const nextReset = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0, 0)
  );

  const diffMs = nextReset.getTime() - now.getTime();
  const hours = Math.floor(diffMs / (1000 * 60 * 60));
  const minutes = Math.floor((diffMs % (1000 * 60 * 60)) / (1000 * 60));
  const seconds = Math.floor((diffMs % (1000 * 60)) / 1000);

  const localResetStr = nextReset.toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    timeZoneName: 'short',
  });
  const utcResetStr = '00:00:00 UTC';

  const width = contentWidth(78);
  const border = chalk.hex(PALETTE.red)('═'.repeat(width));

  console.log('\n' + border);
  console.log(clip(chalk.bgHex('#D32F2F').white.bold(' ALL FREE MODEL TOKENS EXHAUSTED '), width));
  console.log(
    chalk.yellow.bold(
      '\n  IUB CLI has exhaustively cycled through all available free models in the CLI.'
    )
  );
  console.log(
    chalk.gray('  All free daily rate limits and per-minute quotas have been temporarily reached.')
  );
  console.log(chalk.dim('─'.repeat(width)));

  console.log(chalk.bold.hex(PALETTE.blue)('\n  NEXT GLOBAL TOKEN QUOTA RENEWAL IN:'));
  console.log(
    `     ${chalk
      .bgHex(PALETTE.navy)
      .white.bold(`  ${hours} Hours, ${minutes} Minutes, ${seconds} Seconds  `)}`
  );
  console.log(`     ${chalk.dim('•')} Reset Time (UTC):   ${chalk.cyan.bold(utcResetStr)}`);
  console.log(
    `     ${chalk.dim('•')} Reset Time (Local): ${chalk.green.bold(localResetStr)} (Your local timezone)`
  );

  console.log(chalk.bold.yellow('\n  Quota Renewal Schedule by Provider:'));
  console.log(
    clip(
      `  1. ${chalk.bold.white('Google Gemini Free Tier')}  : Resets ${chalk.green('1,500 Requests/day')} & ${chalk.cyan('1M TPM')} daily at 00:00 UTC`,
      width
    )
  );
  console.log(
    clip(
      `  2. ${chalk.bold.white('OpenRouter Free Tier')}     : Resets daily free model rate limits at 00:00 UTC`,
      width
    )
  );
  console.log(
    clip(
      `  3. ${chalk.bold.white('Groq Cloud Free Tier')}      : Resets ${chalk.green('14,400 Requests/day')} daily at 00:00 UTC (15 RPM rolling)`,
      width
    )
  );
  console.log(
    clip(
      `  4. ${chalk.bold.white('DeepSeek Platform')}        : Rolling RPM resets every minute; daily grants refresh at 00:00 UTC`,
      width
    )
  );
  console.log(chalk.dim('─'.repeat(width)));

  console.log(chalk.bold.cyan('\n  WHAT YOU CAN DO RIGHT NOW (NO WAITING REQUIRED):'));
  console.log(
    `  1. ${chalk.green.bold('Run Local Offline Models (UNLIMITED TOKENS, ZERO LIMITS):')}`
  );
  console.log(`     Use Ollama for 100% free offline coding on your local CPU/GPU.`);
  console.log(
    `     Run: ${chalk.white('ollama run deepseek-r1')} or ${chalk.white('ollama run qwen2.5-coder')}`
  );
  console.log(`     Then type ${chalk.yellow('/local')} inside IUB CLI to switch instantly!`);
  console.log(`  2. ${chalk.green.bold('Add an API Key (OpenAI, Anthropic, DeepSeek, Groq):')}`);
  console.log(
    `     Run ${chalk.yellow('/config')} or ${chalk.yellow('/provider')} to insert a key with custom quotas.`
  );
  console.log(`  3. ${chalk.green.bold('Wait for Renewal:')}`);
  console.log(`     Tokens will automatically be restored in ${hours}h ${minutes}m.\n`);
  console.log(border + '\n');
}
