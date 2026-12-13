import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { Type } from '@google/genai';
import { askToolConfirmation, renderToolCall, renderToolResult } from './ui.js';
import { MeshNode } from './mesh.js';
import { c, g } from './theme.js';

// Active mesh node for cross-instance communication
let activeMeshNode: MeshNode | null = null;

export function setActiveMeshNode(node: MeshNode | null): void {
  activeMeshNode = node;
}

export function getActiveMeshNode(): MeshNode | null {
  return activeMeshNode;
}

export interface SafetySession {
  autoApproveAll: boolean;
}

// Global session safety state
export const safetySession: SafetySession = {
  autoApproveAll: false,
};

export interface FileChangeRecord {
  filePath: string;
  isNew: boolean;
  previousContent: string | null;
  newContent: string;
  timestamp: Date;
}

// Track file modifications in the current session (OpenCode style)
export const sessionFileHistory: FileChangeRecord[] = [];

/**
 * Get all files modified or created during the active session.
 */
export function getSessionChanges(): FileChangeRecord[] {
  return [...sessionFileHistory];
}

/**
 * Revert the most recent file change made in this session (OpenCode /undo).
 */
export function undoLastChange(): { success: boolean; message: string } {
  if (sessionFileHistory.length === 0) {
    return { success: false, message: 'No file changes recorded in this session to undo.' };
  }

  const lastChange = sessionFileHistory.pop()!;
  const resolved = resolveWorkspacePath(lastChange.filePath);
  if (!resolved.ok) {
    return { success: false, message: resolved.error };
  }
  const targetFile = resolved.path;

  try {
    if (lastChange.isNew) {
      if (fs.existsSync(targetFile)) {
        fs.unlinkSync(targetFile);
        return {
          success: true,
          message: `Undid creation of "${lastChange.filePath}" (file removed).`,
        };
      }
    } else {
      if (lastChange.previousContent !== null) {
        fs.writeFileSync(targetFile, lastChange.previousContent, 'utf8');
        return {
          success: true,
          message: `Reverted "${lastChange.filePath}" to its previous version (${lastChange.previousContent.length} bytes).`,
        };
      }
    }
    return { success: true, message: `Reverted "${lastChange.filePath}".` };
  } catch (err: any) {
    return { success: false, message: `Failed to undo "${lastChange.filePath}": ${err.message}` };
  }
}

const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  '.next',
  '.turbo',
  '.cache',
  'dist',
  'build',
  'coverage',
  '.vscode',
  '.idea',
]);

type WorkspacePathResult =
  | { ok: true; path: string; root: string }
  | { ok: false; error: string };

/**
 * Confines a user/model-supplied path to the current workspace.
 *
 * Rejects `..` traversal and absolute paths that point outside `process.cwd()`.
 * Existing symlinks are resolved so a link inside the workspace cannot be used
 * to escape it. For paths that do not exist yet, the nearest existing ancestor
 * is resolved and the remaining segments are appended before the boundary check.
 */
function resolveWorkspacePath(input: string): WorkspacePathResult {
  const rootDir = path.resolve(process.cwd());

  if (typeof input !== 'string' || !input.trim() || input.includes('\0')) {
    return { ok: false, error: 'Error: Missing, empty, or invalid "filePath" argument.' };
  }

  const absolute = path.resolve(rootDir, input);
  const outsideError = `Error: Path "${input}" is outside the workspace boundary. File tools are restricted to "${rootDir}".`;

  if (!isPathWithin(rootDir, absolute)) {
    return { ok: false, error: outsideError };
  }

  // Resolve symlinks so a link inside the workspace cannot reach outside it.
  let probe = absolute;
  const tail: string[] = [];
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    tail.unshift(path.basename(probe));
    probe = parent;
  }

  const realRoot = realPathOrSelf(rootDir);
  const realProbe = realPathOrSelf(probe);
  const realTarget = tail.length > 0 ? path.join(realProbe, ...tail) : realProbe;

  if (!isPathWithin(realRoot, realTarget)) {
    return { ok: false, error: outsideError };
  }

  return { ok: true, path: absolute, root: rootDir };
}

function isPathWithin(rootDir: string, targetPath: string): boolean {
  const rel = path.relative(rootDir, targetPath);
  if (rel === '') return true;
  if (path.isAbsolute(rel)) return false;
  return rel !== '..' && !rel.startsWith('..' + path.sep);
}

function realPathOrSelf(targetPath: string): string {
  try {
    return fs.realpathSync.native(targetPath);
  } catch {
    try {
      return fs.realpathSync(targetPath);
    } catch {
      return targetPath;
    }
  }
}

/**
 * 1. list_files: List files/folders in the current workspace
 */
export async function listFiles(dirPath = '.'): Promise<string> {
  const resolved = resolveWorkspacePath(dirPath);
  if (!resolved.ok) return resolved.error;

  const rootDir = resolved.root;
  const targetDir = resolved.path;

  if (!fs.existsSync(targetDir)) {
    return `Error: Directory "${dirPath}" does not exist.`;
  }

  const stat = fs.statSync(targetDir);
  if (!stat.isDirectory()) {
    return `Error: "${dirPath}" is not a directory.`;
  }

  const results: string[] = [];

  function scan(currentPath: string, depth = 0) {
    if (depth > 6) return; // Prevent excessive recursion depth

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(currentPath, { withFileTypes: true });
    } catch {
      return; // Skip unreadable directories instead of aborting the whole listing
    }
    for (const entry of entries) {
      if (IGNORED_DIRS.has(entry.name) || entry.name.startsWith('.git')) {
        continue;
      }

      const fullPath = path.join(currentPath, entry.name);
      const relPath = path.relative(rootDir, fullPath).replace(/\\/g, '/');

      if (entry.isDirectory()) {
        results.push(relPath + '/');
        scan(fullPath, depth + 1);
      } else {
        results.push(relPath);
      }
    }
  }

  scan(targetDir);

  if (results.length === 0) {
    return `Directory is empty (or only contains ignored files like node_modules/.git).`;
  }

  return `Workspace files in "${dirPath}":\n` + results.map((f) => `- ${f}`).join('\n');
}

/**
 * 2. read_file: Read file content
 */
export async function readFile(filePath: string): Promise<string> {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    return 'Error: Missing or invalid "filePath" argument.';
  }
  const resolved = resolveWorkspacePath(filePath);
  if (!resolved.ok) return resolved.error;
  const targetFile = resolved.path;

  if (!fs.existsSync(targetFile)) {
    return `Error: File "${filePath}" does not exist.`;
  }

  const stat = fs.statSync(targetFile);
  if (stat.isDirectory()) {
    return `Error: "${filePath}" is a directory, not a file. Use list_files instead.`;
  }

  try {
    const content = fs.readFileSync(targetFile, 'utf8');
    if (content.length > 50000) {
      const truncated = content.slice(0, 50000);
      return `File content of "${filePath}" (truncated to first 50KB):\n\n${truncated}\n\n[Warning: File content truncated due to size]`;
    }
    return `File content of "${filePath}":\n\n${content}`;
  } catch (error: any) {
    return `Error reading file "${filePath}": ${error.message}`;
  }
}

/**
 * 3. write_file: Write or update a file (with safety confirmation)
 */
export async function writeFile(filePath: string, content: string, signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) {
    return 'Action cancelled by user (Escape key pressed).';
  }
  if (typeof filePath !== 'string' || !filePath.trim()) {
    return 'Error: Missing or invalid "filePath" argument.';
  }
  if (typeof content !== 'string') {
    return `Error: Missing or invalid "content" string for "${filePath}".`;
  }
  const resolved = resolveWorkspacePath(filePath);
  if (!resolved.ok) return resolved.error;
  const rootDir = resolved.root;
  const targetFile = resolved.path;
  const dirName = path.dirname(targetFile);

  // Safety confirmation check
  if (!safetySession.autoApproveAll) {
    const lineCount = content.split('\n').length;
    const exists = fs.existsSync(targetFile);
    const summary =
      `${exists ? c.warn('update') : c.brand('create')} ${c.ink(filePath)}\n` +
      `${c.dim('size')} ${c.muted(`${content.length} bytes ${g.dot} ${lineCount} lines`)}\n` +
      `${c.dim('preview')}\n` +
      c.faint(content.split('\n').slice(0, 5).join('\n'));

    const decision = await askToolConfirmation('write_file', summary);

    if (decision === 'no') {
      return `Action rejected: User declined writing to "${filePath}".`;
    } else if (decision === 'all') {
      safetySession.autoApproveAll = true;
      console.log(`  ${c.brand(g.tick)} ${c.dim('auto-approve on for this session')}`);
    }
  }

  try {
    const isNew = !fs.existsSync(targetFile);
    const previousContent = isNew ? null : fs.readFileSync(targetFile, 'utf8');

    if (!fs.existsSync(dirName)) {
      fs.mkdirSync(dirName, { recursive: true });
    }
    fs.writeFileSync(targetFile, content, 'utf8');

    sessionFileHistory.push({
      filePath: path.relative(rootDir, targetFile).replace(/\\/g, '/'),
      isNew,
      previousContent,
      newContent: content,
      timestamp: new Date(),
    });

    return `Successfully wrote to "${filePath}" (${content.length} bytes).`;
  } catch (error: any) {
    return `Error writing file "${filePath}": ${error.message}`;
  }
}

/**
 * 3b. edit_file: Surgically edits an existing file by replacing a unique target text block.
 * Avoids rewriting entire large files, handles CRLF/LF differences cleanly, and tracks reversible session history.
 */
export async function editFile(
  filePath: string,
  target: string,
  replacement: string,
  signal?: AbortSignal
): Promise<string> {
  if (signal?.aborted) {
    return 'Action cancelled by user (Escape key pressed).';
  }
  if (typeof filePath !== 'string' || !filePath.trim()) {
    return 'Error: Missing or invalid "filePath" argument.';
  }
  if (typeof target !== 'string' || typeof replacement !== 'string') {
    return `Error: Missing "target" or "replacement" string for "${filePath}".`;
  }
  if (target.length === 0) {
    return `Error: "target" cannot be empty. Provide exact lines to replace or use write_file.`;
  }

  const resolved = resolveWorkspacePath(filePath);
  if (!resolved.ok) return resolved.error;
  const rootDir = resolved.root;
  const targetFile = resolved.path;

  if (!fs.existsSync(targetFile)) {
    return `Error: File "${filePath}" does not exist. Use write_file to create new files.`;
  }

  const stat = fs.statSync(targetFile);
  if (!stat.isFile()) {
    return `Error: "${filePath}" is a directory, not a file.`;
  }

  const content = fs.readFileSync(targetFile, 'utf8');

  let effectiveTarget = target;
  let effectiveReplacement = replacement;
  let searchContent = content;
  let matchStart = -1;
  let matchEnd = -1;

  if (content.includes(target)) {
    matchStart = content.indexOf(target);
    matchEnd = matchStart + target.length;
  } else {
    // Retry matching with normalized LF line endings (handles Windows CRLF files edited with LF prompts)
    const contentLF = content.replace(/\r\n/g, '\n');
    const targetLF = target.replace(/\r\n/g, '\n');
    if (!contentLF.includes(targetLF)) {
      return `Error: Target string not found in "${filePath}". Please use read_file first to verify the exact lines and whitespace before calling edit_file.`;
    }

    searchContent = contentLF;
    effectiveTarget = targetLF;

    // Map normalized LF offsets back to the original file so only the matched
    // region is rewritten and untouched lines keep their original endings.
    const indexMap: number[] = [];
    for (let i = 0; i < content.length; i++) {
      if (content[i] === '\r' && content[i + 1] === '\n') {
        indexMap.push(i);
        i++; // Skip the LF of the CRLF pair
      } else {
        indexMap.push(i);
      }
    }
    indexMap.push(content.length); // Sentinel for matches ending at EOF

    const normalizedMatch = contentLF.indexOf(targetLF);
    matchStart = indexMap[normalizedMatch];
    matchEnd = indexMap[normalizedMatch + targetLF.length];
  }

  // Check for uniqueness
  const occurrences = searchContent.split(effectiveTarget).length - 1;
  if (occurrences > 1) {
    return `Warning: Target string matches ${occurrences} times in "${filePath}". Please include more surrounding context lines in 'target' so it matches uniquely.`;
  }

  // Ask confirmation if auto-approve is disabled
  if (!safetySession.autoApproveAll) {
    const summary =
      `${c.warn('edit')} ${c.ink(filePath)}\n` +
      `${c.dim('replace')} ${c.muted(`${effectiveTarget.split('\n').length} lines ${g.dot} ${effectiveTarget.length} bytes`)}\n` +
      `${c.dim('with')}    ${c.muted(`${effectiveReplacement.split('\n').length} lines ${g.dot} ${effectiveReplacement.length} bytes`)}`;

    const decision = await askToolConfirmation('edit_file', summary);
    if (decision === 'no') {
      return `Action rejected: User declined editing "${filePath}".`;
    } else if (decision === 'all') {
      safetySession.autoApproveAll = true;
      console.log(`  ${c.brand(g.tick)} ${c.dim('auto-approve on for this session')}`);
    }
  }

  // Match the line ending of the edited region, falling back to the file's
  // dominant ending for new lines. Untouched lines are never rewritten.
  const crlfCount = (content.match(/\r\n/g) || []).length;
  const loneLfCount = (content.match(/\n/g) || []).length - crlfCount;
  const fileEol = crlfCount > loneLfCount ? '\r\n' : '\n';
  const matchedRegion = content.slice(matchStart, matchEnd);
  const regionEol = matchedRegion.includes('\r\n') ? '\r\n' : matchedRegion.includes('\n') ? '\n' : fileEol;

  // Perform literal replacement without $-pattern expansion
  if (effectiveReplacement.includes('\n')) {
    effectiveReplacement = effectiveReplacement.replace(/\r\n|\n/g, regionEol);
  }

  const updatedContent =
    content.slice(0, matchStart) +
    effectiveReplacement +
    content.slice(matchEnd);

  // Track session history for /undo and /diff
  sessionFileHistory.push({
    filePath: path.relative(rootDir, targetFile).replace(/\\/g, '/'),
    isNew: false,
    previousContent: content,
    newContent: updatedContent,
    timestamp: new Date(),
  });

  fs.writeFileSync(targetFile, updatedContent, 'utf8');

  const beforeLines = effectiveTarget.split('\n').length;
  const afterLines = effectiveReplacement.split('\n').length;
  return `Successfully edited "${filePath}" (surgically replaced ${beforeLines} line(s) with ${afterLines} line(s)).`;
}

// Mutex to ensure commands execute strictly ONE BY ONE sequentially
let commandExecutionMutex = Promise.resolve();

/**
 * 4. run_command: Run a shell command non-interactively and strictly ONE BY ONE.
 * Guarantees that multiple commands never run at the same time, avoiding lengthy timeouts.
 */
export async function runCommand(command: string, signal?: AbortSignal): Promise<string> {
  if (typeof command !== 'string' || !command.trim()) {
    return 'Error: Missing or invalid "command" string.';
  }
  // Wait for any active command to complete so execution is strictly continuous and sequential
  const prevLock = commandExecutionMutex;
  let release: () => void = () => {};
  commandExecutionMutex = new Promise((resolve) => {
    release = resolve;
  });

  try {
    await prevLock;
    return await executeSequentialCommand(command, signal);
  } finally {
    release();
  }
}

/**
 * Splits compound shell commands (e.g. "cmd1 && cmd2") while respecting quotes, escapes, and brace/paren blocks.
 */
export function splitShellCommands(command: string): string[] {
  const commands: string[] = [];
  let current = '';
  let inDoubleQuote = false;
  let inSingleQuote = false;
  let parenDepth = 0;
  let braceDepth = 0;

  for (let i = 0; i < command.length; i++) {
    const char = command[i];
    const nextChar = command[i + 1];

    if (char === '\\' && (inDoubleQuote || inSingleQuote) && nextChar !== undefined) {
      current += char + nextChar;
      i++;
      continue;
    }

    if (char === '"' && !inSingleQuote) {
      inDoubleQuote = !inDoubleQuote;
      current += char;
    } else if (char === "'" && !inDoubleQuote) {
      inSingleQuote = !inSingleQuote;
      current += char;
    } else if (!inDoubleQuote && !inSingleQuote) {
      if (char === '(') parenDepth++;
      else if (char === ')' && parenDepth > 0) parenDepth--;
      else if (char === '{') braceDepth++;
      else if (char === '}' && braceDepth > 0) braceDepth--;

      if (parenDepth === 0 && braceDepth === 0) {
        if (char === '&' && nextChar === '&') {
          if (current.trim()) commands.push(current.trim());
          current = '';
          i++;
          continue;
        }
        if (char === ';' || char === '\n') {
          if (current.trim()) commands.push(current.trim());
          current = '';
          continue;
        }
      }
      current += char;
    } else {
      current += char;
    }
  }

  if (current.trim()) {
    commands.push(current.trim());
  }

  return commands;
}

/**
 * Resolve directory change for chained `cd <dir>` / `Set-Location <dir>` steps.
 */
function parseDirectoryChangeCommand(subCommand: string, currentCwd: string): string | null {
  const match = subCommand.trim().match(/^(?:cd|chdir|pushd|Set-Location|sl)\s+(.+)$/i);
  if (!match) return null;
  let target = match[1].trim();
  if ((target.startsWith('"') && target.endsWith('"')) || (target.startsWith("'") && target.endsWith("'"))) {
    target = target.slice(1, -1).trim();
  }
  if (!target || target.startsWith('-')) return null;
  const resolved = path.resolve(currentCwd, target);
  if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
    return resolved;
  }
  return null;
}

/**
 * Executes a command or breaks chained commands (&&, ;, newlines) into individual steps applied one by one.
 */
async function executeSequentialCommand(command: string, signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) {
    return 'Action aborted by user (Escape).';
  }

  // Safety confirmation check
  if (!safetySession.autoApproveAll) {
    const summary = `${c.dim('shell')} ${c.brandSoft(command)}\n${c.dim('cwd')}   ${c.muted(process.cwd())}`;
    const decision = await askToolConfirmation('run_command', summary);

    if (decision === 'no') {
      return `Action rejected: User cancelled execution of command "${command}".`;
    } else if (decision === 'all') {
      safetySession.autoApproveAll = true;
      console.log(`  ${c.brand(g.tick)} ${c.dim('auto-approve on for this session')}`);
    }
  }

  if (signal?.aborted) {
    return 'Action aborted by user (Escape).';
  }

  // Decompose compound commands (&&, ;, newlines) quote-safely so each sub-command runs strictly one by one
  const subCommands = splitShellCommands(command);

  if (subCommands.length > 1) {
    console.log(
      `\n  ${c.brand(g.chevron)} ${c.dim('running')} ${c.muted(`${subCommands.length} commands`)} ${c.faint('one by one')}`
    );

    const stepResults: string[] = [];
    let effectiveCwd = process.cwd();

    for (let i = 0; i < subCommands.length; i++) {
      if (signal?.aborted) {
        return 'Action aborted by user (Escape).';
      }

      const sub = subCommands[i];
      console.log(`\n  ${c.faint(g.rail)} ${c.dim(`step ${i + 1}/${subCommands.length}`)} ${c.muted(sub)}`);

      const nextDir = parseDirectoryChangeCommand(sub, effectiveCwd);
      if (nextDir) {
        effectiveCwd = nextDir;
        stepResults.push(`[Step ${i + 1}/${subCommands.length}: ${sub}]\nChanged working directory to "${effectiveCwd}".`);
        continue;
      }

      const res = await runActualProcess(sub, signal, effectiveCwd);
      stepResults.push(`[Step ${i + 1}/${subCommands.length}: ${sub}]\n${res}`);

      // If a step fails, abort subsequent steps immediately so the model can self-heal without wasting time
      if (res.includes('Command exited with status code') || res.includes('Command timed out') || res.includes('failed to start')) {
        console.log(`\n  ${c.warn(g.warn)} ${c.dim(`step ${i + 1} failed`)} ${c.faint('stopping subsequent steps')}`);
        break;
      }
    }

    return stepResults.join('\n\n');
  }

  console.log(`\n  ${c.brand(g.chevron)} ${c.dim('run')} ${c.muted(command)}`);
  return await runActualProcess(command, signal, process.cwd());
}

/**
 * Smart Diagnostic Engine: Analyzes failed commands and generates exact,
 * actionable self-healing recommendations for the model.
 */
function diagnoseCommandFailure(command: string, stdout: string, stderr: string, code: number): string | null {
  const combined = stdout + '\n' + stderr;

  // 1. Missing npm / Node.js package
  const nodeModuleMatch = combined.match(/(?:Cannot find module|Module not found: Can't resolve) ['"]([^'"]+)['"]/i);
  if (nodeModuleMatch && nodeModuleMatch[1] && !nodeModuleMatch[1].startsWith('.')) {
    const pkg = nodeModuleMatch[1].startsWith('@')
      ? nodeModuleMatch[1].split('/').slice(0, 2).join('/')
      : nodeModuleMatch[1].split('/')[0];
    return `IUB CLI Smart Diagnostic: Missing npm package "${pkg}" detected. Recommendation: run "npm install ${pkg}" to install it.`;
  }

  // 2. Missing Python package
  const pyModuleMatch = combined.match(/(?:ModuleNotFoundError: No module named|ImportError: cannot import name) ['"]([^'"]+)['"]/i);
  if (pyModuleMatch && pyModuleMatch[1]) {
    return `IUB CLI Smart Diagnostic: Missing Python package "${pyModuleMatch[1]}" detected. Recommendation: run "pip install ${pyModuleMatch[1]}".`;
  }

  // 3. Port collision (EADDRINUSE)
  const portMatch = combined.match(/EADDRINUSE.*?[:\s](\d{4,5})\b/i) || combined.match(/port (\d{4,5}) is already in use/i);
  if (portMatch) {
    return `IUB CLI Smart Diagnostic: Port ${portMatch[1]} is already occupied. Recommendation: use a different port (e.g. PORT=${parseInt(portMatch[1], 10) + 1}) or terminate the existing process.`;
  }

  // 4. TypeScript compilation error
  const tsErrorMatch = combined.match(/error TS(\d+):/i);
  if (tsErrorMatch) {
    return `IUB CLI Smart Diagnostic: TypeScript compilation error (TS${tsErrorMatch[1]}) detected. Inspect the file and line number shown in the error log above and use edit_file or write_file to fix it.`;
  }

  // 5. Git upstream missing
  if (combined.includes('has no upstream branch') || combined.includes('set-upstream')) {
    const branchMatch = combined.match(/git push --set-upstream origin ([^\s]+)/i);
    const branchName = branchMatch ? branchMatch[1] : 'main';
    return `IUB CLI Smart Diagnostic: Git remote branch has no upstream. Recommendation: run "git push -u origin ${branchName}".`;
  }

  return null;
}

function terminateChildTree(child: ReturnType<typeof spawn>): void {
  try {
    if (process.platform === 'win32' && child.pid) {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.on('error', () => {});
    } else {
      child.kill('SIGTERM');
    }
  } catch {
    try {
      child.kill();
    } catch {}
  }
}

/**
 * Spawns an individual command non-interactively with detached stdin and auto-timeout.
 */
function runActualProcess(command: string, signal?: AbortSignal, cwd: string = process.cwd()): Promise<string> {
  if (signal?.aborted) {
    return Promise.resolve('Command aborted by user (Escape).');
  }

  return new Promise((resolve) => {
    const isWindows = process.platform === 'win32';
    let sanitizedCommand = command;

    let shellProgram: string;
    let shellArgs: string[];

    if (isWindows) {
      // Auto-inject -UseBasicParsing if Invoke-WebRequest or iwr is used without it
      if (/\b(Invoke-WebRequest|iwr)\b/i.test(sanitizedCommand) && !/-UseBasicParsing\b/i.test(sanitizedCommand)) {
        sanitizedCommand = sanitizedCommand.replace(/\b(Invoke-WebRequest|iwr)\b/gi, '$1 -UseBasicParsing');
      }

      // Non-interactive PowerShell environment
      const wrappedCmd = `$ConfirmPreference = 'None'; $ProgressPreference = 'SilentlyContinue'; ${sanitizedCommand}`;
      shellProgram = 'powershell.exe';
      shellArgs = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', wrappedCmd];
    } else {
      shellProgram = '/bin/sh';
      shellArgs = ['-c', sanitizedCommand];
    }

    const child = spawn(shellProgram, shellArgs, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        FORCE_COLOR: '0',
        CI: 'true',
        GIT_TERMINAL_PROMPT: '0',
        NPM_CONFIG_YES: 'true',
        DEBIAN_FRONTEND: 'noninteractive',
      },
    });

    let settled = false;
    let stdout = '';
    let stderr = '';
    let isTimedOut = false;

    const cleanup = () => {
      clearTimeout(timer);
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
    };

    const finish = (output: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(output);
    };

    const onAbort = () => {
      terminateChildTree(child);
      finish('Command aborted by user (Escape).');
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const timeoutMs = 180000; // 3 minutes timeout
    const timer = setTimeout(() => {
      isTimedOut = true;
      terminateChildTree(child);
    }, timeoutMs);

    
    if (signal?.aborted) {
      onAbort();
    }

    child.stdout.on('data', (data) => {
      if (stdout.length < 20 * 1024 * 1024) {
        stdout += data.toString();
      }
    });

    child.stderr.on('data', (data) => {
      if (stderr.length < 20 * 1024 * 1024) {
        stderr += data.toString();
      }
    });

    child.on('error', (err) => {
      finish(`Command failed to start: ${err.message}`);
    });

    child.on('close', (code) => {
      if (isTimedOut) {
        finish(`Command timed out after ${timeoutMs / 1000} seconds.`);
        return;
      }

      const capOutput = (raw: string, maxChars = 15000): string => {
        const trimmed = raw.trim();
        if (trimmed.length <= maxChars) return trimmed;
        const head = trimmed.slice(0, 4000);
        const tail = trimmed.slice(-10000);
        return `${head}\n\n... [truncated ${trimmed.length - 14000} chars] ...\n\n${tail}`;
      };

      const outputParts: string[] = [];
      if (stdout && stdout.trim()) {
        outputParts.push(`[stdout]:\n${capOutput(stdout)}`);
      }
      if (stderr && stderr.trim()) {
        outputParts.push(`[stderr]:\n${capOutput(stderr)}`);
      }

      if (code !== 0 && code !== null) {
        outputParts.unshift(`Command exited with status code: ${code}`);
        const diag = diagnoseCommandFailure(command, stdout, stderr, code);
        if (diag) {
          outputParts.push(diag);
        }
      }

      if (outputParts.length === 0) {
        finish(`Command executed successfully with no output (exit code 0).`);
        return;
      }

      finish(outputParts.join('\n\n'));
    });
  });
}

/**
 * Convert a glob wildcard pattern (e.g. "*.ts", "src/**\/*.tsx", "[id].tsx") safely to a RegExp.
 */
export function globToRegExp(pattern: string): RegExp {
  const normalized = pattern.replace(/\\/g, '/').trim();
  let regexStr = '^';
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i];
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          regexStr += '(?:.*/)?';
          i += 3;
        } else {
          regexStr += '.*';
          i += 2;
        }
      } else {
        regexStr += normalized.includes('/') ? '[^/]*' : '.*';
        i++;
      }
    } else if (ch === '?') {
      regexStr += '[^/]';
      i++;
    } else {
      regexStr += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      i++;
    }
  }
  regexStr += '$';
  return new RegExp(regexStr, 'i');
}

/**
 * 5. grep_search: Search text or regex across workspace files (ignoring node_modules/.git)
 */
export async function grepSearch(query: string, filePattern?: string, maxMatches = 50): Promise<string> {
  const rootDir = process.cwd();
  const matches: string[] = [];
  let re: RegExp;

  try {
    re = new RegExp(query, 'i');
  } catch {
    re = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  }

  const patternFilter = filePattern ? globToRegExp(filePattern) : null;

  function walk(dir: string) {
    if (matches.length >= maxMatches) return;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (matches.length >= maxMatches) break;
      if (IGNORED_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;

      const fullPath = path.join(dir, entry.name);
      const relPath = path.relative(rootDir, fullPath).replace(/\\/g, '/');

      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        if (patternFilter && !patternFilter.test(relPath) && !patternFilter.test(entry.name)) continue;

        const ext = path.extname(entry.name).toLowerCase();
        if (['.png', '.jpg', '.jpeg', '.gif', '.zip', '.tar', '.gz', '.ico', '.pdf', '.exe', '.dll', '.bin'].includes(ext)) {
          continue;
        }

        try {
          const stat = fs.statSync(fullPath);
          if (stat.size > 500000) continue;

          const content = fs.readFileSync(fullPath, 'utf8');
          const lines = content.split('\n');

          for (let i = 0; i < lines.length; i++) {
            if (matches.length >= maxMatches) break;
            if (re.test(lines[i])) {
              const preview = lines[i].trim().slice(0, 160);
              matches.push(`${relPath}:${i + 1}: ${preview}`);
            }
          }
        } catch {}
      }
    }
  }

  walk(rootDir);

  if (matches.length === 0) {
    return `No matches found for query "${query}".`;
  }

  return `Found ${matches.length} match(es) for "${query}":\n` + matches.join('\n');
}

/**
 * 6. find_files: Find files matching wildcard pattern across workspace
 */
export async function findFiles(pattern: string, maxResults = 50): Promise<string> {
  const rootDir = process.cwd();
  const results: string[] = [];
  const regex = globToRegExp(pattern);

  function walk(dir: string) {
    if (results.length >= maxResults) return;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (results.length >= maxResults) break;
      if (IGNORED_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;

      const fullPath = path.join(dir, entry.name);
      const relPath = path.relative(rootDir, fullPath).replace(/\\/g, '/');

      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        if (regex.test(entry.name) || regex.test(relPath)) {
          results.push(relPath);
        }
      }
    }
  }

  walk(rootDir);

  if (results.length === 0) {
    return `No files found matching pattern "${pattern}".`;
  }

  return `Found ${results.length} file(s) matching "${pattern}":\n` + results.join('\n');
}

/**
 * 7. fetch_url: Fetch documentation or webpage text from HTTP/HTTPS URL
 */
export async function fetchUrl(targetUrl: string): Promise<string> {
  if (typeof targetUrl !== 'string' || !/^https?:\/\//i.test(targetUrl.trim())) {
    return `Error: Invalid URL "${targetUrl}". URL must start with http:// or https://.`;
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(targetUrl.trim(), {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) iubcli/2.0',
        'Accept': 'text/html,application/xhtml+xml,application/json,text/plain;q=0.9',
      },
    });

    if (!res.ok) {
      return `HTTP error ${res.status}: ${res.statusText}`;
    }

    const contentType = res.headers.get('content-type') || '';
    const rawText = await res.text();

    if (contentType.includes('application/json')) {
      return rawText.slice(0, 30000);
    }

    // Strip HTML and script/style tags and decode basic entities for clean readable text
    const cleanText = rawText
      .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '')
      .replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"')
      .replace(/&#39;/gi, "'")
      .replace(/\s+/g, ' ')
      .trim();

    const truncated = cleanText.slice(0, 25000);
    return `[Fetched Content from ${targetUrl} (${truncated.length} chars)]:\n\n${truncated}`;
  } catch (err: any) {
    return `Failed to fetch URL "${targetUrl}": ${err.message}`;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * 8. web_search: Searches the web for documentation, API references, or bug solutions.
 */
export async function webSearch(query: string): Promise<string> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const apiUrl = `https://api.duckduckgo.com/?q=${encodeURIComponent(query)}&format=json&no_html=1&skip_disambig=1`;
    const res = await fetch(apiUrl, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) iubcli/2.0',
        'Accept': 'application/json',
      },
    });

    if (res.ok) {
      // Keep the timeout armed while the body is consumed. A stalled body
      // read must still be abortable instead of hanging indefinitely.
      const data: any = await res.json();
      const results: string[] = [];

      if (data.Heading) {
        results.push(`### ${data.Heading}`);
      }
      if (data.AbstractText) {
        results.push(data.AbstractText);
        if (data.AbstractURL) {
          results.push(`Source: ${data.AbstractURL}`);
        }
      }

      if (Array.isArray(data.RelatedTopics) && data.RelatedTopics.length > 0) {
        results.push('\n**Related Results:**');
        for (const item of data.RelatedTopics.slice(0, 5)) {
          if (item.Text && item.FirstURL) {
            results.push(`- [${item.Text}](${item.FirstURL})`);
          } else if (Array.isArray(item.Topics)) {
            for (const sub of item.Topics.slice(0, 2)) {
              if (sub.Text && sub.FirstURL) {
                results.push(`- [${sub.Text}](${sub.FirstURL})`);
              }
            }
          }
        }
      }

      if (results.length > 0) {
        return `[Web Search Results for "${query}"]:\n\n` + results.join('\n');
      }
    }

    // Fallback: search via fetchUrl
    const ddgHtmlUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
    return await fetchUrl(ddgHtmlUrl);
  } catch (err: any) {
    return `Failed to perform web search for "${query}": ${err.message}`;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Tool dispatcher
 */
export async function executeTool(
  name: string,
  args: Record<string, any>,
  mode: 'build' | 'plan' = 'build',
  signal?: AbortSignal
): Promise<string> {
  if (signal?.aborted) {
    return 'Action aborted by user (Escape).';
  }

  // If in PLAN mode, block write, edit, and command execution (locally and across mesh peers)
  const isMutatingPeerCall =
    name === 'peer_call_tool' &&
    ['write_file', 'edit_file', 'run_command'].includes(String(args?.tool || ''));
  if (mode === 'plan' && (name === 'write_file' || name === 'edit_file' || name === 'run_command' || isMutatingPeerCall)) {
    const errorMsg = `Action blocked: IUB CLI is currently in PLAN MODE. File modifications and terminal commands are disabled. Switch to BUILD mode (/build or /mode) to execute changes.`;
    renderToolCall(name, args);
    renderToolResult(name, errorMsg, true);
    return errorMsg;
  }

  renderToolCall(name, args);

  let result = '';
  let isError = false;

  try {
    switch (name) {
      case 'list_files':
        result = await listFiles(args.dirPath);
        break;
      case 'read_file':
        result = await readFile(args.filePath);
        break;
      case 'write_file':
        result = await writeFile(args.filePath, args.content, signal);
        break;
      case 'edit_file':
        result = await editFile(args.filePath, args.target, args.replacement, signal);
        break;
      case 'run_command':
        result = await runCommand(args.command, signal);
        break;
      case 'grep_search':
        result = await grepSearch(args.query, args.filePattern);
        break;
      case 'find_files':
        result = await findFiles(args.pattern);
        break;
      case 'fetch_url':
        result = await fetchUrl(args.url);
        break;
      case 'web_search':
        result = await webSearch(args.query);
        break;
      case 'list_peers':
      case 'list_mesh_peers': {
        if (!activeMeshNode) {
          result = 'Cross-instance mesh is not active or enabled on this instance.';
        } else {
          const peers = activeMeshNode.listPeers().filter((p) => p.nodeId !== activeMeshNode?.nodeId);
          if (peers.length === 0) {
            result = `No other IUB CLI instances are currently connected on the local mesh (Port: ${activeMeshNode.port}). Current node: [${activeMeshNode.role}] (${activeMeshNode.nodeId}) at ${activeMeshNode.workspace}.`;
          } else {
            result =
              `Connected Peer Instances (${peers.length}):\n` +
              peers
                .map(
                  (p, idx) =>
                    `  ${idx + 1}. [${p.role}] (Node: ${p.nodeId})\n     Workspace: ${p.workspace}\n     Mode: ${p.mode.toUpperCase()} | Model: ${p.model} (${p.provider})`
                )
                .join('\n\n');
          }
        }
        break;
      }
      case 'peer_call_tool': {
        if (!activeMeshNode) {
          result = 'Error: Cross-instance mesh is not active. Start IUB CLI with mesh enabled to call remote peer tools.';
          isError = true;
        } else {
          const targetPeer = args.peer;
          const targetTool = args.tool;
          let targetArgs: Record<string, any> = {};
          if (typeof args.args === 'string') {
            try {
              targetArgs = JSON.parse(args.args);
            } catch (parseErr: any) {
              result = `Error: Invalid JSON in peer_call_tool "args": ${parseErr.message}`;
              isError = true;
              break;
            }
          } else {
            targetArgs = args.args || {};
          }
          result = await activeMeshNode.callRemoteTool(targetPeer, targetTool, targetArgs);
        }
        break;
      }
      case 'peer_send_message': {
        if (!activeMeshNode) {
          result = 'Error: Cross-instance mesh is not active.';
          isError = true;
        } else {
          result = await activeMeshNode.sendMessage(args.peer, args.message);
        }
        break;
      }
      default:
        result = `Error: Unknown tool "${name}".`;
        isError = true;
    }
  } catch (err: any) {
    result = `Error executing ${name}: ${err.message}`;
    isError = true;
  }

  if (result.startsWith('Error:') || result.startsWith('Action rejected:')) {
    isError = true;
  }

  renderToolResult(name, result, isError);
  return result;
}

/**
 * OpenAI Tool Schemas
 */
export const OPENAI_TOOLS = [
  {
    type: 'function' as const,
    function: {
      name: 'list_files',
      description: 'Lists files and folders in the workspace, ignoring node_modules, .git, and build artifacts.',
      parameters: {
        type: 'object',
        properties: {
          dirPath: {
            type: 'string',
            description: 'Optional relative directory path to list. Defaults to "." (current workspace).',
          },
        },
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'read_file',
      description: 'Reads the entire contents of a specified file in the workspace.',
      parameters: {
        type: 'object',
        properties: {
          filePath: {
            type: 'string',
            description: 'Relative path of the file to read.',
          },
        },
        required: ['filePath'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'write_file',
      description: 'Creates directories as needed and writes or overwrites content into a file.',
      parameters: {
        type: 'object',
        properties: {
          filePath: {
            type: 'string',
            description: 'Relative path of the file to create or update.',
          },
          content: {
            type: 'string',
            description: 'The complete text content to write into the file.',
          },
        },
        required: ['filePath', 'content'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'run_command',
      description: 'Executes a single terminal command in the workspace directory. Run commands strictly ONE BY ONE sequentially. Do not batch or chain multiple heavy commands.',
      parameters: {
        type: 'object',
        properties: {
          command: {
            type: 'string',
            description: 'The single shell command line string to run.',
          },
        },
        required: ['command'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'grep_search',
      description: 'Searches text or regex patterns across all files in the workspace (ignoring node_modules, .git). Returns line numbers and matches.',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'The text or regex to search for in files.',
          },
          filePattern: {
            type: 'string',
            description: 'Optional file path or wildcard filter (e.g., "*.ts", "src/*").',
          },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'find_files',
      description: 'Finds files across workspace matching wildcard pattern (e.g., "*.json", "*config*", "src/**/*.ts").',
      parameters: {
        type: 'object',
        properties: {
          pattern: {
            type: 'string',
            description: 'Wildcard or file pattern to find.',
          },
        },
        required: ['pattern'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'edit_file',
      description: 'Surgically edits an existing file by replacing an exact, unique target code block with replacement code. Always read_file first to get the exact lines.',
      parameters: {
        type: 'object',
        properties: {
          filePath: {
            type: 'string',
            description: 'Relative path of the existing file to edit.',
          },
          target: {
            type: 'string',
            description: 'The exact existing text or lines to be replaced (must match uniquely).',
          },
          replacement: {
            type: 'string',
            description: 'The new replacement text or lines.',
          },
        },
        required: ['filePath', 'target', 'replacement'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'web_search',
      description: 'Searches the web for technical documentation, library APIs, and error solutions using DuckDuckGo.',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'The technical search query (e.g., "nextjs 15 cookies", "tailwind v4 upgrade").',
          },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'fetch_url',
      description: 'Fetches content or API reference from a public HTTP/HTTPS URL and returns clean readable text or JSON.',
      parameters: {
        type: 'object',
        properties: {
          url: {
            type: 'string',
            description: 'The full HTTP or HTTPS URL to fetch.',
          },
        },
        required: ['url'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'list_peers',
      description:
        'Discovers all active connected IUB CLI peer instances across the workspace mesh (e.g. backend, frontend), returning their roles, working directories, and modes.',
      parameters: {
        type: 'object',
        properties: {},
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'peer_call_tool',
      description:
        'Executes a workspace tool (list_files, read_file, write_file, edit_file, run_command, grep_search, find_files) on a connected peer instance (e.g. "backend" or "frontend") in its workspace.',
      parameters: {
        type: 'object',
        properties: {
          peer: {
            type: 'string',
            description: 'Target peer role (e.g. "backend", "frontend") or exact nodeId.',
          },
          tool: {
            type: 'string',
            description:
              'Name of the tool to execute on the peer (e.g. "read_file", "write_file", "run_command", "list_files", "grep_search").',
          },
          args: {
            type: 'object',
            description:
              'Arguments object for the tool (e.g. {"filePath": "src/api/routes.ts"} or {"command": "npm run build"}).',
          },
        },
        required: ['peer', 'tool', 'args'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'peer_send_message',
      description:
        'Sends a structured communication message or coordination request to a connected peer instance (e.g. "backend" or "frontend").',
      parameters: {
        type: 'object',
        properties: {
          peer: {
            type: 'string',
            description: 'Target peer role (e.g. "backend", "frontend") or exact nodeId.',
          },
          message: {
            type: 'string',
            description: 'Message or instruction to send to the peer.',
          },
        },
        required: ['peer', 'message'],
      },
    },
  },
];

/**
 * Gemini Tool Schemas (@google/genai)
 */
export const GEMINI_TOOLS = [
  {
    functionDeclarations: [
      {
        name: 'list_files',
        description: 'Lists files and folders in the workspace, ignoring node_modules, .git, and build artifacts.',
        parameters: {
          type: Type.OBJECT,
          properties: {
            dirPath: {
              type: Type.STRING,
              description: 'Optional relative directory path to list. Defaults to "." (current workspace).',
            },
          },
        },
      },
      {
        name: 'read_file',
        description: 'Reads the entire contents of a specified file in the workspace.',
        parameters: {
          type: Type.OBJECT,
          properties: {
            filePath: {
              type: Type.STRING,
              description: 'Relative path of the file to read.',
            },
          },
          required: ['filePath'],
        },
      },
      {
        name: 'write_file',
        description: 'Creates directories as needed and writes or overwrites content into a file.',
        parameters: {
          type: Type.OBJECT,
          properties: {
            filePath: {
              type: Type.STRING,
              description: 'Relative path of the file to create or update.',
            },
            content: {
              type: Type.STRING,
              description: 'The complete text content to write into the file.',
            },
          },
          required: ['filePath', 'content'],
        },
      },
      {
        name: 'run_command',
        description: 'Executes a single terminal command in the workspace directory. Run commands strictly ONE BY ONE sequentially. Do not batch or chain multiple heavy commands.',
        parameters: {
          type: Type.OBJECT,
          properties: {
            command: {
              type: Type.STRING,
              description: 'The single shell command line string to run.',
            },
          },
          required: ['command'],
        },
      },
      {
        name: 'grep_search',
        description: 'Searches text or regex patterns across all files in the workspace (ignoring node_modules, .git). Returns line numbers and matches.',
        parameters: {
          type: Type.OBJECT,
          properties: {
            query: {
              type: Type.STRING,
              description: 'The text or regex to search for in files.',
            },
            filePattern: {
              type: Type.STRING,
              description: 'Optional file path or wildcard filter (e.g., "*.ts", "src/*").',
            },
          },
          required: ['query'],
        },
      },
      {
        name: 'find_files',
        description: 'Finds files across workspace matching wildcard pattern (e.g., "*.json", "*config*", "src/**/*.ts").',
        parameters: {
          type: Type.OBJECT,
          properties: {
            pattern: {
              type: Type.STRING,
              description: 'Wildcard or file pattern to find.',
            },
          },
          required: ['pattern'],
        },
      },
      {
        name: 'edit_file',
        description: 'Surgically edits an existing file by replacing an exact, unique target code block with replacement code. Always read_file first to get the exact lines.',
        parameters: {
          type: Type.OBJECT,
          properties: {
            filePath: {
              type: Type.STRING,
              description: 'Relative path of the existing file to edit.',
            },
            target: {
              type: Type.STRING,
              description: 'The exact existing text or lines to be replaced (must match uniquely).',
            },
            replacement: {
              type: Type.STRING,
              description: 'The new replacement text or lines.',
            },
          },
          required: ['filePath', 'target', 'replacement'],
        },
      },
      {
        name: 'web_search',
        description: 'Searches the web for technical documentation, library APIs, and error solutions using DuckDuckGo.',
        parameters: {
          type: Type.OBJECT,
          properties: {
            query: {
              type: Type.STRING,
              description: 'The technical search query (e.g., "nextjs 15 cookies", "tailwind v4 upgrade").',
            },
          },
          required: ['query'],
        },
      },
      {
        name: 'fetch_url',
        description: 'Fetches content or API reference from a public HTTP/HTTPS URL and returns clean readable text or JSON.',
        parameters: {
          type: Type.OBJECT,
          properties: {
            url: {
              type: Type.STRING,
              description: 'The full HTTP or HTTPS URL to fetch.',
            },
          },
          required: ['url'],
        },
      },
      {
        name: 'list_peers',
        description:
          'Discovers all active connected IUB CLI peer instances across the workspace mesh (e.g. backend, frontend), returning their roles, working directories, and modes.',
        parameters: {
          type: Type.OBJECT,
          properties: {},
        },
      },
      {
        name: 'peer_call_tool',
        description:
          'Executes a workspace tool (list_files, read_file, write_file, edit_file, run_command, grep_search, find_files) on a connected peer instance (e.g. "backend" or "frontend") in its workspace.',
        parameters: {
          type: Type.OBJECT,
          properties: {
            peer: {
              type: Type.STRING,
              description: 'Target peer role (e.g. "backend", "frontend") or exact nodeId.',
            },
            tool: {
              type: Type.STRING,
              description:
                'Name of the tool to execute on the peer (e.g. "read_file", "write_file", "run_command", "list_files", "grep_search").',
            },
            args: {
              type: Type.OBJECT,
              description: 'Arguments object for the tool (e.g. {"filePath": "src/api/routes.ts"}).',
            },
          },
          required: ['peer', 'tool', 'args'],
        },
      },
      {
        name: 'peer_send_message',
        description:
          'Sends a structured communication message or coordination request to a connected peer instance (e.g. "backend" or "frontend").',
        parameters: {
          type: Type.OBJECT,
          properties: {
            peer: {
              type: Type.STRING,
              description: 'Target peer role (e.g. "backend", "frontend") or exact nodeId.',
            },
            message: {
              type: Type.STRING,
              description: 'Message or instruction to send to the peer.',
            },
          },
          required: ['peer', 'message'],
        },
      },
    ],
  },
];

/**
 * Mode-specific Tool Exports
 */
export const BUILD_OPENAI_TOOLS = OPENAI_TOOLS;
export const PLAN_OPENAI_TOOLS = OPENAI_TOOLS.filter((t) =>
  [
    'list_files',
    'read_file',
    'grep_search',
    'find_files',
    'fetch_url',
    'web_search',
    'list_peers',
    'peer_call_tool',
    'peer_send_message',
  ].includes(t.function.name)
);

export const BUILD_GEMINI_TOOLS = GEMINI_TOOLS;
export const PLAN_GEMINI_TOOLS = [
  {
    functionDeclarations: GEMINI_TOOLS[0].functionDeclarations.filter((t) =>
      [
        'list_files',
        'read_file',
        'grep_search',
        'find_files',
        'fetch_url',
        'web_search',
        'list_peers',
        'peer_call_tool',
        'peer_send_message',
      ].includes(t.name)
    ),
  },
];
