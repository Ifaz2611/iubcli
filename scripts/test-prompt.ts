import {
  readOpenCodePrompt,
  interactiveSelect,
  expandOpenCodeMentions,
  stripTerminalEscapes,
} from '../src/prompt.js';
import { askToolConfirmation } from '../src/ui.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Regression tests for the interactive prompt input handling.
 *
 * A normal Enter key press arrives as either CR (`\r`) or bare LF (`\n`)
 * depending on the terminal. Both must submit the prompt. Shift+Enter
 * escape sequences must still insert a newline instead of submitting.
 *
 * Run with: npx tsx scripts/test-prompt.ts
 */

const stdin: any = process.stdin;
const stdout: any = process.stdout;

let failures = 0;

const originalStdoutWrite = process.stdout.write.bind(process.stdout);

function check(name: string, ok: boolean, detail?: unknown): void {
  originalStdoutWrite(`${ok ? 'PASS' : 'FAIL'} - ${name}\n`);
  if (!ok) {
    failures++;
    if (detail !== undefined) {
      originalStdoutWrite(
        `        ${typeof detail === 'string' ? detail : JSON.stringify(detail)}\n`
      );
    }
  }
}

type PromptCase = {
  name: string;
  keys: string[];
  expected: string;
};

const cases: PromptCase[] = [
  {
    name: 'bare LF (Enter) submits the prompt',
    keys: ['hello world', '\n'],
    expected: 'hello world',
  },
  {
    name: 'CR (Enter) submits the prompt',
    keys: ['hello world', '\r'],
    expected: 'hello world',
  },
  {
    name: 'Shift+Enter inserts a newline before submitting',
    keys: ['line one', '\x1b[13;2u', 'line two', '\n'],
    expected: 'line one\nline two',
  },
  {
    name: 'Termux extra keys: Ctrl+U / Ctrl+A / Ctrl+E edit the input buffer',
    keys: ['junk', '\x15', 'abc', '\x01', 'X', '\x05', 'Y', '\r'],
    expected: 'XabcY',
  },
  {
    name: 'Termux arrows: SS3 left/right navigate the input buffer',
    keys: ['abc', '\x1bOD', 'X', '\x1bOC', 'Y', '\r'],
    expected: 'abXcY',
  },
  {
    name: 'Termux Tab key inserts spacing inside a non-empty prompt',
    keys: ['hi', '\t', 'there', '\n'],
    expected: 'hi  there',
  },
  {
    name: 'Bracketed paste strips terminal escape/control sequences',
    keys: ['\x1b[200~safe\x1b]52;c;ZXZpbA==\x07 text\x00\x1b[31m!\x1b[201~', '\n'],
    expected: 'safe text!',
  },
];

async function runCase(testCase: PromptCase): Promise<void> {
  const promptPromise = readOpenCodePrompt({
    mode: 'build',
    model: 'test-model',
    provider: 'test',
  });

  // Feed keys on the next tick so the prompt has attached its listeners.
  setTimeout(() => {
    for (const key of testCase.keys) {
      stdin.emit('data', Buffer.from(key, 'utf-8'));
    }
  }, 10);

  const timeout = new Promise<never>((_, reject) =>
    setTimeout(() => reject(new Error('prompt did not resolve within 1000ms')), 1000)
  );

  try {
    const result = await Promise.race([promptPromise, timeout]);
    check(testCase.name, result === testCase.expected, {
      expected: testCase.expected,
      actual: result,
    });
  } catch (err: any) {
    check(testCase.name, false, err.message);
  }
}

type SelectCase = {
  name: string;
  chunks: Array<{ data: string; delayMs?: number }>;
  expected: 'yes' | 'all' | 'no' | null;
  useToolConfirmation?: boolean;
};

const selectCases: SelectCase[] = [
  {
    name: 'interactiveSelect: standard Down arrow selects Yes to ALL',
    chunks: [{ data: '\x1b[B' }, { data: '\r' }],
    expected: 'all',
  },
  {
    name: 'interactiveSelect: SS3 Down arrow (\\x1bOB) selects Yes to ALL',
    chunks: [{ data: '\x1bOB' }, { data: '\r' }],
    expected: 'all',
  },
  {
    name: 'interactiveSelect: modified/Kitty CSI Down arrow (\\x1b[1;2B / \\x1b[1;65B) selects Yes to ALL',
    chunks: [{ data: '\x1b[1;65B' }, { data: '\x1b[13u' }],
    expected: 'all',
  },
  {
    name: 'interactiveSelect: split escape sequence (\\x1b then [B) selects Yes to ALL instead of cancelling',
    chunks: [{ data: '\x1b' }, { data: '[B', delayMs: 12 }, { data: '\r', delayMs: 12 }],
    expected: 'all',
  },
  {
    name: 'interactiveSelect: win32-input-mode Down key-down + key-up + Enter selects Yes to ALL',
    chunks: [
      { data: '\x1b[40;80;0;1;0;1_' },
      { data: '\x1b[40;80;0;0;0;1_' },
      { data: '\x1b[13;28;13;1;0;1_' },
    ],
    expected: 'all',
  },
  {
    name: 'interactiveSelect: Right/Left arrows navigate options without cancelling',
    chunks: [{ data: '\x1bOC' }, { data: '\x1bOC' }, { data: '\x1bOD' }, { data: '\r' }],
    expected: 'all',
  },
  {
    name: 'interactiveSelect: lone Escape cancels cleanly after timeout',
    chunks: [{ data: '\x1b' }],
    expected: null,
  },
  {
    name: 'askToolConfirmation: Down arrow + Enter approves ALL actions',
    chunks: [{ data: '\x1b[B' }, { data: '\n' }],
    expected: 'all',
    useToolConfirmation: true,
  },
  {
    name: 'interactiveSelect: win32-input-mode omitted zero fields selects Yes to ALL',
    chunks: [{ data: '\x1b[40;80;;1;;_' }, { data: '\r' }],
    expected: 'all',
  },
  {
    name: 'interactiveSelect: win32-input-mode short omitted fields + numpad arrow selects No',
    chunks: [{ data: '\x1b[40;80;0;1_' }, { data: '\x1b[98;80;0;1;0;1_' }, { data: '\r' }],
    expected: 'no',
  },
  {
    name: 'interactiveSelect: Kitty key-release (:3) does not double-advance cursor',
    chunks: [{ data: '\x1b[1;1:1B' }, { data: '\x1b[1;1:3B' }, { data: '\r' }],
    expected: 'all',
  },
];

async function runSelectCase(testCase: SelectCase): Promise<void> {
  const selectPromise = testCase.useToolConfirmation
    ? askToolConfirmation('write_file', 'Create temp.txt')
    : interactiveSelect<'yes' | 'all' | 'no'>({
        message: 'Allow IUB CLI to execute this action?',
        options: [
          { value: 'yes', label: 'Yes, execute this action' },
          { value: 'all', label: 'Yes to ALL actions (Auto-approve for this session)' },
          { value: 'no', label: 'No, cancel / reject this action' },
        ],
      });

  let elapsed = 10;
  for (const chunk of testCase.chunks) {
    elapsed += chunk.delayMs ?? 2;
    const at = elapsed;
    setTimeout(() => {
      stdin.emit('data', Buffer.from(chunk.data, 'utf-8'));
    }, at);
  }

  const timeout = new Promise<never>((_, reject) =>
    setTimeout(() => reject(new Error('select did not resolve within 1000ms')), 1000)
  );

  try {
    const result = await Promise.race([selectPromise, timeout]);
    check(testCase.name, result === testCase.expected, {
      expected: testCase.expected,
      actual: result,
    });
  } catch (err: any) {
    check(testCase.name, false, err.message);
  }
}

async function main(): Promise<void> {
  const saved = {
    stdinTTY: stdin.isTTY,
    stdinIsRaw: stdin.isRaw,
    stdinSetRawMode: stdin.setRawMode,
    stdinResume: stdin.resume,
    stdoutColumns: stdout.columns,
    stdoutRows: stdout.rows,
    stdoutWrite: stdout.write,
    consoleLog: console.log,
  };

  Object.defineProperty(stdin, 'isTTY', { value: true, configurable: true });
  Object.defineProperty(stdin, 'isRaw', { value: false, writable: true, configurable: true });
  stdin.setRawMode = () => {};
  stdin.resume = () => stdin;
  stdout.columns = 80;
  stdout.rows = 30;
  // Suppress the interactive box rendering so test output stays readable.
  stdout.write = () => true;

  try {
    for (const testCase of cases) {
      await runCase(testCase);
    }
    for (const selectCase of selectCases) {
      if (selectCase.useToolConfirmation) {
        console.log = () => {};
      }
      await runSelectCase(selectCase);
      console.log = saved.consoleLog;
    }

    // Verify askToolConfirmation re-applies raw mode even when stdin was already raw
    // (e.g. while attachEscapeListener is active during agent execution).
    const rawTransitions: boolean[] = [];
    stdin.isRaw = true;
    stdin.setRawMode = (mode: boolean) => {
      rawTransitions.push(mode);
      stdin.isRaw = mode;
    };
    console.log = () => {};
    await runSelectCase({
      name: 'askToolConfirmation: re-applies raw mode when already raw and navigates with Down arrow',
      chunks: [{ data: '\x1b[B' }, { data: '\r' }],
      expected: 'all',
      useToolConfirmation: true,
    });
    console.log = saved.consoleLog;
    check(
      'askToolConfirmation cycles setRawMode(false) -> setRawMode(true) when already raw',
      rawTransitions.length === 2 &&
        rawTransitions[0] === false &&
        rawTransitions[1] === true &&
        stdin.isRaw === true,
      { rawTransitions, isRaw: stdin.isRaw }
    );

    // Untrusted text sanitization for terminal escapes (OSC/CSI/C0/C1 controls).
    const stripped = stripTerminalEscapes(
      'a\x1b]52;c;ZWV2aWw=\x07b\x1b[31mc\x1b[0md\u009be\x00\t\nf'
    );
    check(
      'stripTerminalEscapes removes OSC/CSI/C0/C1 controls but keeps newline/tab',
      stripped === 'abcde\t\nf',
      { actual: stripped }
    );

    // @-mention non-image reads must be confined to the workspace, and URL
    // auto-ingestion must not bypass SSRF protections.
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'iubcli-mention-'));
    const outsideFile = path.join(outsideDir, 'secret.txt');
    fs.writeFileSync(outsideFile, 'TOP_SECRET_OUTSIDE_WORKSPACE', 'utf8');
    try {
      const mentionResult = await expandOpenCodeMentions(`read @${outsideFile} and @${outsideDir}`);
      check(
        '@-mention file/directory reads outside workspace are ignored',
        mentionResult.attachedFiles.length === 0 &&
          !mentionResult.expandedPrompt.includes('TOP_SECRET_OUTSIDE_WORKSPACE') &&
          !mentionResult.expandedPrompt.includes('Attached Directory Listing'),
        {
          attachedFiles: mentionResult.attachedFiles,
          expandedLength: mentionResult.expandedPrompt.length,
        }
      );

      const ssrfResult = await expandOpenCodeMentions('fetch http://127.0.0.1:1/secret');
      check(
        'URL auto-ingestion blocks loopback/private SSRF targets',
        ssrfResult.attachedFiles.length === 0 &&
          !ssrfResult.expandedPrompt.includes('Attached Web Resource'),
        { attachedFiles: ssrfResult.attachedFiles }
      );
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  } finally {
    console.log = saved.consoleLog;
    Object.defineProperty(stdin, 'isTTY', { value: saved.stdinTTY, configurable: true });
    Object.defineProperty(stdin, 'isRaw', {
      value: saved.stdinIsRaw,
      writable: true,
      configurable: true,
    });
    stdin.setRawMode = saved.stdinSetRawMode;
    stdin.resume = saved.stdinResume;
    stdout.columns = saved.stdoutColumns;
    stdout.rows = saved.stdoutRows;
    stdout.write = saved.stdoutWrite;
  }

  if (failures === 0) {
    console.log('\nAll prompt input regression tests passed!');
  } else {
    console.error(`\n${failures} prompt regression test(s) failed.`);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('Prompt regression test crashed:', err);
  process.exitCode = 1;
});
