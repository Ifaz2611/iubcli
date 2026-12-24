import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  listFiles,
  readFile,
  writeFile,
  editFile,
  runCommand,
  grepSearch,
  findFiles,
  fetchUrl,
  isPotentiallyUnsafeRegex,
  isPrivateAddress,
  splitShellCommands,
  globToRegExp,
  safetySession,
  executeTool,
} from '../src/tools.js';
import { detectProjectContext } from '../src/detector.js';
import { sanitizeApiKeyInput, getAppVersion } from '../src/config.js';
import { IUBAgent } from '../src/agent.js';

describe('workspace tools', () => {
  beforeAll(() => {
    safetySession.autoApproveAll = true;
    fs.rmSync('temp-test', { recursive: true, force: true });
  });

  afterAll(() => {
    fs.rmSync('temp-test', { recursive: true, force: true });
  });

  it('writes, edits, and reads files including CRLF and mixed line endings', async () => {
    const testFilePath = 'temp-test/hello.txt';
    await writeFile(testFilePath, 'Hello IUB CLI from test!');
    expect(fs.existsSync(testFilePath)).toBe(true);

    await editFile(testFilePath, 'Hello IUB CLI', 'Hello World');
    expect(await readFile(testFilePath)).toContain('Hello World from test!');

    const crlfFile = 'temp-test/crlf.txt';
    await writeFile(crlfFile, 'line1\r\nline2\r\nline3\r\n');
    await editFile(crlfFile, 'line2', 'line2a\nline2b');
    expect(fs.readFileSync(crlfFile, 'utf8')).toContain('line2a\r\nline2b\r\n');

    const mixedFile = 'temp-test/mixed.txt';
    const mixedOriginal = 'keep1\r\nkeep2\nkeep3\r\ntargetA\r\ntargetB\r\n';
    await writeFile(mixedFile, mixedOriginal);
    await editFile(mixedFile, 'targetA\ntargetB', 'targetA2\ntargetB2');
    expect(fs.readFileSync(mixedFile, 'utf8')).toBe(
      'keep1\r\nkeep2\nkeep3\r\ntargetA2\r\ntargetB2\r\n'
    );
  });

  it('lists, greps, finds, and detects project context', async () => {
    const listRes = await listFiles('.');
    expect(listRes).toContain('temp-test/hello.txt');
    expect(listRes.includes('node_modules/')).toBe(false);

    const grepRes = await grepSearch('Hello World', 'temp-test/*');
    expect(grepRes).toContain('Hello World from test!');

    const findRes = await findFiles('*.txt');
    expect(findRes).toContain('hello.txt');

    const ctx = detectProjectContext();
    expect(ctx.packageManager).toBeTruthy();
    expect(ctx.language).toBeTruthy();
    expect(ctx.summary.includes('TypeScript, TypeScript')).toBe(false);
  });

  it('runs shell commands safely and sequentially', async () => {
    const cmdRes = await runCommand('node -e "console.log(12345);"');
    expect(cmdRes).toContain('12345');

    const seqRes = await runCommand(
      'node -e "console.log(\'step1\');" && node -e "console.log(\'step2\');"'
    );
    expect(seqRes).toContain('step1');
    expect(seqRes).toContain('step2');

    const cdSeqRes = await runCommand(
      'cd temp-test && node -e "console.log(require(\'path\').basename(process.cwd()))"'
    );
    expect(cdSeqRes).toContain('temp-test');
  });

  it('blocks mutating tools in PLAN mode', async () => {
    const planBlockRes = await executeTool(
      'write_file',
      { filePath: 'temp-test/block.txt', content: 'test' },
      'plan'
    );
    expect(planBlockRes).toContain('PLAN MODE');

    const planEditBlockRes = await executeTool(
      'edit_file',
      { filePath: 'temp-test/hello.txt', target: 'a', replacement: 'b' },
      'plan'
    );
    expect(planEditBlockRes).toContain('PLAN MODE');

    const planPeerWriteBlock = await executeTool(
      'peer_call_tool',
      { peer: 'backend', tool: 'write_file', args: { filePath: 'x.txt', content: 'y' } },
      'plan'
    );
    expect(planPeerWriteBlock).toContain('PLAN MODE');
  });

  it('handles glob and shell-command edge cases', () => {
    const tsGlob = globToRegExp('*.ts');
    expect(tsGlob.test('src/index.ts')).toBe(true);
    expect(tsGlob.test('src/index.tsx')).toBe(false);

    const bracketGlob = globToRegExp('[id].tsx');
    expect(bracketGlob.test('[id].tsx')).toBe(true);

    const splitEscaped = splitShellCommands('node -e "console.log(\\"a && b\\")" && echo ok');
    expect(splitEscaped).toHaveLength(2);

    const splitBraces = splitShellCommands(
      'if ($true) { Write-Output 1; Write-Output 2 } && echo done'
    );
    expect(splitBraces).toHaveLength(2);
  });

  it('sanitizes API keys, reports version, and preserves history on config switch', async () => {
    expect(sanitizeApiKeyInput('export GEMINI_API_KEY="AIzaTest123"')).toBe('AIzaTest123');

    const pkgJson = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8')
    );
    expect(getAppVersion()).toBe(pkgJson.version);

    const agent = new IUBAgent(
      { provider: 'gemini', apiKey: 'AIzaTestKey123456', model: 'gemini-custom-preview' },
      'build'
    );
    (agent as any).geminiContents.push({ role: 'user', parts: [{ text: 'hello' }] });
    agent.updateConfig({
      provider: 'openrouter',
      apiKey: 'sk-or-test-123456',
      model: 'openrouter/free',
      baseURL: 'https://openrouter.ai/api/v1',
    });
    expect(agent.getHistoryStats().openAIMessageCount).toBeGreaterThanOrEqual(2);
  });

  it('confines workspace paths to the workspace', async () => {
    const outsideDir = path.dirname(process.cwd());
    const outsideFile = path.join(outsideDir, 'iubcli-path-escape-test.txt');

    expect(await readFile(path.join('..', 'iubcli-path-escape-test.txt'))).toContain(
      'outside the workspace boundary'
    );
    expect(await readFile(outsideFile)).toContain('outside the workspace boundary');

    const outsideWrite = await writeFile(outsideFile, 'escaped!');
    expect(outsideWrite).toContain('outside the workspace boundary');
    expect(fs.existsSync(outsideFile)).toBe(false);

    expect(await editFile(path.join('..', 'package.json'), 'name', 'hacked')).toContain(
      'outside the workspace boundary'
    );
    expect(await listFiles('..')).toContain('outside the workspace boundary');
    expect(await readFile(path.resolve('package.json'))).toContain('File content of');
  });

  it('rejects symlink escapes from the workspace', async () => {
    const outsideDir = path.dirname(process.cwd());
    const linkPath = path.join('temp-test', 'escape-link');
    fs.mkdirSync('temp-test', { recursive: true });

    try {
      fs.symlinkSync(outsideDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    } catch (err: any) {
      if (/privilege|EPERM|EACCES/i.test(String(err?.code || err?.message || ''))) return;
      throw err;
    }

    try {
      const linkRead = await readFile(path.join(linkPath, 'iubcli-symlink-test.txt'));
      expect(linkRead).toContain('outside');

      const linkWrite = await writeFile(
        path.join(linkPath, 'iubcli-symlink-write.txt'),
        'escaped!'
      );
      expect(linkWrite).toContain('outside');
      expect(fs.existsSync(path.join(outsideDir, 'iubcli-symlink-write.txt'))).toBe(false);
    } finally {
      try {
        fs.unlinkSync(linkPath);
      } catch {}
    }
  });

  it('blocks SSRF targets while allowing public addresses', async () => {
    const mustBlock = [
      '127.0.0.1',
      '169.254.169.254',
      '10.0.0.1',
      '::1',
      '::ffff:127.0.0.1',
      '::7f00:1',
      '64:ff9b::7f00:1',
      '2002:7f00:1::',
      '2001::1',
      '2001:db8::1',
    ];
    const mustAllow = ['8.8.8.8', '::ffff:8.8.8.8', '2606:4700:4700::1111', '2001:4860:4860::8888'];

    for (const addr of mustBlock) {
      expect(isPrivateAddress(addr), addr).toBe(true);
    }
    for (const addr of mustAllow) {
      expect(isPrivateAddress(addr), addr).toBe(false);
    }
    for (const blocked of [
      'http://127.0.0.1:1/',
      'http://localhost/',
      'http://169.254.169.254/latest/meta-data/',
      'http://[::1]/',
      'http://[::127.0.0.1]/',
      'http://[64:ff9b::7f00:1]/',
    ]) {
      expect(await fetchUrl(blocked), blocked).toMatch(/^Error: Blocked URL/);
    }
  });

  it('rejects catastrophic regex patterns for grep_search', async () => {
    expect(isPotentiallyUnsafeRegex('(a+)+$')).toBe(true);
    expect(isPotentiallyUnsafeRegex('(a|a)+')).toBe(true);
    expect(isPotentiallyUnsafeRegex('Hello World')).toBe(false);

    const redosRes = await grepSearch('(a+)+$', '*.ts');
    expect(redosRes).toMatch(/^Error:/);
    expect(redosRes).toContain('unsafe');
  });

  it('hides and protects secret-bearing dotfiles', async () => {
    fs.mkdirSync('temp-test/.iubcli', { recursive: true });
    fs.writeFileSync('temp-test/.env', 'SECRET=should-not-leak');
    fs.writeFileSync('temp-test/.iubcli/mesh.token', 'token-should-not-leak');
    await writeFile('temp-test/.env.example', 'SECRET=placeholder');

    expect(await readFile('temp-test/.env')).toContain('Refusing to read secret-bearing file');
    expect(await readFile('temp-test/.iubcli/mesh.token')).toContain(
      'Refusing to read secret-bearing file'
    );
    expect(await writeFile('temp-test/.env', 'overwritten')).toContain(
      'Refusing to modify secret-bearing file'
    );

    const secretList = await listFiles('.');
    const exposed = secretList.split('\n').some((line) => {
      const item = line.trim();
      return item === '- temp-test/.env' || item.includes('temp-test/.iubcli');
    });
    expect(exposed).toBe(false);
    expect(await readFile('temp-test/.env.example')).toContain('SECRET=placeholder');
  });
});
