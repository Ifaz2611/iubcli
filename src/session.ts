import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { getIubcliDir } from './crashlog.js';

export type PersistedMode = 'build' | 'plan';

export interface PersistedMetrics {
  totalTokens: number;
  promptTokens: number;
  completionTokens: number;
  totalRequests: number;
}

export interface PersistedSession {
  version: 1;
  id: string;
  createdAt: string;
  updatedAt: string;
  mode: PersistedMode;
  provider: string;
  model: string;
  openAIMessages: any[];
  geminiContents: Array<{ role: string; parts: any[] }>;
  metrics?: PersistedMetrics;
}

export interface SessionSummary {
  id: string;
  createdAt: string;
  updatedAt: string;
  mode: PersistedMode;
  provider: string;
  model: string;
  messageCount: number;
  preview: string;
}

export function getSessionsDir(): string {
  return path.join(getIubcliDir(), 'sessions');
}

export function createSessionId(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(
    now.getHours()
  )}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `s-${stamp}-${crypto.randomBytes(3).toString('hex')}`;
}

function sanitizeSessionId(id: string): string {
  return String(id || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '');
}

export function getSessionPath(id: string): string {
  const safe = sanitizeSessionId(id);
  if (!safe) {
    throw new Error('Invalid session id');
  }
  return path.join(getSessionsDir(), `${safe}.json`);
}

export function saveSession(session: PersistedSession): void {
  const dir = getSessionsDir();
  fs.mkdirSync(dir, { recursive: true });
  const target = getSessionPath(session.id);
  const payload = JSON.stringify(session, null, 2);
  const tmp = `${target}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, payload, 'utf8');
    try {
      fs.renameSync(tmp, target);
    } catch {
      // Windows can refuse rename over an existing file; fall back to direct write.
      fs.writeFileSync(target, payload, 'utf8');
      try {
        fs.unlinkSync(tmp);
      } catch {}
    }
  } catch {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {}
    throw new Error(`Failed to save session ${session.id}`);
  }
}

function isPersistedSession(value: any): value is PersistedSession {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    typeof value.id === 'string' &&
    value.id.length > 0 &&
    Array.isArray(value.geminiContents)
  );
}

export function loadSession(id?: string): PersistedSession | null {
  const dir = getSessionsDir();
  if (!fs.existsSync(dir)) return null;

  if (id) {
    const safe = sanitizeSessionId(id);
    if (!safe) return null;
    const target = getSessionPath(safe);
    if (!fs.existsSync(target)) return null;
    return readSessionFile(target);
  }

  const files = listSessionFilesByRecency(dir);
  for (const file of files) {
    const session = readSessionFile(file);
    if (session) return session;
  }
  return null;
}

function readSessionFile(filePath: string): PersistedSession | null {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!isPersistedSession(parsed)) return null;
    if (!Array.isArray(parsed.openAIMessages)) parsed.openAIMessages = [];
    return parsed;
  } catch {
    return null;
  }
}

function listSessionFilesByRecency(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir)
      .filter((name) => name.endsWith('.json'))
      .map((name) => {
        const fullPath = path.join(dir, name);
        let mtime = 0;
        try {
          mtime = fs.statSync(fullPath).mtimeMs;
        } catch {}
        return { fullPath, mtime };
      })
      .sort((a, b) => b.mtime - a.mtime)
      .map((entry) => entry.fullPath);
  } catch {
    return [];
  }
}

function extractPreview(session: PersistedSession): string {
  const messages: any[] = session.openAIMessages || [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg?.role === 'system') continue;
    const content = msg?.content;
    if (typeof content === 'string' && content.trim()) {
      return content.trim().replace(/\s+/g, ' ').slice(0, 80);
    }
    if (Array.isArray(content)) {
      const text = content
        .map((part: any) => (typeof part?.text === 'string' ? part.text : ''))
        .join(' ')
        .trim();
      if (text) return text.replace(/\s+/g, ' ').slice(0, 80);
    }
  }
  for (let i = session.geminiContents.length - 1; i >= 0; i--) {
    const entry = session.geminiContents[i];
    const text = (entry?.parts || [])
      .map((part: any) => (typeof part?.text === 'string' ? part.text : ''))
      .join(' ')
      .trim();
    if (text) return text.replace(/\s+/g, ' ').slice(0, 80);
  }
  return '(empty)';
}

export function listSessions(): SessionSummary[] {
  const dir = getSessionsDir();
  if (!fs.existsSync(dir)) return [];
  const summaries: SessionSummary[] = [];
  for (const filePath of listSessionFilesByRecency(dir)) {
    const session = readSessionFile(filePath);
    if (!session) continue;
    const messageCount =
      session.openAIMessages.filter((m: any) => m?.role && m.role !== 'system').length +
      session.geminiContents.length;
    summaries.push({
      id: session.id,
      createdAt: session.createdAt || new Date(0).toISOString(),
      updatedAt: session.updatedAt || session.createdAt || new Date(0).toISOString(),
      mode: session.mode === 'plan' ? 'plan' : 'build',
      provider: session.provider || 'unknown',
      model: session.model || 'unknown',
      messageCount,
      preview: extractPreview(session),
    });
  }
  summaries.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
  return summaries;
}

export function deleteSession(id: string): boolean {
  try {
    const target = getSessionPath(id);
    if (!fs.existsSync(target)) return false;
    fs.unlinkSync(target);
    return true;
  } catch {
    return false;
  }
}
