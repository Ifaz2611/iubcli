import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { findLatestTermuxImage, isTermux, resolveImagePath } from '../src/image.js';
import { describePlatform, isCompactLayout, setMobileMode } from '../src/platform.js';
import { parseTerminalEscape } from '../src/prompt.js';
import { showTokenLimitsGuide } from '../src/ui.js';

const stdout = process.stdout as any;
const originalTermuxVersion = process.env.TERMUX_VERSION;
const originalPrefix = process.env.PREFIX;

function stripAnsi(value: string): string {
  return value.replace(/\x1b\[[0-9;]*m/g, '');
}

function captureLogs(fn: () => void): string[] {
  const lines: string[] = [];
  const spy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    lines.push(stripAnsi(args.map(String).join(' ')));
  });
  try {
    fn();
  } finally {
    spy.mockRestore();
  }
  return lines;
}

function restoreEnv(name: 'TERMUX_VERSION' | 'PREFIX', value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}

describe('Termux and mobile support', () => {
  beforeEach(() => {
    delete process.env.TERMUX_VERSION;
    delete process.env.PREFIX;
    stdout.columns = 80;
    stdout.rows = 24;
    setMobileMode(false);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    restoreEnv('TERMUX_VERSION', originalTermuxVersion);
    restoreEnv('PREFIX', originalPrefix);
    setMobileMode(false);
  });

  it('detects Termux from env vars and reports the platform', () => {
    expect(isTermux()).toBe(false);

    process.env.TERMUX_VERSION = '0.118.0';
    expect(isTermux()).toBe(true);
    expect(describePlatform()).toBe(`termux (android/${process.arch})`);

    delete process.env.TERMUX_VERSION;
    process.env.PREFIX = '/data/data/com.termux/files/usr';
    expect(isTermux()).toBe(true);
  });

  it('expands ~ paths and picks the newest Termux storage image', () => {
    expect(resolveImagePath('~/storage/pictures/a.png')).toBe(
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

      expect(findLatestTermuxImage([tmpDir])).toBe(newer);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('uses compact layout on narrow terminals, Termux, and --mobile', () => {
    stdout.columns = 100;
    expect(isCompactLayout()).toBe(false);

    stdout.columns = 60;
    expect(isCompactLayout()).toBe(true);

    stdout.columns = 100;
    setMobileMode(true);
    expect(isCompactLayout()).toBe(true);
    setMobileMode(false);

    process.env.TERMUX_VERSION = '0.118.0';
    stdout.columns = 120;
    expect(isCompactLayout()).toBe(true);
  });

  it('renders Termux-friendly stacked quota guide', () => {
    process.env.TERMUX_VERSION = '0.118.0';
    stdout.columns = 120;

    const termuxGuide = captureLogs(() => showTokenLimitsGuide());

    expect(termuxGuide.some((line) => /[┌└├]/.test(line))).toBe(false);
    expect(termuxGuide.some((line) => line.includes('▸'))).toBe(true);
    expect(termuxGuide.some((line) => line.includes('Context Window:'))).toBe(true);
    expect(termuxGuide.some((line) => /widen the terminal/i.test(line))).toBe(false);
  });

  it('stacks quota tables on narrow desktop terminals and keeps them on wide ones', () => {
    delete process.env.TERMUX_VERSION;

    stdout.columns = 60;
    const narrowGuide = captureLogs(() => showTokenLimitsGuide());
    expect(narrowGuide.some((line) => /[┌└├]/.test(line))).toBe(false);
    expect(narrowGuide.some((line) => /widen the terminal/i.test(line))).toBe(false);

    stdout.columns = 80;
    const desktopGuide = captureLogs(() => showTokenLimitsGuide());
    expect(desktopGuide.some((line) => /widen the terminal/i.test(line))).toBe(true);
    expect(desktopGuide.some((line) => /[┌└├]/.test(line))).toBe(false);

    stdout.columns = 100;
    const wideGuide = captureLogs(() => showTokenLimitsGuide());
    expect(wideGuide.some((line) => line.includes('┌'))).toBe(true);
  });

  it('parses Termux/rxvt/SS3 terminal escape sequences', () => {
    const parseChecks: Array<[string, string, unknown]> = [
      ['standard CSI up', '\x1b[A', { type: 'up', length: 3 }],
      ['SS3 application-mode down (Termux/xterm)', '\x1bOB', { type: 'down', length: 3 }],
      ['rxvt lowercase up', '\x1b[a', { type: 'up', length: 3 }],
      ['modified Ctrl+Right arrow', '\x1b[1;5C', { type: 'right', length: 6 }],
      ['Kitty escape key', '\x1b[27u', { type: 'escape', length: 5 }],
    ];
    for (const [name, seq, expected] of parseChecks) {
      expect(parseTerminalEscape(seq), name).toEqual(expected);
    }
    expect(parseTerminalEscape('\x1b[')).toBeNull();
    expect(parseTerminalEscape('\x1b')).toBeNull();
  });
});
