import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isTermux, findLatestTermuxImage, resolveImagePath } from '../src/image.js';
import { isCompactLayout, setMobileMode, describePlatform } from '../src/platform.js';
import { parseTerminalEscape } from '../src/prompt.js';
import { showTokenLimitsGuide } from '../src/ui.js';

const stdout: any = process.stdout;
const originalLog = console.log.bind(console);
let failures = 0;

function check(name: string, ok: boolean, detail?: unknown): void {
  originalLog(`${ok ? 'PASS' : 'FAIL'} - ${name}`);
  if (!ok) {
    failures++;
    if (detail !== undefined) {
      originalLog(`        ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`);
    }
  }
}

function stripAnsi(value: string): string {
  return value.replace(/\x1b\[[0-9;]*m/g, '');
}

function captureLogs(fn: () => void): string[] {
  const lines: string[] = [];
  console.log = (...args: unknown[]) => {
    lines.push(stripAnsi(args.map(String).join(' ')));
  };
  try {
    fn();
  } finally {
    console.log = originalLog;
  }
  return lines;
}

const savedEnv = {
  TERMUX_VERSION: process.env.TERMUX_VERSION,
  PREFIX: process.env.PREFIX,
};
const savedColumns = stdout.columns;
const savedRows = stdout.rows;

try {
  // 1. Termux detection
  delete process.env.TERMUX_VERSION;
  delete process.env.PREFIX;
  check('isTermux is false on regular desktop env', isTermux() === false);

  process.env.TERMUX_VERSION = '0.118.0';
  check('isTermux detects TERMUX_VERSION', isTermux() === true);
  delete process.env.TERMUX_VERSION;
  process.env.PREFIX = '/data/data/com.termux/files/usr';
  check('isTermux detects com.termux PREFIX', isTermux() === true);

  check(
    'describePlatform reports termux on Android',
    describePlatform() === `termux (android/${process.arch})`,
    describePlatform()
  );

  // 2. Path expansion + Termux storage fallback
  check(
    'resolveImagePath expands ~ to home directory',
    resolveImagePath('~/storage/pictures/a.png') ===
      path.join(os.homedir(), 'storage', 'pictures', 'a.png')
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'iubcli-termux-'));
  try {
    const older = path.join(tmpDir, 'older.png');
    const newer = path.join(tmpDir, 'newer.jpg');
    fs.writeFileSync(older, Buffer.from([1, 2, 3]));
    fs.writeFileSync(newer, Buffer.from([4, 5, 6]));
    fs.writeFileSync(path.join(tmpDir, 'notes.txt'), 'ignore me');
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(older, past, past);
    check(
      'findLatestTermuxImage picks newest image in storage dir',
      findLatestTermuxImage([tmpDir]) === newer,
      findLatestTermuxImage([tmpDir])
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 3. Termux compact layout + --mobile flag
  stdout.columns = 100;
  delete process.env.TERMUX_VERSION;
  delete process.env.PREFIX;
  setMobileMode(false);
  check('wide desktop is not compact', isCompactLayout() === false);
  stdout.columns = 60;
  check('narrow terminal <72 cols is compact', isCompactLayout() === true);
  stdout.columns = 100;
  setMobileMode(true);
  check('--mobile forces compact layout', isCompactLayout() === true);
  setMobileMode(false);

  process.env.TERMUX_VERSION = '0.118.0';
  stdout.columns = 120;
  check('Termux enables compact layout even at 120 cols', isCompactLayout() === true);

  // 4. Quota guide degrades to stacked rows + Termux-friendly hint
  const termuxGuide = captureLogs(() => showTokenLimitsGuide());
  check(
    'Termux quota guide has no box-drawing table lines',
    !termuxGuide.some((line) => /[┌└├]/.test(line))
  );
  check(
    'Termux quota guide uses stacked key/value rows',
    termuxGuide.some((line) => line.includes('▸')) &&
      termuxGuide.some((line) => line.includes('Context Window:'))
  );
  check(
    'Termux quota guide does not tell phone users to widen terminal',
    !termuxGuide.some((line) => /widen the terminal/i.test(line))
  );

  delete process.env.TERMUX_VERSION;
  stdout.columns = 60;
  const narrowGuide = captureLogs(() => showTokenLimitsGuide());
  check(
    '60-column desktop quota guide stacks tables',
    !narrowGuide.some((line) => /[┌└├]/.test(line))
  );
  check(
    '60-column desktop quota guide avoids widen hint in compact mode',
    !narrowGuide.some((line) => /widen the terminal/i.test(line))
  );

  stdout.columns = 80;
  const desktopGuide = captureLogs(() => showTokenLimitsGuide());
  check(
    '80-column desktop keeps the widen hint',
    desktopGuide.some((line) => /widen the terminal/i.test(line))
  );
  check(
    '80-column desktop collapses overflowing tables instead of wrapping',
    !desktopGuide.some((line) => /[┌└├]/.test(line))
  );

  stdout.columns = 100;
  const wideGuide = captureLogs(() => showTokenLimitsGuide());
  check(
    '100-column desktop renders box tables that fit',
    wideGuide.some((line) => line.includes('┌'))
  );

  // 5. Termux / rxvt / SS3 escape sequences parsed by prompt controls
  const parseChecks: Array<[string, string, unknown]> = [
    ['standard CSI up', '\x1b[A', { type: 'up', length: 3 }],
    ['SS3 application-mode down (Termux/xterm)', '\x1bOB', { type: 'down', length: 3 }],
    ['rxvt lowercase up', '\x1b[a', { type: 'up', length: 3 }],
    ['modified Ctrl+Right arrow', '\x1b[1;5C', { type: 'right', length: 6 }],
    ['Kitty escape key', '\x1b[27u', { type: 'escape', length: 5 }],
  ];
  for (const [name, seq, expected] of parseChecks) {
    const parsed = parseTerminalEscape(seq);
    check(
      `parseTerminalEscape: ${name}`,
      JSON.stringify(parsed) === JSON.stringify(expected),
      parsed
    );
  }
  check('parseTerminalEscape buffers split CSI prefix', parseTerminalEscape('\x1b[') === null);
  check(
    'parseTerminalEscape buffers standalone Escape for split-sequence timeout',
    parseTerminalEscape('\x1b') === null
  );
} finally {
  console.log = originalLog;
  if (savedEnv.TERMUX_VERSION === undefined) delete process.env.TERMUX_VERSION;
  else process.env.TERMUX_VERSION = savedEnv.TERMUX_VERSION;
  if (savedEnv.PREFIX === undefined) delete process.env.PREFIX;
  else process.env.PREFIX = savedEnv.PREFIX;
  stdout.columns = savedColumns;
  stdout.rows = savedRows;
  setMobileMode(false);
}

if (failures === 0) {
  originalLog('\nAll Termux / mobile support tests passed!');
  process.exit(0);
} else {
  originalLog(`\n${failures} Termux / mobile test(s) failed.`);
  process.exit(1);
}
