import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { describePlatform } from './platform.js';
import { isTermux } from './image.js';
import {
  detectLocalOllamaModels,
  formatProviderLabel,
  isKeylessConfig,
  type IUBCLIConfig,
} from './config.js';
import { renderDoctorReport } from './ui.js';

export async function runDoctorDiagnostics(config: IUBCLIConfig): Promise<void> {
  const checks: { name: string; status: 'ok' | 'warn' | 'error'; detail: string }[] = [];

  const nodeVer = process.version;
  const major = parseInt(nodeVer.replace('v', '').split('.')[0], 10);
  checks.push({
    name: 'Node.js Runtime',
    status: major >= 18 ? 'ok' : 'error',
    detail: `${nodeVer} (Node 18+ required for modern async streams)`,
  });

  const hasKey =
    isKeylessConfig(config) || Boolean(config.apiKey && config.apiKey.trim().length > 5);
  checks.push({
    name: 'AI Provider & Key',
    status: hasKey ? 'ok' : 'error',
    detail: `${formatProviderLabel(config)} with model "${config.model}" (${
      isKeylessConfig(config) ? 'Zero-Key Active' : hasKey ? 'Configured' : 'Missing API Key'
    })`,
  });

  try {
    const testFile = path.resolve(process.cwd(), '.iubcli_check.tmp');
    fs.writeFileSync(testFile, 'ok', 'utf8');
    fs.unlinkSync(testFile);
    checks.push({
      name: 'Workspace Read/Write',
      status: 'ok',
      detail: `${process.cwd()} (Read/Write verified)`,
    });
  } catch (e: any) {
    checks.push({
      name: 'Workspace Read/Write',
      status: 'error',
      detail: `Cannot write to ${process.cwd()}: ${e.message}`,
    });
  }

  try {
    const gitVer = execSync('git --version', {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    checks.push({
      name: 'Git CLI',
      status: 'ok',
      detail: gitVer || 'Available',
    });
  } catch {
    checks.push({
      name: 'Git CLI',
      status: 'warn',
      detail: 'git not found in PATH (/git command disabled)',
    });
  }

  const ollamaModels = await detectLocalOllamaModels(400);
  checks.push({
    name: 'Local Ollama',
    status: ollamaModels.length > 0 ? 'ok' : 'warn',
    detail:
      ollamaModels.length > 0
        ? `Running on localhost:11434 (${ollamaModels.length} model(s): ${ollamaModels.slice(0, 3).join(', ')})`
        : 'Not detected on localhost:11434 (optional offline fallback)',
  });

  checks.push({
    name: 'OS & Execution Shell',
    status: 'ok',
    detail: `${describePlatform()} with non-interactive child process safety`,
  });

  if (isTermux()) {
    let hasTermuxClipboard = false;
    try {
      execSync('command -v termux-clipboard-get', {
        stdio: ['ignore', 'ignore', 'ignore'],
        timeout: 2000,
      });
      hasTermuxClipboard = true;
    } catch {}
    checks.push({
      name: 'Termux Clipboard',
      status: hasTermuxClipboard ? 'ok' : 'warn',
      detail: hasTermuxClipboard
        ? 'termux-clipboard-get available (text/path clipboard; use /image <path> for images)'
        : 'Install Termux:API app and run "pkg install termux-api" for clipboard text support',
    });
  }

  renderDoctorReport(checks);
}
