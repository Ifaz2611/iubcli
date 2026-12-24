import { describe, expect, it } from 'vitest';
import stringWidth from 'string-width';
import chalk from 'chalk';
import {
  renderTopBorder,
  renderBottomBorder,
  renderContentLine,
  renderHintLine,
} from '../src/prompt.js';

const testWidths = [16, 20, 24, 32, 40, 44, 50, 60, 72, 80, 84, 96, 120];
const testModels = [
  'gemini-3.5-flash-lite',
  'openrouter/free',
  'meta-llama/llama-3.3-70b-instruct:free',
  'qwen-2.5-coder-32b',
];
const testModes: Array<'build' | 'plan'> = ['build', 'plan'];

describe('prompt box border alignment and closure', () => {
  it.each(testWidths)('renders every row at exactly %i columns', (width) => {
    for (const model of testModels) {
      for (const mode of testModes) {
        const isBuild = mode === 'build';
        const borderColor = isBuild ? chalk.hex('#00A3FF') : chalk.hex('#FFB300');

        const rows = {
          top: renderTopBorder(width, isBuild, model, borderColor),
          contentEmpty: renderContentLine(width, '', true, isBuild, borderColor),
          contentTyping: renderContentLine(
            width,
            'Create a simple Python calculator',
            true,
            isBuild,
            borderColor
          ),
          contentLong: renderContentLine(
            width,
            'A very long prompt that exceeds normal width by containing lots of words and arguments to test truncation',
            true,
            isBuild,
            borderColor
          ),
          hint: renderHintLine(
            width,
            'A• Shift+Enter: newline • /help for commands • ↑/↓: history',
            borderColor
          ),
          bottom: renderBottomBorder(width, borderColor),
        };

        for (const [name, row] of Object.entries(rows)) {
          expect(stringWidth(row), `width=${width} model=${model} mode=${mode} row=${name}`).toBe(
            width
          );
        }
      }
    }
  });
});
