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
} from '../src/tools.js';
import { detectProjectContext } from '../src/detector.js';
import { sanitizeApiKeyInput, getAppVersion } from '../src/config.js';
import { IUBAgent } from '../src/agent.js';
import fs from 'node:fs';
import path from 'node:path';

async function testAll() {
  console.log('Testing tools...');

  // Enable auto approve for test
  safetySession.autoApproveAll = true;

  // 1. Test writeFile
  const testFilePath = 'temp-test/hello.txt';
  const writeRes = await writeFile(testFilePath, 'Hello IUB CLI from test!');
  console.log('writeFile result:', writeRes);
  if (!fs.existsSync(testFilePath)) {
    throw new Error('writeFile failed to create file');
  }

  // 2. Test editFile (surgical in-place replacement)
  const editRes = await editFile(testFilePath, 'Hello IUB CLI', 'Hello World');
  console.log('editFile result:', editRes);
  const updatedContent = await readFile(testFilePath);
  if (!updatedContent.includes('Hello World from test!')) {
    throw new Error('editFile failed to replace target text');
  }

  // 3. Test readFile
  const readRes = await readFile(testFilePath);
  console.log('readFile result:', readRes);
  if (!readRes.includes('Hello World from test!')) {
    throw new Error('readFile content mismatch');
  }

  // 4. Test listFiles
  const listRes = await listFiles('.');
  console.log('listFiles contains temp-test:', listRes.includes('temp-test/hello.txt'));
  if (!listRes.includes('temp-test/hello.txt')) {
    throw new Error('listFiles missing newly written file');
  }
  if (listRes.includes('node_modules/')) {
    throw new Error('listFiles should ignore node_modules');
  }

  // 5. Test grepSearch
  const grepRes = await grepSearch('Hello World', 'temp-test/*');
  console.log('grepSearch result:', grepRes);
  if (!grepRes.includes('Hello World from test!')) {
    throw new Error('grepSearch failed to find text in test file');
  }

  // 6. Test findFiles
  const findRes = await findFiles('*.txt');
  console.log('findFiles result:', findRes);
  if (!findRes.includes('hello.txt')) {
    throw new Error('findFiles failed to locate hello.txt');
  }

  // 7. Test detectProjectContext
  const ctx = detectProjectContext();
  console.log('detectProjectContext summary:', ctx.summary);
  if (!ctx.packageManager || !ctx.language) {
    throw new Error('detectProjectContext missing core properties');
  }

  // 8. Test runCommand
  const cmdRes = await runCommand('node -e "console.log(12345);"');
  console.log('runCommand result:', cmdRes);
  if (!cmdRes.includes('12345')) {
    throw new Error('runCommand output mismatch');
  }

  // 9. Test sequential one-by-one command execution
  const seqRes = await runCommand(
    'node -e "console.log(\'step1\');" && node -e "console.log(\'step2\');"'
  );
  console.log('sequential command result:', seqRes);
  if (!seqRes.includes('step1') || !seqRes.includes('step2')) {
    throw new Error('sequential execution failed');
  }

  // 10. Test executeTool in PLAN mode (should block edit_file and write_file)
  const { executeTool } = await import('../src/tools.js');
  const planBlockRes = await executeTool(
    'write_file',
    { filePath: 'temp-test/block.txt', content: 'test' },
    'plan'
  );
  console.log('planMode block result:', planBlockRes);
  if (!planBlockRes.includes('PLAN MODE')) {
    throw new Error('executeTool in PLAN mode did not block write_file');
  }
  const planEditBlockRes = await executeTool(
    'edit_file',
    { filePath: testFilePath, target: 'a', replacement: 'b' },
    'plan'
  );
  if (!planEditBlockRes.includes('PLAN MODE')) {
    throw new Error('executeTool in PLAN mode did not block edit_file');
  }
  const planPeerWriteBlock = await executeTool(
    'peer_call_tool',
    { peer: 'backend', tool: 'write_file', args: { filePath: 'x.txt', content: 'y' } },
    'plan'
  );
  if (!planPeerWriteBlock.includes('PLAN MODE')) {
    throw new Error('executeTool in PLAN mode did not block mutating peer_call_tool');
  }

  // 11. Test globToRegExp with special regex characters & extensions
  const tsGlob = globToRegExp('*.ts');
  if (!tsGlob.test('src/index.ts') || tsGlob.test('src/index.tsx')) {
    throw new Error('globToRegExp *.ts extension matching failed');
  }
  const bracketGlob = globToRegExp('[id].tsx');
  if (!bracketGlob.test('[id].tsx')) {
    throw new Error('globToRegExp bracket filename matching failed');
  }

  // 12. Test splitShellCommands with escaped quotes & brace blocks
  const splitEscaped = splitShellCommands('node -e "console.log(\\"a && b\\")" && echo ok');
  if (splitEscaped.length !== 2) {
    throw new Error(`splitShellCommands escaped quotes failed: ${JSON.stringify(splitEscaped)}`);
  }
  const splitBraces = splitShellCommands(
    'if ($true) { Write-Output 1; Write-Output 2 } && echo done'
  );
  if (splitBraces.length !== 2) {
    throw new Error(`splitShellCommands brace block failed: ${JSON.stringify(splitBraces)}`);
  }

  // 13. Test CRLF editFile preserves CRLF
  const crlfFile = 'temp-test/crlf.txt';
  await writeFile(crlfFile, 'line1\r\nline2\r\nline3\r\n');
  await editFile(crlfFile, 'line2', 'line2a\nline2b');
  const crlfRaw = fs.readFileSync(crlfFile, 'utf8');
  if (!crlfRaw.includes('line2a\r\nline2b\r\n')) {
    throw new Error('editFile failed to preserve CRLF line endings');
  }

  // 13b. Test mixed line endings: normalized match must not rewrite untouched lines
  const mixedFile = 'temp-test/mixed.txt';
  const mixedOriginal = 'keep1\r\nkeep2\nkeep3\r\ntargetA\r\ntargetB\r\n';
  await writeFile(mixedFile, mixedOriginal);
  await editFile(mixedFile, 'targetA\ntargetB', 'targetA2\ntargetB2');
  const mixedRaw = fs.readFileSync(mixedFile, 'utf8');
  const mixedExpected = 'keep1\r\nkeep2\nkeep3\r\ntargetA2\r\ntargetB2\r\n';
  if (mixedRaw !== mixedExpected) {
    throw new Error(
      `editFile rewrote unrelated line endings: expected ${JSON.stringify(mixedExpected)}, got ${JSON.stringify(mixedRaw)}`
    );
  }

  // 14. Test chained cd command directory tracking
  const cdSeqRes = await runCommand(
    'cd temp-test && node -e "console.log(require(\'path\').basename(process.cwd()))"'
  );
  if (!cdSeqRes.includes('temp-test')) {
    throw new Error(`chained cd failed to preserve directory: ${cdSeqRes}`);
  }

  // 15. Test detectProjectContext does not duplicate TypeScript
  if (ctx.summary.includes('TypeScript, TypeScript')) {
    throw new Error('detectProjectContext duplicated TypeScript in summary');
  }

  // 16. Test sanitizeApiKeyInput & getAppVersion
  if (sanitizeApiKeyInput('export GEMINI_API_KEY="AIzaTest123"') !== 'AIzaTest123') {
    throw new Error('sanitizeApiKeyInput failed');
  }
  const pkgJson = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8'));
  if (getAppVersion() !== pkgJson.version) {
    throw new Error(`getAppVersion mismatch: ${getAppVersion()} vs ${pkgJson.version}`);
  }

  // 17. Test IUBAgent updateConfig preserves history & custom Gemini model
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
  const statsAfterSwitch = agent.getHistoryStats();
  if (statsAfterSwitch.openAIMessageCount < 2) {
    throw new Error('IUBAgent.updateConfig wiped conversation history on provider switch');
  }

  // 18. Test workspace path confinement: traversal/absolute escapes must be rejected
  const outsideDir = path.dirname(process.cwd());
  const outsideFile = path.join(outsideDir, 'iubcli-path-escape-test.txt');

  const traversalRead = await readFile(path.join('..', 'iubcli-path-escape-test.txt'));
  if (!traversalRead.includes('outside the workspace boundary')) {
    throw new Error(`readFile did not reject ../ traversal: ${traversalRead}`);
  }

  const absoluteRead = await readFile(outsideFile);
  if (!absoluteRead.includes('outside the workspace boundary')) {
    throw new Error(`readFile did not reject absolute outside path: ${absoluteRead}`);
  }

  const outsideWrite = await writeFile(outsideFile, 'escaped!');
  if (!outsideWrite.includes('outside the workspace boundary') || fs.existsSync(outsideFile)) {
    throw new Error(`writeFile did not block traversal write: ${outsideWrite}`);
  }

  const outsideEdit = await editFile(path.join('..', 'package.json'), 'name', 'hacked');
  if (!outsideEdit.includes('outside the workspace boundary')) {
    throw new Error(`editFile did not reject ../ traversal: ${outsideEdit}`);
  }

  const outsideList = await listFiles('..');
  if (!outsideList.includes('outside the workspace boundary')) {
    throw new Error(`listFiles did not reject ../ traversal: ${outsideList}`);
  }

  const insideAbsoluteRead = await readFile(path.resolve('package.json'));
  if (!insideAbsoluteRead.includes('File content of')) {
    throw new Error(
      `readFile rejected a legitimate absolute path inside the workspace: ${insideAbsoluteRead}`
    );
  }

  // 19. Symlink escape attempts must be rejected (including dangling links)
  const linkPath = path.join('temp-test', 'escape-link');
  try {
    fs.mkdirSync('temp-test', { recursive: true });
    fs.symlinkSync(outsideDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    const linkRead = await readFile(path.join(linkPath, 'iubcli-symlink-test.txt'));
    if (!linkRead.includes('outside the workspace boundary')) {
      // On Windows a junction target may be resolved differently, but it must still be rejected
      if (!linkRead.includes('outside')) {
        throw new Error(`readFile did not reject symlink escape: ${linkRead}`);
      }
    }
    const linkWrite = await writeFile(path.join(linkPath, 'iubcli-symlink-write.txt'), 'escaped!');
    if (!linkWrite.includes('outside the workspace boundary') && !linkWrite.includes('outside')) {
      throw new Error(`writeFile did not reject symlink escape: ${linkWrite}`);
    }
    if (fs.existsSync(path.join(outsideDir, 'iubcli-symlink-write.txt'))) {
      throw new Error('writeFile wrote through symlink outside workspace');
    }
    fs.unlinkSync(linkPath);
  } catch (err: any) {
    // Skip if the OS denies symlink creation (e.g. Windows without dev privileges)
    if (!/privilege|EPERM|EACCES/i.test(String(err?.code || err?.message || ''))) {
      throw err;
    }
    try {
      fs.unlinkSync(linkPath);
    } catch {}
  }

  // 20. SSRF protection: loopback/private/link-local hosts must be blocked
  const mustBlock = [
    '127.0.0.1',
    '169.254.169.254',
    '10.0.0.1',
    '::1',
    '::ffff:127.0.0.1',
    '::7f00:1', // IPv4-compatible loopback (URL parsing of http://[::127.0.0.1]/)
    '64:ff9b::7f00:1', // NAT64-embedded loopback
    '2002:7f00:1::', // 6to4-embedded loopback
    '2001::1', // Teredo
    '2001:db8::1', // documentation range
  ];
  const mustAllow = ['8.8.8.8', '::ffff:8.8.8.8', '2606:4700:4700::1111', '2001:4860:4860::8888'];
  for (const addr of mustBlock) {
    if (isPrivateAddress(addr) !== true) {
      throw new Error(`isPrivateAddress should block ${addr}`);
    }
  }
  for (const addr of mustAllow) {
    if (isPrivateAddress(addr) !== false) {
      throw new Error(`isPrivateAddress should allow public ${addr}`);
    }
  }
  for (const blocked of [
    'http://127.0.0.1:1/',
    'http://localhost/',
    'http://169.254.169.254/latest/meta-data/',
    'http://[::1]/',
    'http://[::127.0.0.1]/',
    'http://[64:ff9b::7f00:1]/',
  ]) {
    const res = await fetchUrl(blocked);
    if (!res.startsWith('Error: Blocked URL')) {
      throw new Error(`fetchUrl did not block ${blocked}: ${res}`);
    }
  }

  // 21. ReDoS protection for grep_search
  if (!isPotentiallyUnsafeRegex('(a+)+$') || !isPotentiallyUnsafeRegex('(a|a)+')) {
    throw new Error('isPotentiallyUnsafeRegex missed a catastrophic pattern');
  }
  if (isPotentiallyUnsafeRegex('Hello World')) {
    throw new Error('isPotentiallyUnsafeRegex flagged a safe pattern');
  }
  const redosRes = await grepSearch('(a+)+$', '*.ts');
  if (!redosRes.startsWith('Error:') || !redosRes.includes('unsafe')) {
    throw new Error(`grepSearch did not reject unsafe regex: ${redosRes}`);
  }

  // 22. Secret-bearing dotfiles must be hidden and unreadable via workspace tools
  fs.mkdirSync('temp-test/.iubcli', { recursive: true });
  fs.writeFileSync('temp-test/.env', 'SECRET=should-not-leak');
  fs.writeFileSync('temp-test/.iubcli/mesh.token', 'token-should-not-leak');
  await writeFile('temp-test/.env.example', 'SECRET=placeholder');
  const secretRead = await readFile('temp-test/.env');
  if (!secretRead.includes('Refusing to read secret-bearing file')) {
    throw new Error(`readFile did not block .env: ${secretRead}`);
  }
  const secretTokenRead = await readFile('temp-test/.iubcli/mesh.token');
  if (!secretTokenRead.includes('Refusing to read secret-bearing file')) {
    throw new Error(`readFile did not block .iubcli/: ${secretTokenRead}`);
  }
  const secretWrite = await writeFile('temp-test/.env', 'overwritten');
  if (!secretWrite.includes('Refusing to modify secret-bearing file')) {
    throw new Error(`writeFile did not block .env: ${secretWrite}`);
  }
  const secretList = await listFiles('.');
  if (
    secretList.split('\n').some((line) => {
      const item = line.trim();
      return item === '- temp-test/.env' || item.includes('temp-test/.iubcli');
    })
  ) {
    throw new Error(`listFiles exposed secret dotfiles: ${secretList}`);
  }
  const templateRead = await readFile('temp-test/.env.example');
  if (!templateRead.includes('SECRET=placeholder')) {
    throw new Error(`readFile should allow .env.example template: ${templateRead}`);
  }

  // Clean up
  fs.rmSync('temp-test', { recursive: true, force: true });
  console.log('All tool tests passed successfully! ');
}

testAll().catch((err) => {
  console.error('Test failed:', err);
  process.exit(1);
});
