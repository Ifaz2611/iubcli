import { Command } from 'commander';
import chalk from 'chalk';
import {
  getAppVersion,
  getConfig,
  promptConfig,
  saveConfig,
  hasSavedConfig,
  createZeroKeyConfig,
  detectLocalOllamaModels,
  formatProviderLabel,
  POLLINATIONS_FREE_API_KEY,
  type IUBCLIConfig,
} from './config.js';
import { IUBAgent } from './agent.js';
import {
  showFreeApiKeyGuide,
  showTokenLimitsGuide,
  renderSessionStats,
  showAbout,
  renderAllTokensExhaustedReport,
} from './ui.js';
import { safetySession, setActiveMeshNode, executeTool } from './tools.js';
import { selectAgentModelInteractive } from './models.js';
import { updateFixedBottomStatus, updateDockedModel, isDockedPromptWaiting } from './prompt.js';
import { MeshNode } from './mesh.js';
import { isTermux } from './image.js';
import { setMobileMode } from './platform.js';
import { runDoctorDiagnostics } from './doctor.js';
import { registerProcessExitHandlers, gracefulExit } from './lifecycle.js';
import { runSinglePrompt, runInteractiveLoop } from './runner.js';

export function createProgram(): Command {
  const program = new Command();
  const versionLabel = isTermux()
    ? `${getAppVersion()} (termux android/${process.arch})`
    : getAppVersion();

  program
    .name('iubcli')
    .description('IUB CLI — Next-Gen Autonomous terminal coding agent.')
    .version(versionLabel, '-v, --version', 'Output the current version')
    .option('-m, --model <model>', 'Override model for this session')
    .option('-M, --mode <mode>', 'Execution mode: "build" (default) or "plan"', 'build')
    .option('-p, --prompt <prompt>', 'Run a single prompt and exit')
    .option('-y, --yes', 'Auto-approve all file writes and shell commands')
    .option(
      '-r, --role <role>',
      'Instance role for cross-instance mesh (e.g. "frontend", "backend")'
    )
    .option('--mesh-port <port>', 'Local port for mesh broker', '49152')
    .option('--mesh-token <token>', 'Shared authentication token for mesh')
    .option('--no-mesh', 'Disable cross-instance mesh networking')
    .option('--mobile', 'Force compact mobile layout for narrow terminal displays')
    .option('--resume [sessionId]', 'Resume the most recent session or a specific saved session id')
    .option(
      '--no-restore-session',
      'Start a fresh session instead of auto-restoring the latest one'
    )
    .action(async (options) => {
      if (options.mobile) {
        setMobileMode(true);
      }
      const rawMode = String(options.mode || 'build')
        .toLowerCase()
        .trim();
      if (rawMode !== 'build' && rawMode !== 'plan') {
        console.error(
          chalk.red(`\nInvalid --mode "${options.mode}". Expected "build" or "plan".\n`)
        );
        process.exit(1);
      }

      let parsedMeshPort: number | undefined;
      if (options.meshPort !== undefined) {
        const p = Number(options.meshPort);
        if (!Number.isInteger(p) || p < 1 || p > 65535) {
          console.error(
            chalk.red(
              `\nInvalid --mesh-port "${options.meshPort}". Expected an integer between 1 and 65535.\n`
            )
          );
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
            console.log(chalk.cyan(` Auto-detected Local Ollama (${localOllama[0]}).`));
          } else {
            config = createZeroKeyConfig();
            console.log(
              chalk.cyan(
                ' No API key configured — starting with Free Zero-Key AI. Run "iubcli config" anytime to add a free Gemini key.'
              )
            );
          }
        } else {
          const prompted = await promptConfig(true);
          if (!prompted) {
            console.log(chalk.yellow('\nSetup cancelled. Exiting.\n'));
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

      // Resume a persisted session: explicit --resume [id], or auto-restore the
      // latest session in interactive mode so restarting never loses context.
      if (options.resume !== undefined && options.resume !== false) {
        const targetId = typeof options.resume === 'string' ? options.resume : undefined;
        const restored = agent.restoreSession(targetId);
        if (restored) {
          console.log(
            chalk.cyan(
              `\nResumed session ${restored.id} (${restored.turns} messages, ${restored.mode.toUpperCase()} mode).\n`
            )
          );
        } else {
          console.log(
            chalk.yellow(
              `\nNo session found${targetId ? ` for "${targetId}"` : ''}. Starting a fresh session.\n`
            )
          );
        }
      } else if (!options.prompt && options.restoreSession !== false) {
        const restored = agent.restoreLatestSession();
        if (restored && restored.turns > 0) {
          console.log(
            chalk.cyan(
              `\nRestored session ${restored.id} (${restored.turns} messages, ${restored.mode.toUpperCase()} mode).\n`
            )
          );
        }
      }

      // Initialize Cross-Instance Mesh Node
      let meshNode: MeshNode | null = null;
      if (options.mesh !== false) {
        meshNode = new MeshNode({
          role: options.role,
          port: parsedMeshPort,
          token: options.meshToken,
          mode: agent.getMode(),
          model: config.model,
          provider: config.provider,
          workspace: process.cwd(),
          onRemoteToolExecution: async (tool, args, fromRole) => {
            console.log(
              chalk.cyan(
                `\n[Mesh RPC from ${chalk.bold(fromRole)}] Executing tool: ${chalk.bold(tool)}`
              )
            );
            updateFixedBottomStatus(`[Mesh: ${fromRole}] Executing ${tool}...`, {
              mode: agent.getMode(),
              model: config?.model || 'unknown',
            });
            const result = await executeTool(tool, args, agent.getMode());
            updateFixedBottomStatus('', {
              mode: agent.getMode(),
              model: config?.model || 'unknown',
            });
            return result;
          },
          onPeerMessage: (message, fromRole) => {
            console.log(
              chalk.bgHex('#002B5C').hex('#00A3FF').bold(`\n [Mesh Message from ${fromRole}]: `) +
                chalk.white(message) +
                '\n'
            );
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
              chalk.green(
                `\n[Mesh] Connected to peer [${chalk.bold(peer.role)}] (${peer.workspace})\n`
              )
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
              chalk.yellow(
                `\n[Mesh] Peer disconnected: [${chalk.bold(peer.role)}] (${peer.workspace})\n`
              )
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
          updateDockedModel(formatProviderLabel(config), config.model, agent.getMode());
        }
      });

      // If single prompt mode is active (-p / --prompt)
      if (options.prompt) {
        await runSinglePrompt(options.prompt, config, agent, meshNode);
        return;
      }

      await runInteractiveLoop({
        agent,
        meshNode,
        getConfig: () => config as IUBCLIConfig,
        setConfig: (nextConfig) => {
          config = nextConfig;
        },
      });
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
      console.log(chalk.bold.hex('#00A3FF')('\nIUB CLI Agent Modes (OpenCode Style):\n'));
      console.log(
        `  ${chalk.green.bold('BUILD Mode:')} Autonomous full-stack coder. Inspects, writes files & runs terminal commands.`
      );
      console.log(
        `  ${chalk.yellow.bold('PLAN Mode:')} Senior Architect. Read-only codebase investigation & architectural planning.\n`
      );
      console.log(
        chalk.gray(
          'Use "/mode", "/plan", or "/build" inside interactive chat or launch with "iubcli -M plan".\n'
        )
      );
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
    .description(
      'Run automated diagnostic check of Node.js runtime, workspace, shell, and provider'
    )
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
    .description(
      'Discover and display connected cross-instance mesh peers (e.g. frontend, backend)'
    )
    .action(async () => {
      const node = new MeshNode({ role: 'cli-scanner', workspace: process.cwd() });
      await node.start();
      const peers = node.listPeers().filter((p) => p.nodeId !== node.nodeId);
      console.log('\n' + chalk.bold.hex('#00A3FF')('Cross-Instance Workspace Mesh Status:'));
      console.log(chalk.dim('─'.repeat(70)));
      if (peers.length === 0) {
        console.log(
          chalk.yellow('  No other active IUB CLI instances detected on 127.0.0.1:49152.')
        );
        console.log(
          chalk.gray('  Start an instance with: iubcli --role frontend or iubcli --role backend\n')
        );
      } else {
        console.log(chalk.bold(`  Active Peers (${peers.length}):`));
        peers.forEach((p, idx) => {
          console.log(
            `  ${idx + 1}. [${chalk.cyan.bold(p.role.toUpperCase())}] (${chalk.gray(p.nodeId)})`
          );
          console.log(`     Workspace: ${chalk.white(p.workspace)}`);
          console.log(`     Mode: ${p.mode.toUpperCase()}  •  Model: ${p.model} (${p.provider})`);
        });
        console.log(chalk.dim('─'.repeat(70)) + '\n');
      }
      node.stop();
      gracefulExit(0);
    });

  return program;
}

export function runCli(argv: string[] = process.argv): void {
  registerProcessExitHandlers();
  createProgram().parse(argv);
}
