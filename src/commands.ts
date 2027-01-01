import fs from 'node:fs';
import path from 'node:path';
import chalk from 'chalk';
import type { IUBAgent } from './agent.js';
import type { MeshNode } from './mesh.js';
import {
  formatProviderLabel,
  promptConfig,
  switchProviderInteractive,
  type IUBCLIConfig,
} from './config.js';
import { safetySession, getSessionChanges, undoLastChange } from './tools.js';
import {
  captureClipboardImage,
  isImageFile,
  isTermux,
  loadImagePayload,
  resolveImagePath,
  type ImagePayload,
} from './image.js';
import { prepareInteractiveArea, interactiveSelect } from './prompt.js';
import { selectAgentModelInteractive, findModelByQuery, applyModelDirect } from './models.js';
import { exploreAndSelectFreeModel } from './explorer.js';
import { runDoctorDiagnostics } from './doctor.js';
import {
  showHelp,
  showFreeApiKeyGuide,
  showTokenLimitsGuide,
  renderSessionStats,
  renderGitStatus,
  renderDirectoryTree,
  showAbout,
  renderAllTokensExhaustedReport,
} from './ui.js';
import { detectProjectContext } from './detector.js';
import { getCrashLogPath, readRecentLogEntries } from './crashlog.js';

export interface CommandContext {
  getConfig(): IUBCLIConfig;
  applyConfig(nextConfig: IUBCLIConfig, options?: { updateAgent?: boolean }): void;
  setMode(mode: 'build' | 'plan'): void;
  getMeshNode(): MeshNode | null;
  agent: IUBAgent;
  stagedImages: ImagePayload[];
}

export type InputOutcome =
  | { type: 'continue' }
  | { type: 'exit' }
  | { type: 'prompt'; prompt: string; isPriorityTask: boolean };

/**
 * Strip whitespace and accidental leading prompt arrows when followed by a
 * slash command (e.g. "> /agent", "❯ /exit").
 */
export function normalizePromptInput(input: string): string {
  let trimmed = input.trim();
  if (trimmed.length === 0) return '';
  if (/^[>❯$#\s]+\//.test(trimmed)) {
    trimmed = trimmed.replace(/^[>❯$#\s]+/, '').trim();
  }
  return trimmed;
}

function showImageShortcutHelp(capturedPath: string | null): void {
  if (capturedPath) return;
  if (isTermux()) {
    console.log(
      '\n' +
        chalk.bgHex('#FF9900').black.bold('  NO IMAGE FOUND IN TERMUX CLIPBOARD / STORAGE ') +
        '\n' +
        chalk.white('Termux clipboard exposes text only, not image data.\n\n') +
        chalk.yellow('How to attach a screenshot on Termux:') +
        '\n' +
        `  1. Give Termux storage access: ${chalk.cyan.bold('termux-setup-storage')}\n` +
        `  2. Save or receive the image under ${chalk.bold('/sdcard/Pictures/')} (Android screenshots often land in ${chalk.bold('/sdcard/Pictures/Screenshots/')})\n` +
        `  3. Run ${chalk.cyan.bold('/image /sdcard/Pictures/your-file.png')} or mention ${chalk.cyan.bold('@/sdcard/Pictures/your-file.png')}\n` +
        `  4. Optional clipboard text: install the Termux:API app and run ${chalk.cyan.bold('pkg install termux-api')}, then copy an image path and run ${chalk.cyan.bold('/image')}\n` +
        `  5. Any image inside ${chalk.bold('~/storage/')} also works with ${chalk.cyan.bold('/image <path>')}\n`
    );
  } else {
    console.log(
      '\n' +
        chalk.bgHex('#FF9900').black.bold('  NO IMAGE FOUND IN CLIPBOARD ') +
        '\n' +
        chalk.white('No image data was found in your clipboard.\n\n') +
        chalk.yellow('How to paste a screenshot:') +
        '\n' +
        `  1. Take a screenshot: ${chalk.bold('Win + Shift + S')} on Windows, or ${chalk.bold('Cmd + Shift + 4')} on macOS\n` +
        `  2. Return here and run ${chalk.cyan.bold('/image')}\n` +
        `  3. Or mention an image file: ${chalk.cyan.bold('@screenshot.png')} or drag-and-drop the image path into prompt.\n`
    );
  }
}

/**
 * Handle slash commands and normalize plain prompts.
 * Returns whether the input was consumed, should exit, or should be dispatched to the agent.
 */
export async function handleInput(trimmed: string, ctx: CommandContext): Promise<InputOutcome> {
  const config = ctx.getConfig();
  const { agent } = ctx;
  const lowerCmd = trimmed.toLowerCase();

  // Handle Slash Commands
  if (lowerCmd === '/exit' || lowerCmd === '/quit') {
    console.log(chalk.hex('#00A3FF')('\nThanks for using IUB CLI. Happy coding! \n'));
    return { type: 'exit' };
  }

  if (lowerCmd === '/help') {
    showHelp();
    return { type: 'continue' };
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
      ctx.applyConfig(config);
    } else {
      console.log(
        chalk.yellow(
          '\nAll free models currently have zero available quota across all providers.\n'
        )
      );
    }
    return { type: 'continue' };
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
      const resolved = resolveImagePath(cleanArg);
      if (fs.existsSync(resolved) && isImageFile(resolved)) {
        capturedPath = resolved;
      } else {
        console.log(chalk.red(`\nCould not find image file at: ${cleanArg}\n`));
        return { type: 'continue' };
      }
    } else {
      process.stdout.write(chalk.cyan('\nChecking system clipboard for screenshot / image...\n'));
      capturedPath = captureClipboardImage();
    }

    if (capturedPath) {
      const payload = loadImagePayload(capturedPath);
      if (payload) {
        ctx.stagedImages.push(payload);
        const kb = (payload.size / 1024).toFixed(1);
        console.log(
          '\n' +
            chalk.bgHex('#002B5C').hex('#00A3FF').bold('  IMAGE STAGED SUCCESSFULLY ') +
            '\n' +
            `  ${chalk.gray('File:')} ${chalk.white(path.basename(payload.path))}\n` +
            `  ${chalk.gray('Format:')} ${chalk.cyan(payload.mimeType)} (${kb} KB)\n` +
            `  ${chalk.gray('Saved to:')} ${chalk.dim(payload.path)}\n\n` +
            chalk.green.bold('Ready!') +
            chalk.white(
              ' Type your question or prompt (e.g. "Explain this error" or "Code this UI") and press Enter.\n'
            )
        );
      } else {
        console.log(
          chalk.yellow(
            '\nCould not read image payload (file might be damaged or larger than 15MB).\n'
          )
        );
      }
    } else {
      showImageShortcutHelp(capturedPath);
    }
    return { type: 'continue' };
  }

  if (lowerCmd === '/about' || lowerCmd === '/developer' || lowerCmd === '/creator') {
    showAbout();
    return { type: 'continue' };
  }

  if (lowerCmd === '/renewal' || lowerCmd === '/countdown' || lowerCmd === '/renew') {
    renderAllTokensExhaustedReport();
    return { type: 'continue' };
  }

  // Mode Switching (OpenCode Style)
  if (lowerCmd === '/mode') {
    prepareInteractiveArea(formatProviderLabel(config), config.model, agent.getMode());
    const modeChoice = await interactiveSelect<'build' | 'plan'>({
      message: 'Select Agent Mode (OpenCode Style):',
      initialValue: agent.getMode(),
      options: [
        {
          value: 'build',
          label: 'BUILD Mode (Autonomous Full-Stack Coding)',
          hint: 'Full tool access: inspect, create/update files & run terminal commands',
        },
        {
          value: 'plan',
          label: 'PLAN Mode (Senior Architect & Planning)',
          hint: 'Read-only: inspect files, explore architecture & design step-by-step plans',
        },
      ],
    });

    if (modeChoice) {
      ctx.setMode(modeChoice);
      console.log(
        chalk.green(
          `\nAgent mode switched to: ${modeChoice === 'build' ? 'BUILD Mode' : 'PLAN Mode'}\n`
        )
      );
    }
    return { type: 'continue' };
  }

  if (
    lowerCmd === '/plan' ||
    lowerCmd === '/mode plan' ||
    lowerCmd === 'plan mode' ||
    lowerCmd === 'switch to plan mode' ||
    lowerCmd === 'switch plan'
  ) {
    ctx.setMode('plan');
    console.log(
      chalk.hex('#FFB300')(
        '\nActive mode switched to PLAN MODE (Senior Architect & Read-Only Planning).\n'
      )
    );
    return { type: 'continue' };
  }

  if (
    lowerCmd === '/build' ||
    lowerCmd === '/mode build' ||
    lowerCmd === 'build mode' ||
    lowerCmd === 'switch to build mode' ||
    lowerCmd === 'switch build'
  ) {
    ctx.setMode('build');
    console.log(
      chalk.hex('#00A3FF')(
        '\nActive mode switched to BUILD MODE (Autonomous Full-Stack Coding & Execution Enabled).\n'
      )
    );
    return { type: 'continue' };
  }

  if (lowerCmd === 'you are in build mode' && agent.getMode() !== 'build') {
    ctx.setMode('build');
  }

  if (lowerCmd === '/guide' || lowerCmd === '/keys') {
    showFreeApiKeyGuide();
    return { type: 'continue' };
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
    return { type: 'continue' };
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
    return { type: 'continue' };
  }

  if (lowerCmd === '/doctor' || lowerCmd === '/check') {
    await runDoctorDiagnostics(config);
    return { type: 'continue' };
  }

  if (lowerCmd === '/diff' || lowerCmd === '/changes') {
    const changes = getSessionChanges();
    if (changes.length === 0) {
      console.log(
        chalk.yellow('\n No file modifications or creations recorded in this session.\n')
      );
    } else {
      console.log('\n' + chalk.bold.hex('#00A3FF')('Files Modified / Created in this Session:'));
      console.log(chalk.dim('─'.repeat(60)));
      changes.forEach((c, idx) => {
        const status = c.isNew ? chalk.green('[NEW]') : chalk.yellow('[MODIFIED]');
        const lineCount = c.newContent.split('\n').length;
        console.log(
          `  ${idx + 1}. ${status} ${chalk.cyan.bold(c.filePath)} ${chalk.dim(`(${lineCount} lines, ${c.newContent.length} bytes)`)}`
        );
      });
      console.log(chalk.dim('─'.repeat(60)) + '\n');
    }
    return { type: 'continue' };
  }

  if (lowerCmd === '/undo') {
    const result = undoLastChange();
    if (result.success) {
      console.log(chalk.green(`\n${result.message}\n`));
    } else {
      console.log(chalk.yellow(`\n ${result.message}\n`));
    }
    return { type: 'continue' };
  }

  if (lowerCmd === '/git') {
    renderGitStatus();
    return { type: 'continue' };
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
        const depth =
          parts[1] && Number.isInteger(Number(parts[1]))
            ? Math.min(6, Math.max(1, Number(parts[1])))
            : 2;
        renderDirectoryTree(targetDir, depth);
      }
    }
    return { type: 'continue' };
  }

  if (lowerCmd === '/detect' || lowerCmd === '/stack') {
    const ctxInfo = detectProjectContext();
    console.log('\n' + chalk.bold.hex('#00A3FF')('Detected Workspace Environment'));
    console.log(chalk.dim('─'.repeat(60)));
    console.log(
      ctxInfo.summary
        .split('\n')
        .slice(1)
        .map((l) => '  ' + l)
        .join('\n')
    );
    console.log(chalk.dim('─'.repeat(60)) + '\n');
    return { type: 'continue' };
  }

  if (lowerCmd === '/compact') {
    const result = agent.compactHistory();
    console.log(
      chalk.green(
        `\nConversation history compacted!\n` +
          `Turns before: ${chalk.yellow(result.turnsBefore)} -> Turns after: ${chalk.green(result.turnsAfter)}\n` +
          `Context window optimized for faster responses and lower token load.\n`
      )
    );
    return { type: 'continue' };
  }

  if (lowerCmd === '/session' || lowerCmd === '/status') {
    const changes = getSessionChanges();
    const mem = agent.getHistoryStats();
    console.log('\n' + chalk.bold.hex('#00A3FF')('Active Session Status (OpenCode Style)'));
    console.log(chalk.dim('─'.repeat(60)));
    console.log(`  ${chalk.gray('Session ID:')}     ${chalk.cyan(agent.getSessionId())}`);
    console.log(`  ${chalk.gray('Provider:')}       ${chalk.bold(formatProviderLabel(config))}`);
    console.log(`  ${chalk.gray('Active Model:')}   ${chalk.cyan.bold(config.model)}`);
    console.log(
      `  ${chalk.gray('Active Mode:')}    ${agent.getMode() === 'build' ? chalk.green.bold('BUILD') : chalk.yellow.bold('PLAN')}`
    );
    console.log(`  ${chalk.gray('Working Dir:')}    ${chalk.white(process.cwd())}`);
    console.log(`  ${chalk.gray('Files Touched:')}  ${chalk.yellow(changes.length)} files`);
    console.log(
      `  ${chalk.gray('Auto-Approve:')}   ${safetySession.autoApproveAll ? chalk.green('Enabled (-y)') : chalk.gray('Confirm per action')}`
    );
    console.log(
      `  ${chalk.gray('Memory Turns:')}   ${chalk.cyan(mem.openAIMessageCount + mem.geminiTurnCount)} turns`
    );
    console.log(chalk.dim('─'.repeat(60)) + '\n');
    return { type: 'continue' };
  }

  if (lowerCmd === '/sessions') {
    const sessions = agent.listSavedSessions();
    if (sessions.length === 0) {
      console.log(chalk.yellow('\nNo saved sessions found for this workspace yet.\n'));
    } else {
      console.log('\n' + chalk.bold.hex('#00A3FF')('Saved Sessions (newest first)'));
      console.log(chalk.dim('─'.repeat(70)));
      sessions.forEach((s, idx) => {
        const modeBadge = s.mode === 'plan' ? chalk.yellow('PLAN') : chalk.green('BUILD');
        const current = s.id === agent.getSessionId() ? chalk.green(' (active)') : '';
        console.log(
          `  ${chalk.cyan(`${idx + 1}.`)} ${chalk.bold(s.id)}${current} ${chalk.dim(`[${modeBadge}]`)} ${chalk.gray(`${s.messageCount} msgs`)}`
        );
        console.log(
          `     ${chalk.gray(s.updatedAt)} • ${chalk.cyan(s.model)} ${chalk.gray(`(${s.provider})`)}`
        );
        console.log(`     ${chalk.white(s.preview)}`);
      });
      console.log(chalk.dim('─'.repeat(70)));
      console.log(
        chalk.gray('  Resume with ') +
          chalk.cyan('/resume') +
          chalk.gray(' (most recent) or ') +
          chalk.cyan('/resume <id|number>') +
          '\n'
      );
    }
    return { type: 'continue' };
  }

  if (lowerCmd === '/resume' || lowerCmd.startsWith('/resume ')) {
    const arg = trimmed.slice('/resume'.length).trim();
    const sessions = agent.listSavedSessions();
    let targetId: string | undefined;

    if (arg) {
      const numericIndex = Number(arg);
      if (Number.isInteger(numericIndex) && numericIndex >= 1 && numericIndex <= sessions.length) {
        targetId = sessions[numericIndex - 1].id;
      } else {
        const exact = sessions.find((s) => s.id === arg);
        const prefix = sessions.find((s) => s.id.startsWith(arg));
        targetId = exact?.id || prefix?.id || arg;
      }
    }

    const restored = agent.restoreSession(targetId);
    if (!restored) {
      console.log(
        chalk.yellow(
          `\nNo session found${targetId ? ` for "${targetId}"` : ''}. Run ${chalk.cyan('/sessions')} to list saved sessions.\n`
        )
      );
    } else {
      ctx.setMode(restored.mode);
      console.log(
        chalk.green(
          `\nResumed session ${chalk.bold(restored.id)} (${restored.turns} messages, ${restored.mode.toUpperCase()} mode).\n`
        )
      );
    }
    return { type: 'continue' };
  }

  if (lowerCmd === '/peers' || lowerCmd === '/mesh') {
    const mesh = ctx.getMeshNode();
    if (!mesh) {
      console.log(
        chalk.yellow('\nCross-instance mesh is disabled on this instance (--no-mesh).\n')
      );
    } else {
      const allPeers = mesh.listPeers();
      const remotePeers = allPeers.filter((p) => p.nodeId !== mesh.nodeId);
      console.log(
        '\n' + chalk.bold.hex('#00A3FF')('Cross-Instance Workspace Mesh (Multi-Agent Sync)')
      );
      console.log(chalk.dim('─'.repeat(70)));
      console.log(
        `  ${chalk.bold('This Instance:')}  [${chalk.cyan.bold(mesh.role.toUpperCase())}] (Node: ${chalk.gray(mesh.nodeId)})`
      );
      console.log(`  ${chalk.gray('Workspace:')}      ${mesh.workspace}`);
      console.log(
        `  ${chalk.gray('Mesh Status:')}    ${mesh['isHost'] ? chalk.green('Broker Host') : chalk.blue('Peer Client')} on 127.0.0.1:${mesh.port}`
      );
      console.log(
        `  ${chalk.gray('Active Mode:')}   ${mesh.mode === 'build' ? chalk.green('BUILD') : chalk.yellow('PLAN')}`
      );
      console.log(chalk.dim('─'.repeat(70)));
      if (remotePeers.length === 0) {
        console.log(chalk.yellow(`  No other IUB CLI instances connected yet.`));
        console.log(
          chalk.gray(
            `  Tip: Open another terminal in your backend/frontend repo and run "iubcli --role backend"!\n`
          )
        );
      } else {
        console.log(chalk.bold(`  Connected Peers (${remotePeers.length}):`));
        remotePeers.forEach((p, idx) => {
          const roleBadge = chalk.bold.hex('#00A3FF')(`[${p.role.toUpperCase()}]`);
          const modeBadge = p.mode === 'build' ? chalk.green('BUILD') : chalk.yellow('PLAN');
          console.log(`  ${idx + 1}. ${roleBadge} (nodeId: ${chalk.gray(p.nodeId)})`);
          console.log(`     Workspace: ${chalk.white(p.workspace)}`);
          console.log(`     Mode: ${modeBadge}  •  Model: ${chalk.cyan(p.model)} (${p.provider})`);
        });
        console.log(chalk.dim('─'.repeat(70)) + '\n');
      }
    }
    return { type: 'continue' };
  }

  if (lowerCmd === '/role' || lowerCmd.startsWith('/role ')) {
    const parts = trimmed.split(/\s+/);
    const mesh = ctx.getMeshNode();
    if (!mesh) {
      console.log(chalk.yellow('\nMesh is not active on this instance.\n'));
      return { type: 'continue' };
    }
    if (parts.length > 1) {
      const newRole = parts.slice(1).join('-').trim();
      mesh.updateState({ role: newRole });
      console.log(chalk.green(`\nInstance role updated to: [${chalk.bold(newRole)}]\n`));
    } else {
      console.log(
        chalk.cyan(
          `\nCurrent instance role: [${chalk.bold(mesh.role)}] (Usage: /role <frontend|backend|name>)\n`
        )
      );
    }
    return { type: 'continue' };
  }

  if (
    lowerCmd === '/send' ||
    lowerCmd === '/msg' ||
    lowerCmd.startsWith('/send ') ||
    lowerCmd.startsWith('/msg ')
  ) {
    const parts = trimmed.split(/\s+/);
    if (parts.length < 3) {
      console.log(
        chalk.yellow(
          '\nUsage: /send <role|nodeId> <message>\nExample: /send backend Please implement /api/users route.\n'
        )
      );
      return { type: 'continue' };
    }
    const target = parts[1];
    const msg = parts.slice(2).join(' ');
    const mesh = ctx.getMeshNode();
    if (!mesh) {
      console.log(chalk.yellow('\nMesh is not active on this instance.\n'));
      return { type: 'continue' };
    }
    const result = await mesh.sendMessage(target, msg);
    console.log(chalk.green(`\n${result}\n`));
    return { type: 'continue' };
  }

  if (lowerCmd === '/clear' || lowerCmd === '/cls' || lowerCmd === '/reset') {
    agent.resetHistory();
    console.log(chalk.green('Conversation history cleared! Session memory reset.\n'));
    return { type: 'continue' };
  }

  if (lowerCmd === '/logs' || lowerCmd === '/log' || lowerCmd.startsWith('/logs ')) {
    const arg = trimmed.split(/\s+/)[1];
    const count =
      arg && Number.isInteger(Number(arg)) ? Math.min(200, Math.max(1, Number(arg))) : 20;
    const entries = readRecentLogEntries(count);
    if (entries.length === 0) {
      console.log(chalk.yellow(`\nNo log entries found at ${getCrashLogPath()}.\n`));
    } else {
      console.log('\n' + chalk.bold.hex('#00A3FF')(`Recent Crash Log Entries (${entries.length})`));
      console.log(chalk.dim('─'.repeat(70)));
      for (const entry of entries) {
        const level = String(entry.level || 'info').toUpperCase();
        const levelText =
          level === 'ERROR' || level === 'FATAL'
            ? chalk.red(level)
            : level === 'WARN'
              ? chalk.yellow(level)
              : chalk.cyan(level);
        const ts = String(entry.ts || '');
        const event = String(entry.event || '');
        const code = entry.code ? ` [${String(entry.code)}]` : '';
        const error = (entry.error as any)?.message;
        const message = error ? ` — ${String(error).slice(0, 90)}` : '';
        console.log(
          `  ${chalk.gray(ts)} ${levelText} ${chalk.bold(event)}${chalk.yellow(code)}${chalk.white(message)}`
        );
      }
      console.log(chalk.dim('─'.repeat(70)) + '\n');
    }
    return { type: 'continue' };
  }

  if (lowerCmd === '/provider' || lowerCmd === '/providers') {
    prepareInteractiveArea(formatProviderLabel(config), config.model, agent.getMode());
    const newConfig = await switchProviderInteractive(config);
    if (newConfig) {
      ctx.applyConfig(newConfig);
      console.log(
        chalk.green(
          `\nProvider updated to: ${formatProviderLabel(newConfig)} (${newConfig.model})\n`
        )
      );
    }
    return { type: 'continue' };
  }

  if (lowerCmd === '/config') {
    prepareInteractiveArea(formatProviderLabel(config), config.model, agent.getMode());
    const newConfig = await promptConfig(false, config);
    if (newConfig) {
      ctx.applyConfig(newConfig);
      console.log(
        chalk.green(
          `\nConfiguration updated: ${formatProviderLabel(newConfig)} (${newConfig.model})\n`
        )
      );
    }
    return { type: 'continue' };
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
      ctx.applyConfig(newConfig);
      console.log(
        chalk.green(
          `\nActive model updated to: ${newConfig.model} [${newConfig.provider.toUpperCase()}]\n`
        )
      );
    }
    return { type: 'continue' };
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
          ctx.applyConfig(directConfig);
          console.log(
            chalk.green(
              `\nActive model updated to: ${directConfig.model} [${directConfig.provider.toUpperCase()}]\n`
            )
          );
        }
        return { type: 'continue' };
      } else if (
        query.includes('/') ||
        query.startsWith('gemini-') ||
        query.startsWith('gemma-') ||
        query.startsWith('gpt-')
      ) {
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
          ctx.applyConfig(inferredConfig);
          console.log(
            chalk.green(
              `\nActive model updated to: ${inferredConfig.model} [${inferredConfig.provider.toUpperCase()}]\n`
            )
          );
        }
        return { type: 'continue' };
      }
    }

    const newConfig = await selectAgentModelInteractive(config, agent.getMode());
    if (newConfig) {
      ctx.applyConfig(newConfig);
      console.log(
        chalk.green(
          `\nActive model updated to: ${newConfig.model} [${newConfig.provider.toUpperCase()}]\n`
        )
      );
    }
    return { type: 'continue' };
  }

  // Antigravity-style Priority Task Dispatch
  // User can execute a specific task first using /task, /urgent, /priority, or "urgent: <task>"
  let isPriorityTask = false;
  let taskPrompt = trimmed;

  if (lowerCmd === '/task' || lowerCmd === '/urgent' || lowerCmd === '/priority') {
    console.log(
      chalk.yellow('\nUsage: /task <description>\nExample: /task Fix login form validation\n')
    );
    return { type: 'continue' };
  }

  if (
    lowerCmd.startsWith('/task ') ||
    lowerCmd.startsWith('/urgent ') ||
    lowerCmd.startsWith('/priority ')
  ) {
    isPriorityTask = true;
    taskPrompt = trimmed.replace(/^\/(task|urgent|priority)\s+/i, '').trim();
  } else if (/^(urgent|priority|task):\s*/i.test(trimmed)) {
    isPriorityTask = true;
    taskPrompt = trimmed.replace(/^(urgent|priority|task):\s*/i, '').trim();
  } else if (trimmed.startsWith('/') && !trimmed.startsWith('//') && !/^\/[^\s]+\//.test(trimmed)) {
    const cmdWord = trimmed.split(/\s+/)[0];
    console.log(
      chalk.yellow(
        `\nUnknown command "${cmdWord}". Type ${chalk.cyan('/help')} to see all available commands.\n`
      )
    );
    return { type: 'continue' };
  }

  return { type: 'prompt', prompt: taskPrompt, isPriorityTask };
}
