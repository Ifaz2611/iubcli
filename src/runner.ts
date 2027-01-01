import chalk from 'chalk';
import type { IUBAgent } from './agent.js';
import type { MeshNode } from './mesh.js';
import type { IUBCLIConfig } from './config.js';
import { formatProviderLabel } from './config.js';
import {
  printBanner,
  renderMarkdown,
  renderPriorityTaskBanner,
  renderInterruptedNotice,
} from './ui.js';
import {
  readOpenCodePrompt,
  expandOpenCodeMentions,
  updateFixedBottomStatus,
  updateDockedModel,
} from './prompt.js';
import { handleInput, normalizePromptInput, type CommandContext } from './commands.js';
import { attachEscapeListener } from './escape.js';
import { gracefulExit } from './lifecycle.js';
import type { ImagePayload } from './image.js';
import { formatErrorForUser } from './errors.js';
import { logError } from './crashlog.js';

export async function runSinglePrompt(
  prompt: string,
  config: IUBCLIConfig,
  agent: IUBAgent,
  meshNode: MeshNode | null
): Promise<void> {
  console.log(
    chalk.cyan(
      `\nRunning single prompt with ${formatProviderLabel(config)} (${config.model}) in [${agent.getMode().toUpperCase()} MODE]:`
    )
  );
  console.log(chalk.white(prompt) + '\n');
  const abortController = new AbortController();
  let hasAborted = false;
  const detachEscape = attachEscapeListener(() => {
    if (hasAborted) return;
    hasAborted = true;
    abortController.abort();
    renderInterruptedNotice();
  });
  try {
    const { expandedPrompt, attachedImages } = await expandOpenCodeMentions(prompt);
    const reply = await agent.chat(expandedPrompt, {
      signal: abortController.signal,
      images: attachedImages,
    });
    if (abortController.signal.aborted) {
      renderInterruptedNotice();
    } else {
      console.log('\n' + renderMarkdown(reply) + '\n');
    }
  } catch (err: any) {
    if (abortController.signal.aborted) {
      renderInterruptedNotice();
    } else {
      logError(
        'single_prompt_failed',
        err,
        { sessionId: agent.getSessionId() },
        agent.getSessionId()
      );
      console.error(chalk.red(`\nError: ${formatErrorForUser(err)}\n`));
      process.exitCode = 1;
    }
  } finally {
    detachEscape();
    updateFixedBottomStatus('', { mode: agent.getMode(), model: config.model });
    meshNode?.stop();
  }
  gracefulExit(process.exitCode ? Number(process.exitCode) : 0);
}

export interface InteractiveLoopOptions {
  agent: IUBAgent;
  meshNode: MeshNode | null;
  getConfig: () => IUBCLIConfig;
  setConfig: (config: IUBCLIConfig) => void;
}

export async function runInteractiveLoop(options: InteractiveLoopOptions): Promise<void> {
  const { agent, meshNode, getConfig, setConfig } = options;
  const stagedImages: ImagePayload[] = [];

  const applyConfig = (
    nextConfig: IUBCLIConfig,
    applyOptions?: { updateAgent?: boolean }
  ): void => {
    setConfig(nextConfig);
    if (applyOptions?.updateAgent !== false) {
      agent.updateConfig(nextConfig);
    }
    meshNode?.updateState({ model: nextConfig.model });
    updateDockedModel(formatProviderLabel(nextConfig), nextConfig.model, agent.getMode());
  };

  const setMode = (mode: 'build' | 'plan'): void => {
    agent.setMode(mode);
    meshNode?.updateState({ mode });
    const current = getConfig();
    updateDockedModel(formatProviderLabel(current), current.model, mode);
  };

  const commandContext: CommandContext = {
    getConfig,
    applyConfig,
    setMode,
    getMeshNode: () => meshNode,
    agent,
    stagedImages,
  };

  // Show banner ONCE at startup (never pinned, never repeated)
  const initialConfig = getConfig();
  printBanner(
    formatProviderLabel(initialConfig),
    initialConfig.model,
    process.cwd(),
    agent.getMode()
  );

  while (true) {
    const config = getConfig();
    // OpenCode & Antigravity Interactive Boxed Prompt
    // Features: Terminal Bottom Framed Box with Mode & Model badges,
    // Bracketed paste protection, multiline Shift+Enter, Esc to abort.
    const input = await readOpenCodePrompt({
      mode: agent.getMode(),
      model: config.model,
      provider: config.provider,
    });

    if (input === null) {
      console.log(chalk.yellow('\nGoodbye! Exiting IUB CLI.\n'));
      gracefulExit(0);
      return;
    }

    const trimmed = normalizePromptInput(input);
    if (trimmed.length === 0) {
      continue;
    }

    const outcome = await handleInput(trimmed, commandContext);
    if (outcome.type === 'continue') {
      continue;
    }
    if (outcome.type === 'exit') {
      gracefulExit(0);
      return;
    }

    const currentConfig = getConfig();
    const { prompt: taskPrompt, isPriorityTask } = outcome;
    if (isPriorityTask) {
      renderPriorityTaskBanner(taskPrompt, currentConfig.model, agent.getMode());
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
        model: getConfig()?.model || 'unknown',
      });
    });

    try {
      // OpenCode @ file mentions and image ingestion
      const { expandedPrompt, attachedImages } = await expandOpenCodeMentions(
        taskPrompt,
        abortController.signal
      );
      const allImages = [...stagedImages, ...attachedImages];
      stagedImages.length = 0; // reset staged images after passing to agent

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
          console.log('\n' + chalk.bold.hex('#00A3FF')('IUB CLI:'));
          console.log(renderMarkdown(reply) + '\n');
        }
      }
    } catch (err: any) {
      if (abortController.signal.aborted || hasAborted) {
        // Notice already rendered immediately upon Escape press
      } else {
        logError(
          'agent_turn_failed',
          err,
          { sessionId: agent.getSessionId() },
          agent.getSessionId()
        );
        console.error(chalk.red(`\nAgent Error: ${formatErrorForUser(err)}\n`));
      }
    } finally {
      detachEscape();
      updateFixedBottomStatus('', { mode: agent.getMode(), model: getConfig().model });
    }
  }
}
