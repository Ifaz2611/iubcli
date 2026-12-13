import chalk from 'chalk';
import stringWidth from 'string-width';

/**
 * ─────────────────────────────────────────────────────────────────────────────
 * IUB CLI — "Prompt Glyph" design system
 * ─────────────────────────────────────────────────────────────────────────────
 * The interface is built from the same two marks as the project icon:
 * the chevron (`❯`) and the cursor block (`▰`). Everything else is a hairline,
 * a two-space margin, and one electric blue.
 *
 * Rules of the system:
 *   · no filled background badges, no ASCII art, no right-hand box borders
 *   · one accent colour (electric blue); warnings and errors are the only
 *     other hues, and they appear as text first, colour second
 *   · lowercase labels; weight and position carry hierarchy, not capitals
 *   · every block starts on a two-space margin and content hangs from a glyph
 */

export type Mode = 'build' | 'plan';

/** Icon-inspired palette, tuned for a dark terminal. */
export const c = {
  brand: chalk.hex('#5B6BFF'),
  brandSoft: chalk.hex('#9AA5FF'),
  ink: chalk.hex('#F4F5F9'),
  muted: chalk.hex('#A2A8BD'),
  dim: chalk.hex('#6F7590'),
  faint: chalk.hex('#454B63'),
  warn: chalk.hex('#FFB86B'),
  danger: chalk.hex('#FF6B7A'),
};

/** Glyphs. `mark` is the single stateful glyph shared by banner and prompt. */
export const g = {
  chevron: '❯',
  markBuild: '▰',
  markPlan: '▯',
  rail: '│',
  dot: '·',
  rule: '─',
  tick: '✓',
  cross: '✕',
  warn: '!',
  arrow: '→',
  bullet: '•',
  ellipsis: '…',
};

export const MARGIN = '  ';

export function accent(mode: Mode): (s: string) => string {
  return mode === 'build' ? c.brand : chalk.hex('#B9C0D6');
}

export function mark(mode: Mode): string {
  return mode === 'build' ? g.markBuild : g.markPlan;
}

/**
 * Visible width, ignoring ANSI escapes (string-width strips them).
 */
export function width(text: string): number {
  return stringWidth(text);
}

/**
 * ANSI-safe truncation. Keeps escape sequences intact and appends an ellipsis.
 */
export function clip(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return '';
  if (stringWidth(text) <= maxWidth) return text;
  const colored = text.includes('\x1b');
  const reset = colored ? '\x1b[0m' : '';
  const chars = Array.from(text);
  let visible = 0;
  let out = '';
  let i = 0;
  while (i < chars.length) {
    if (chars[i] === '\x1b') {
      const rest = chars.slice(i).join('');
      const m = rest.match(/^\x1b\[[0-9;]*[a-zA-Z]/);
      if (m) {
        out += m[0];
        i += Array.from(m[0]).length;
        continue;
      }
    }
    const ch = chars[i];
    const w = stringWidth(ch);
    if (visible + w > Math.max(0, maxWidth - 1)) {
      out += g.ellipsis + reset;
      break;
    }
    out += ch;
    visible += w;
    i++;
  }
  return out + (visible < stringWidth(text) ? reset : '');
}

/**
 * Left/right/centre pad to an exact visible width. Truncates first if needed.
 */
export function fit(text: string, target: number, align: 'left' | 'right' | 'center' = 'left'): string {
  if (target <= 0) return '';
  const clipped = clip(text, target);
  const pad = Math.max(0, target - stringWidth(clipped));
  if (align === 'right') return ' '.repeat(pad) + clipped;
  if (align === 'center') {
    const left = Math.floor(pad / 2);
    return ' '.repeat(left) + clipped + ' '.repeat(pad - left);
  }
  return clipped + ' '.repeat(pad);
}

/** A hairline. Never full-bleed edge to edge; it starts on the margin. */
export function rule(target: number, char = g.rule): string {
  return c.faint(char.repeat(Math.max(1, target)));
}

/** Page width: comfortable measure, never wider than the terminal. */
export function measure(max = 76): number {
  const cols = process.stdout.columns || 80;
  return Math.max(36, Math.min(cols - 4, max));
}

/** Key/value ledger row. */
export function kv(label: string, value: string, labelWidth = 11): string {
  return `${MARGIN}${c.dim(label.padEnd(labelWidth))} ${value}`;
}

/** Section heading with the state glyph. */
export function section(title: string, subtitle?: string): void {
  console.log('');
  console.log(`${MARGIN}${c.brand(g.markBuild)} ${c.ink.bold(title)}`);
  if (subtitle) console.log(`${MARGIN}  ${c.dim(subtitle)}`);
}

/** Smaller group label inside a section. */
export function group(title: string): void {
  console.log('');
  console.log(`${MARGIN}${c.dim(title)}`);
}

/** Inline tag used for capability and status notes. */
export function tag(text: string): string {
  return c.dim(text);
}

/** An indented note. */
export function note(text: string): string {
  return `${MARGIN}  ${c.dim(text)}`;
}

/**
 * Borderless ledger table. Header in dim, rule beneath it, rows in muted.
 * Column widths are visible-width based and never exceed the measure.
 */
export function renderTable(
  headers: string[],
  rows: string[][],
  widths: number[],
  options: { align?: Array<'left' | 'right'>; indent?: number } = {}
): string[] {
  const indent = options.indent ?? 2;
  const pad = ' '.repeat(indent);
  const gap = 2;

  // Scale the requested column widths down when the terminal is narrower than
  // the table, so the ledger never wraps or runs off the right edge.
  const columns = widths.slice();
  const room = Math.max(columns.length * 5, measure(110) - indent - gap * (columns.length - 1));
  const sum = columns.reduce((a, b) => a + b, 0);
  if (sum > room) {
    const scaled = columns.map((w) => Math.max(5, Math.floor((w / sum) * room)));
    let diff = room - scaled.reduce((a, b) => a + b, 0);
    let i = 0;
    while (diff !== 0 && i < 2000) {
      const idx = i % scaled.length;
      if (diff > 0) {
        scaled[idx]++;
        diff--;
      } else if (scaled[idx] > 5) {
        scaled[idx]--;
        diff++;
      }
      i++;
    }
    for (let j = 0; j < columns.length; j++) columns[j] = scaled[j];
  }

  const cells = (row: string[], styleHead: boolean): string => {
    const parts = row.map((cell, idx) => {
      const w = columns[idx] ?? 12;
      const align = options.align?.[idx] ?? 'left';
      const clipped = clip(cell, w);
      const text = styleHead ? c.dim(fit(clipped, w, align)) : c.muted(fit(clipped, w, align));
      return text;
    });
    return pad + parts.join(' '.repeat(gap)).trimEnd();
  };

  const total = columns.reduce((a, b) => a + b, 0) + gap * (columns.length - 1);
  return [
    cells(headers, true),
    pad + c.faint(g.rule.repeat(total)),
    ...rows.map((r) => cells(r, false)),
  ];
}

/** Wrap plain (uncoloured) text to a width. */
export function wrapText(text: string, maxWidth: number): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let line = '';
  for (const word of words) {
    const next = line ? `${line} ${word}` : word;
    if (stringWidth(next) <= maxWidth) {
      line = next;
    } else {
      if (line) lines.push(line);
      line = word;
    }
  }
  if (line) lines.push(line);
  return lines;
}

/** Indent every line of a block, preserving blank lines. */
export function indentBlock(text: string, indent: number): string {
  const pad = ' '.repeat(indent);
  return text
    .split('\n')
    .map((line) => (line.trim() ? pad + line : line))
    .join('\n');
}

/** Section header string without printing (used by reports). */
export function headingLine(title: string): string {
  return `${MARGIN}${c.brand(g.markBuild)} ${c.ink.bold(title)}`;
}
