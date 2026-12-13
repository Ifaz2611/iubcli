import fs from 'node:fs';
import path from 'node:path';
import Conf from 'conf';
import stringWidth from 'string-width';
import { getActiveMeshNode } from './tools.js';
import { isImageFile, loadImagePayload, type ImagePayload } from './image.js';
import { accent, c, clip, fit, g, mark, rule, type Mode } from './theme.js';

export interface OpenCodePromptOptions {
  mode: 'build' | 'plan';
  model: string;
  provider?: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Prompt width: comfortable measure, capped at 84 columns
// ─────────────────────────────────────────────────────────────────────────────
function getSafeBoxWidth(cols?: number): number {
  const termCols = cols || process.stdout.columns || 80;
  return Math.max(48, Math.min(termCols - 4, 84));
}

function getDockedRows(rows: number): {
  topRow: number;
  contentRow: number;
  hintRow: number | null;
  bottomRow: number;
  boxRows: number;
} {
  const isSpacious = rows >= 22;
  const boxRows = isSpacious ? 6 : 5;
  return {
    topRow: rows - boxRows,
    contentRow: rows - boxRows + 1,
    hintRow: rows - 2,
    bottomRow: rows - 1,
    boxRows,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 100% Mathematically Exact Prompt Row Renderers (using string-width)
//
// The prompt is not a box. It is the icon decomposed:
//   row 1  ▰ build · model        (state glyph + ledger)
//   row 2  ❯ your input           (chevron + text)
//   row 3    hint                 (quiet help)
//   row 4    (blank breathing room)
// Only the chevron carries colour; the rest is ink and dim text.
// ─────────────────────────────────────────────────────────────────────────────

export function renderTopBorder(
  width: number,
  isBuild: boolean,
  model: string,
  _borderColor: (s: string) => string,
  provider?: string
): string {
  const mode: Mode = isBuild ? 'build' : 'plan';
  const tone = accent(mode);

  let modelDisplay = model;
  if (stringWidth(modelDisplay) > width - 18) {
    while (stringWidth(modelDisplay) > Math.max(8, width - 18) && modelDisplay.length > 1) {
      modelDisplay = modelDisplay.slice(0, -1);
    }
    modelDisplay = `${modelDisplay}${g.ellipsis}`;
  }

  const left = `${'  '}${tone(mark(mode))} ${tone(mode)} ${c.faint(g.dot)} ${c.ink(modelDisplay)}${
    provider && width >= 60 ? ` ${c.faint(g.dot)} ${c.dim(provider)}` : ''
  }`;
  return fit(left, width);
}

export function renderBottomBorder(
  width: number,
  _borderColor: (s: string) => string,
  _customHint?: string
): string {
  return ' '.repeat(Math.max(0, width));
}

export function renderContentLine(
  width: number,
  lineText: string,
  isFirst: boolean,
  isBuild: boolean,
  _borderColor: (s: string) => string,
  cursorCol?: number
): string {
  const tone = accent(isBuild ? 'build' : 'plan');
  const promptArrow = isFirst ? `${tone(g.chevron)} ` : `${c.faint(g.rail)} `;
  const prefix = `${'  '}${promptArrow}`;
  const prefixWidth = 4;
  const textCapacity = Math.max(1, width - prefixWidth);

  let visibleText = lineText;
  if (stringWidth(visibleText) > textCapacity) {
    if (cursorCol !== undefined && cursorCol < lineText.length) {
      let start = 0;
      while (start < cursorCol && stringWidth(lineText.slice(start, cursorCol)) > textCapacity - 2) {
        start++;
      }
      let end = lineText.length;
      while (end > cursorCol && stringWidth(lineText.slice(start, end)) > textCapacity) {
        end--;
      }
      visibleText = lineText.slice(start, end);
    } else {
      while (stringWidth(visibleText) > textCapacity && visibleText.length > 0) {
        visibleText = visibleText.slice(1);
      }
    }
  }

  const textWidth = stringWidth(visibleText);
  const paddingSpaces = Math.max(0, width - prefixWidth - textWidth);
  return prefix + c.ink(visibleText) + ' '.repeat(paddingSpaces);
}

export function renderHintLine(
  width: number,
  hintText: string,
  _borderColor: (s: string) => string
): string {
  const prefix = '    ';
  const maxHintWidth = Math.max(1, width - prefix.length);
  const visibleHint = clip(hintText, maxHintWidth);
  const paddingSpaces = Math.max(0, width - prefix.length - stringWidth(visibleHint));
  return prefix + c.faint(visibleHint) + ' '.repeat(paddingSpaces);
}

function renderStatusLine(
  width: number,
  statusText: string,
  _borderColor: (s: string) => string
): string {
  const textCapacity = Math.max(1, width - 4);
  let visibleText = statusText;
  while (stringWidth(visibleText) > textCapacity && visibleText.length > 0) {
    visibleText = visibleText.slice(1);
  }
  return `${'  '}${c.warn(visibleText)}`;
}

export function restoreTerminalViewport(): void {
  try {
    // Only emit terminal control sequences when the interactive UI actually
    // changed terminal state. Plain commands such as `iubcli --help` must not
    // print raw escape noise on exit.
    const interactiveStateActive =
      process.stdin.isRaw || _dockedActive || _dockedPromptActive || _interactiveSelectActive;
    if (process.stdout.isTTY && interactiveStateActive) {
      process.stdout.write('\x1b[r\x1b[?2004l\x1b[?25h');
    }
    if (process.stdin.isTTY && process.stdin.isRaw) {
      process.stdin.setRawMode(false);
    }
  } catch {}
}

export function updateFixedBottomStatus(
  statusText: string,
  options?: { mode?: 'build' | 'plan'; model?: string }
): void {
  if (!_dockedActive || !_dockedPromptActive || !process.stdout.rows || process.stdout.rows < 16) return;
  const H = process.stdout.rows;
  const boxWidth = getSafeBoxWidth();
  const mode = (options?.mode || _dockedMode) as Mode;
  const borderColor = accent(mode);
  const { contentRow } = getDockedRows(H);
  const statusLine = renderStatusLine(boxWidth, statusText, borderColor);
  process.stdout.write(`\x1b[s\x1b[${contentRow};1H\x1b[2K${statusLine}\x1b[u`);
}

// ─────────────────────────────────────────────────────────────────────────────
// STICKY HEADER (disabled by default; kept for hosts that pin a top rail)
// ─────────────────────────────────────────────────────────────────────────────

let _dockedActive = false;
let _dockedPromptActive = false;
let _dockedRows = 0;
let _dockedCols = 0;
let _dockedProvider = 'Google Gemini';
let _dockedModel = 'gemini-2.0-flash';
let _dockedMode: 'build' | 'plan' = 'build';
let _dockedHeaderHeight = 11;

const BOX_ROWS = 4;

function renderStickyHeaderLines(
  w: number,
  h: number,
  provider: string,
  model: string,
  mode: 'build' | 'plan',
  compact: boolean = false
): string[] {
  const tone = accent(mode);
  const lines: string[] = [];
  const mesh = getActiveMeshNode();

  if (compact) {
    lines.push(
      `${'  '}${c.brand(`${g.chevron}${g.markBuild}`)} ${c.ink.bold('iub cli')} ${c.faint(g.dot)} ${c.dim(`${mode} ${g.dot} ${model}`)}`
    );
    return lines;
  }

  lines.push('');
  lines.push(`${'  '}${c.brand(`${g.chevron}${g.markBuild}`)}  ${c.ink.bold('iub cli')}`);
  lines.push(`${'      '}${c.dim('autonomous terminal coding agent')}`);
  lines.push('');

  let meta = `${'  '}${tone(mark(mode))} ${tone(mode)} ${c.faint(g.dot)} ${c.ink(model)}`;
  if (w >= 64) meta += ` ${c.faint(g.dot)} ${c.dim(provider)}`;
  if (mesh) {
    const peerCount = mesh.listPeers().filter((p) => p.nodeId !== mesh.nodeId).length;
    meta += ` ${c.faint(g.dot)} ${c.dim(`mesh ${peerCount} peer${peerCount === 1 ? '' : 's'}`)}`;
  }
  lines.push(fit(meta, w));
  lines.push(fit(`${'  '}${c.faint('in')} ${c.dim(process.cwd())}`, w));

  if (w >= 66) {
    lines.push(
      `${'  '}${c.brand('/help')} ${c.dim('commands')} ${c.faint(g.dot)} ${c.brand('/mode')} ${c.dim('switch')} ${c.faint(g.dot)} ${c.brand('/agent')} ${c.dim('models')}`
    );
  }
  lines.push(`${'  '}${rule(Math.max(1, w - 2))}`);
  return lines;
}

export function writeStickyHeader(
  cols: number,
  rows: number,
  provider: string,
  model: string,
  mode: 'build' | 'plan',
  compact: boolean = false
): number {
  const lines = renderStickyHeaderLines(cols, rows, provider, model, mode, compact);
  lines.forEach((line, index) => {
    process.stdout.write(`\x1b[${index + 1};1H\x1b[2K${line}`);
  });
  // Blank spacer row directly below divider
  const spacerRow = lines.length + 1;
  process.stdout.write(`\x1b[${spacerRow};1H\x1b[2K`);
  return spacerRow; // returns total height used by header (including spacer)
}

/**
 * Prepares the screen for interactive prompts (e.g. model selector, mode picker).
 * Renders a clean divider inline without clearing the terminal or displacing history.
 */
export function prepareInteractiveArea(
  _provider?: string,
  _model?: string,
  _mode?: 'build' | 'plan'
): number {
  deactivateFixedDock();
  const cols = process.stdout.columns || 80;
  console.log(`\n${'  '}${rule(Math.min(cols - 6, 70))}`);
  return 1;
}

/**
 * Safely truncates a string containing ANSI escape codes to a maximum visible width,
 * appending an ellipsis if truncated, while keeping ANSI formatting intact.
 */
export function truncateWithAnsi(str: string, maxWidth: number): string {
  if (stringWidth(str) <= maxWidth) return str;
  const chars = Array.from(str);
  let visibleWidth = 0;
  let result = '';
  let i = 0;
  while (i < chars.length) {
    if (chars[i] === '\x1b') {
      const remaining = chars.slice(i).join('');
      const match = remaining.match(/^\x1b\[[0-9;]*[a-zA-Z]/);
      if (match) {
        result += match[0];
        i += Array.from(match[0]).length;
        continue;
      }
    }
    const char = chars[i];
    const w = stringWidth(char);
    if (visibleWidth + w > maxWidth - 1) {
      result += '…\x1b[0m';
      break;
    }
    result += char;
    visibleWidth += w;
    i++;
  }
  return result + '\x1b[0m';
}

export interface InteractiveSelectOption<T extends string = string> {
  value: T;
  label: string;
  hint?: string;
}

export interface InteractiveSelectConfig<T extends string = string> {
  message: string;
  options: InteractiveSelectOption<T>[];
  initialValue?: T;
  maxItems?: number;
}

/**
 * Strips non-keystroke terminal control reports (FocusIn/Out, DSR, DA, SGR Mouse)
 * so they never drop typed commands or corrupt prompt buffers on startup.
 */
function stripTerminalControlNoise(raw: string): string {
  return raw
    .replace(/\x1b\[[IO]/g, '')
    .replace(/\x1b\[[0-9;]*R/g, '')
    .replace(/\x1b\[\?[0-9;]*c/g, '')
    .replace(/\x1b\[<[0-9;]*[Mm]/g, '');
}

export type TerminalControlActionType =
  | 'up'
  | 'down'
  | 'left'
  | 'right'
  | 'home'
  | 'end'
  | 'page_up'
  | 'page_down'
  | 'enter'
  | 'escape'
  | 'tab'
  | 'f2'
  | 'backspace'
  | 'delete'
  | 'ctrl_c'
  | 'newline'
  | 'noop';

export type TerminalControlAction =
  | { type: TerminalControlActionType; length: number }
  | { type: 'char'; char: string; length: number };

function isIncompleteEscapePrefix(str: string): boolean {
  if (str === '\x1b' || str === '\x1bO') return true;
  return /^\x1b\[[0-9;?:<>=]*$/.test(str);
}

/**
 * Ensures stdin is actively flowing in raw mode.
 * If raw mode was already flagged active (e.g. by attachEscapeListener before
 * child processes ran), cycling false -> true forces libuv to re-apply Windows
 * SetConsoleMode(ENABLE_VIRTUAL_TERMINAL_INPUT) instead of returning early.
 */
export function enterRawStdin(): boolean {
  const wasRaw = Boolean(process.stdin.isRaw);
  try {
    if (process.stdin.isTTY) {
      if (wasRaw) {
        process.stdin.setRawMode(false);
      }
      process.stdin.setRawMode(true);
    }
  } catch {}
  try {
    (process.stdin as any).ref?.();
    process.stdin.resume();
  } catch {}
  return wasRaw;
}

/**
 * Parses ANSI CSI, SS3, Kitty keyboard protocol, rxvt, and Windows win32-input-mode
 * escape sequences starting at `rest[0] === '\x1b'`. Returns null when `rest` is an
 * incomplete escape prefix waiting for the rest of a split chunk.
 */
export function parseTerminalEscape(rest: string): TerminalControlAction | null {
  // 1. Windows Terminal / ConPTY win32-input-mode: \x1b[Vk;Sc;Uc;Kd;Cs;Rc_
  // Per spec, zero/default parameters may be omitted (e.g. \x1b[40;80;;1;;_ or \x1b[40;80;0;1_).
  const win32Match = rest.match(/^\x1b\[([0-9;]*)_/);
  if (win32Match) {
    const length = win32Match[0].length;
    const parts = win32Match[1].split(';');
    const vk = Number(parts[0] || 0);
    const uc = Number(parts[2] || 0);
    const isKeyDown = parts[3] === '1';
    const controlState = Number(parts[4] || 0);

    if (!isKeyDown) return { type: 'noop', length };
    if (uc === 3 || (vk === 67 && (controlState & 0x0c) !== 0)) return { type: 'ctrl_c', length };
    if (vk === 38 || (uc === 0 && vk === 104)) return { type: 'up', length };
    if (vk === 40 || (uc === 0 && vk === 98)) return { type: 'down', length };
    if (vk === 37 || (uc === 0 && vk === 100)) return { type: 'left', length };
    if (vk === 39 || (uc === 0 && vk === 102)) return { type: 'right', length };
    if (vk === 33) return { type: 'page_up', length };
    if (vk === 34) return { type: 'page_down', length };
    if (vk === 36) return { type: 'home', length };
    if (vk === 35) return { type: 'end', length };
    if (vk === 13) return { type: 'enter', length };
    if (vk === 27) return { type: 'escape', length };
    if (vk === 9) return { type: 'tab', length };
    if (vk === 8) return { type: 'backspace', length };
    if (vk === 46) return { type: 'delete', length };
    if (uc >= 32) return { type: 'char', char: String.fromCodePoint(uc), length };
    return { type: 'noop', length };
  }

  // 2. Modified Enter (Shift+Enter / Alt+Enter / Ctrl+Enter)
  if (rest.startsWith('\x1b\x0d') || rest.startsWith('\x1b\r')) {
    return { type: 'newline', length: 2 };
  }
  const kittyEnterMatch = rest.match(/^\x1b\[13(?:;(\d+)(?::(\d+))?)?u/);
  if (kittyEnterMatch) {
    if (kittyEnterMatch[2] === '3') return { type: 'noop', length: kittyEnterMatch[0].length };
    const mod = kittyEnterMatch[1] ? Number(kittyEnterMatch[1]) : 1;
    return { type: mod > 1 ? 'newline' : 'enter', length: kittyEnterMatch[0].length };
  }
  const kittyEscMatch = rest.match(/^\x1b\[27(?:;[0-9:]+)?u/);
  if (kittyEscMatch) {
    if (/:3(?:$|;)/.test(kittyEscMatch[0])) return { type: 'noop', length: kittyEscMatch[0].length };
    return { type: 'escape', length: kittyEscMatch[0].length };
  }
  const kittyTabMatch = rest.match(/^\x1b\[9(?:;1(?::(\d+))?)?u/);
  if (kittyTabMatch) {
    if (kittyTabMatch[1] === '3') return { type: 'noop', length: kittyTabMatch[0].length };
    return { type: 'tab', length: kittyTabMatch[0].length };
  }

  // 3. Standard & parameterized / Kitty CSI navigation: \x1b[A, \x1b[1;2B, \x1b[1;65A, etc.
  const csiNavMatch = rest.match(/^\x1b\[([0-9;:]*)([ABCDHF])/);
  if (csiNavMatch) {
    if (/:3(?:$|;)/.test(csiNavMatch[1])) {
      return { type: 'noop', length: csiNavMatch[0].length };
    }
    const dirMap: Record<string, TerminalControlActionType> = {
      A: 'up',
      B: 'down',
      C: 'right',
      D: 'left',
      H: 'home',
      F: 'end',
    };
    return { type: dirMap[csiNavMatch[2]], length: csiNavMatch[0].length };
  }

  // 4. Rxvt lowercase CSI arrows: \x1b[a, \x1b[b, \x1b[c, \x1b[d
  const rxvtNavMatch = rest.match(/^\x1b\[([abcd])/);
  if (rxvtNavMatch) {
    const dirMap: Record<string, TerminalControlActionType> = {
      a: 'up',
      b: 'down',
      c: 'right',
      d: 'left',
    };
    return { type: dirMap[rxvtNavMatch[1]], length: 3 };
  }

  // 5. Tilde CSI keys (PageUp/PageDown/Home/End/Delete/F2/KeypadEnter)
  const tildeMatch = rest.match(/^\x1b\[(\d+)(?:;([0-9:]+))?~/);
  if (tildeMatch) {
    const code = tildeMatch[1];
    const length = tildeMatch[0].length;
    if (tildeMatch[2] && /:3(?:$|;)/.test(tildeMatch[2])) {
      return { type: 'noop', length };
    }
    if (code === '5') return { type: 'page_up', length };
    if (code === '6') return { type: 'page_down', length };
    if (code === '1' || code === '7') return { type: 'home', length };
    if (code === '4' || code === '8') return { type: 'end', length };
    if (code === '3') return { type: 'delete', length };
    if (code === '13') return { type: 'enter', length };
    if (code === '12') return { type: 'f2', length };
    return { type: 'noop', length };
  }

  // 6. SS3 (Application Cursor Mode): \x1bOA, \x1bOB, \x1bOC, \x1bOD, \x1bOH, \x1bOF, \x1bOM, \x1bOQ
  const ss3Match = rest.match(/^\x1bO([A-Za-z])/);
  if (ss3Match) {
    const ch = ss3Match[1];
    const ss3Map: Record<string, TerminalControlActionType> = {
      A: 'up',
      a: 'up',
      B: 'down',
      b: 'down',
      C: 'right',
      c: 'right',
      D: 'left',
      d: 'left',
      H: 'home',
      F: 'end',
      M: 'enter',
      Q: 'f2',
    };
    return { type: ss3Map[ch] || 'noop', length: 3 };
  }

  // 7. Any other complete CSI sequence
  const genericCsi = rest.match(/^\x1b\[[0-9;?:<>=]*[a-zA-Z~_]/);
  if (genericCsi) {
    return { type: 'noop', length: genericCsi[0].length };
  }

  // 8. Incomplete escape sequence prefix (split across data chunks)
  if (isIncompleteEscapePrefix(rest)) {
    return null;
  }

  // 9. Standalone Escape
  return { type: 'escape', length: 1 };
}

let _interactiveSelectActive = false;
let _lastInteractivePromptEndMs = 0;

export function isInteractivePromptActive(): boolean {
  return _interactiveSelectActive;
}

export function wasInteractivePromptRecentlyActive(withinMs = 600): boolean {
  return _interactiveSelectActive || Date.now() - _lastInteractivePromptEndMs < withinMs;
}

export function isDockedPromptWaiting(): boolean {
  return _dockedPromptActive;
}

/**
 * Word-wraps plain text to fit within maxWidth visible columns without awkward mid-word slicing.
 */
function wrapHintLines(text: string, maxWidth: number): string[] {
  const limit = Math.max(20, maxWidth);
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const rows: string[] = [];
  let cur = '';
  for (const word of words) {
    const candidate = cur ? `${cur} ${word}` : word;
    if (stringWidth(candidate) <= limit) {
      cur = candidate;
    } else {
      if (cur) rows.push(cur);
      if (stringWidth(word) > limit) {
        rows.push(truncateWithAnsi(word, limit));
        cur = '';
      } else {
        cur = word;
      }
    }
  }
  if (cur) rows.push(cur);
  return rows;
}

/**
 * 100% resilient terminal interactive selector that works across all operating systems and shells
 * (PowerShell, Windows Terminal, VS Code terminal, cmd.exe, Git Bash, macOS, Linux).
 * 
 * Direct raw data events ensure arrow keys (↑/↓), vim keys (j/k), numbers (1-9), Enter, and Esc
 * always navigate and confirm without hanging or freezing.
 */
export async function interactiveSelect<T extends string = string>(
  config: InteractiveSelectConfig<T>
): Promise<T | null> {
  if (!config.options || config.options.length === 0) return null;
  if (!process.stdin.isTTY) {
    return config.initialValue ?? config.options[0]?.value ?? null;
  }

  return new Promise((resolve) => {
    _interactiveSelectActive = true;
    let cursor = config.options.findIndex((o) => o.value === config.initialValue);
    if (cursor === -1) cursor = 0;

    const wasRaw = enterRawStdin();
    process.stdout.write('\x1b[?25l'); // Hide cursor

    let termRows = process.stdout.rows || 24;
    let termCols = process.stdout.columns || 80;
    const getMaxVisible = () =>
      Math.max(3, Math.min(config.maxItems || 8, config.options.length, termRows - 10));
    let scrollOffset = 0;

    const updateScroll = () => {
      const maxVisible = getMaxVisible();
      if (cursor < scrollOffset) {
        scrollOffset = cursor;
      } else if (cursor >= scrollOffset + maxVisible) {
        scrollOffset = cursor - maxVisible + 1;
      }
    };

    const renderFrame = (): string => {
      updateScroll();
      const maxVisible = getMaxVisible();
      const safeWidth = Math.max(16, termCols - 2);
      const numWidth = String(config.options.length).length;
      const lines: string[] = [];
      lines.push(truncateWithAnsi(`${'  '}${c.brand(g.markBuild)} ${c.ink.bold(config.message)}`, safeWidth));

      const visibleSlice = config.options.slice(scrollOffset, scrollOffset + maxVisible);
      const canScrollUp = scrollOffset > 0;
      const canScrollDown = scrollOffset + maxVisible < config.options.length;

      for (let i = 0; i < visibleSlice.length; i++) {
        const opt = visibleSlice[i];
        const actualIdx = scrollOffset + i;
        const isSelected = actualIdx === cursor;
        const num = String(actualIdx + 1).padStart(numWidth);

        const lineContent = isSelected
          ? `${'  '}${c.brand(g.chevron)} ${c.brand(num)}  ${c.ink.bold(opt.label)}`
          : `${'    '}${c.faint(num)}  ${c.muted(opt.label)}`;

        lines.push(truncateWithAnsi(lineContent, safeWidth));

        if (isSelected && opt.hint) {
          const indent = 6 + numWidth;
          const hintLines = wrapHintLines(opt.hint, safeWidth - indent - 2);
          for (let h = 0; h < hintLines.length && h < 2; h++) {
            const pfx = ' '.repeat(indent) + (h === 0 ? c.faint(`${g.dot} `) : '  ');
            lines.push(truncateWithAnsi(`${pfx}${c.dim(hintLines[h])}`, safeWidth));
          }
        }
      }

      const position = canScrollUp || canScrollDown ? ` ${g.dot} ${cursor + 1}/${config.options.length}` : '';
      lines.push(
        truncateWithAnsi(
          `${'  '}${c.faint(`↑↓ move ${g.dot} 1-${Math.min(9, config.options.length)} jump ${g.dot} enter select ${g.dot} esc cancel${position}`)}`,
          safeWidth
        )
      );

      return lines.join('\n');
    };

    let lastLineCount = 0;
    const draw = () => {
      const frame = renderFrame();
      if (lastLineCount > 0) {
        process.stdout.write(`\x1b[${lastLineCount}A\r\x1b[J`);
      }
      process.stdout.write(frame + '\n');
      lastLineCount = frame.split('\n').length;
    };

    let numBuffer = '';
    let numTimeout: NodeJS.Timeout | null = null;
    let escBuffer = '';
    let escTimeout: NodeJS.Timeout | null = null;

    const cleanup = () => {
      _interactiveSelectActive = false;
      _lastInteractivePromptEndMs = Date.now();
      process.stdin.removeListener('data', onData);
      process.stdout.removeListener('resize', onResize);
      if (numTimeout) clearTimeout(numTimeout);
      if (escTimeout) clearTimeout(escTimeout);
      try {
        if (!wasRaw && process.stdin.isTTY) {
          process.stdin.setRawMode(false);
        }
      } catch {}
      process.stdout.write('\x1b[?25h'); // Restore cursor
    };

    const confirm = () => {
      cleanup();
      if (lastLineCount > 0) {
        process.stdout.write(`\x1b[${lastLineCount}A\r\x1b[J`);
      }
      const chosen = config.options[cursor];
      process.stdout.write(
        `${'  '}${c.brand(g.tick)} ${c.ink(config.message)}  ${c.muted(chosen.label)}\n\n`
      );
      resolve(chosen.value);
    };

    const cancel = () => {
      cleanup();
      if (lastLineCount > 0) {
        process.stdout.write(`\x1b[${lastLineCount}A\r\x1b[J`);
      }
      process.stdout.write(`${'  '}${c.faint(`${g.dot} ${config.message} · cancelled`)}\n\n`);
      resolve(null);
    };

    const onResize = () => {
      termRows = process.stdout.rows || 24;
      termCols = process.stdout.columns || 80;
      draw();
    };

    const moveUp = () => {
      cursor = (cursor - 1 + config.options.length) % config.options.length;
    };

    const moveDown = () => {
      cursor = (cursor + 1) % config.options.length;
    };

    const applyChar = (ch: string): 'cancel' | 'confirm' | 'dirty' | 'none' => {
      if (ch === 'q' || ch === 'Q') return 'cancel';
      if (ch === '\r' || ch === '\n') return 'confirm';
      if (ch === 'k' || ch === 'K' || ch === 'w' || ch === 'W') {
        moveUp();
        return 'dirty';
      }
      if (ch === 'j' || ch === 'J' || ch === 's' || ch === 'S') {
        moveDown();
        return 'dirty';
      }
      if (/^[0-9]$/.test(ch)) {
        numBuffer += ch;
        const target = parseInt(numBuffer, 10);
        let changed = false;
        if (target >= 1 && target <= config.options.length) {
          cursor = target - 1;
          changed = true;
        }
        if (numTimeout) clearTimeout(numTimeout);
        numTimeout = setTimeout(() => {
          numBuffer = '';
        }, 700);
        return changed ? 'dirty' : 'none';
      }
      return 'none';
    };

    const onData = (buf: Buffer | string) => {
      if (escTimeout) {
        clearTimeout(escTimeout);
        escTimeout = null;
      }

      const raw = typeof buf === 'string' ? buf : buf.toString('utf-8');
      const incoming = stripTerminalControlNoise(raw);
      const str = escBuffer + incoming;
      escBuffer = '';
      if (!str) return;

      let idx = 0;
      let dirty = false;

      while (idx < str.length) {
        const rest = str.slice(idx);

        // Ctrl+C
        if (rest.startsWith('\x03')) {
          cleanup();
          process.stdout.write('\r\n' + c.dim('leaving iub cli\n'));
          process.exit(0);
        }

        if (rest[0] === '\x1b') {
          const parsed = parseTerminalEscape(rest);
          if (parsed === null) {
            // Buffer incomplete escape prefix so split arrow-key chunks reassemble cleanly.
            // Do NOT cancel here: an arrow key (e.g. \x1b[A) arriving split across chunks
            // must not abort the whole select prompt.
            escBuffer = rest;
            escTimeout = setTimeout(() => {
              escTimeout = null;
              // Only a real standalone Escape key should cancel the prompt.
              if (escBuffer === '\x1b' || escBuffer === '\x1bO') {
                escBuffer = '';
                cancel();
              } else {
                escBuffer = ''; // drop incomplete CSI fragment; next chunk re-parses fresh
              }
            }, 250);
            break;
          }

          if (parsed.type === 'ctrl_c') {
            cleanup();
            process.stdout.write('\r\n' + c.dim('leaving iub cli\n'));
            process.exit(0);
          }
          if (parsed.type === 'escape') {
            cancel();
            return;
          }
          if (parsed.type === 'enter') {
            confirm();
            return;
          }
          if (parsed.type === 'up' || parsed.type === 'left') {
            moveUp();
            dirty = true;
          } else if (parsed.type === 'down' || parsed.type === 'right') {
            moveDown();
            dirty = true;
          } else if (parsed.type === 'page_up') {
            cursor = Math.max(0, cursor - getMaxVisible());
            dirty = true;
          } else if (parsed.type === 'page_down') {
            cursor = Math.min(config.options.length - 1, cursor + getMaxVisible());
            dirty = true;
          } else if (parsed.type === 'home') {
            cursor = 0;
            dirty = true;
          } else if (parsed.type === 'end') {
            cursor = config.options.length - 1;
            dirty = true;
          } else if (parsed.type === 'char') {
            const res = applyChar(parsed.char);
            if (res === 'cancel') { cancel(); return; }
            if (res === 'confirm') { confirm(); return; }
            if (res === 'dirty') dirty = true;
          }

          idx += parsed.length;
          continue;
        }

        const res = applyChar(str[idx]);
        if (res === 'cancel') {
          cancel();
          return;
        }
        if (res === 'confirm') {
          confirm();
          return;
        }
        if (res === 'dirty') {
          dirty = true;
        }
        idx += 1;
      }

      if (dirty) {
        draw();
      }
    };

    process.stdout.on('resize', onResize);
    process.stdin.prependListener('data', onData);
    draw();
  });
}

export interface InteractiveInputConfig {
  message: string;
  initialValue?: string;
  placeholder?: string;
  mask?: boolean;
  validate?: (value: string) => string | undefined;
}

/**
 * Resilient single-line / masked input prompt matching interactiveSelect visual style.
 * Supports Windows Terminal / VS Code paste (bracketed & multi-char), Esc cancel, and non-TTY piping.
 */
export async function interactiveInput(config: InteractiveInputConfig): Promise<string | null> {
  if (!process.stdin.isTTY) {
    const line = await nextNonTtyLine();
    if (line === null) {
      return config.initialValue ?? null;
    }
    const trimmed = line.trim();
    if (!trimmed && config.initialValue) return config.initialValue;
    return trimmed;
  }

  return new Promise((resolve) => {
    _interactiveSelectActive = true;
    let value = config.initialValue || '';
    let cursorPos = value.length;
    let errorMsg = '';
    let inBracketedPaste = false;
    let pasteBuf = '';
    let lastLines = 0;

    const wasRaw = enterRawStdin();
    try {
      process.stdout.write('\x1b[?2004h');
    } catch {}

    const drawClean = () => {
      const termCols = process.stdout.columns || 80;
      const safeWidth = Math.max(36, termCols - 6);
      const lines: string[] = [];
      lines.push(truncateWithAnsi(`${'  '}${c.brand(g.markBuild)} ${c.ink.bold(config.message)}`, safeWidth));

      const rawDisplay = config.mask ? '•'.repeat(value.length) : value;
      let visible = rawDisplay;
      let visibleCursor = cursorPos;
      if (stringWidth(rawDisplay) > safeWidth - 6) {
        const sliceStart = Math.max(0, rawDisplay.length - (safeWidth - 8));
        visible = '…' + rawDisplay.slice(sliceStart);
        visibleCursor = Math.max(1, cursorPos - sliceStart + 1);
      }

      const shown =
        value.length === 0 && config.placeholder
          ? c.dim(truncateWithAnsi(config.placeholder, safeWidth - 6))
          : c.ink(visible);
      lines.push(`  ${c.brand(g.chevron)} ${shown}`);

      if (errorMsg) {
        lines.push(`    ${c.danger(g.cross)} ${c.danger(truncateWithAnsi(errorMsg, safeWidth - 6))}`);
      } else {
        lines.push(`    ${c.faint(`enter confirm ${g.dot} esc cancel`)}`);
      }

      if (lastLines > 0) {
        // Cursor is parked on row 1 (input line), one row below title row 0.
        process.stdout.write('\x1b[1A\r\x1b[J');
      }
      process.stdout.write(lines.join('\n') + '\n');
      lastLines = lines.length;

      const rowsUp = lastLines - 1;
      const col = Math.min(termCols - 2, 5 + (value.length === 0 ? 0 : visibleCursor));
      process.stdout.write(`\x1b[${rowsUp}A\x1b[${col}G\x1b[?25h`);
    };

    const cleanup = () => {
      _interactiveSelectActive = false;
      _lastInteractivePromptEndMs = Date.now();
      try { process.stdout.write('\x1b[?2004l'); } catch {}
      process.stdin.removeListener('data', onData);
      try {
        if (!wasRaw && process.stdin.isTTY) process.stdin.setRawMode(false);
      } catch {}
    };

    const finishClear = () => {
      if (lastLines > 0) {
        // Currently parked at input row (row 1 of block). Move up 1 row to top of block and clear down.
        process.stdout.write('\x1b[1A\r\x1b[J');
      }
    };

    const confirm = () => {
      if (config.validate) {
        const err = config.validate(value);
        if (err) {
          errorMsg = err;
          drawClean();
          return;
        }
      }
      cleanup();
      finishClear();
      const shownDone = config.mask ? c.dim('••••••••') : c.brandSoft(value || '(empty)');
      process.stdout.write(
        `${'  '}${c.brand(g.tick)} ${c.ink(config.message)}  ${shownDone}\n\n`
      );
      resolve(value);
    };

    const cancel = () => {
      cleanup();
      finishClear();
      process.stdout.write(`${'  '}${c.faint(`${g.dot} ${config.message} · cancelled`)}\n\n`);
      resolve(null);
    };

    const insertText = (chunk: string) => {
      const cleaned = chunk.replace(/[\r\n]+/g, '');
      if (!cleaned) return;
      errorMsg = '';
      value = value.slice(0, cursorPos) + cleaned + value.slice(cursorPos);
      cursorPos += cleaned.length;
    };

    const onData = (buf: Buffer) => {
      let str = stripTerminalControlNoise(buf.toString('utf-8'));
      if (!str) return;

      if (str.includes('\x1b[200~')) {
        inBracketedPaste = true;
        const afterStart = str.split('\x1b[200~')[1] || '';
        if (afterStart.includes('\x1b[201~')) {
          const endIdx = afterStart.indexOf('\x1b[201~');
          const pasted = afterStart.slice(0, endIdx);
          const trailing = afterStart.slice(endIdx + '\x1b[201~'.length);
          inBracketedPaste = false;
          if (pasted) insertText(pasted);
          if (!trailing) {
            drawClean();
            return;
          }
          str = trailing;
        } else {
          pasteBuf += afterStart;
          return;
        }
      }
      if (inBracketedPaste) {
        if (str.includes('\x1b[201~')) {
          const endIdx = str.indexOf('\x1b[201~');
          const beforeEnd = str.slice(0, endIdx);
          const trailing = str.slice(endIdx + '\x1b[201~'.length);
          pasteBuf += beforeEnd;
          inBracketedPaste = false;
          const full = pasteBuf;
          pasteBuf = '';
          if (full) insertText(full);
          if (!trailing) {
            drawClean();
            return;
          }
          str = trailing;
        } else {
          pasteBuf += str;
          return;
        }
      }

      if (str === '\x03') {
        cleanup();
        process.stdout.write('\r\n' + c.dim('leaving iub cli\n'));
        process.exit(0);
      }

      // Fast multi-char paste ending with Enter
      if (str.length > 1 && /[\r\n]$/.test(str) && !str.includes('\x1b')) {
        const body = str.replace(/[\r\n]+$/, '');
        if (body) insertText(body);
        confirm();
        return;
      }

      if (str === '\x1b') {
        cancel();
        return;
      }

      if (str === '\r' || str === '\n' || str === '\r\n' || str === '\x1bOM' || str === '\x1b[13~') {
        confirm();
        return;
      }

      if (str === '\x15') {
        // Ctrl+U clear line
        value = '';
        cursorPos = 0;
        errorMsg = '';
        drawClean();
        return;
      }

      if (str === '\x08' || str === '\x7f') {
        if (cursorPos > 0) {
          value = value.slice(0, cursorPos - 1) + value.slice(cursorPos);
          cursorPos--;
          errorMsg = '';
          drawClean();
        }
        return;
      }

      if (str === '\x1b[D' || str === '\x1bOD') {
        if (cursorPos > 0) {
          cursorPos--;
          drawClean();
        }
        return;
      }
      if (str === '\x1b[C' || str === '\x1bOC') {
        if (cursorPos < value.length) {
          cursorPos++;
          drawClean();
        }
        return;
      }
      if (str === '\x1b[H' || str === '\x1b[1~') {
        cursorPos = 0;
        drawClean();
        return;
      }
      if (str === '\x1b[F' || str === '\x1b[4~') {
        cursorPos = value.length;
        drawClean();
        return;
      }
      if (str === '\x1b[3~') {
        if (cursorPos < value.length) {
          value = value.slice(0, cursorPos) + value.slice(cursorPos + 1);
          errorMsg = '';
          drawClean();
        }
        return;
      }

      // Up / Down arrow keys: no cursor movement in a single-line field, but handle
      // them explicitly so they are not silently dropped by the CSI catch-all below.
      if (str === '\x1b[A' || str === '\x1bOA' || str === '\x1b[B' || str === '\x1bOB') {
        return;
      }

      if (str.startsWith('\x1b[')) return;

      const printable = str.replace(/[\x00-\x1f\x7f]/g, '');
      if (printable.length > 0) {
        insertText(printable);
        drawClean();
      }
    };

    // Initial draw without previous-line cursor rollback
    const termCols = process.stdout.columns || 80;
    const safeWidth = Math.max(36, termCols - 6);
    const initLines = [
      truncateWithAnsi(`${'  '}${c.brand(g.markBuild)} ${c.ink.bold(config.message)}`, safeWidth),
      `  ${c.brand(g.chevron)} ${
        value.length === 0 && config.placeholder
          ? c.dim(truncateWithAnsi(config.placeholder, safeWidth - 6))
          : c.ink(config.mask ? '•'.repeat(value.length) : value)
      }`,
      `    ${c.faint(`enter confirm ${g.dot} esc cancel`)}`,
    ];
    process.stdout.write(initLines.join('\n') + '\n');
    lastLines = initLines.length;
    const initCol = Math.min(termCols - 2, 5 + (value.length === 0 ? 0 : cursorPos));
    process.stdout.write(`\x1b[${lastLines - 1}A\x1b[${initCol}G\x1b[?25h`);

    process.stdin.prependListener('data', onData);
  });
}


/**
 * Legacy fixed dock is disabled in favour of the inline prompt block.
 * Keeps standard terminal scrollback intact without pinned headers or buffer displacement.
 */
export function activateFixedDock(
  provider: string,
  model: string,
  mode: 'build' | 'plan'
): boolean {
  _dockedActive = false;
  _dockedProvider = provider;
  _dockedModel = model;
  _dockedMode = mode;
  return false;
}

export function updateDockedModel(
  provider: string,
  model: string,
  mode: 'build' | 'plan'
): void {
  _dockedProvider = provider;
  _dockedModel = model;
  _dockedMode = mode;
}

export function deactivateFixedDock(): void {
  const wasActive = _dockedActive || _dockedPromptActive;
  _dockedActive = false;
  _dockedPromptActive = false;
  // One-shot commands never touched the alternate screen or cursor; emitting
  // reset escapes there would leak raw control bytes into piped output.
  if (!wasActive || !process.stdout.isTTY) return;
  try {
    process.stdout.write('\x1b[r\x1b[?25h');
  } catch {}
}

// ─────────────────────────────────────────────────────────────────────────────
// Persistent Command & Prompt History (Up / Down Arrow Navigation)
// ─────────────────────────────────────────────────────────────────────────────
const historyStore = new Conf<{ history: string[] }>({ projectName: 'iubcli_history' });
const defaultCommands = ['/help', '/limits', '/doctor', '/mode', '/model', '/renewal', '/about', '/stats'];
let savedHistory: string[] = [];
try {
  savedHistory = historyStore.get('history') || [];
} catch {}

const _commandHistory: string[] = savedHistory.length > 0 ? savedHistory : [...defaultCommands];
const MAX_HISTORY = 100;

export function addPromptHistory(cmd: string): void {
  const trimmed = cmd.trim();
  if (!trimmed) return;
  // Don't duplicate consecutive identical commands
  if (_commandHistory.length === 0 || _commandHistory[_commandHistory.length - 1] !== trimmed) {
    _commandHistory.push(trimmed);
    if (_commandHistory.length > MAX_HISTORY) {
      _commandHistory.shift();
    }
    try {
      historyStore.set('history', _commandHistory.slice(-50));
    } catch {}
  }
}

export function getPromptHistory(): string[] {
  return [..._commandHistory];
}

// ─────────────────────────────────────────────────────────────────────────────
// PROMPT ENTRY — the borderless four-row glyph block
// ─────────────────────────────────────────────────────────────────────────────
async function readDockedPrompt(options: OpenCodePromptOptions): Promise<string | null> {
  return readInlinePrompt(options);
}


// ─────────────────────────────────────────────────────────────────────────────
// INLINE PROMPT — Fallback for small screens or non-TTY
// ─────────────────────────────────────────────────────────────────────────────
const _nonTtyLineQueue: string[] = [];
let _nonTtyBuffer = '';
let _nonTtyReaderInitialized = false;
let _nonTtyEnded = false;
let _nonTtyWaiters: Array<(line: string | null) => void> = [];

function nextNonTtyLine(): Promise<string | null> {
  if (_nonTtyLineQueue.length > 0) {
    return Promise.resolve(_nonTtyLineQueue.shift()!);
  }
  if (_nonTtyEnded || process.stdin.readableEnded) {
    return Promise.resolve(null);
  }
  if (!_nonTtyReaderInitialized) {
    _nonTtyReaderInitialized = true;
    process.stdin.setEncoding('utf-8');
    process.stdin.on('data', (chunk: string) => {
      _nonTtyBuffer += chunk.replace(/\r\n/g, '\n');
      let nlIdx = _nonTtyBuffer.indexOf('\n');
      while (nlIdx !== -1) {
        const line = _nonTtyBuffer.slice(0, nlIdx);
        _nonTtyBuffer = _nonTtyBuffer.slice(nlIdx + 1);
        const waiter = _nonTtyWaiters.shift();
        if (waiter) {
          waiter(line);
        } else {
          _nonTtyLineQueue.push(line);
        }
        nlIdx = _nonTtyBuffer.indexOf('\n');
      }
    });
    process.stdin.on('end', () => {
      _nonTtyEnded = true;
      if (_nonTtyBuffer.trim().length > 0) {
        const rem = _nonTtyBuffer;
        _nonTtyBuffer = '';
        const waiter = _nonTtyWaiters.shift();
        if (waiter) waiter(rem);
        else _nonTtyLineQueue.push(rem);
      }
      while (_nonTtyWaiters.length > 0) {
        _nonTtyWaiters.shift()!(null);
      }
    });
    process.stdin.resume();
  }
  return new Promise((resolve) => {
    _nonTtyWaiters.push(resolve);
  });
}

async function readInlinePrompt(options: OpenCodePromptOptions): Promise<string | null> {
  const isBuildMode = options.mode === 'build';
  const borderColor = accent(options.mode);

  if (!process.stdin.isTTY) {
    while (true) {
      const line = await nextNonTtyLine();
      if (line === null) return null;
      if (line.trim().length > 0) return line.trim();
    }
  }

  return new Promise((resolve) => {

    try { process.stdout.write('\x1b[?2004h'); } catch {}

    const wasRaw = enterRawStdin();

    let bufferLines = [''];
    let cursorLine = 0;
    let cursorCol = 0;
    let inBracketedPaste = false;
    let pasteBuffer = '';
    let historyIdx = -1;
    let savedDraft = '';

    const boxWidth = getSafeBoxWidth();
    const textCapacity = Math.max(1, boxWidth - 5);
    const hintText =
      boxWidth >= 70
        ? `shift+enter newline ${g.dot} ↑↓ history ${g.dot} tab models ${g.dot} /help`
        : boxWidth >= 52
        ? `shift+enter newline ${g.dot} tab models ${g.dot} /help`
        : `tab models ${g.dot} /help`;

    const getActiveCol = () => {
      const line = bufferLines[cursorLine] || '';
      const beforeCursor = line.slice(0, cursorCol);
      const beforeWidth = stringWidth(beforeCursor);
      return 5 + Math.min(beforeWidth, textCapacity);
    };

    process.stdout.write(
      renderTopBorder(boxWidth, isBuildMode, options.model, borderColor, options.provider) + '\n'
    );
    process.stdout.write(renderContentLine(boxWidth, '', true, isBuildMode, borderColor) + '\n');
    process.stdout.write(renderHintLine(boxWidth, hintText, borderColor) + '\n');
    process.stdout.write(renderBottomBorder(boxWidth, borderColor));
    process.stdout.write('\x1b[2A\x1b[5G');

    const updateActiveLine = () => {
      const lineStr = renderContentLine(
        boxWidth,
        bufferLines[cursorLine],
        cursorLine === 0,
        isBuildMode,
        borderColor,
        cursorCol
      );
      process.stdout.write(`\r${lineStr}\r\x1b[${getActiveCol()}G`);
    };

    const redrawFrom = (startLine: number) => {
      if (cursorLine > startLine) {
        process.stdout.write(`\x1b[${cursorLine - startLine}A`);
      }
      const lines: string[] = [];
      for (let i = startLine; i < bufferLines.length; i++) {
        lines.push(
          renderContentLine(
            boxWidth,
            bufferLines[i],
            i === 0,
            isBuildMode,
            borderColor,
            i === cursorLine ? cursorCol : undefined
          )
        );
      }
      lines.push(renderHintLine(boxWidth, hintText, borderColor));
      lines.push(renderBottomBorder(boxWidth, borderColor));
      process.stdout.write('\r\x1b[J');
      process.stdout.write(lines.join('\n'));
      const linesUp = (lines.length - 1) - (cursorLine - startLine);
      process.stdout.write(`\x1b[${linesUp}A\r\x1b[${getActiveCol()}G`);
    };

    let escBuffer = '';
    let escTimeout: NodeJS.Timeout | null = null;

    const cleanup = () => {
      _dockedPromptActive = false;
      if (escTimeout) clearTimeout(escTimeout);
      try { process.stdout.write('\x1b[?2004l'); } catch {}
      process.stdin.removeListener('data', onData);
      try {
        if (!wasRaw && process.stdin.isTTY) process.stdin.setRawMode(false);
      } catch {}
    };

    const submit = () => {
      cleanup();
      const fullContent = bufferLines.join('\n').trim();
      if (fullContent.length > 0) {
        addPromptHistory(fullContent);
      }
      historyIdx = -1;
      savedDraft = '';

      // Move cursor up to the state row and cleanly clear the whole prompt block
      const linesUpToTop = cursorLine + 1;
      process.stdout.write(`\x1b[${linesUpToTop}A\r\x1b[J`);

      const promptArrow = `${borderColor(g.chevron)} `;

      const submittedLines = fullContent.split('\n');
      for (let i = 0; i < submittedLines.length; i++) {
        const pfx = i === 0 ? `${'  '}${promptArrow}` : `${'  '}${c.faint(g.rail)} `;
        process.stdout.write(`${pfx}${c.ink.bold(submittedLines[i])}\r\n`);
      }
      process.stdout.write('\r\n');
      resolve(fullContent);
    };

    const cancel = () => {
      if (cursorLine > 0) process.stdout.write(`\x1b[${cursorLine}A`);
      bufferLines = [''];
      cursorLine = 0;
      cursorCol = 0;
      redrawFrom(0);
    };

    const handlePastedText = (pasted: string) => {
      const normalized = pasted.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
      const pastedLines = normalized.split('\n');
      if (pastedLines.length === 1) {
        const cur = bufferLines[cursorLine];
        bufferLines[cursorLine] = cur.slice(0, cursorCol) + pastedLines[0] + cur.slice(cursorCol);
        cursorCol += pastedLines[0].length;
        updateActiveLine();
      } else {
        const cur = bufferLines[cursorLine];
        const before = cur.slice(0, cursorCol);
        const after = cur.slice(cursorCol);
        const prevLine = cursorLine;
        bufferLines[cursorLine] = before + pastedLines[0];
        const middle = pastedLines.slice(1, -1);
        const last = pastedLines[pastedLines.length - 1];
        bufferLines.splice(cursorLine + 1, 0, ...middle, last + after);
        cursorLine += pastedLines.length - 1;
        cursorCol = last.length;
        redrawFrom(prevLine);
      }
    };

    const insertNewline = () => {
      const cur = bufferLines[cursorLine];
      const prevLine = cursorLine;
      bufferLines[cursorLine] = cur.slice(0, cursorCol);
      bufferLines.splice(cursorLine + 1, 0, cur.slice(cursorCol));
      cursorLine++;
      cursorCol = 0;
      redrawFrom(prevLine);
    };

    const moveLeft = () => {
      if (cursorCol > 0) {
        cursorCol--;
        updateActiveLine();
      } else if (cursorLine > 0) {
        cursorLine--;
        cursorCol = bufferLines[cursorLine].length;
        process.stdout.write('\x1b[1A');
        updateActiveLine();
      }
    };

    const moveRight = () => {
      if (cursorCol < bufferLines[cursorLine].length) {
        cursorCol++;
        updateActiveLine();
      } else if (cursorLine < bufferLines.length - 1) {
        cursorLine++;
        cursorCol = 0;
        process.stdout.write('\x1b[1B');
        updateActiveLine();
      }
    };

    const moveUp = () => {
      if (cursorLine > 0) {
        cursorLine--;
        cursorCol = Math.min(cursorCol, bufferLines[cursorLine].length);
        process.stdout.write('\x1b[1A');
        updateActiveLine();
      } else if (_commandHistory.length > 0) {
        if (historyIdx === -1) savedDraft = bufferLines.join('\n');
        if (historyIdx < _commandHistory.length - 1) {
          historyIdx++;
          const histItem = _commandHistory[_commandHistory.length - 1 - historyIdx];
          bufferLines = histItem.split('\n');
          cursorLine = bufferLines.length - 1;
          cursorCol = bufferLines[cursorLine].length;
          redrawFrom(0);
        }
      }
    };

    const moveDown = () => {
      if (cursorLine < bufferLines.length - 1) {
        cursorLine++;
        cursorCol = Math.min(cursorCol, bufferLines[cursorLine].length);
        process.stdout.write('\x1b[1B');
        updateActiveLine();
      } else if (historyIdx > 0) {
        historyIdx--;
        const histItem = _commandHistory[_commandHistory.length - 1 - historyIdx];
        bufferLines = histItem.split('\n');
        cursorLine = 0;
        cursorCol = bufferLines[0].length;
        redrawFrom(0);
      } else if (historyIdx === 0) {
        historyIdx = -1;
        bufferLines = savedDraft.split('\n');
        cursorLine = 0;
        cursorCol = bufferLines[0].length;
        redrawFrom(0);
      }
    };

    const deleteForward = () => {
      const cur = bufferLines[cursorLine];
      if (cursorCol < cur.length) {
        bufferLines[cursorLine] = cur.slice(0, cursorCol) + cur.slice(cursorCol + 1);
        updateActiveLine();
      } else if (cursorLine < bufferLines.length - 1) {
        bufferLines[cursorLine] = cur + bufferLines[cursorLine + 1];
        bufferLines.splice(cursorLine + 1, 1);
        redrawFrom(cursorLine);
      }
    };

    const deleteBackward = () => {
      if (cursorCol > 0) {
        const cur = bufferLines[cursorLine];
        bufferLines[cursorLine] = cur.slice(0, cursorCol - 1) + cur.slice(cursorCol);
        cursorCol--;
        updateActiveLine();
      } else if (cursorLine > 0) {
        const cur = bufferLines[cursorLine];
        const prev = bufferLines[cursorLine - 1];
        cursorCol = prev.length;
        bufferLines[cursorLine - 1] = prev + cur;
        bufferLines.splice(cursorLine, 1);
        cursorLine--;
        process.stdout.write('\x1b[1A');
        redrawFrom(cursorLine);
      }
    };

    const onData = (data: Buffer | string) => {
      if (escTimeout) {
        clearTimeout(escTimeout);
        escTimeout = null;
      }

      const rawStr = typeof data === 'string' ? data : data.toString('utf-8');
      let str = escBuffer + stripTerminalControlNoise(rawStr);
      escBuffer = '';
      if (!str) return;

      if (str.includes('\x1b[200~')) {
        inBracketedPaste = true;
        const afterStart = str.split('\x1b[200~')[1] || '';
        if (afterStart.includes('\x1b[201~')) {
          const endIdx = afterStart.indexOf('\x1b[201~');
          const pastedContent = afterStart.slice(0, endIdx);
          const trailing = afterStart.slice(endIdx + '\x1b[201~'.length);
          inBracketedPaste = false;
          if (pastedContent) handlePastedText(pastedContent);
          if (!trailing) return;
          str = trailing;
        } else { pasteBuffer += afterStart; return; }
      }
      if (inBracketedPaste) {
        if (str.includes('\x1b[201~')) {
          const endIdx = str.indexOf('\x1b[201~');
          const beforeEnd = str.slice(0, endIdx);
          const trailing = str.slice(endIdx + '\x1b[201~'.length);
          pasteBuffer += beforeEnd;
          inBracketedPaste = false;
          const full = pasteBuffer; pasteBuffer = '';
          if (full) handlePastedText(full);
          if (!trailing) return;
          str = trailing;
        } else { pasteBuffer += str; return; }
      }

      if (str.length > 2 && (str.includes('\n') || str.includes('\r')) && !str.includes('\x1b')) {
        const endsWithEnter = /[\r\n]$/.test(str);
        const body = str.replace(/[\r\n]+$/, '');
        if (endsWithEnter && !body.includes('\r') && !body.includes('\n')) {
          if (body.length > 0) handlePastedText(body);
          if (bufferLines.join('\n').trim().length > 0) submit();
          return;
        }
        handlePastedText(str); return;
      }

      let idx = 0;
      while (idx < str.length) {
        const rest = str.slice(idx);

        if (rest.startsWith('\x03')) {
          cleanup();
          const down = (bufferLines.length - 1 - cursorLine) + 2;
          process.stdout.write(`\x1b[${down}B\r\n`);
          process.stdout.write(c.dim('Exiting IUB CLI...\n'));
          process.exit(0);
        }

        if (rest.startsWith('\t')) {
          cleanup();
          const linesUpToTop = cursorLine + 1;
          process.stdout.write(`\x1b[${linesUpToTop}A\r\x1b[J`);
          resolve('/model');
          return;
        }

        if (rest.startsWith('\x04')) {
          if (bufferLines.join('').length === 0) {
            cleanup();
            const down = (bufferLines.length - 1 - cursorLine) + 2;
            process.stdout.write(`\x1b[${down}B\r\n`);
            process.stdout.write(c.dim('Exiting IUB CLI...\n'));
            process.exit(0);
          }
          idx += 1;
          continue;
        }

        // Escape-prefixed keys (CSI, SS3, Kitty, win32-input-mode, Shift+Enter, split arrows)
        if (rest[0] === '\x1b') {
          const parsed = parseTerminalEscape(rest);
          if (parsed === null) {
            // Buffer incomplete escape prefix so split arrow-key chunks reassemble cleanly.
            // Do NOT cancel here: an arrow key (e.g. \x1b[A) arriving split across chunks
            // must not wipe the chat input buffer.
            escBuffer = rest;
            escTimeout = setTimeout(() => {
              escTimeout = null;
              // Only a real standalone Escape key should clear the prompt.
              if (escBuffer === '\x1b' || escBuffer === '\x1bO') {
                escBuffer = '';
                cancel();
              } else {
                escBuffer = ''; // drop incomplete CSI fragment; next chunk re-parses fresh
              }
            }, 250);
            return;
          }

          if (parsed.type === 'ctrl_c') {
            cleanup();
            const down = (bufferLines.length - 1 - cursorLine) + 2;
            process.stdout.write(`\x1b[${down}B\r\n`);
            process.stdout.write(c.dim('Exiting IUB CLI...\n'));
            process.exit(0);
          }
          if (parsed.type === 'tab' || parsed.type === 'f2') {
            cleanup();
            const linesUpToTop = cursorLine + 1;
            process.stdout.write(`\x1b[${linesUpToTop}A\r\x1b[J`);
            resolve('/model');
            return;
          }
          if (parsed.type === 'newline') {
            insertNewline();
          } else if (parsed.type === 'enter') {
            if (bufferLines.join('\n').trim().length > 0) {
              submit();
              return;
            }
          } else if (parsed.type === 'escape') {
            cancel();
          } else if (parsed.type === 'home') {
            cursorCol = 0;
            updateActiveLine();
          } else if (parsed.type === 'end') {
            cursorCol = bufferLines[cursorLine].length;
            updateActiveLine();
          } else if (parsed.type === 'delete') {
            deleteForward();
          } else if (parsed.type === 'backspace') {
            deleteBackward();
          } else if (parsed.type === 'left') {
            moveLeft();
          } else if (parsed.type === 'right') {
            moveRight();
          } else if (parsed.type === 'up') {
            moveUp();
          } else if (parsed.type === 'down') {
            moveDown();
          } else if (parsed.type === 'page_up') {
            if (_commandHistory.length > 0) {
              if (historyIdx === -1) savedDraft = bufferLines.join('\n');
              historyIdx = _commandHistory.length - 1;
              bufferLines = _commandHistory[0].split('\n');
              cursorLine = 0;
              cursorCol = bufferLines[0].length;
              redrawFrom(0);
            }
          } else if (parsed.type === 'page_down') {
            if (historyIdx !== -1) {
              historyIdx = -1;
              bufferLines = savedDraft.split('\n');
              cursorLine = 0;
              cursorCol = bufferLines[0].length;
              redrawFrom(0);
            }
          } else if (parsed.type === 'char') {
            const cur = bufferLines[cursorLine];
            bufferLines[cursorLine] = cur.slice(0, cursorCol) + parsed.char + cur.slice(cursorCol);
            cursorCol += parsed.char.length;
            updateActiveLine();
          }

          idx += parsed.length;
          continue;
        }

        // NOTE: A bare LF (\n) is deliberately NOT treated as Shift+Enter here.
        // Many terminals on Linux/macOS/SSH send LF for a normal Enter press, and
        // treating it as a newline made the prompt impossible to submit.
        if (rest.startsWith('\r\n') || rest.startsWith('\n') || rest.startsWith('\r')) {
          if (bufferLines.join('\n').trim().length > 0) {
            submit();
            return;
          }
          idx += rest.startsWith('\r\n') ? 2 : 1;
          continue;
        }

        // Ctrl+A / Ctrl+E / Ctrl+U / Ctrl+P / Ctrl+N
        if (rest.startsWith('\x01')) {
          cursorCol = 0;
          updateActiveLine();
          idx += 1;
          continue;
        }
        if (rest.startsWith('\x05')) {
          cursorCol = bufferLines[cursorLine].length;
          updateActiveLine();
          idx += 1;
          continue;
        }
        if (rest.startsWith('\x15')) {
          bufferLines[cursorLine] = '';
          cursorCol = 0;
          updateActiveLine();
          idx += 1;
          continue;
        }
        if (rest.startsWith('\x10')) {
          moveUp();
          idx += 1;
          continue;
        }
        if (rest.startsWith('\x0e')) {
          moveDown();
          idx += 1;
          continue;
        }

        // Backspace
        if (rest.startsWith('\x08') || rest.startsWith('\x7f')) {
          deleteBackward();
          idx += 1;
          continue;
        }

        // Skip any other non-printable control characters
        const code = rest.charCodeAt(0);
        if (code < 32 || code === 127) {
          idx += 1;
          continue;
        }

        // Batch contiguous printable characters in this chunk
        let printableEnd = idx + 1;
        while (printableEnd < str.length) {
          const c = str.charCodeAt(printableEnd);
          if (c < 32 || c === 127) break;
          printableEnd++;
        }
        const chunk = str.slice(idx, printableEnd);
        const cur = bufferLines[cursorLine];
        bufferLines[cursorLine] = cur.slice(0, cursorCol) + chunk + cur.slice(cursorCol);
        cursorCol += chunk.length;
        updateActiveLine();
        idx = printableEnd;
      }
    };

    process.stdin.prependListener('data', onData);
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// PUBLIC API: readOpenCodePrompt
// ─────────────────────────────────────────────────────────────────────────────
export async function readOpenCodePrompt(options: OpenCodePromptOptions): Promise<string | null> {
  return readInlinePrompt(options);
}

// ─────────────────────────────────────────────────────────────────────────────
// expandOpenCodeMentions: @file, images, and URL auto-ingestion
// ─────────────────────────────────────────────────────────────────────────────
export async function expandOpenCodeMentions(rawPrompt: string, signal?: AbortSignal): Promise<{
  expandedPrompt: string;
  attachedFiles: string[];
  attachedImages: ImagePayload[];
}> {
  const attachedFiles: string[] = [];
  const attachedImages: ImagePayload[] = [];
  const contexts: string[] = [];

  if (signal?.aborted) {
    return { expandedPrompt: rawPrompt, attachedFiles, attachedImages };
  }

  const urlRegex = /(?:@)?(https?:\/\/[^\s"'<>]+)/g;
  const urlMatches = Array.from(rawPrompt.matchAll(urlRegex));
  const seenUrls = new Set<string>();

  for (const match of urlMatches) {
    if (signal?.aborted) break;
    const targetUrl = match[1].replace(/[.,;:!?)]+$/, '');
    if (!targetUrl || seenUrls.has(targetUrl)) continue;
    seenUrls.add(targetUrl);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 6000);
    const onAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    try {
      const res = await fetch(targetUrl, {
        signal: controller.signal,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) iubcli/2.0',
          Accept: 'text/html,application/xhtml+xml,application/json,text/plain;q=0.9',
        },
      });
      if (res.ok) {
        const contentType = res.headers.get('content-type') || '';
        const rawBody = await res.text();
        let clean = rawBody;
        if (!contentType.includes('application/json')) {
          clean = rawBody
            .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '')
            .replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, '')
            .replace(/<[^>]+>/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
        }
        const snippet = clean.slice(0, 15000);
        contexts.push(
          `\n--- [Attached Web Resource: ${targetUrl} (${snippet.length} chars)] ---\n` +
            snippet + '\n'
        );
        attachedFiles.push(`web:${targetUrl.slice(0, 45)}...`);
      }
    } catch {
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  if (signal?.aborted) {
    return { expandedPrompt: rawPrompt, attachedFiles, attachedImages };
  }

  const fileRegex = /(?:^|\s)@([a-zA-Z0-9_\-\.\/\\:]+)/g;
  const fileMatches = Array.from(rawPrompt.matchAll(fileRegex));
  const seenPaths = new Set<string>();

  for (const match of fileMatches) {
    if (signal?.aborted) break;
    const rawPath = match[1];
    if (rawPath.startsWith('http://') || rawPath.startsWith('https://')) continue;
    const resolvedPath = path.resolve(process.cwd(), rawPath);
    if (seenPaths.has(resolvedPath)) continue;
    try {
      if (!fs.existsSync(resolvedPath)) continue;
      seenPaths.add(resolvedPath);
      const stat = fs.statSync(resolvedPath);
      if (stat.isFile()) {
        if (isImageFile(resolvedPath)) {
          const imgPayload = loadImagePayload(resolvedPath);
          if (imgPayload) {
            attachedImages.push(imgPayload);
            attachedFiles.push(`@${rawPath}`);
            contexts.push(
              `\n--- [Attached Image: @${rawPath} (${(imgPayload.size / 1024).toFixed(1)} KB, ${imgPayload.mimeType})] ---`
            );
          }
        } else {
          try {
            let content = fs.readFileSync(resolvedPath, 'utf-8');
            const lineCount = content.split('\n').length;
            if (content.length > 60000)
              content = content.slice(0, 60000) + '\n\n... [Content truncated] ...';
            const ext = path.extname(resolvedPath).replace('.', '') || 'text';
            contexts.push(
              `\n--- [Attached Workspace File: @${rawPath} (${lineCount} lines, ${stat.size} bytes)] ---\n` +
                '```' + ext + '\n' + content + '\n```'
            );
            attachedFiles.push(`@${rawPath}`);
          } catch {}
        }
      } else if (stat.isDirectory()) {
        try {
          const files = fs.readdirSync(resolvedPath).slice(0, 40);
          contexts.push(
            `\n--- [Attached Directory Listing: @${rawPath}/ (${files.length} items)] ---\n` +
              files.join('\n') + '\n'
          );
          attachedFiles.push(`@${rawPath}/`);
        } catch {}
      }
    } catch {}
  }

  // Also auto-detect drag-and-dropped image files or direct image paths without @
  const rawImageRegex = /(?:^|\s)["']?([a-zA-Z]:[\\/][^\r\n"']+\.(?:png|jpg|jpeg|webp|gif|bmp)|(?:\.{1,2}[\\/]|[a-zA-Z0-9_\-]+[\\/])[^\r\n"']+\.(?:png|jpg|jpeg|webp|gif|bmp))["']?(?=\s|$)/gi;
  const rawImageMatches = Array.from(rawPrompt.matchAll(rawImageRegex));
  for (const m of rawImageMatches) {
    if (signal?.aborted) break;
    const rawPath = m[1].replace(/["']/g, '').trim();
    const resolvedPath = path.isAbsolute(rawPath) ? rawPath : path.resolve(process.cwd(), rawPath);
    if (fs.existsSync(resolvedPath) && !attachedImages.some(img => img.path === resolvedPath)) {
      const payload = loadImagePayload(resolvedPath);
      if (payload) {
        attachedImages.push(payload);
        const name = path.basename(resolvedPath);
        attachedFiles.push(`${name}`);
        contexts.push(
          `\n--- [Attached Image: ${name} (${(payload.size / 1024).toFixed(1)} KB, ${payload.mimeType})] ---`
        );
      }
    }
  }

  if (attachedFiles.length > 0) {
    console.log('');
    console.log(
      `${'  '}${c.brand('▌')} ${c.ink.bold('ingested')} ${c.dim(
        `${attachedFiles.length} item${attachedFiles.length === 1 ? '' : 's'}`
      )}`
    );
    console.log(`${'  '}${c.brand('▌')} ${c.muted(attachedFiles.join(', '))}`);
  }

  return {
    expandedPrompt: attachedFiles.length > 0
      ? rawPrompt + '\n\n' + contexts.join('\n')
      : rawPrompt,
    attachedFiles,
    attachedImages,
  };
}
