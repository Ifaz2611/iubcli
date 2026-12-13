#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { Command } from 'commander';
import {
  getAppVersion,
  getConfig,
  promptConfig,
  switchProviderInteractive,
  saveConfig,
  hasSavedConfig,
  createZeroKeyConfig,
  detectLocalOllamaModels,
  formatProviderLabel,
  isKeylessConfig,
  POLLINATIONS_FREE_API_KEY,
  IUBCLIConfig,
} from './config.js';
import { IUBAgent } from './agent.js';
import {
  printBanner,
  renderMarkdown,
  showHelp,
  showFreeApiKeyGuide,
  showTokenLimitsGuide,
  renderStatusBar,
  renderPriorityTaskBanner,
  renderInterruptedNotice,
  renderDoctorReport,
  renderSessionStats,
  renderGitStatus,
  renderDirectoryTree,
  showAbout,
  renderAllTokensExhaustedReport,
} from './ui.js';
import { safetySession, getSessionChanges, undoLastChange, setActiveMeshNode, getActiveMeshNode, executeTool } from './tools.js';
import { selectAgentModelInteractive, findModelByQuery, applyModelDirect } from './models.js';
import {
  readOpenCodePrompt,
  expandOpenCodeMentions,
  restoreTerminalViewport,
  updateFixedBottomStatus,
  deactivateFixedDock,
  updateDockedModel,
  prepareInteractiveArea,
  interactiveSelect,
  isInteractivePromptActive,
  wasInteractivePromptRecentlyActive,
  isDockedPromptWaiting,
  enterRawStdin,
  parseTerminalEscape,
} from './prompt.js';
import { detectProjectContext } from './detector.js';
import { MeshNode } from './mesh.js';
import { captureClipboardImage, loadImagePayload, isImageFile, type ImagePayload } from './image.js';
import { exploreAndSelectFreeModel } from './explorer.js';
import { accent, c, clip, g, kv, mark, measure, section } from './theme.js';

// Ensure terminal viewport & mesh connections are cleanly restored on process exit
function gracefulExit(code = 0): void {
  process.exitCode = code;
  try {
    getActiveMeshNode()?.stop();
    deactivateFixedDock();
    restoreTerminalViewport();
    process.stdin.pause();
    (process.stdin as any).unref?.();
  } catch {}
  setTimeout(() => process.exit(code), 40);
}

async function runDoctorDiagnostics(config: IUBCLIConfig): Promise<void> {
  const checks: { name: string; status: 'ok' | 'warn' | 'error'; detail: string }[] = [];

  const nodeVer = process.version;
  const major = parseInt(nodeVer.replace('v', '').split('.')[0], 10);
  checks.push({
    name: 'node.js runtime',
    status: major >= 18 ? 'ok' : 'error',
    detail: `${nodeVer} (Node 18+ required for modern async streams)`,
  });

  const hasKey = isKeylessConfig(config) || Boolean(config.apiKey && config.apiKey.trim().length > 5);
  checks.push({
    name: 'ai provider & key',
    status: hasKey ? 'ok' : 'error',
    detail: `${formatProviderLabel(config)} with model "${config.model}" (${
      isKeylessConfig(config) ? 'zero-key active' : hasKey ? 'configured' : 'missing api key'
    })`,
  });

  try {
    const testFile = path.resolve(process.cwd(), '.iubcli_check.tmp');
    fs.writeFileSync(testFile, 'ok', 'utf8');
    fs.unlinkSync(testFile);
    checks.push({
      name: 'workspace read/write',
      status: 'ok',
      detail: `${process.cwd()} (read/write verified)`,
    });
  } catch (e: any) {
    checks.push({
      name: 'workspace read/write',
      status: 'error',
      detail: `Cannot write to ${process.cwd()}: ${e.message}`,
    });
  }

  try {
    const gitVer = execSync('git --version', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    checks.push({
      name: 'git cli',
      status: 'ok',
      detail: gitVer || 'available',
    });
  } catch {
    checks.push({
      name: 'git cli',
      status: 'warn',
      detail: 'git not found in PATH (/git command disabled)',
    });
  }

  const ollamaModels = await detectLocalOllamaModels(400);
  checks.push({
    name: 'local ollama',
    status: ollamaModels.length > 0 ? 'ok' : 'warn',
    detail:
      ollamaModels.length > 0
        ? `running on localhost:11434 (${ollamaModels.length} model${ollamaModels.length === 1 ? '' : 's'}: ${ollamaModels.slice(0, 3).join(', ')})`
        : 'not detected on localhost:11434 (optional offline fallback)',
  });

  checks.push({
    name: 'os & execution shell',
    status: 'ok',
    detail: `${process.platform} (${process.arch}) with non-interactive child process safety`,
  });

  renderDoctorReport(checks);
}

process.on('exit', () => {
  getActiveMeshNode()?.stop();
  deactivateFixedDock();
  restoreTerminalViewport();
});
process.on('SIGINT', () => {
  getActiveMeshNode()?.stop();
  deactivateFixedDock();
  restoreTerminalViewport();
  process.exit(0);
});
process.on('SIGTERM', () => {
  getActiveMeshNode()?.stop();
  deactivateFixedDock();
  restoreTerminalViewport();
  process.exit(0);
});

/**
 * Real-time Escape key listener during agent thinking / tool execution.
 * When user presses Escape, invokes onEscape() to abort cleanly.
 */
function attachEscapeListener(onEscape: () => void): () => void {
  if (!process.stdin.isTTY) {
    return () => {};
  }

  const wasRaw = enterRawStdin();

  let triggered = false;
  let escBuffer = '';
  let escTimer: NodeJS.Timeout | null = null;
  const triggerEscape = () => {
    if (triggered) return;
    triggered = true;
    escBuffer = '';
    if (escTimer) {
      clearTimeout(escTimer);
      escTimer = null;
    }
    onEscape();
  };

  const onData = (chunk: Buffer | string) => {
    if (escTimer) {
      clearTimeout(escTimer);
      escTimer = null;
    }
    if (isInteractivePromptActive() || wasInteractivePromptRecentlyActive(600)) {
      escBuffer = '';
      return;
    }

    const incoming = typeof chunk === 'string' ? chunk : chunk.toString('utf-8');
    const str = escBuffer + incoming;
    escBuffer = '';
    if (!str) return;

    let idx = 0;
    while (idx < str.length) {
      const rest = str.slice(idx);
      if (rest.startsWith('\x03')) {
        process.exit(0);
      }
      if (rest[0] === '\x1b') {
        const parsed = parseTerminalEscape(rest);
        if (parsed === null) {
          escBuffer = rest;
          escTimer = setTimeout(() => {
            escBuffer = '';
            escTimer = null;
            if (!isInteractivePromptActive() && !wasInteractivePromptRecentlyActive(600)) {
              triggerEscape();
            }
          }, 60);
          return;
        }
        if (parsed.type === 'ctrl_c') {
          process.exit(0);
        }
        if (parsed.type === 'escape') {
          triggerEscape();
          return;
        }
        idx += parsed.length;
        continue;
      }
      idx += 1;
    }
  };

  process.stdin.on('data', onData);

  return () => {
    escBuffer = '';
    if (escTimer) {
      clearTimeout(escTimer);
      escTimer = null;
    }
    process.stdin.removeListener('data', onData);
    try {
      if (!wasRaw && process.stdin.isTTY) {
        process.stdin.setRawMode(false);
      }
    } catch {}
  };
}

const program = new Command();

program
  .name('iubcli')
  .description('IUB CLI — Next-Gen Autonomous BYOK terminal coding agent.')
  .version(getAppVersion(), '-v, --version', 'Output the current version')
  .option('-m, --model <model>', 'Override model for this session')
  .option('-M, --mode <mode>', 'Execution mode: "build" (default) or "plan"', 'build')
  .option('-p, --prompt <prompt>', 'Run a single prompt and exit')
  .option('-y, --yes', 'Auto-approve all file writes and shell commands')
  .option('-r, --role <role>', 'Instance role for cross-instance mesh (e.g. "frontend", "backend")')
  .option('--mesh-port <port>', 'Local port for mesh broker', '49152')
  .option('--mesh-token <token>', 'Shared authentication token for mesh')
  .option('--no-mesh', 'Disable cross-instance mesh networking')
  .action(async (options) => {
    const rawMode = String(options.mode || 'build').toLowerCase().trim();
    if (rawMode !== 'build' && rawMode !== 'plan') {
      console.error(`\n  ${c.danger(g.cross)} ${c.muted('invalid --mode')} ${c.dim(`"${options.mode}"`)} ${c.faint('expected build or plan')}\n`);
      process.exit(1);
    }

    let parsedMeshPort: number | undefined;
    if (options.meshPort !== undefined) {
      const p = Number(options.meshPort);
      if (!Number.isInteger(p) || p < 1 || p > 65535) {
        console.error(`\n  ${c.danger(g.cross)} ${c.muted('invalid --mesh-port')} ${c.dim(`"${options.meshPort}"`)} ${c.faint('expected an integer 1–65535')}\n`);
        process.exit(1);
      }
      parsedMeshPort = p;
    }

    if (options.yes) {
      safetySession.autoApproveAll = true;
    }

    // Check for existing configuration (also hydrates .env / .env.local keys)
    let config = getConfig();

    if (!config) {
      if (!process.stdin.isTTY || options.prompt) {
        const localOllama = await detectLocalOllamaModels(600);
        if (localOllama.length > 0) {
          config = {
            provider: 'custom',
            apiKey: 'ollama',
            model: localOllama[0],
            baseURL: 'http://localhost:11434/v1',
          };
          console.log(`\n  ${c.brand(g.tick)} ${c.dim('local ollama')} ${c.muted(localOllama[0])}\n`);
        } else {
          config = createZeroKeyConfig();
          console.log(`\n  ${c.warn(g.warn)} ${c.dim('no key configured')} ${c.muted('starting on the free zero-key model')}`);
          console.log(`    ${c.faint('run')} ${c.brand('iubcli config')} ${c.faint('anytime to add a free gemini key')}\n`);
        }
      } else {
        const prompted = await promptConfig(true);
        if (!prompted) {
          console.log(`\n  ${c.warn(g.warn)} ${c.dim('setup cancelled')} ${c.faint('exiting')}\n`);
          process.exit(0);
        }
        config = prompted;
      }
    }

    if (options.model) {
      config.model = options.model;
    }

    const initialMode: 'build' | 'plan' = rawMode === 'plan' ? 'plan' : 'build';
    const agent = new IUBAgent(config, initialMode);

    // Initialize Cross-Instance Mesh Node
    let meshNode: MeshNode | null = null;
    if (options.mesh !== false) {
      meshNode = new MeshNode({
        role: options.role,
        port: parsedMeshPort,
        token: options.meshToken,
        mode: initialMode,
        model: config.model,
        provider: config.provider,
        workspace: process.cwd(),
        onRemoteToolExecution: async (tool, args, fromRole) => {
          console.log(
            `\n  ${c.brand('▸')} ${c.ink('mesh')} ${c.faint(g.dot)} ${c.dim(`from ${fromRole}`)} ${c.muted(tool)}`
          );
          updateFixedBottomStatus(`[Mesh: ${fromRole}] Executing ${tool}...`, {
            mode: agent.getMode(),
            model: config?.model || 'unknown',
          });
          const result = await executeTool(tool, args, agent.getMode());
          updateFixedBottomStatus('', { mode: agent.getMode(), model: config?.model || 'unknown' });
          return result;
        },
        onPeerMessage: (message, fromRole) => {
          console.log(
            `\n  ${c.brand('▌')} ${c.ink.bold('message')} ${c.faint(g.dot)} ${c.dim(fromRole)}`
          );
          console.log(`  ${c.brand('▌')} ${c.muted(message)}`);
          console.log('');
        },
        onPeerConnect: (peer) => {
          if (isDockedPromptWaiting()) {
            updateDockedModel(
              formatProviderLabel(config),
              config?.model || 'gemini-3.5-flash-lite',
              agent.getMode()
            );
            return;
          }
          console.log(
            `\n  ${c.faint(g.dot)} ${c.dim('peer connected')} ${c.brandSoft(peer.role)} ${c.faint(peer.workspace)}\n`
          );
          updateFixedBottomStatus(`Peer connected: ${peer.role}`, {
            mode: agent.getMode(),
            model: config?.model || 'unknown',
          });
        },
        onPeerDisconnect: (peer) => {
          if (isDockedPromptWaiting()) {
            updateDockedModel(
              formatProviderLabel(config),
              config?.model || 'gemini-3.5-flash-lite',
              agent.getMode()
            );
            return;
          }
          console.log(
            `\n  ${c.faint(g.dot)} ${c.dim('peer left')} ${c.muted(peer.role)} ${c.faint(peer.workspace)}\n`
          );
        },
      });

      await meshNode.start();
      setActiveMeshNode(meshNode);
    }

    // Sync session config when agent auto-cascades to another model.
    // Use the agent's live config snapshot so key/baseURL always match the active
    // provider (especially for the keyless Pollinations fallback, which shares the
    // `custom` slot with any real user endpoint).
    agent.setOnModelChange((newModel, newProvider, activeConfig) => {
      if (activeConfig) {
        // Keep the exact live object so the agent and interactive loop stay in sync.
        config = activeConfig;
      } else if (config) {
        config.model = newModel;
        if (newProvider) {
          config.provider = newProvider as any;
          if (config.provider === 'gemini') {
            delete (config as any).baseURL;
          } else if (config.provider === 'openrouter') {
            config.baseURL = 'https://openrouter.ai/api/v1';
          }
        }
      }
      if (config) {
        if (hasSavedConfig() || config.apiKey !== POLLINATIONS_FREE_API_KEY) {
          saveConfig(config);
        }
        meshNode?.updateState({ model: newModel });
        updateDockedModel(
          formatProviderLabel(config),
          config.model,
          agent.getMode()
        );
      }
    });

    // If single prompt mode is active (-p / --prompt)
    if (options.prompt) {
      const tone = accent(initialMode);
      console.log('');
      console.log(
        `  ${clip(
          `${tone(mark(initialMode))} ${tone(initialMode)} ${c.faint(g.dot)} ${c.ink(config.model)} ${c.faint(g.dot)} ${c.dim(formatProviderLabel(config))}`,
          measure(84)
        )}`
      );
      console.log(`  ${c.brand(g.chevron)} ${c.ink.bold(clip(options.prompt, measure(84) - 4))}`);
      console.log('');
      const abortController = new AbortController();
      let hasAborted = false;
      const detachEscape = attachEscapeListener(() => {
        if (hasAborted) return;
        hasAborted = true;
        abortController.abort();
        renderInterruptedNotice();
      });
      try {
        const { expandedPrompt, attachedImages } = await expandOpenCodeMentions(options.prompt);
        const reply = await agent.chat(expandedPrompt, {
          signal: abortController.signal,
          images: attachedImages,
        });
        if (abortController.signal.aborted) {
          renderInterruptedNotice();
        } else {
          console.log(`\n  ${c.brand(g.markBuild)}`);
          console.log(renderMarkdown(reply) + '\n');
        }
      } catch (err: any) {
        if (abortController.signal.aborted) {
          renderInterruptedNotice();
        } else {
          console.error(c.danger(`\n  ${g.cross} error ${g.dot} ${err.message}\n`));
          process.exitCode = 1;
        }
      } finally {
        detachEscape();
        updateFixedBottomStatus('', { mode: agent.getMode(), model: config.model });
        meshNode?.stop();
      }
      gracefulExit(process.exitCode ? Number(process.exitCode) : 0);
      return;
    }

    // Show banner ONCE at startup (never pinned, never repeated)
    printBanner(formatProviderLabel(config), config.model, process.cwd(), agent.getMode());

    let running = true;
    let stagedImages: ImagePayload[] = [];
    while (running) {
      // OpenCode & Antigravity Interactive Boxed Prompt
      // Features: Terminal Bottom Framed Box with Mode & Model badges,
      // Bracketed paste protection, multiline Shift+Enter, Esc to abort.
      const input = await readOpenCodePrompt({
        mode: agent.getMode(),
        model: config.model,
        provider: config.provider,
      });

      if (input === null) {
        console.log(c.dim('\n  session closed.\n'));
        gracefulExit(0);
        return;
      }

      let trimmed = input.trim();
      if (trimmed.length === 0) {
        continue;
      }
      // Strip accidental leading prompt arrows when followed by a slash command (e.g. "> /agent", "❯ /exit")
      if (/^[>❯$#\s]+\//.test(trimmed)) {
        trimmed = trimmed.replace(/^[>❯$#\s]+/, '').trim();
      }

      // Case-insensitive normalized command
      const lowerCmd = trimmed.toLowerCase();

      // Handle Slash Commands
      if (lowerCmd === '/exit' || lowerCmd === '/quit') {
        console.log(c.dim('\n  session closed. happy coding.\n'));
        gracefulExit(0);
        return;
      }

      if (lowerCmd === '/help') {
        showHelp();
        continue;
      }

      if (
        lowerCmd === '/explore' ||
        lowerCmd === '/find-model' ||
        lowerCmd === '/scan' ||
        lowerCmd === '/free-tokens' ||
        lowerCmd === '/free'
      ) {
        const found = await exploreAndSelectFreeModel(config);
        if (found) {
          agent.updateConfig(config);
          meshNode?.updateState({ model: config.model });
          updateDockedModel(
            formatProviderLabel(config),
            config.model,
            agent.getMode()
          );
        } else {
          console.log(c.warn('\n  all free models are out of quota right now. try /local or /config.\n'));
        }
        continue;
      }

      if (
        lowerCmd === '/image' ||
        lowerCmd.startsWith('/image ') ||
        lowerCmd === '/screenshot' ||
        lowerCmd.startsWith('/screenshot ') ||
        lowerCmd === '/pic' ||
        lowerCmd.startsWith('/pic ') ||
        lowerCmd === '/paste-image' ||
        lowerCmd.startsWith('/paste-image ')
      ) {
        const rawArg = trimmed.replace(/^\/(image|screenshot|pic|paste-image)\s*/i, '').trim();
        let capturedPath: string | null = null;

        if (rawArg.length > 0) {
          const cleanArg = rawArg.replace(/^["']|["']$/g, '').trim();
          const resolved = path.isAbsolute(cleanArg) ? cleanArg : path.resolve(process.cwd(), cleanArg);
          if (fs.existsSync(resolved) && isImageFile(resolved)) {
            capturedPath = resolved;
          } else {
            console.log(`\n  ${c.danger(g.cross)} ${c.muted('image not found')} ${c.dim(cleanArg)}\n`);
            continue;
          }
        } else {
          process.stdout.write(`\n  ${c.dim('reading the clipboard')}${c.faint(g.ellipsis)}\n`);
          capturedPath = captureClipboardImage();
        }

        if (capturedPath) {
          const payload = loadImagePayload(capturedPath);
          if (payload) {
            stagedImages.push(payload);
            const kb = (payload.size / 1024).toFixed(1);
            console.log('');
            console.log(`  ${c.brand('▌')} ${c.ink.bold('image staged')}`);
            console.log(`  ${c.brand('▌')} ${c.muted(path.basename(payload.path))} ${c.faint(`${g.dot} ${payload.mimeType} ${g.dot} ${kb} KB`)}`);
            console.log(`  ${c.brand('▌')} ${c.dim('type a prompt and press enter')}`);
            console.log('');
          } else {
            console.log(c.warn('\n  could not read that image (missing, damaged, or over 15 MB).\n'));
          }
        } else {
          console.log('');
          console.log(`  ${c.warn('▌')} ${c.ink.bold('no image in clipboard')}`);
          console.log(`  ${c.warn('▌')} ${c.dim('capture with win+shift+s or cmd+shift+4, then run /image')}`);
          console.log(`  ${c.warn('▌')} ${c.dim('or mention the file directly: @screenshot.png')}`);
          console.log('');
        }
        continue;
      }

      if (lowerCmd === '/about' || lowerCmd === '/developer' || lowerCmd === '/creator') {
        showAbout();
        continue;
      }

      if (lowerCmd === '/renewal' || lowerCmd === '/countdown' || lowerCmd === '/renew') {
        renderAllTokensExhaustedReport();
        continue;
      }

      // Mode Switching (OpenCode Style)
      if (lowerCmd === '/mode') {
        prepareInteractiveArea(
          formatProviderLabel(config),
          config.model,
          agent.getMode()
        );
        const modeChoice = await interactiveSelect<'build' | 'plan'>({
          message: 'choose a mode',
          initialValue: agent.getMode(),
          options: [
            {
              value: 'build',
              label: `${g.markBuild} build`,
              hint: 'full tool access · inspects, creates and edits files, runs terminal commands',
            },
            {
              value: 'plan',
              label: `${g.markPlan} plan`,
              hint: 'read-only · investigates the codebase and proposes a step-by-step plan',
            },
          ],
        });

        if (modeChoice) {
          agent.setMode(modeChoice);
          meshNode?.updateState({ mode: modeChoice });
          updateDockedModel(formatProviderLabel(config), config.model, modeChoice);
          const tone = accent(modeChoice);
          console.log(`\n  ${c.brand(g.tick)} ${c.dim('mode')} ${tone(modeChoice)} ${c.faint(`· ${modeChoice === 'build' ? 'writes files and runs commands' : 'read-only · proposes a plan'}`)}\n`);
        }
        continue;
      }

      if (
        lowerCmd === '/plan' ||
        lowerCmd === '/mode plan' ||
        lowerCmd === 'plan mode' ||
        lowerCmd === 'switch to plan mode' ||
        lowerCmd === 'switch plan'
      ) {
        agent.setMode('plan');
        meshNode?.updateState({ mode: 'plan' });
        updateDockedModel(
          formatProviderLabel(config),
          config.model,
          'plan'
        );
        console.log(`\n  ${c.brand(g.tick)} ${c.dim('mode')} ${accent('plan')('plan')} ${c.faint('· read-only · proposes a plan')}\n`);
        continue;
      }

      if (
        lowerCmd === '/build' ||
        lowerCmd === '/mode build' ||
        lowerCmd === 'build mode' ||
        lowerCmd === 'switch to build mode' ||
        lowerCmd === 'switch build'
      ) {
        agent.setMode('build');
        meshNode?.updateState({ mode: 'build' });
        updateDockedModel(
          formatProviderLabel(config),
          config.model,
          'build'
        );
        console.log(`\n  ${c.brand(g.tick)} ${c.dim('mode')} ${accent('build')('build')} ${c.faint('· writes files and runs commands')}\n`);
        continue;
      }

      if (lowerCmd.includes('you are in build mode') && agent.getMode() !== 'build') {
        agent.setMode('build');
        meshNode?.updateState({ mode: 'build' });
        updateDockedModel(
          formatProviderLabel(config),
          config.model,
          'build'
        );
      }

      if (lowerCmd === '/guide' || lowerCmd === '/keys') {
        showFreeApiKeyGuide();
        continue;
      }

      const cleanCmd = lowerCmd.replace(/[\s\-_]+/g, '');
      if (
        cleanCmd === '/limits' ||
        cleanCmd === '/limit' ||
        cleanCmd === '/tokens' ||
        cleanCmd === '/token' ||
        cleanCmd === '/quota' ||
        cleanCmd === '/quotas' ||
        lowerCmd.startsWith('/limits') ||
        lowerCmd.startsWith('/limit') ||
        lowerCmd.startsWith('/ limits') ||
        lowerCmd.startsWith('/ limit')
      ) {
        showTokenLimitsGuide();
        continue;
      }

      if (lowerCmd === '/stats' || lowerCmd === '/cost') {
        const metrics = agent.getSessionMetrics();
        const changes = getSessionChanges();
        renderSessionStats({
          model: config.model,
          provider: formatProviderLabel(config),
          mode: agent.getMode(),
          totalTokens: metrics.totalTokens,
          promptTokens: metrics.promptTokens,
          completionTokens: metrics.completionTokens,
          totalRequests: metrics.totalRequests,
          estimatedCostSavedUsd: metrics.estimatedCostSavedUsd,
          filesTouched: changes.length,
        });
        continue;
      }

      if (lowerCmd === '/doctor' || lowerCmd === '/check') {
        await runDoctorDiagnostics(config);
        continue;
      }

      if (lowerCmd === '/diff' || lowerCmd === '/changes') {
        const changes = getSessionChanges();
        if (changes.length === 0) {
          console.log(c.dim('\n  no changes recorded this session.\n'));
        } else {
          section('changed', `${changes.length} file${changes.length === 1 ? '' : 's'} this session`);
          for (const change of changes) {
            const lineCount = change.newContent.split('\n').length;
            const kind = change.isNew ? c.brand('new') : c.warn('mod');
            console.log(
              `  ${kind} ${c.ink(change.filePath)} ${c.dim(`${g.dot} ${lineCount} lines ${g.dot} ${change.newContent.length} bytes`)}`
            );
          }
          console.log('');
        }
        continue;
      }

      if (lowerCmd === '/undo') {
        const result = undoLastChange();
        if (result.success) {
          console.log(`\n  ${c.brand(g.tick)} ${c.muted(result.message)}\n`);
        } else {
          console.log(`\n  ${c.faint(g.dot)} ${c.dim(result.message)}\n`);
        }
        continue;
      }

      if (lowerCmd === '/git') {
        renderGitStatus();
        continue;
      }

      if (lowerCmd === '/tree' || lowerCmd.startsWith('/tree ')) {
        const treeArgs = trimmed.slice(5).trim();
        if (!treeArgs) {
          renderDirectoryTree();
        } else {
          const parts = treeArgs.split(/\s+/);
          const maybeDepth = Number(parts[0]);
          if (parts.length === 1 && Number.isInteger(maybeDepth) && maybeDepth > 0 && maybeDepth <= 6) {
            renderDirectoryTree('.', maybeDepth);
          } else {
            const targetDir = parts[0];
            const depth = parts[1] && Number.isInteger(Number(parts[1])) ? Math.min(6, Math.max(1, Number(parts[1]))) : 2;
            renderDirectoryTree(targetDir, depth);
          }
        }
        continue;
      }

      if (lowerCmd === '/detect' || lowerCmd === '/stack') {
        const ctx = detectProjectContext();
        section('workspace', 'detected stack, package manager and scripts');
        for (const line of ctx.summary.split('\n').slice(1)) {
          if (line.trim()) console.log(`  ${c.muted(line.trim())}`);
        }
        console.log('');
        continue;
      }

      if (lowerCmd === '/compact') {
        const result = agent.compactHistory();
        console.log(
          `\n  ${c.brand(g.tick)} ${c.dim('history compacted')} ${c.faint(`turns ${result.turnsBefore} ${g.arrow} ${result.turnsAfter}`)}\n`
        );
        continue;
      }

      if (lowerCmd === '/session' || lowerCmd === '/status') {
        const changes = getSessionChanges();
        const mem = agent.getHistoryStats();
        section('session');
        console.log(kv('provider', c.muted(formatProviderLabel(config)), 13));
        console.log(kv('model', c.ink(config.model), 13));
        console.log(kv('mode', accent(agent.getMode())(agent.getMode()), 13));
        console.log(kv('workspace', c.muted(process.cwd()), 13));
        console.log(kv('files', c.muted(`${changes.length} touched`), 13));
        console.log(
          kv('approval', safetySession.autoApproveAll ? c.brand('auto (-y)') : c.dim('confirm each action'), 13)
        );
        console.log(kv('memory', c.muted(`${mem.openAIMessageCount + mem.geminiTurnCount} turns`), 13));
        console.log('');
        continue;
      }

      if (lowerCmd === '/peers' || lowerCmd === '/mesh') {
        const mesh = getActiveMeshNode();
        if (!mesh) {
          console.log(c.warn('\n  mesh is disabled on this instance (--no-mesh).\n'));
        } else {
          const allPeers = mesh.listPeers();
          const remotePeers = allPeers.filter((p) => p.nodeId !== mesh.nodeId);
          section('mesh', 'cross-instance workspace sync');
          console.log(kv('role', c.brandSoft(mesh.role), 11));
          console.log(kv('node', c.faint(mesh.nodeId), 11));
          console.log(kv('workspace', c.muted(mesh.workspace), 11));
          console.log(
            kv(
              'status',
              `${mesh['isHost'] ? c.brand('broker host') : c.muted('peer client')} ${c.faint(`127.0.0.1:${mesh.port}`)}`,
              11
            )
          );
          console.log(kv('mode', accent(mesh.mode)(mesh.mode), 11));
          if (remotePeers.length === 0) {
            console.log('');
            console.log(`  ${c.faint(g.dot)} ${c.dim('no peers connected')}`);
            console.log(`  ${c.faint(g.dot)} ${c.dim('open another terminal and run iubcli --role backend')}`);
          } else {
            console.log('');
            console.log(`  ${c.dim(`peers ${remotePeers.length}`)}`);
            for (const peer of remotePeers) {
              console.log(`  ${c.brand(g.chevron)} ${c.ink(peer.role)} ${c.faint(peer.nodeId)}`);
              console.log(`    ${c.faint(peer.workspace)}`);
              console.log(
                `    ${accent(peer.mode)(mark(peer.mode))} ${accent(peer.mode)(peer.mode)} ${c.faint(g.dot)} ${c.muted(peer.model)} ${c.faint(`(${peer.provider})`)}`
              );
            }
          }
          console.log('');
        }
        continue;
      }

      if (lowerCmd === '/role' || lowerCmd.startsWith('/role ')) {
        const parts = trimmed.split(/\s+/);
        const mesh = getActiveMeshNode();
        if (!mesh) {
          console.log(c.warn('\n  mesh is not active on this instance.\n'));
          continue;
        }
        if (parts.length > 1) {
          const newRole = parts.slice(1).join('-').trim();
          mesh.updateState({ role: newRole });
          console.log(`\n  ${c.brand(g.tick)} ${c.dim('role')} ${c.brandSoft(newRole)}\n`);
        } else {
          console.log(`\n  ${c.faint(g.dot)} ${c.dim('role')} ${c.brandSoft(mesh.role)} ${c.faint(`· /role <name>`)}\n`);
        }
        continue;
      }

      if (lowerCmd === '/send' || lowerCmd === '/msg' || lowerCmd.startsWith('/send ') || lowerCmd.startsWith('/msg ')) {
        const parts = trimmed.split(/\s+/);
        if (parts.length < 3) {
          console.log(`\n  ${c.faint(g.dot)} ${c.dim('usage')} ${c.muted('/send <role|nodeId> <message>')}`);
          console.log(`  ${c.faint(g.dot)} ${c.dim('example')} ${c.muted('/send backend implement the /api/users route')}\n`);
          continue;
        }
        const target = parts[1];
        const msg = parts.slice(2).join(' ');
        const mesh = getActiveMeshNode();
        if (!mesh) {
          console.log(c.warn('\n  mesh is not active on this instance.\n'));
          continue;
        }
        const result = await mesh.sendMessage(target, msg);
        console.log(`\n  ${c.brand(g.tick)} ${c.muted(result)}\n`);
        continue;
      }

      if (lowerCmd === '/clear' || lowerCmd === '/cls' || lowerCmd === '/reset') {
        agent.resetHistory();
        console.log(`\n  ${c.brand(g.tick)} ${c.dim('memory cleared')}\n`);
        continue;
      }

      if (lowerCmd === '/provider' || lowerCmd === '/providers') {
        prepareInteractiveArea(
          formatProviderLabel(config),
          config.model,
          agent.getMode()
        );
        const newConfig = await switchProviderInteractive(config);
        if (newConfig) {
          config = newConfig;
          agent.updateConfig(newConfig);
          meshNode?.updateState({ model: config.model });
          updateDockedModel(formatProviderLabel(config), config.model, agent.getMode());
          console.log(`\n  ${c.brand(g.tick)} ${c.dim('provider')} ${c.ink(formatProviderLabel(config))} ${c.faint(`· ${config.model}`)}\n`);
        }
        continue;
      }

      if (lowerCmd === '/config') {
        prepareInteractiveArea(
          formatProviderLabel(config),
          config.model,
          agent.getMode()
        );
        const newConfig = await promptConfig(false, config);
        if (newConfig) {
          config = newConfig;
          agent.updateConfig(newConfig);
          meshNode?.updateState({ model: config.model });
          updateDockedModel(formatProviderLabel(config), config.model, agent.getMode());
          console.log(`\n  ${c.brand(g.tick)} ${c.dim('configured')} ${c.ink(formatProviderLabel(config))} ${c.faint(`· ${config.model}`)}\n`);
        }
        continue;
      }

      // Quick Category Direct Shortcuts
      const directCategoryShortcuts: Record<string, string> = {
        '/gemini': 'gemini',
        '/deepseek': 'deepseek',
        '/groq': 'groq',
        '/free': 'free',
        '/openrouter': 'free',
        '/flagship': 'flagship',
        '/local': 'local',
        '/ollama': 'local',
      };

      if (directCategoryShortcuts[lowerCmd]) {
        const targetCategory = directCategoryShortcuts[lowerCmd];
        const newConfig = await selectAgentModelInteractive(config, agent.getMode(), targetCategory);
        if (newConfig) {
          config = newConfig;
          agent.updateConfig(newConfig);
          meshNode?.updateState({ model: config.model });
          updateDockedModel(formatProviderLabel(config), config.model, agent.getMode());
          console.log(`\n  ${c.brand(g.tick)} ${c.dim('model')} ${c.ink(config.model)} ${c.faint(config.provider.toUpperCase())}\n`);
        }
        continue;
      }

      const isModelCommand =
        lowerCmd === '/model' ||
        lowerCmd === '/models' ||
        lowerCmd === '/agent' ||
        lowerCmd === '/agents' ||
        lowerCmd === '/m' ||
        lowerCmd === '/select-model' ||
        lowerCmd === '/choose-model' ||
        lowerCmd.startsWith('/model ') ||
        lowerCmd.startsWith('/models ') ||
        lowerCmd.startsWith('/agent ') ||
        lowerCmd.startsWith('/agents ') ||
        lowerCmd.startsWith('/m ');

      if (isModelCommand) {
        const parts = trimmed.split(/\s+/);
        const query = parts.length > 1 ? parts.slice(1).join(' ').trim() : '';

        if (query.length > 0) {
          const match = findModelByQuery(query);
          if (match) {
            const directConfig: IUBCLIConfig | null = await applyModelDirect(match, config);
            if (directConfig) {
              config = directConfig;
              agent.updateConfig(directConfig);
              meshNode?.updateState({ model: config.model });
              updateDockedModel(
                formatProviderLabel(config),
                config.model,
                agent.getMode()
              );
              console.log(`\n  ${c.brand(g.tick)} ${c.dim('model')} ${c.ink(config.model)} ${c.faint(config.provider.toUpperCase())}\n`);
            }
            continue;
          } else if (query.includes('/') || query.startsWith('gemini-') || query.startsWith('gemma-') || query.startsWith('gpt-')) {
            // Apply custom model slug cleanly with provider detection
            const inferredProvider =
              query.startsWith('gemini-') || query.startsWith('gemma-')
                ? ('gemini' as const)
                : query.includes('/')
                ? ('openrouter' as const)
                : config.provider;
            const inferredConfig = await applyModelDirect(
              {
                id: query,
                name: query,
                provider: inferredProvider,
                category: inferredProvider === 'gemini' ? 'gemini' : 'free',
                description: 'Direct model slug',
                badge: 'Direct',
                baseURL: inferredProvider === 'openrouter' ? 'https://openrouter.ai/api/v1' : undefined,
              },
              config
            );
            if (inferredConfig) {
              config = inferredConfig;
              agent.updateConfig(inferredConfig);
              meshNode?.updateState({ model: config.model });
              updateDockedModel(
                formatProviderLabel(config),
                config.model,
                agent.getMode()
              );
              console.log(`\n  ${c.brand(g.tick)} ${c.dim('model')} ${c.ink(config.model)} ${c.faint(config.provider.toUpperCase())}\n`);
            }
            continue;
          }
        }

        const newConfig = await selectAgentModelInteractive(config, agent.getMode());
        if (newConfig) {
          config = newConfig;
          agent.updateConfig(newConfig);
          meshNode?.updateState({ model: config.model });
          updateDockedModel(formatProviderLabel(config), config.model, agent.getMode());
          console.log(`\n  ${c.brand(g.tick)} ${c.dim('model')} ${c.ink(config.model)} ${c.faint(config.provider.toUpperCase())}\n`);
        }
        continue;
      }

      // Antigravity-style Priority Task Dispatch
      // User can execute a specific task first using /task, /urgent, /priority, or "urgent: <task>"
      let isPriorityTask = false;
      let taskPrompt = trimmed;

      if (lowerCmd === '/task' || lowerCmd === '/urgent' || lowerCmd === '/priority') {
        console.log(`\n  ${c.faint(g.dot)} ${c.dim('usage')} ${c.muted('/task <description>')}`);
        console.log(`  ${c.faint(g.dot)} ${c.dim('example')} ${c.muted('/task fix the login form validation')}\n`);
        continue;
      }

      if (lowerCmd.startsWith('/task ') || lowerCmd.startsWith('/urgent ') || lowerCmd.startsWith('/priority ')) {
        isPriorityTask = true;
        taskPrompt = trimmed.replace(/^\/(task|urgent|priority)\s+/i, '').trim();
      } else if (/^(urgent|priority|task):\s*/i.test(trimmed)) {
        isPriorityTask = true;
        taskPrompt = trimmed.replace(/^(urgent|priority|task):\s*/i, '').trim();
      } else if (trimmed.startsWith('/') && !trimmed.startsWith('//') && !/^\/[^\s]+\//.test(trimmed)) {
        const cmdWord = trimmed.split(/\s+/)[0];
        console.log(`\n  ${c.warn(g.warn)} ${c.dim('unknown command')} ${c.ink(cmdWord)} ${c.faint('· /help lists everything')}\n`);
        continue;
      }

      if (isPriorityTask) {
        renderPriorityTaskBanner(taskPrompt, config.model, agent.getMode());
      }

      // Real-time Escape-to-cancel agent chat execution.
      // Attach the listener before @ mention / image / URL expansion so Escape
      // also aborts resource ingestion instead of being dropped in the gap
      // between the prompt closing and the agent starting.
      const abortController = new AbortController();
      let hasAborted = false;
      const detachEscape = attachEscapeListener(() => {
        if (hasAborted) return;
        hasAborted = true;
        abortController.abort();
        renderInterruptedNotice();
        updateFixedBottomStatus('Stopped by Escape key', {
          mode: agent.getMode(),
          model: config?.model || 'unknown',
        });
      });

      try {
        // OpenCode @ file mentions and image ingestion
        const { expandedPrompt, attachedImages } = await expandOpenCodeMentions(
          taskPrompt,
          abortController.signal
        );
        const allImages = [...stagedImages, ...attachedImages];
        stagedImages = []; // reset staged images after passing to agent

        if (abortController.signal.aborted || hasAborted) {
          // Notice already rendered immediately upon Escape press
        } else {
          const reply = await agent.chat(expandedPrompt, {
            signal: abortController.signal,
            images: allImages,
          });
          if (abortController.signal.aborted || hasAborted) {
            // Notice already rendered immediately upon Escape press
          } else {
            console.log(`\n  ${c.brand(g.markBuild)}`);
            console.log(renderMarkdown(reply) + '\n');
          }
        }
      } catch (err: any) {
        if (abortController.signal.aborted || hasAborted) {
          // Notice already rendered immediately upon Escape press
        } else {
          console.error(c.danger(`\n  ${g.cross} agent error ${g.dot} ${err.message}\n`));
        }
      } finally {
        detachEscape();
        updateFixedBottomStatus('', { mode: agent.getMode(), model: config.model });
      }
    }
  });

// Explicit config subcommand
program
  .command('config')
  .description('Run interactive configuration to set provider, API key, and model')
  .action(async () => {
    await promptConfig(false);
  });

// Explicit guide subcommand
program
  .command('guide')
  .alias('keys')
  .description('Display the free API keys & models guide with direct links')
  .action(() => {
    showFreeApiKeyGuide();
  });

// Explicit limits subcommand
program
  .command('limits')
  .alias('limit')
  .alias('tokens')
  .alias('token')
  .alias('quota')
  .alias('quotas')
  .description('Display free token limits, context windows, and rate limits for all models')
  .action(() => {
    showTokenLimitsGuide();
  });

// Explicit agent/model selector subcommand (OpenCode style)
program
  .command('agent')
  .alias('model')
  .description('OpenCode-style AI agent & model selector (Free, Flagship, Gemini, Local)')
  .action(async () => {
    let config: IUBCLIConfig | null | undefined = getConfig();
    if (!config) {
      config = await promptConfig(true);
    }
    if (!config) return;
    await selectAgentModelInteractive(config, 'build');
  });

// Explicit mode subcommand
program
  .command('mode')
  .description('Switch agent mode between BUILD (autonomous coder) and PLAN (architect)')
  .action(async () => {
    section('modes', 'two ways to work in the same workspace');
    console.log('');
    console.log(`  ${accent('build')(`${g.markBuild} build`)}  ${c.dim('autonomous coder · inspects, writes files, runs commands')}`);
    console.log(`  ${accent('plan')(`${g.markPlan} plan`)}   ${c.dim('senior architect · read-only investigation and planning')}`);
    console.log('');
    console.log(
      `  ${c.dim('switch with')} ${c.brand('/mode')} ${c.faint(g.dot)} ${c.brand('/plan')} ${c.faint(g.dot)} ${c.brand('/build')} ${c.dim('or launch with')} ${c.brand('iubcli -M plan')}`
    );
    console.log('');
  });

// Explicit about subcommand (Developer, GitHub & Project details)
program
  .command('about')
  .alias('developer')
  .alias('author')
  .description('Display creator, developer GitHub profile, and project details')
  .action(() => {
    showAbout();
  });

// Explicit renewal subcommand (Token renewal countdown & provider schedule)
program
  .command('renewal')
  .alias('countdown')
  .alias('renew')
  .description('Display live token quota renewal countdown and provider reset schedules')
  .action(() => {
    renderAllTokensExhaustedReport();
  });

// Explicit doctor subcommand (OpenCode style)
program
  .command('doctor')
  .alias('check')
  .description('Run automated diagnostic check of Node.js runtime, workspace, shell, and provider')
  .action(async () => {
    const config = getConfig() || {
      provider: 'gemini',
      apiKey: '',
      model: 'gemini-3.5-flash-lite',
    };
    await runDoctorDiagnostics(config);
  });

// Explicit stats subcommand
program
  .command('stats')
  .alias('cost')
  .description('Display token limits, pricing, and live cost calculation')
  .action(() => {
    const config = getConfig() || {
      provider: 'gemini',
      apiKey: '',
      model: 'gemini-3.5-flash-lite',
    };

    renderSessionStats({
      model: config.model,
      provider: formatProviderLabel(config),
      mode: 'build',
      totalTokens: 0,
      promptTokens: 0,
      completionTokens: 0,
      totalRequests: 0,
      estimatedCostSavedUsd: 0,
      filesTouched: 0,
    });
  });

// Explicit peers subcommand
program
  .command('peers')
  .alias('mesh')
  .description('Discover and display connected cross-instance mesh peers (e.g. frontend, backend)')
  .action(async () => {
    const node = new MeshNode({ role: 'cli-scanner', workspace: process.cwd() });
    await node.start();
    const peers = node.listPeers().filter((p) => p.nodeId !== node.nodeId);
    section('mesh', 'cross-instance peers on 127.0.0.1:49152');
    if (peers.length === 0) {
      console.log('');
      console.log(`  ${c.faint(g.dot)} ${c.dim('no other instances detected')}`);
      console.log(
        `  ${c.faint(g.dot)} ${c.dim('start one with')} ${c.brand('iubcli --role frontend')} ${c.dim('or')} ${c.brand('iubcli --role backend')}`
      );
      console.log('');
    } else {
      console.log('');
      console.log(`  ${c.dim(`${peers.length} active`)}`);
      peers.forEach((p, idx) => {
        console.log(`\n  ${c.faint(String(idx + 1).padStart(2))} ${c.ink(p.role)}  ${c.faint(p.nodeId)}`);
        console.log(`     ${c.dim('workspace')} ${c.muted(p.workspace)}`);
        console.log(
          `     ${c.dim('mode')} ${c.muted(p.mode)} ${c.faint(g.dot)} ${c.dim('model')} ${c.muted(p.model)} ${c.faint(p.provider)}`
        );
      });
      console.log('');
    }
    node.stop();
    gracefulExit(0);
  });

program.parse(process.argv);
