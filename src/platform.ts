import { isTermux } from './image.js';

let _mobileModeForced = false;

/**
 * Forces (or releases) compact mobile layout via the --mobile CLI flag.
 */
export function setMobileMode(enabled: boolean): void {
  _mobileModeForced = enabled;
}

export function isMobileModeForced(): boolean {
  return _mobileModeForced;
}

function terminalColumns(): number {
  const cols = process.stdout.columns;
  return cols && Number.isFinite(cols) && cols > 0 ? cols : 80;
}

/**
 * Compact layout is enabled when:
 * - the user passed --mobile,
 * - running in Termux on a phone, or
 * - the terminal is narrower than ~72 columns.
 */
export function isCompactLayout(): boolean {
  if (_mobileModeForced) return true;
  if (isTermux()) return true;
  return terminalColumns() < 72;
}

/**
 * Human-readable platform string, with Termux/Android detection for doctor/version output.
 */
export function describePlatform(): string {
  if (isTermux()) {
    return `termux (android/${process.arch})`;
  }
  return `${process.platform} (${process.arch})`;
}
