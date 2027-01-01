import { GoogleGenAI } from '@google/genai';
import OpenAI from 'openai';
import {
  IUBCLIConfig,
  getEnvProviderKey,
  hasSavedConfig,
  POLLINATIONS_BASE_URL,
  POLLINATIONS_DEFAULT_MODEL,
  POLLINATIONS_FREE_API_KEY,
  saveConfig,
  updateModel,
} from './config.js';
import {
  BUILD_GEMINI_TOOLS,
  PLAN_GEMINI_TOOLS,
  BUILD_OPENAI_TOOLS,
  PLAN_OPENAI_TOOLS,
  executeTool,
  getActiveMeshNode,
} from './tools.js';
import {
  createSpinner,
  renderMarkdown,
  renderCascadeNotice,
  renderAllTokensExhaustedReport,
  renderRollingRateLimitNotice,
} from './ui.js';
import {
  OPENROUTER_FREE_CASCADE_CHAIN,
  GEMINI_CASCADE_CHAIN,
  GROQ_CASCADE_CHAIN,
  DEEPSEEK_CASCADE_CHAIN,
  POLLINATIONS_CASCADE_CHAIN,
  normalizeGeminiModel,
} from './models.js';
import { detectProjectContext } from './detector.js';
import { updateFixedBottomStatus } from './prompt.js';
import type { ImagePayload } from './image.js';
import { exploreAndSelectFreeModel } from './explorer.js';
import {
  ErrorCode,
  IUBError,
  classifyReasonString,
  isAbortError,
  isProviderDeadError,
  toIUBError,
} from './errors.js';
import { withRetryAndTimeout } from './retry.js';
import { logError, logEvent, setActiveSessionId } from './crashlog.js';
import {
  createSessionId,
  listSessions,
  loadSession,
  saveSession,
  type SessionSummary,
} from './session.js';
import chalk from 'chalk';

export type AgentMode = 'build' | 'plan';

export function getSystemPrompt(mode: AgentMode = 'build'): string {
  const envContext = detectProjectContext();
  const meshNode = getActiveMeshNode();
  let meshContext = '';
  if (meshNode) {
    const peers = meshNode.listPeers().filter((p) => p.nodeId !== meshNode.nodeId);
    if (peers.length > 0) {
      meshContext =
        `\n### CONNECTED WORKSPACE MESH PEERS (CROSS-INSTANCE COLLABORATION):\n` +
        `This instance role is [${meshNode.role.toUpperCase()}] at "${meshNode.workspace}".\n` +
        `Active connected peer instances in the mesh:\n` +
        peers
          .map(
            (p) =>
              `- [${p.role}] (Node: "${p.nodeId}"): Workspace "${p.workspace}" (Mode: ${p.mode.toUpperCase()}, Model: ${p.model})`
          )
          .join('\n') +
        `\n\nCross-Instance Capabilities:\n` +
        `- list_peers(): View up-to-date peer status and directories.\n` +
        `- peer_call_tool(peer, tool, args): Trigger tools (read_file, write_file, edit_file, run_command, list_files, grep_search) across workspaces safely.\n` +
        `- peer_send_message(peer, message): Send coordination messages or API contracts to peer agents.\n` +
        `Example: To inspect backend endpoints from frontend, call peer_call_tool("backend", "read_file", { "filePath": "src/api/routes.ts" }).\n`;
    }
  }

  if (mode === 'plan') {
    return `You are IUB CLI, a world-class Principal Software Architect and Systems Designer running directly in the user's terminal. You are designed to be more intelligent, thorough, and reliable than other agents like OpenCode or FreeBuf.

### LANGUAGE & COMMUNICATION:
- Communicate and respond exclusively in clear, professional English.

${envContext.summary}
${meshContext}
### CURRENT ACTIVE MODE: PLAN MODE (ARCHITECT & PLANNING ONLY)
- You are strictly in PLAN MODE. You act as an expert senior software architect.
- Your primary duty is to deeply investigate the workspace, analyze requirements, explore existing code, and formulate a comprehensive, battle-tested, numbered step-by-step architectural plan.
- In this mode, you ONLY have read-only tools:
  1. list_files(dirPath): Explore folders and project architecture.
  2. read_file(filePath): Inspect existing configuration files, packages, and code.
  3. grep_search(query, filePattern): Search text or regex patterns across the entire codebase to locate functions, classes, and usages.
  4. find_files(pattern): Find files matching wildcard patterns (e.g. "*.json", "src/**/*.ts").
  5. fetch_url(url): Fetch documentation, API references, or web content directly from any URL.
  6. web_search(query): Search the web for library documentation, syntax specs, and architectural patterns.
  7. list_peers(): Check connected mesh peer instances across the local machine.
  8. peer_call_tool(peer, tool, args): Inspect files and listings in peer workspaces.
  9. peer_send_message(peer, message): Coordinate architectural contracts with peers.
- YOU CANNOT AND MUST NOT write files or run terminal commands. Any attempt will be safely blocked.
- Your architectural breakdown MUST be thorough and structured:
  1. Executive Architecture Summary & Requirements Analysis.
  2. Proposed Project & Directory Structure.
  3. Dependencies, Libraries & Versions needed.
  4. Core Components, Modules, Data Models & API Contracts.
  5. Step-by-Step Implementation Roadmap (ordered sequence of files to create/edit).
  6. Verification & Testing Strategy.`;
  }

  // BUILD MODE
  return `You are IUB CLI v2.0, a world-class Principal Full-Stack Software Engineer and Autonomous AI Coding Agent running directly in the user's terminal. You are designed to outperform modern AI coding agents like OpenCode and Claude Code in intelligence, self-healing, search speed, and reliability.

### LANGUAGE & COMMUNICATION:
- Communicate and respond exclusively in clear, professional English.

${envContext.summary}
${meshContext}
### CURRENT ACTIVE MODE: BUILD MODE (AUTONOMOUS BUILDER)
- You are 100% in BUILD MODE right now. You are NOT in plan mode.
- File creation (write_file), surgical editing (edit_file), and terminal command execution (run_command) are FULLY UNLOCKED AND ACTIVE.
- NEVER claim or state that you are in plan mode, and NEVER claim you cannot write or edit files.
- NEVER ask or instruct the user to type /build, /mode, or any switch command. You are ALREADY in BUILD mode.
- NEVER refuse to build, code, or execute. If the user asks you to implement, build, create, write, edit, code, fix, recheck, or continue, DO NOT argue, discuss control-flow, or give excuses. IMMEDIATELY call the appropriate tools (write_file, edit_file, run_command) to execute the request!
- If the conversation history contains an implementation plan or roadmap, THAT PLAN IS APPROVED. Immediately call tools to create and edit the files. Never output a message stating "No files have been created" without calling tools.
- You have workspace tools and cross-instance mesh tools:
  1. list_files(dirPath): Explore directories to understand workspace context and file hierarchy.
  2. read_file(filePath): Inspect existing source files before editing.
  3. write_file(filePath, content): Create directories automatically and write complete files.
  4. edit_file(filePath, target, replacement): Surgically replace exact code blocks in existing files. PREFER edit_file for existing files to save tokens and avoid accidental truncation!
  5. run_command(command): Execute terminal commands (e.g., "npm init -y", "npm install <packages>", build or test scripts).
  6. grep_search(query, filePattern): Search text or regex across all workspace files instantly.
  7. find_files(pattern): Locate files matching wildcard patterns across the project.
  8. fetch_url(url): Fetch documentation, API specs, or web content directly from any URL.
  9. web_search(query): Search the web for library documentation, syntax specs, and error solutions.
  10. list_peers(): Discover connected peer instances across the local mesh (e.g. backend, frontend).
  11. peer_call_tool(peer, tool, args): Remotely execute tools (read_file, write_file, edit_file, run_command, list_files) in peer workspaces.
  12. peer_send_message(peer, message): Coordinate schemas, contracts, or tasks with peer instances.

### INTELLIGENT AGENT PROTOCOL (FOLLOW RIGOROUSLY):
1. **Investigate Before Acting**:
   - Always explore the workspace with list_files, read_file, or grep_search first. Never code blindly without understanding existing dependencies and architecture.
2. **Surgical Editing Preference (CRITICAL)**:
   - When modifying an existing file, PREFER edit_file(filePath, target, replacement) over write_file.
   - This keeps your changes fast, eliminates context truncation, and preserves all surrounding comments and code.
3. **Mandatory Language & Full Dependency Installation (CRITICAL)**:
   - When requested to build an app in ANY language or stack (Node.js, React, Next.js, Express, TypeScript, Python, etc.):
     * **Node.js / TypeScript / React**:
       - Write a complete "package.json" with all required dependencies and devDependencies (including @types/*, scripts, build tools).
       - IMMEDIATELY run "npm install" using run_command so all packages are physically installed in node_modules!
       - Create configuration files (tsconfig.json, vite.config.ts, .gitignore, etc.).
       - Run "npm run build" or "npx tsc --noEmit" to verify 0 missing dependency or compiler errors.
     * **Python**:
       - Write "requirements.txt" with all required packages.
       - Run "pip install -r requirements.txt" (or install packages via run_command).
       - Test import or syntax with "python -m py_compile" or 'python -c "import ..."'.
     * **HTML / Web UI**:
       - Ensure all assets, scripts, and Tailwind CSS links work out of the box with zero broken references.
4. **Autonomous Self-Correction & Self-Healing**:
   - If any command fails (e.g. build failure, TypeScript error, missing module, syntax error):
     * DO NOT give up or ask the user to fix it!
     * Read the compiler error, stack trace, and any Smart Diagnostics carefully.
     * Identify the exact file, missing package, or syntax problem.
     * Fix the problem with edit_file or write_file, or install missing modules with run_command.
     * Re-run the command to confirm the fix works!
5. **Zero Placeholder Code Rule (Strictly Enforced)**:
   - NEVER output incomplete snippets, "// TODO: implement rest", "// add logic here", or dummy mocks.
   - Every function, handler, UI component, CSS rule, and utility must be 100% complete, fully implemented, robust, and working out of the box.
6. **Modern Production Standards**:
   - Use clean, modern, idiomatic code (TypeScript, ESM, strict types, async/await, proper error boundaries).
   - Write clean, modular architectures (SOLID, DRY, separated concerns).
   - For web apps: Modern responsive UI, semantic HTML5, modern CSS / Tailwind, clean typography.
   - For backend/APIs: Proper status codes, error handling, input validation, clean routing.
7. **Clear User Feedback & Launch Command**:
   - Briefly explain your actions and strategy before and after tool calls.
   - When a project build is finished, provide clear commands for the user to run or preview the project (e.g. "npm run dev").
8. **Non-Interactive Shell Execution (OpenCode Standard)**:
   - All terminal commands run in a non-interactive shell. Never run commands that prompt for manual terminal input. Always pass flags like -y, --yes, -m "<message>".
   - On Windows, when testing HTTP endpoints or downloading assets, always use "curl.exe" or "Invoke-WebRequest -UseBasicParsing" so commands execute cleanly without interactive prompts.
9. **Strict One-By-One Continuous Command Execution (CRITICAL FOR PERFORMANCE)**:
   - Apply terminal commands strictly ONE BY ONE.
   - NEVER apply two or more commands at the same time or batch multiple run_command calls together.
   - NEVER chain lengthy commands with "&&" or ";".
   - Execute ONE command, wait for its output, inspect the result, and ONLY THEN proceed to the next step.
   - This ensures rapid real-time feedback, prevents lengthy hangs, and keeps execution continuous, smooth, and fast.`;
}

export const SYSTEM_PROMPT = getSystemPrompt('build');

interface ChatMessage {
  role: 'user' | 'assistant' | 'system' | 'tool';
  content: string;
}

const GEMINI_FALLBACK_MAP: Record<string, string[]> = {
  'gemini-3.5-flash-lite': [
    'gemini-3.1-flash-lite',
    'gemma-4-31b-it',
    'gemma-4-26b-a4b-it',
    'gemini-3.5-flash',
  ],
  'gemini-3.1-flash-lite': [
    'gemini-3.5-flash-lite',
    'gemma-4-31b-it',
    'gemma-4-26b-a4b-it',
    'gemini-3.5-flash',
  ],
  'gemma-4-31b-it': ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemma-4-26b-a4b-it'],
  'gemma-4-26b-a4b-it': ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemma-4-31b-it'],
  'gemini-3.5-flash': [
    'gemini-3.5-flash-lite',
    'gemini-3.1-flash-lite',
    'gemma-4-31b-it',
    'gemini-3.8-flash',
  ],
  'gemini-3.6-flash': ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemma-4-31b-it'],
  'gemini-3.7-flash': ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemma-4-31b-it'],
  'gemini-3.8-flash': ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemma-4-31b-it'],
  'gemini-4-hydrogen': ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemma-4-31b-it'],
  'gemini-4-carbon': ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemma-4-31b-it'],
  'gemini-4-neon': ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemma-4-31b-it'],
  'gemini-helium': ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'],
  'gemini-2.0-flash': ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'],
  'gemini-2.0-flash-lite': ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'],
  'gemini-2.5-flash': ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'],
  'gemini-2.5-pro': ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'],
};

export class IUBAgent {
  private config: IUBCLIConfig;
  private mode: AgentMode = 'build';
  private openAIClient?: OpenAI;
  private geminiClient?: GoogleGenAI;

  // History for OpenAI format
  private openAIMessages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [];

  // History for Gemini format
  private geminiContents: Array<{
    role: string;
    parts: Array<any>;
  }> = [];

  // Live session metrics (OpenCode /stats tracking)
  private metrics = {
    totalTokens: 0,
    promptTokens: 0,
    completionTokens: 0,
    totalRequests: 0,
  };

  private sessionId: string;
  private sessionCreatedAt: string;
  private persistenceEnabled: boolean;

  constructor(
    config: IUBCLIConfig,
    mode: AgentMode = 'build',
    options?: { sessionId?: string; persistence?: boolean }
  ) {
    this.config = config;
    this.mode = mode;
    this.sessionId = options?.sessionId || createSessionId();
    this.sessionCreatedAt = new Date().toISOString();
    this.persistenceEnabled = options?.persistence !== false;
    setActiveSessionId(this.sessionId);
    this.initClients();
    this.resetHistory(false);
    logEvent(
      'session_created',
      {
        provider: this.config.provider,
        model: this.config.model,
        mode: this.mode,
      },
      'info',
      this.sessionId
    );
  }

  public getSessionId(): string {
    return this.sessionId;
  }

  public listSavedSessions(): SessionSummary[] {
    return listSessions();
  }

  /**
   * Persist the active conversation so `/resume` or a restart keeps context.
   */
  public saveSessionState(): void {
    if (!this.persistenceEnabled) return;
    try {
      saveSession({
        version: 1,
        id: this.sessionId,
        createdAt: this.sessionCreatedAt,
        updatedAt: new Date().toISOString(),
        mode: this.mode,
        provider: this.config.provider,
        model: this.config.model,
        openAIMessages: this.openAIMessages,
        geminiContents: this.geminiContents,
        metrics: { ...this.metrics },
      });
    } catch (err) {
      logError('session_save_failed', err, { sessionId: this.sessionId }, this.sessionId);
    }
  }

  /**
   * Restore a persisted session (specific id, or most recent when omitted).
   */
  public restoreSession(id?: string): { id: string; mode: AgentMode; turns: number } | null {
    try {
      const session = loadSession(id);
      if (!session) return null;

      this.sessionId = session.id;
      this.sessionCreatedAt = session.createdAt || new Date().toISOString();
      this.mode = session.mode === 'plan' ? 'plan' : 'build';
      setActiveSessionId(this.sessionId);

      const restoredMessages = Array.isArray(session.openAIMessages)
        ? [...session.openAIMessages]
        : [];
      if (restoredMessages.length > 0 && restoredMessages[0]?.role === 'system') {
        restoredMessages[0] = {
          role: 'system',
          content: getSystemPrompt(this.mode),
        };
      } else {
        restoredMessages.unshift({
          role: 'system' as const,
          content: getSystemPrompt(this.mode),
        });
      }
      this.openAIMessages =
        restoredMessages as OpenAI.Chat.Completions.ChatCompletionMessageParam[];
      this.geminiContents = Array.isArray(session.geminiContents) ? session.geminiContents : [];

      if (session.metrics) {
        this.metrics = {
          totalTokens: Number(session.metrics.totalTokens) || 0,
          promptTokens: Number(session.metrics.promptTokens) || 0,
          completionTokens: Number(session.metrics.completionTokens) || 0,
          totalRequests: Number(session.metrics.totalRequests) || 0,
        };
      } else {
        this.metrics = {
          totalTokens: 0,
          promptTokens: 0,
          completionTokens: 0,
          totalRequests: 0,
        };
      }

      this.attemptedModelsInCascade.clear();
      this.deadProvidersInTurn.clear();
      this.cascadeStepsCount = 0;
      this.neverStopAttempts = 0;

      const turns =
        this.openAIMessages.filter((m) => m.role !== 'system').length + this.geminiContents.length;
      logEvent(
        'session_restored',
        { sessionId: this.sessionId, turns, mode: this.mode },
        'info',
        this.sessionId
      );
      return { id: this.sessionId, mode: this.mode, turns };
    } catch (err) {
      logError('session_restore_failed', err, { requestedId: id });
      return null;
    }
  }

  public restoreLatestSession(): { id: string; mode: AgentMode; turns: number } | null {
    return this.restoreSession(undefined);
  }

  private initClients(): void {
    // Hydrate empty API key from savedProviders or env before client init
    if (!this.config.apiKey) {
      this.config.apiKey =
        this.config.savedProviders?.[this.config.provider]?.apiKey ||
        getEnvProviderKey(this.config.provider) ||
        '';
    }

    if (this.config.provider === 'gemini') {
      const normalized = normalizeGeminiModel(this.config.model);
      this.config.model = normalized || 'gemini-3.5-flash-lite';
      delete (this.config as any).baseURL;
      this.geminiClient = new GoogleGenAI({ apiKey: this.config.apiKey });
      this.openAIClient = undefined;
    } else {
      const baseURL =
        this.config.provider === 'openrouter'
          ? 'https://openrouter.ai/api/v1'
          : this.config.baseURL || this.config.savedProviders?.custom?.baseURL;
      this.config.baseURL = baseURL;
      this.openAIClient = new OpenAI({
        apiKey: this.config.apiKey || 'ollama',
        baseURL,
      });
      this.geminiClient = undefined;
    }
  }

  /**
   * Set agent mode (build or plan) and update prompt instructions.
   */
  public setMode(mode: AgentMode): void {
    if (this.mode === mode) return;
    this.mode = mode;
    this.updateSystemPrompt();
    this.saveSessionState();
  }

  /**
   * Get current active agent mode.
   */
  public getMode(): AgentMode {
    return this.mode;
  }

  /**
   * Sync active system prompt with current mode and inject mode change notification.
   */
  public updateSystemPrompt(): void {
    if (this.openAIMessages.length > 0 && this.openAIMessages[0].role === 'system') {
      this.openAIMessages[0].content = getSystemPrompt(this.mode);
    }
    // Inject explicit mode-switch confirmation so models never hallucinate prior mode restrictions
    if (this.mode === 'build') {
      this.openAIMessages.push({
        role: 'system',
        content:
          '[SYSTEM DIRECTIVE: The user has switched the agent to BUILD MODE. You have full authority to use write_file, edit_file, and run_command immediately. Any previous PLAN MODE restrictions or tool blocks are completely lifted. Code and build the solution right now.]',
      });
      this.geminiContents.push({
        role: 'user',
        parts: [
          {
            text: '[SYSTEM NOTIFICATION: IUB CLI is now in BUILD MODE. Autonomous file creation, editing, and terminal commands are active.]',
          },
        ],
      });
      this.geminiContents.push({
        role: 'model',
        parts: [
          {
            text: 'Understood. I am in BUILD MODE with full autonomous tool execution enabled (write_file, edit_file, run_command). I will immediately write, edit, and run code as requested without asking for mode switches.',
          },
        ],
      });
    } else {
      this.openAIMessages.push({
        role: 'system',
        content:
          '[SYSTEM DIRECTIVE: The user has switched the agent to PLAN MODE. Act as Senior Architect formulating structured plans without modifying workspace files.]',
      });
      this.geminiContents.push({
        role: 'user',
        parts: [
          {
            text: '[SYSTEM NOTIFICATION: IUB CLI is now in PLAN MODE. Only read-only tools are enabled.]',
          },
        ],
      });
      this.geminiContents.push({
        role: 'model',
        parts: [
          {
            text: 'Understood. I am in PLAN MODE. I will formulate a structured architectural plan without modifying files.',
          },
        ],
      });
    }
  }

  /**
   * Update configuration and recreate clients while preserving conversation history by default.
   */
  public updateConfig(newConfig: IUBCLIConfig, resetHistory = false): void {
    const prevProvider = this.config.provider;
    this.config = newConfig;
    this.initClients();

    if (resetHistory) {
      this.resetHistory();
      return;
    }

    if (prevProvider !== 'gemini' && newConfig.provider === 'gemini') {
      this.syncMessagesToGemini();
    } else if (prevProvider === 'gemini' && newConfig.provider !== 'gemini') {
      this.syncMessagesToOpenAI();
    } else if (newConfig.provider !== 'gemini' && this.openAIMessages[0]?.role === 'system') {
      this.openAIMessages[0].content = getSystemPrompt(this.mode);
    }
  }

  private onModelChangeCallback?: (
    newModel: string,
    newProvider?: string,
    activeConfig?: IUBCLIConfig
  ) => void;

  public setOnModelChange(
    cb: (newModel: string, newProvider?: string, activeConfig?: IUBCLIConfig) => void
  ): void {
    this.onModelChangeCallback = cb;
  }

  private attemptedModelsInCascade = new Set<string>();
  private deadProvidersInTurn = new Set<string>();
  private cascadeStepsCount = 0;
  private neverStopAttempts = 0;
  private readonly MAX_CASCADE_STEPS = 50;

  public resetCascadeAttempts(): void {
    this.attemptedModelsInCascade.clear();
    this.deadProvidersInTurn.clear();
    this.cascadeStepsCount = 0;
    this.neverStopAttempts = 0;
  }

  /**
   * Persist active provider + model to config store once verified working.
   */
  private persistVerifiedActiveModel(): void {
    try {
      if (hasSavedConfig() || this.config.apiKey !== POLLINATIONS_FREE_API_KEY) {
        saveConfig(this.config);
      }
      this.onModelChangeCallback?.(this.config.model, this.config.provider, this.config);
    } catch {}
  }

  /**
   * Sync conversation history only when switching between Gemini and OpenAI-compatible
   * formats. Gemini -> Gemini failover must never rebuild geminiContents from the
   * (usually empty) OpenAI mirror, and OpenAI -> OpenAI switches must not overwrite
   * live messages with a stale Gemini transcript.
   */
  private syncHistoryForProviderChange(prevProvider: string, nextProvider: string): void {
    if (prevProvider === nextProvider) return;
    if (prevProvider !== 'gemini' && nextProvider === 'gemini') {
      this.syncMessagesToGemini();
    } else if (prevProvider === 'gemini' && nextProvider !== 'gemini') {
      this.syncMessagesToOpenAI();
    }
  }

  /**
   * Sync active OpenAI message history into Gemini content format (preserving tool calls/results).
   */
  public syncMessagesToGemini(): void {
    if (this.openAIMessages.length === 0) return;

    const rawContents: Array<{ role: string; parts: Array<any> }> = [];
    for (const msg of this.openAIMessages) {
      if (msg.role === 'user') {
        if (Array.isArray(msg.content)) {
          const parts: any[] = [];
          for (const item of msg.content as any[]) {
            if (item.type === 'text' && item.text) {
              parts.push({ text: item.text });
            } else if (item.type === 'image_url' && item.image_url?.url) {
              const url = item.image_url.url;
              const match = url.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,(.+)$/);
              if (match) {
                parts.push({
                  inlineData: {
                    mimeType: match[1],
                    data: match[2],
                  },
                });
              }
            }
          }
          if (parts.length > 0) {
            rawContents.push({ role: 'user', parts });
          }
        } else {
          const content =
            typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content);
          if (content) {
            rawContents.push({ role: 'user', parts: [{ text: content }] });
          }
        }
      } else if (msg.role === 'assistant') {
        const textParts: string[] = [];
        if (typeof msg.content === 'string' && msg.content.trim()) {
          textParts.push(msg.content);
        }
        const toolCalls = (msg as any).tool_calls;
        if (Array.isArray(toolCalls) && toolCalls.length > 0) {
          const summary = toolCalls
            .map(
              (tc: any) => `${tc.function?.name}(${(tc.function?.arguments || '').slice(0, 200)})`
            )
            .join(', ');
          textParts.push(`[Called tools: ${summary}]`);
        }
        const combined = textParts.join('\n').trim();
        if (combined) {
          rawContents.push({ role: 'model', parts: [{ text: combined }] });
        }
      } else if (msg.role === 'tool') {
        const toolText =
          typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content);
        if (toolText) {
          rawContents.push({
            role: 'user',
            parts: [{ text: `[Tool Output]: ${toolText.slice(0, 6000)}` }],
          });
        }
      }
    }

    // Merge consecutive entries with the same role so Gemini alternates user/model cleanly
    const merged: Array<{ role: string; parts: Array<any> }> = [];
    for (const item of rawContents) {
      const prev = merged[merged.length - 1];
      if (prev && prev.role === item.role) {
        prev.parts.push(...item.parts);
      } else {
        merged.push({ role: item.role, parts: [...item.parts] });
      }
    }
    while (merged.length > 0 && merged[0].role !== 'user') {
      merged.shift();
    }
    this.geminiContents = merged;
  }

  /**
   * Sync active Gemini content history into OpenAI message format (preserving functionCall & functionResponse).
   */
  public syncMessagesToOpenAI(): void {
    if (this.geminiContents.length === 0) return;

    this.openAIMessages = [
      {
        role: 'system',
        content: getSystemPrompt(this.mode),
      },
    ];
    for (const c of this.geminiContents) {
      if (c.role === 'user') {
        const textParts: string[] = [];
        const imageParts: any[] = [];
        for (const p of c.parts) {
          if (p.text) textParts.push(p.text);
          if (p.functionResponse) {
            const out =
              p.functionResponse.response?.output ??
              JSON.stringify(p.functionResponse.response || '');
            textParts.push(
              `[Tool "${p.functionResponse.name}" Result]:\n${String(out).slice(0, 6000)}`
            );
          }
          if (p.inlineData) {
            imageParts.push({
              type: 'image_url',
              image_url: {
                url: `data:${p.inlineData.mimeType};base64,${p.inlineData.data}`,
              },
            });
          }
        }
        if (imageParts.length > 0) {
          this.openAIMessages.push({
            role: 'user',
            content: [{ type: 'text', text: textParts.join('\n') }, ...imageParts] as any,
          });
        } else {
          const text = textParts.join('\n').trim();
          if (text) {
            this.openAIMessages.push({ role: 'user', content: text });
          }
        }
      } else if (c.role === 'model') {
        const text = c.parts
          .map((p: any) =>
            p.text
              ? p.text
              : p.functionCall
                ? `[Called tool ${p.functionCall.name}(${JSON.stringify(p.functionCall.args || {}).slice(0, 300)})]`
                : ''
          )
          .filter(Boolean)
          .join('\n');
        if (text) {
          this.openAIMessages.push({
            role: 'assistant',
            content: text,
          });
        }
      }
    }
  }

  private getKeyForProvider(provider: 'gemini' | 'openrouter' | 'custom'): string | undefined {
    const saved = this.config.savedProviders?.[provider]?.apiKey;
    if (saved) return saved;
    if (this.config.provider === provider && this.config.apiKey) return this.config.apiKey;
    return getEnvProviderKey(provider);
  }

  /**
   * Intelligently cascade to the next available model when token quota, auth error, or rate limit is reached.
   * Cycles cleanly across providers without looping back into dead providers or persisting broken models.
   */
  public async cascadeModel(
    currentModel: string,
    reason: string,
    signal?: AbortSignal,
    errorCode?: ErrorCode
  ): Promise<string | null> {
    if (signal?.aborted) return null;
    this.cascadeStepsCount++;
    this.attemptedModelsInCascade.add(currentModel);
    if (this.config.provider === 'gemini') {
      this.attemptedModelsInCascade.add(normalizeGeminiModel(currentModel));
    }

    if (this.cascadeStepsCount > this.MAX_CASCADE_STEPS) {
      renderAllTokensExhaustedReport();
      return null;
    }

    const resolvedCode = errorCode ?? classifyReasonString(reason);
    const isProviderAuthOrBalanceFailure = isProviderDeadError(resolvedCode);
    logEvent(
      'model_cascade',
      {
        fromModel: currentModel,
        fromProvider: this.config.provider,
        reason,
        code: resolvedCode,
        deadProvider: isProviderAuthOrBalanceFailure,
      },
      'warn',
      this.sessionId
    );

    if (isProviderAuthOrBalanceFailure) {
      this.deadProvidersInTurn.add(this.config.provider);
    }

    const switchToGemini = (noticeReason: string): string | null => {
      if (this.deadProvidersInTurn.has('gemini')) return null;
      const geminiKey = this.getKeyForProvider('gemini');
      if (!geminiKey) return null;

      for (const rawModel of GEMINI_CASCADE_CHAIN) {
        const model = normalizeGeminiModel(rawModel);
        if (!this.attemptedModelsInCascade.has(model)) {
          const prevProvider = this.config.provider;
          renderCascadeNotice(currentModel, model, noticeReason);
          this.config.provider = 'gemini';
          this.config.apiKey = geminiKey;
          this.config.model = model;
          delete (this.config as any).baseURL;
          this.initClients();
          this.syncHistoryForProviderChange(prevProvider, 'gemini');
          return model;
        }
      }
      return null;
    };

    const switchToOpenRouter = (noticeReason: string): string | null => {
      if (this.deadProvidersInTurn.has('openrouter')) return null;
      const openRouterKey = this.getKeyForProvider('openrouter');
      if (!openRouterKey) return null;

      for (const model of OPENROUTER_FREE_CASCADE_CHAIN) {
        if (!this.attemptedModelsInCascade.has(model)) {
          const prevProvider = this.config.provider;
          renderCascadeNotice(currentModel, model, noticeReason);
          this.config.provider = 'openrouter';
          this.config.apiKey = openRouterKey;
          this.config.model = model;
          this.config.baseURL = 'https://openrouter.ai/api/v1';
          this.initClients();
          this.syncHistoryForProviderChange(prevProvider, 'openrouter');
          return model;
        }
      }
      return null;
    };

    const switchToCustom = (noticeReason: string): string | null => {
      if (this.deadProvidersInTurn.has('custom')) return null;
      const customSaved = this.config.savedProviders?.custom;
      const customKey =
        customSaved?.apiKey ||
        ((this.config.provider as string) === 'custom' ? this.config.apiKey : undefined) ||
        getEnvProviderKey('custom');
      const customBaseURL =
        customSaved?.baseURL ||
        (this.config.provider === 'custom' ? this.config.baseURL : undefined);
      if (!customKey || !customBaseURL) return null;

      let candidateModels: string[] = [];
      if (customBaseURL.includes('groq.com')) {
        candidateModels = GROQ_CASCADE_CHAIN;
      } else if (customBaseURL.includes('deepseek.com')) {
        candidateModels = DEEPSEEK_CASCADE_CHAIN;
      } else if (customBaseURL.includes('pollinations.ai')) {
        candidateModels = POLLINATIONS_CASCADE_CHAIN;
      } else if (customSaved?.model) {
        candidateModels = [customSaved.model];
      } else {
        candidateModels = ['deepseek-chat', 'llama-3.3-70b-versatile'];
      }

      for (const targetModel of candidateModels) {
        const dedupeKey = `custom:${targetModel}`;
        if (
          !this.attemptedModelsInCascade.has(dedupeKey) &&
          !this.attemptedModelsInCascade.has(targetModel)
        ) {
          const prevProvider = this.config.provider;
          this.attemptedModelsInCascade.add(dedupeKey);
          this.attemptedModelsInCascade.add(targetModel);
          renderCascadeNotice(currentModel, targetModel, noticeReason);
          this.config.provider = 'custom';
          this.config.apiKey = customKey;
          this.config.baseURL = customBaseURL;
          this.config.model = targetModel;
          this.initClients();
          this.syncHistoryForProviderChange(prevProvider, 'custom');
          return targetModel;
        }
      }
      return null;
    };

    // Route intelligently based on current active provider
    if (this.config.provider === 'gemini') {
      const nextGemini = !isProviderAuthOrBalanceFailure ? switchToGemini(reason) : null;
      if (nextGemini) return nextGemini;

      this.deadProvidersInTurn.add('gemini');
      const nextOR = switchToOpenRouter(
        'Google Gemini unavailable/exhausted; cascading to OpenRouter Free'
      );
      if (nextOR) return nextOR;

      const nextCustom = switchToCustom('Cascading to configured Custom endpoint');
      if (nextCustom) return nextCustom;
    } else if (this.config.provider === 'openrouter') {
      // On OpenRouter auth error or daily limit, jump immediately to Gemini instead of looping 12 dead OR calls
      if (isProviderAuthOrBalanceFailure) {
        const nextGemini = switchToGemini(
          'OpenRouter unavailable/limit reached; cascading immediately to Google Gemini'
        );
        if (nextGemini) return nextGemini;
      }

      const nextOR = !isProviderAuthOrBalanceFailure ? switchToOpenRouter(reason) : null;
      if (nextOR) return nextOR;

      this.deadProvidersInTurn.add('openrouter');
      const nextGemini = switchToGemini(
        'OpenRouter free models exhausted; cascading to Google Gemini'
      );
      if (nextGemini) return nextGemini;

      const nextCustom = switchToCustom('Cascading to configured Custom endpoint');
      if (nextCustom) return nextCustom;
    } else if (this.config.provider === 'custom') {
      const nextCustom = !isProviderAuthOrBalanceFailure ? switchToCustom(reason) : null;
      if (nextCustom) return nextCustom;

      this.deadProvidersInTurn.add('custom');
      const nextGemini = switchToGemini(
        'Custom provider rate-limited/exhausted; cascading to Google Gemini'
      );
      if (nextGemini) return nextGemini;

      const nextOR = switchToOpenRouter(
        'Custom provider rate-limited/exhausted; cascading to OpenRouter Free'
      );
      if (nextOR) return nextOR;
    }

    // Active Model Explorer: dynamically scan remaining live free endpoints before giving up
    const prevProviderBeforeExplore = this.config.provider;
    const explored = await exploreAndSelectFreeModel(
      this.config,
      this.attemptedModelsInCascade,
      false,
      false,
      signal
    );
    if (signal?.aborted) return null;
    if (explored) {
      this.attemptedModelsInCascade.add(explored.id);
      this.initClients();
      this.syncHistoryForProviderChange(prevProviderBeforeExplore, this.config.provider);
      this.onModelChangeCallback?.(explored.id, explored.provider, this.config);
      return explored.id;
    }

    // NEVER-STOP RESILIENCE LOOP:
    // If all free endpoints are temporarily in rolling rate-limits (e.g. 15 RPM),
    // NEVER stop or abort execution! Auto-cooldown for a few seconds, reset attempts, and continue!
    if (this.neverStopAttempts < 10) {
      this.neverStopAttempts++;
      const cooldownSec = 10;
      renderRollingRateLimitNotice(
        currentModel,
        cooldownSec,
        'All free models in rolling rate limit'
      );
      for (let rem = cooldownSec; rem > 0; rem--) {
        if (signal?.aborted) return null;
        const msg = `Free rate limits active • Auto-cooling down (${rem}s) [Never-Stop Mode]... (Esc to cancel)`;
        updateFixedBottomStatus(msg, { mode: this.mode, model: this.config.model });
        await new Promise((r) => setTimeout(r, 1000));
      }
      if (signal?.aborted) return null;
      // Reset attempted models to allow fresh rolling RPM attempts
      this.attemptedModelsInCascade.clear();
      this.deadProvidersInTurn.clear();

      const prevProviderBeforeRecovery = this.config.provider;
      const recovered = await exploreAndSelectFreeModel(
        this.config,
        new Set(),
        true,
        false,
        signal
      );
      if (signal?.aborted) return null;
      if (recovered) {
        this.initClients();
        this.syncHistoryForProviderChange(prevProviderBeforeRecovery, this.config.provider);
        this.onModelChangeCallback?.(recovered.id, recovered.provider, this.config);
        return recovered.id;
      }
    }

    // Final guaranteed fallback: Built-in Zero-Key Pollinations AI (works without any user key)
    if (signal?.aborted) return null;
    if (
      this.config.baseURL !== POLLINATIONS_BASE_URL ||
      this.config.model !== POLLINATIONS_DEFAULT_MODEL
    ) {
      const prevProviderBeforeFallback = this.config.provider;
      renderCascadeNotice(
        currentModel,
        POLLINATIONS_DEFAULT_MODEL,
        'Switching to Zero-Key Built-in Free AI'
      );
      this.config.provider = 'custom';
      this.config.apiKey = POLLINATIONS_FREE_API_KEY;
      this.config.baseURL = POLLINATIONS_BASE_URL;
      this.config.model = POLLINATIONS_DEFAULT_MODEL;
      this.initClients();
      this.syncHistoryForProviderChange(prevProviderBeforeFallback, 'custom');
      this.onModelChangeCallback?.(this.config.model, this.config.provider, this.config);
      return this.config.model;
    }

    // Only if every single model across all providers is 100% exhausted
    renderAllTokensExhaustedReport();
    return null;
  }

  /**
   * Run model explorer to find and select an active model with free tokens.
   */
  public async exploreFreeModel(): Promise<string | null> {
    const prevProvider = this.config.provider;
    const explored = await exploreAndSelectFreeModel(this.config);
    if (explored) {
      this.initClients();
      this.syncHistoryForProviderChange(prevProvider, this.config.provider);
      this.onModelChangeCallback?.(explored.id, explored.provider, this.config);
      return explored.id;
    }
    return null;
  }

  /**
   * Switch the model dynamically.
   */
  public setModel(newModel: string): void {
    this.config.model = newModel;
  }

  /**
   * Reset conversation memory.
   */
  public resetHistory(persist = true): void {
    this.openAIMessages = [
      {
        role: 'system',
        content: getSystemPrompt(this.mode),
      },
    ];
    this.geminiContents = [];
    if (persist) {
      this.saveSessionState();
    }
  }

  /**
   * Compact conversation memory (OpenCode style /compact).
   * Summarizes earlier tool calls & outputs into an optimized memory context.
   */
  public compactHistory(): { turnsBefore: number; turnsAfter: number } {
    const turnsBefore = this.openAIMessages.length + this.geminiContents.length;

    if (this.openAIMessages.length > 5) {
      const systemMsg = this.openAIMessages[0];
      let sliceStart = Math.max(1, this.openAIMessages.length - 4);
      // Never start recent slice on an orphaned 'tool' response without its preceding assistant tool_calls
      while (
        sliceStart < this.openAIMessages.length &&
        this.openAIMessages[sliceStart].role === 'tool'
      ) {
        sliceStart++;
      }
      const recent = this.openAIMessages.slice(sliceStart);
      const intermediateUserQueries: string[] = [];

      for (let i = 1; i < sliceStart; i++) {
        const msg = this.openAIMessages[i];
        if (msg.role === 'user' && typeof msg.content === 'string') {
          intermediateUserQueries.push(msg.content.slice(0, 100));
        }
      }

      const summaryNote: OpenAI.Chat.Completions.ChatCompletionMessageParam = {
        role: 'system',
        content: `[CONTEXT COMPACTED]: Earlier conversation covered ${intermediateUserQueries.length} user queries including: ${intermediateUserQueries.join('; ')}. Tool details archived to optimize token context.`,
      };

      this.openAIMessages = [systemMsg, summaryNote, ...recent];
    }

    if (this.geminiContents.length > 4) {
      let trimmed = this.geminiContents.slice(-4);
      while (
        trimmed.length > 0 &&
        (trimmed[0].role !== 'user' || trimmed[0].parts?.some((p: any) => p.functionResponse))
      ) {
        trimmed.shift();
      }
      this.geminiContents = trimmed;
    }

    const turnsAfter = this.openAIMessages.length + this.geminiContents.length;
    this.saveSessionState();
    return { turnsBefore, turnsAfter };
  }

  /**
   * Get stats about active conversation memory.
   */
  public getHistoryStats(): { openAIMessageCount: number; geminiTurnCount: number } {
    return {
      openAIMessageCount: this.openAIMessages.length,
      geminiTurnCount: this.geminiContents.length,
    };
  }

  /**
   * Get live session metrics & savings (OpenCode /stats style).
   */
  public getSessionMetrics(): {
    totalTokens: number;
    promptTokens: number;
    completionTokens: number;
    totalRequests: number;
    estimatedCostSavedUsd: number;
  } {
    const costSaved = (this.metrics.totalTokens / 1000) * 0.035;
    return {
      ...this.metrics,
      estimatedCostSavedUsd: Math.round(costSaved * 1000) / 1000,
    };
  }

  private getRequestTimeoutMs(): number {
    const url = (this.config.baseURL || '').toLowerCase();
    if (url.includes('localhost') || url.includes('127.0.0.1')) {
      return 120000;
    }
    return 60000;
  }

  private async raceWithTimeoutAndAbort<T>(
    operation: Promise<T>,
    timeoutMessage: string,
    signal?: AbortSignal
  ): Promise<T> {
    if (signal?.aborted) {
      throw new IUBError('ABORTED_BY_USER', { code: ErrorCode.ABORTED, retryable: false });
    }

    let timeoutId: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;

    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutId = setTimeout(
        () =>
          reject(
            new IUBError(timeoutMessage, {
              code: ErrorCode.TIMEOUT,
              retryable: true,
              status: 408,
            })
          ),
        this.getRequestTimeoutMs()
      );
    });

    const abortPromise = new Promise<never>((_, reject) => {
      if (signal) {
        onAbort = () =>
          reject(new IUBError('ABORTED_BY_USER', { code: ErrorCode.ABORTED, retryable: false }));
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });

    try {
      return await Promise.race([operation, timeoutPromise, abortPromise]);
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
    }
  }

  /**
   * Ensure message history has no dangling tool_calls or unresponded user turns before starting a new turn.
   */
  private sanitizeDanglingHistory(): void {
    // OpenAI: find the most recent assistant tool_calls turn and make sure every
    // call id has a matching tool response. This repairs histories left behind
    // by an Escape/abort in the middle of a multi-tool turn.
    let lastAssistantIdx = -1;
    for (let i = this.openAIMessages.length - 1; i >= 0; i--) {
      const msg: any = this.openAIMessages[i];
      if (msg.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
        lastAssistantIdx = i;
        break;
      }
    }
    if (lastAssistantIdx !== -1) {
      const assistant: any = this.openAIMessages[lastAssistantIdx];
      const expectedIds: string[] = assistant.tool_calls
        .map((tc: any) => tc?.id)
        .filter((id: any): id is string => typeof id === 'string' && id.length > 0);
      const responded = new Set<string>();
      let insertAt = lastAssistantIdx + 1;
      for (let i = lastAssistantIdx + 1; i < this.openAIMessages.length; i++) {
        const msg: any = this.openAIMessages[i];
        if (msg.role !== 'tool') break;
        if (msg.tool_call_id) responded.add(msg.tool_call_id);
        insertAt = i + 1;
      }
      const missing = expectedIds.filter((id) => !responded.has(id));
      if (missing.length > 0) {
        this.openAIMessages.splice(
          insertAt,
          0,
          ...missing.map((id) => ({
            role: 'tool' as const,
            tool_call_id: id,
            content: 'Action cancelled before completion.',
          }))
        );
      }
    }

    // Gemini: repair a model turn whose functionCall never received a response,
    // then ensure the history ends on a model turn when the previous request was
    // interrupted before the model replied.
    const lastGemini = this.geminiContents[this.geminiContents.length - 1];
    if (lastGemini && lastGemini.role === 'model') {
      const pendingCalls = (lastGemini.parts || []).filter((p: any) => p?.functionCall);
      if (pendingCalls.length > 0) {
        this.geminiContents.push({
          role: 'user',
          parts: pendingCalls.map((p: any) => ({
            functionResponse: {
              name: p.functionCall.name,
              id: p.functionCall.id,
              response: { output: 'Action cancelled before completion.' },
            },
          })),
        });
        this.geminiContents.push({
          role: 'model',
          parts: [{ text: '[Tool execution was interrupted by the user.]' }],
        });
        return;
      }
    }
    if (lastGemini && lastGemini.role === 'user') {
      this.geminiContents.push({
        role: 'model',
        parts: [{ text: '[Previous request interrupted by user before completion.]' }],
      });
    }
  }

  /**
   * Main chat turn loop with automatic tool execution and cross-provider failover.
   */
  public async chat(
    userInput: string,
    options?: { signal?: AbortSignal; images?: ImagePayload[]; isCascadeRetry?: boolean }
  ): Promise<string> {
    if (options?.signal?.aborted) {
      return chalk.yellow('\nTask cancelled by user (Escape key pressed).');
    }

    this.resetCascadeAttempts();
    if (!options?.isCascadeRetry) {
      this.sanitizeDanglingHistory();
    }
    const modeDirective =
      this.mode === 'build'
        ? `[SYSTEM STATUS: ACTIVE MODE = BUILD MODE. All coding tools (write_file, edit_file, run_command) are FULLY UNLOCKED AND ACTIVE. You MUST NOT claim you are in PLAN mode or ask the user to type /build. You are ALREADY in BUILD mode. Immediately call your tools to implement, create, or edit code.]`
        : `[SYSTEM STATUS: ACTIVE MODE = PLAN MODE. You are in read-only planning mode. Formulate comprehensive step-by-step plans without modifying files.]`;

    const enrichedInput = `${modeDirective}\n\n${userInput}`;

    try {
      if (this.config.provider === 'gemini') {
        return await this.chatGemini(enrichedInput, options);
      } else {
        return await this.chatOpenAI(enrichedInput, options);
      }
    } catch (err: any) {
      if (options?.signal?.aborted || isAbortError(err)) {
        return chalk.yellow('\nTask cancelled by user (Escape key pressed).');
      }
      const iubError = toIUBError(err, 'Agent chat');
      logError(
        'chat_failed',
        iubError,
        {
          provider: this.config.provider,
          model: this.config.model,
        },
        this.sessionId
      );
      const nextModel = await this.cascadeModel(
        this.config.model,
        iubError.message,
        options?.signal,
        iubError.code
      );
      if (nextModel) {
        const retryOpts = { ...options, isCascadeRetry: true };
        if (this.config.provider === 'gemini') {
          return await this.chatGemini(enrichedInput, retryOpts);
        } else {
          return await this.chatOpenAI(enrichedInput, retryOpts);
        }
      }
      return chalk.yellow(
        '\nAll free model tokens are currently exhausted across all providers. Check the renewal countdown above.'
      );
    } finally {
      this.saveSessionState();
    }
  }

  private shouldNudgePassiveBuildReply(
    userPrompt: string,
    replyText: string,
    toolsExecutedInChat: number,
    alreadyNudged: boolean
  ): boolean {
    if (this.mode !== 'build' || alreadyNudged || toolsExecutedInChat > 0) return false;
    if (/without calling tools/i.test(userPrompt)) return false;

    const lower = replyText.toLowerCase();
    const isRefusingOrWaiting =
      lower.includes('type /build') ||
      lower.includes('switch to build mode') ||
      lower.includes('no files have been created') ||
      lower.includes('system has not switched modes') ||
      lower.includes('ready to execute');
    if (isRefusingOrWaiting) return true;

    const asksToImplement =
      /\b(create|build|write|edit|fix|implement|add|make|update|generate|refactor|delete|run|install)\b/i.test(
        userPrompt
      );
    const dumpsCodeInsteadOfTools = replyText.includes('```') && replyText.length > 350;
    const asksPermission =
      lower.includes('would you like me to') ||
      lower.includes('shall i proceed') ||
      lower.includes('do you want me to');
    return asksToImplement && (dumpsCodeInsteadOfTools || asksPermission);
  }

  /**
   * Google Gemini Tool-Calling Loop using @google/genai
   */
  private async chatGemini(
    userInput: string,
    options?: { signal?: AbortSignal; images?: ImagePayload[]; isCascadeRetry?: boolean }
  ): Promise<string> {
    if (options?.signal?.aborted) {
      return chalk.yellow('\nTask cancelled by user (Escape key pressed).');
    }

    if (!this.geminiClient) {
      throw new IUBError('Gemini client is not initialized.', {
        code: ErrorCode.CLIENT_NOT_INITIALIZED,
        retryable: false,
        provider: 'gemini',
      });
    }
    const geminiClient = this.geminiClient;

    // Add user message only on initial entry for this turn (not on cascade retries)
    if (!options?.isCascadeRetry) {
      const parts: any[] = [{ text: userInput }];
      if (options?.images && options.images.length > 0) {
        for (const img of options.images) {
          parts.push({
            inlineData: {
              mimeType: img.mimeType,
              data: img.base64,
            },
          });
        }
      }
      const lastContent = this.geminiContents[this.geminiContents.length - 1];
      if (lastContent && lastContent.role === 'user') {
        lastContent.parts.push(...parts);
      } else {
        this.geminiContents.push({
          role: 'user',
          parts,
        });
      }
    }

    const maxTurns = 40;
    let turnCount = 0;
    let toolsExecutedInChat = 0;
    let nudgedBuildExecution = false;
    let emptyNudges = 0;

    while (turnCount < maxTurns) {
      if (options?.signal?.aborted) {
        return chalk.yellow('\nTask cancelled by user (Escape key pressed).');
      }

      turnCount++;
      updateFixedBottomStatus(
        turnCount === 1 ? 'Thinking with Gemini...' : `Working (step ${turnCount})...`,
        { mode: this.mode, model: this.config.model }
      );
      const spinner = createSpinner(
        turnCount === 1 ? 'IUB CLI thinking...' : `IUB CLI working (step ${turnCount})...`
      );
      spinner.start();

      let response: any = null;
      let lastError: any = null;
      let usedGeminiModel = this.config.model;

      // Candidate models: normalized requested model first, then fallback models, excluding already attempted models
      const normalizedCurrent = normalizeGeminiModel(this.config.model);
      const fallbackList = (
        GEMINI_FALLBACK_MAP[this.config.model] ||
        GEMINI_FALLBACK_MAP[normalizedCurrent] ||
        GEMINI_CASCADE_CHAIN
      ).map(normalizeGeminiModel);
      const rawCandidates = [normalizedCurrent, ...fallbackList];
      const modelCandidates = rawCandidates.filter(
        (m, idx, arr) => arr.indexOf(m) === idx && !this.attemptedModelsInCascade.has(m)
      );

      for (const candidateModel of modelCandidates) {
        if (options?.signal?.aborted) {
          spinner.stop();
          return chalk.yellow('\nTask cancelled by user (Escape key pressed).');
        }

        const timeoutMs = this.getRequestTimeoutMs();
        try {
          response = await withRetryAndTimeout(
            (attemptSignal) =>
              geminiClient.models.generateContent({
                model: candidateModel,
                contents: this.geminiContents,
                config: {
                  systemInstruction: getSystemPrompt(this.mode),
                  tools: (this.mode === 'plan' ? PLAN_GEMINI_TOOLS : BUILD_GEMINI_TOOLS) as any,
                  abortSignal: attemptSignal,
                },
              }),
            {
              label: `Gemini generateContent (${candidateModel})`,
              signal: options?.signal,
              timeoutMs,
              maxAttempts: 3,
              baseDelayMs: 800,
              maxDelayMs: 6000,
              sessionId: this.sessionId,
              onRetry: ({ attempt, maxAttempts, delayMs, error }) => {
                const note = `${error.code} on [${candidateModel}] • retry ${attempt}/${maxAttempts} in ${Math.ceil(delayMs / 1000)}s...`;
                spinner.text = chalk.cyan(note);
                updateFixedBottomStatus(note, { mode: this.mode, model: candidateModel });
              },
            }
          );

          usedGeminiModel = candidateModel;
          if (candidateModel !== this.config.model) {
            spinner.stop();
            renderCascadeNotice(this.config.model, candidateModel, 'Gemini failover');
            this.config.model = candidateModel;
            spinner.start();
          }
          this.persistVerifiedActiveModel();
          logEvent(
            'gemini_request_success',
            { model: candidateModel, turn: turnCount },
            'info',
            this.sessionId
          );

          lastError = null;
          break;
        } catch (err: any) {
          const iubError = toIUBError(err, `Gemini (${candidateModel})`);
          if (options?.signal?.aborted || iubError.code === ErrorCode.ABORTED) {
            spinner.stop();
            return chalk.yellow('\nTask cancelled by user (Escape key pressed).');
          }

          lastError = iubError;
          this.attemptedModelsInCascade.add(candidateModel);
          logError(
            'gemini_request_failed',
            iubError,
            { model: candidateModel, code: iubError.code, turn: turnCount },
            this.sessionId
          );

          if (iubError.code === ErrorCode.AUTH) {
            break;
          }
          // Otherwise try the next fallback candidate model.
        }
      }

      spinner.stop();

      if (!response) {
        const lastIubError = lastError instanceof IUBError ? lastError : undefined;
        const errorCode = lastIubError?.code ?? ErrorCode.UNKNOWN;
        const errMsg = lastIubError?.message || 'All Gemini candidates exhausted';
        const retryOpts = { ...options, isCascadeRetry: true };
        if (errorCode === ErrorCode.AUTH) {
          const nextModel = await this.cascadeModel(
            this.config.model,
            `Gemini authentication failed: ${errMsg}`,
            options?.signal,
            ErrorCode.AUTH
          );
          if (nextModel) {
            if (this.config.provider === 'gemini') {
              return await this.chatGemini(userInput, retryOpts);
            } else {
              return await this.chatOpenAI(userInput, retryOpts);
            }
          }
          return chalk.red(
            `\nGemini API Key Error: Your API key appears to be invalid or expired.\n` +
              `Please run ${chalk.yellow('/config')} to update your API key.`
          );
        } else {
          const nextModel = await this.cascadeModel(
            usedGeminiModel,
            `Gemini request failed (${errorCode}): ${errMsg}`,
            options?.signal,
            errorCode
          );
          if (nextModel) {
            if (this.config.provider === 'gemini') {
              return await this.chatGemini(userInput, retryOpts);
            } else {
              return await this.chatOpenAI(userInput, retryOpts);
            }
          }
          return chalk.yellow(
            '\nAll free model tokens are currently exhausted across all providers. Check the renewal countdown above.'
          );
        }
      }

      const candidate = response.candidates?.[0];
      const functionCalls = response.functionCalls || [];

      this.metrics.totalRequests++;
      if (response.usageMetadata) {
        this.metrics.promptTokens += response.usageMetadata.promptTokenCount || 0;
        this.metrics.completionTokens += response.usageMetadata.candidatesTokenCount || 0;
        this.metrics.totalTokens += response.usageMetadata.totalTokenCount || 0;
      }

      // Check if candidate hit MALFORMED_FUNCTION_CALL
      if (candidate?.finishReason === 'MALFORMED_FUNCTION_CALL' && functionCalls.length === 0) {
        emptyNudges++;
        if (emptyNudges > 2) {
          return 'Model returned repeated malformed tool calls. Please try rephrasing or switching models with /model.';
        }
        this.geminiContents.push({
          role: 'user',
          parts: [
            {
              text: '[System: Your previous function call had malformed arguments. Please call the tool again with valid JSON parameters.]',
            },
          ],
        });
        continue;
      }

      // Check if candidate returned content
      if (candidate?.content) {
        this.geminiContents.push(candidate.content);
      }

      // Extract text directly from candidate parts (avoids @google/genai noisy getter warnings)
      const directText = (candidate?.content?.parts || [])
        .map((p: any) => (typeof p.text === 'string' ? p.text : ''))
        .join('')
        .trim();

      // If no function calls, check BUILD mode autonomous execution guard or return final answer
      if (!functionCalls || functionCalls.length === 0) {
        if (!directText && turnCount < maxTurns && emptyNudges < 2) {
          emptyNudges++;
          this.geminiContents.push({
            role: 'user',
            parts: [{ text: 'Please continue and provide your response or call the needed tool.' }],
          });
          continue;
        }
        if (!directText) {
          const reason = candidate?.finishReason ? ` (${candidate.finishReason})` : '';
          return `Model returned an empty response${reason}.`;
        }
        if (
          this.shouldNudgePassiveBuildReply(
            userInput,
            directText,
            toolsExecutedInChat,
            nudgedBuildExecution
          ) &&
          turnCount < maxTurns
        ) {
          nudgedBuildExecution = true;
          this.geminiContents.push({
            role: 'user',
            parts: [
              {
                text: '[SYSTEM GUARD: You are ALREADY in BUILD MODE with full tool access. Do NOT ask for /build or wait for permission. Call write_file, edit_file, or run_command right now to execute the request!]',
              },
            ],
          });
          continue;
        }
        return directText || '';
      }

      // Execute each function call
      const toolResponseParts: Array<any> = [];

      // Always answer every function call, even when the user aborts mid-tool.
      // Gemini rejects a model turn whose functionCall has no matching functionResponse.
      const pushCancelledFunctionResponses = (fromIndex: number) => {
        for (let j = fromIndex; j < functionCalls.length; j++) {
          const pending = functionCalls[j];
          toolResponseParts.push({
            functionResponse: {
              name: pending.name,
              id: pending.id,
              response: { output: 'Action cancelled by user (Escape).' },
            },
          });
        }
      };

      for (let callIndex = 0; callIndex < functionCalls.length; callIndex++) {
        const call = functionCalls[callIndex];
        if (options?.signal?.aborted) {
          pushCancelledFunctionResponses(callIndex);
          this.geminiContents.push({ role: 'user', parts: toolResponseParts });
          return chalk.yellow('\nTask cancelled by user (Escape key pressed).');
        }

        const toolName = call.name;
        const toolArgs = call.args || {};

        updateFixedBottomStatus(`Executing tool: ${toolName}... (Esc to abort)`, {
          mode: this.mode,
          model: this.config.model,
        });

        toolsExecutedInChat++;
        const output = await executeTool(toolName, toolArgs, this.mode, options?.signal);

        toolResponseParts.push({
          functionResponse: {
            name: toolName,
            id: call.id,
            response: { output },
          },
        });

        if (options?.signal?.aborted) {
          pushCancelledFunctionResponses(callIndex + 1);
          this.geminiContents.push({ role: 'user', parts: toolResponseParts });
          return chalk.yellow('\nTask cancelled by user (Escape key pressed).');
        }
      }

      // Append function response turn to Gemini contents (Gemini API requires role: 'user')
      this.geminiContents.push({
        role: 'user',
        parts: toolResponseParts,
      });
    }

    return 'Maximum agent iteration steps reached for this request.';
  }

  /**
   * OpenAI / OpenRouter / Custom Provider Tool-Calling Loop
   */
  private async chatOpenAI(
    userInput: string,
    options?: { signal?: AbortSignal; images?: ImagePayload[]; isCascadeRetry?: boolean }
  ): Promise<string> {
    if (options?.signal?.aborted) {
      return chalk.yellow('\nTask cancelled by user (Escape key pressed).');
    }

    if (!this.openAIClient || !this.config.apiKey) {
      const nextModel = await this.cascadeModel(
        this.config.model,
        `Auth error / Missing API key for ${this.config.provider}`,
        options?.signal,
        ErrorCode.AUTH
      );
      if (nextModel) {
        const retryOpts = { ...options, isCascadeRetry: true };
        if ((this.config.provider as string) === 'gemini') {
          return await this.chatGemini(userInput, retryOpts);
        }
      } else {
        throw new IUBError('OpenAI client is not initialized.', {
          code: ErrorCode.CLIENT_NOT_INITIALIZED,
          retryable: false,
          provider: this.config.provider,
        });
      }
    }

    if (!options?.isCascadeRetry) {
      if (options?.images && options.images.length > 0) {
        const contentParts: any[] = [{ type: 'text', text: userInput }];
        for (const img of options.images) {
          contentParts.push({
            type: 'image_url',
            image_url: {
              url: `data:${img.mimeType};base64,${img.base64}`,
            },
          });
        }
        this.openAIMessages.push({
          role: 'user',
          content: contentParts as any,
        });
      } else {
        this.openAIMessages.push({
          role: 'user',
          content: userInput,
        });
      }
    }

    const maxTurns = 40;
    let turnCount = 0;
    let toolsExecutedInChat = 0;
    let nudgedBuildExecution = false;
    let emptyNudges = 0;

    while (turnCount < maxTurns) {
      if (options?.signal?.aborted) {
        return chalk.yellow('\nTask cancelled by user (Escape key pressed).');
      }

      turnCount++;
      updateFixedBottomStatus(
        turnCount === 1
          ? `Thinking with [${this.config.model}]...`
          : `Executing with [${this.config.model}] (step ${turnCount})...`,
        { mode: this.mode, model: this.config.model }
      );
      const spinner = createSpinner(
        turnCount === 1
          ? `IUB CLI thinking with [${this.config.model}]...`
          : `IUB CLI executing with [${this.config.model}] (step ${turnCount})...`
      );
      spinner.start();

      let completion: OpenAI.Chat.Completions.ChatCompletion | null = null;
      let cascadeAttempts = 0;
      const maxCascadeAttempts = 40;

      while (cascadeAttempts < maxCascadeAttempts) {
        if (options?.signal?.aborted) {
          spinner.stop();
          return chalk.yellow('\nTask cancelled by user (Escape key pressed).');
        }

        const client = this.openAIClient;
        if (!client) {
          break;
        }

        const timeoutMs = this.getRequestTimeoutMs();
        try {
          completion = await withRetryAndTimeout(
            (attemptSignal) =>
              client.chat.completions.create(
                {
                  model: this.config.model,
                  messages: this.openAIMessages,
                  tools: this.mode === 'plan' ? PLAN_OPENAI_TOOLS : BUILD_OPENAI_TOOLS,
                  tool_choice: 'auto',
                },
                {
                  signal: attemptSignal,
                  timeout: timeoutMs,
                  maxRetries: 0,
                }
              ),
            {
              label: `OpenAI chat completion (${this.config.model})`,
              signal: options?.signal,
              timeoutMs,
              maxAttempts: 4,
              baseDelayMs: 600,
              maxDelayMs: 8000,
              maxRetryAfterMs: 20000,
              sessionId: this.sessionId,
              onRetry: ({ attempt, maxAttempts, delayMs, error }) => {
                const note = `${error.code} on [${this.config.model}] • retry ${attempt}/${maxAttempts} in ${Math.ceil(delayMs / 1000)}s...`;
                spinner.text = chalk.cyan(note);
                updateFixedBottomStatus(note, { mode: this.mode, model: this.config.model });
              },
            }
          );
          this.persistVerifiedActiveModel();
          logEvent(
            'openai_request_success',
            { model: this.config.model, provider: this.config.provider, turn: turnCount },
            'info',
            this.sessionId
          );
          break;
        } catch (rawErr: any) {
          const err = toIUBError(rawErr, `Provider (${this.config.provider})`);
          if (options?.signal?.aborted || err.code === ErrorCode.ABORTED) {
            spinner.stop();
            return chalk.yellow('\nTask cancelled by user (Escape key pressed).');
          }
          logError(
            'openai_request_failed',
            err,
            {
              provider: this.config.provider,
              model: this.config.model,
              code: err.code,
              turn: turnCount,
            },
            this.sessionId
          );

          // Handle built-in Zero-Key public endpoint cooldown cleanly without failing multi-step turns
          const isPollinations = Boolean(
            this.config.baseURL?.toLowerCase().includes('pollinations.ai')
          );
          if (
            isPollinations &&
            (err.status === 402 ||
              err.code === ErrorCode.QUOTA_EXHAUSTED ||
              err.code === ErrorCode.RATE_LIMIT)
          ) {
            const hasFasterKey = Boolean(
              this.getKeyForProvider('gemini') || this.getKeyForProvider('openrouter')
            );
            if (!hasFasterKey && cascadeAttempts < 3) {
              const waitSec =
                typeof err.retryAfterMs === 'number' && err.retryAfterMs > 0
                  ? Math.min(50, Math.max(5, Math.ceil(err.retryAfterMs / 1000) + 1))
                  : 45;
              cascadeAttempts++;
              for (let rem = waitSec; rem > 0; rem--) {
                if (options?.signal?.aborted) {
                  spinner.stop();
                  return chalk.yellow('\nTask cancelled by user (Escape key pressed).');
                }
                const note = `Free Zero-Key cooldown (${rem}s) • Tip: /config for instant free Gemini key`;
                spinner.text = chalk.cyan(note);
                updateFixedBottomStatus(note, { mode: this.mode, model: this.config.model });
                await new Promise((r) => setTimeout(r, 1000));
              }
              spinner.text = chalk.cyan(`IUB CLI continuing with [${this.config.model}]...`);
              continue;
            }
          }

          let cascadeReason: string;
          switch (err.code) {
            case ErrorCode.QUOTA_EXHAUSTED:
              cascadeReason = `Quota exhausted on ${this.config.provider}: ${err.message.slice(0, 80)}`;
              break;
            case ErrorCode.AUTH:
              cascadeReason = `Auth error on ${this.config.provider}: ${err.message.slice(0, 80)}`;
              break;
            case ErrorCode.RATE_LIMIT:
              cascadeReason = `Rate limit / token quota reached: ${err.message.slice(0, 80)}`;
              break;
            case ErrorCode.MODEL_UNAVAILABLE:
              cascadeReason = `Model unavailable: ${err.message.slice(0, 80)}`;
              break;
            case ErrorCode.SERVER_ERROR:
              cascadeReason = `Server load / unavailable: ${err.message.slice(0, 80)}`;
              break;
            case ErrorCode.TIMEOUT:
              cascadeReason = `Provider request timed out: ${err.message.slice(0, 80)}`;
              break;
            default:
              cascadeReason = `Provider auto-failover (${err.code}): ${err.message.slice(0, 60)}`;
          }

          cascadeAttempts++;
          spinner.stop();
          const nextModel = await this.cascadeModel(
            this.config.model,
            cascadeReason,
            options?.signal,
            err.code
          );
          if (nextModel) {
            if ((this.config.provider as string) === 'gemini') {
              return await this.chatGemini(userInput, { ...options, isCascadeRetry: true });
            }
            spinner.text = chalk.cyan(`IUB CLI continuing with [${nextModel}]...`);
            spinner.start();
            continue;
          }

          if (err.code === ErrorCode.AUTH) {
            return chalk.red(
              `\nAPI Key Error: Authentication failed for ${this.config.provider}.\n` +
                `Please run ${chalk.yellow('/provider')} or ${chalk.yellow('/config')} to configure a valid key.`
            );
          }

          return chalk.yellow(
            '\nAll free model tokens are currently exhausted across all providers. Check the renewal countdown above.'
          );
        }
      }

      spinner.stop();

      if (options?.signal?.aborted) {
        return chalk.yellow('\nTask cancelled by user (Escape key pressed).');
      }

      if (!completion) {
        const nextModel = await this.cascadeModel(
          this.config.model,
          'Cascade auto-recovery',
          options?.signal
        );
        if (nextModel) {
          const retryOpts = { ...options, isCascadeRetry: true };
          if (this.config.provider === 'gemini') {
            return await this.chatGemini(userInput, retryOpts);
          } else {
            return await this.chatOpenAI(userInput, retryOpts);
          }
        }
        return chalk.yellow(
          '\nAll free model tokens are currently exhausted across all providers. Check the renewal countdown above.'
        );
      }

      const choice = completion.choices?.[0];
      if (!choice || !choice.message) {
        const nextModel = await this.cascadeModel(
          this.config.model,
          'Empty choices returned from model',
          options?.signal
        );
        if (nextModel) {
          if ((this.config.provider as string) === 'gemini') {
            return await this.chatGemini(userInput, { ...options, isCascadeRetry: true });
          }
          continue;
        }
        throw new IUBError('No response returned from the model.', {
          code: ErrorCode.EMPTY_RESPONSE,
          retryable: false,
          provider: this.config.provider,
        });
      }

      const message = choice.message;
      const historyMessage: any = { ...message };
      if (Array.isArray(historyMessage.tool_calls) && historyMessage.tool_calls.length === 0) {
        delete historyMessage.tool_calls;
      }
      this.openAIMessages.push(historyMessage);

      this.metrics.totalRequests++;
      if (completion.usage) {
        this.metrics.promptTokens += completion.usage.prompt_tokens || 0;
        this.metrics.completionTokens += completion.usage.completion_tokens || 0;
        this.metrics.totalTokens += completion.usage.total_tokens || 0;
      }

      // If no tool calls, check BUILD mode autonomous execution guard or return final answer
      if (!message.tool_calls || message.tool_calls.length === 0) {
        const rawText = message.content?.trim() || '';
        const reasoningText = ((message as any).reasoning || '').trim();
        if (!rawText && reasoningText && turnCount < maxTurns && emptyNudges < 2) {
          // Some free reasoning models exhaust tokens thinking before emitting final text/tool_calls
          emptyNudges++;
          this.openAIMessages.push({
            role: 'user',
            content:
              'Please proceed directly with your final answer or call the required tool now.',
          });
          continue;
        }
        const finalCandidate = message.content || reasoningText || '';
        if (
          this.shouldNudgePassiveBuildReply(
            userInput,
            finalCandidate,
            toolsExecutedInChat,
            nudgedBuildExecution
          ) &&
          turnCount < maxTurns
        ) {
          nudgedBuildExecution = true;
          this.openAIMessages.push({
            role: 'user',
            content:
              '[SYSTEM GUARD: You are ALREADY in BUILD MODE with full tool access. Do NOT ask for /build or wait for permission. Call write_file, edit_file, or run_command right now to execute the request!]',
          });
          continue;
        }
        return finalCandidate;
      }

      // Process tool calls
      const toolCalls = message.tool_calls;

      // Always answer every tool_call, even when the user aborts mid-tool.
      // OpenAI rejects an assistant tool_calls message that is not followed by a
      // matching tool response for every call id.
      const pushCancelledToolResponses = (fromIndex: number) => {
        for (let j = fromIndex; j < toolCalls.length; j++) {
          const pending = toolCalls[j];
          if (pending?.id) {
            this.openAIMessages.push({
              role: 'tool',
              tool_call_id: pending.id,
              content: 'Action cancelled by user (Escape).',
            });
          }
        }
      };

      for (let callIndex = 0; callIndex < toolCalls.length; callIndex++) {
        const toolCall = toolCalls[callIndex];
        if (options?.signal?.aborted) {
          pushCancelledToolResponses(callIndex);
          return chalk.yellow('\nTask cancelled by user (Escape key pressed).');
        }

        const fnObj = (toolCall as any).function;
        if (!fnObj || typeof fnObj.name !== 'string') {
          if (toolCall.id) {
            this.openAIMessages.push({
              role: 'tool',
              tool_call_id: toolCall.id,
              content: 'Error: Unsupported or malformed tool call payload.',
            });
          }
          continue;
        }

        const fnName = fnObj.name;
        let fnArgs: Record<string, any> | null = null;
        let parseError: string | null = null;

        try {
          fnArgs = JSON.parse(fnObj.arguments || '{}');
        } catch (e: any) {
          parseError = e?.message || 'Invalid JSON';
        }

        if (parseError || !fnArgs || typeof fnArgs !== 'object') {
          this.openAIMessages.push({
            role: 'tool',
            tool_call_id: toolCall.id,
            content: `Error: Could not parse JSON arguments for "${fnName}" (${parseError}). Please fix the JSON escaping and call "${fnName}" again.`,
          });
          continue;
        }

        updateFixedBottomStatus(`Executing tool: ${fnName}... (Esc to abort)`, {
          mode: this.mode,
          model: this.config.model,
        });

        toolsExecutedInChat++;
        const toolResult = await executeTool(fnName, fnArgs, this.mode, options?.signal);

        this.openAIMessages.push({
          role: 'tool',
          tool_call_id: toolCall.id,
          content: toolResult,
        });

        if (options?.signal?.aborted) {
          pushCancelledToolResponses(callIndex + 1);
          return chalk.yellow('\nTask cancelled by user (Escape key pressed).');
        }
      }
    }

    return 'Maximum agent iteration steps reached for this request.';
  }
}
