import stringWidth from 'string-width';
import {
  renderTopBorder,
  renderBottomBorder,
  renderContentLine,
  renderHintLine,
} from '../src/prompt.js';
import { accent } from '../src/theme.js';

console.log('Testing prompt row alignment across multiple screen sizes...\n');

const testWidths = [50, 60, 72, 80, 84, 96, 120];
const testModels = [
  'gemini-3.5-flash-lite',
  'openrouter/free',
  'meta-llama/llama-3.3-70b-instruct:free',
  'qwen-2.5-coder-32b',
];
const testModes: Array<'build' | 'plan'> = ['build', 'plan'];

let totalTests = 0;
let passedTests = 0;

for (const width of testWidths) {
  for (const model of testModels) {
    for (const mode of testModes) {
      totalTests++;
      const isBuild = mode === 'build';
      const tone = accent(mode);

      const top = renderTopBorder(width, isBuild, model, tone, 'google gemini');
      const contentEmpty = renderContentLine(width, '', true, isBuild, tone);
      const contentTyping = renderContentLine(width, 'Create a simple Python calculator', true, isBuild, tone);
      const contentLong = renderContentLine(width, 'A very long prompt that exceeds normal width by containing lots of words and arguments to test truncation', true, isBuild, tone);
      const hint = renderHintLine(width, '· shift+enter: newline • /help for commands • ↑/↓: history', tone);
      const bottom = renderBottomBorder(width, tone);

      const widths = [top, contentEmpty, contentTyping, contentLong, hint, bottom].map((line) =>
        stringWidth(line)
      );

      if (widths.every((w) => w === width)) {
        passedTests++;
      } else {
        console.error(
          `FAIL at width ${width}, model ${model}, mode ${mode}: ` +
          `top=${widths[0]}, empty=${widths[1]}, typing=${widths[2]}, long=${widths[3]}, hint=${widths[4]}, bottom=${widths[5]}`
        );
        process.exit(1);
      }
    }
  }
}

console.log(`All ${passedTests}/${totalTests} prompt row width tests PASSED!`);
console.log('\nSample prompt rows (width 74, build):');
const sampleTone = accent('build');
console.log(renderTopBorder(74, true, 'gemini-3.5-flash-lite', sampleTone, 'google gemini'));
console.log(renderContentLine(74, 'Create a simple Python calculator in this folder', true, true, sampleTone));
console.log(renderHintLine(74, '· shift+enter: newline • /help for commands • ↑/↓: history', sampleTone));
console.log(renderBottomBorder(74, sampleTone));
console.log('\nSample prompt rows (width 60, plan):');
const planTone = accent('plan');
console.log(renderTopBorder(60, false, 'qwen-2.5-coder-32b', planTone, 'local ollama'));
console.log(renderContentLine(60, 'Review system architecture', true, false, planTone));
console.log(renderHintLine(60, '· shift+enter: newline • /help', planTone));
console.log(renderBottomBorder(60, planTone));
