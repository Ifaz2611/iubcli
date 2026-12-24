import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { WebSocketServer, WebSocket } from 'ws';
import chalk from 'chalk';

export const DEFAULT_MESH_PORT = 49152;

export interface MeshPeerInfo {
  nodeId: string;
  role: string;
  workspace: string;
  mode: 'build' | 'plan';
  model: string;
  provider: string;
  connectedAt: number;
  isHost?: boolean;
}

export interface MeshRPCRequest {
  type: 'RPC_REQUEST';
  id: string;
  from: string;
  fromRole: string;
  to: string; // role or nodeId
  action: 'execute_tool' | 'peer_message' | 'get_status';
  tool?: string;
  args?: Record<string, any>;
  message?: string;
}

export interface MeshRPCResponse {
  type: 'RPC_RESPONSE';
  id: string;
  from: string;
  fromRole: string;
  to: string;
  success: boolean;
  result?: any;
  error?: string;
}

export type MeshMessage =
  | { type: 'AUTH'; token: string; peer: MeshPeerInfo }
  | { type: 'AUTH_OK'; assignedNodeId: string; peers: MeshPeerInfo[] }
  | { type: 'AUTH_FAIL'; reason: string }
  | { type: 'PEER_JOINED'; peer: MeshPeerInfo }
  | { type: 'PEER_LEFT'; nodeId: string }
  | { type: 'PEER_UPDATE'; peer: MeshPeerInfo }
  | { type: 'PEER_LIST'; peers: MeshPeerInfo[] }
  | MeshRPCRequest
  | MeshRPCResponse;

/**
 * Identity fields (nodeId, role, workspace, connectedAt, isHost) are established
 * during AUTH and must never change through a PEER_UPDATE. Only mutable
 * presentation metadata (mode, model, provider) is merged here.
 *
 * Returns null when the update tries to change the authenticated identity.
 */
function mergePeerUpdate(current: MeshPeerInfo, incoming: unknown): MeshPeerInfo | null {
  if (!incoming || typeof incoming !== 'object') return null;

  const update = incoming as Partial<MeshPeerInfo>;

  if (typeof update.nodeId !== 'string' || update.nodeId !== current.nodeId) {
    return null;
  }
  if (update.role !== undefined && update.role !== current.role) {
    return null;
  }

  const mode = update.mode === 'build' || update.mode === 'plan' ? update.mode : current.mode;
  const model =
    typeof update.model === 'string' && cleanPeerText(update.model, 128).length > 0
      ? cleanPeerText(update.model, 128)
      : current.model;
  const provider =
    typeof update.provider === 'string' && cleanPeerText(update.provider, 64).length > 0
      ? cleanPeerText(update.provider, 64)
      : current.provider;

  return {
    ...current,
    mode,
    model,
    provider,
  };
}

function tokensMatch(expected: string, provided: unknown): boolean {
  if (typeof provided !== 'string') return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(provided, 'utf8');
  if (a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

/**
 * Validate and normalize a peer identity supplied over the wire during AUTH.
 * Prevents malformed/spoofed identity fields (e.g. client claiming isHost or
 * injecting non-string role/workspace values) from entering peer state.
 */
function cleanPeerText(value: string, maxLength: number): string {
  return value
    .replace(/[\x00-\x1f\x7f]/g, '')
    .trim()
    .slice(0, maxLength);
}

function sanitizeAuthPeer(raw: unknown, previous?: MeshPeerInfo): MeshPeerInfo | null {
  if (!raw || typeof raw !== 'object') return null;
  const peer = raw as Partial<MeshPeerInfo>;
  if (typeof peer.nodeId !== 'string' || !cleanPeerText(peer.nodeId, 128)) return null;

  const nodeId = cleanPeerText(peer.nodeId, 128);
  if (previous && nodeId !== previous.nodeId) return null;

  const role =
    typeof peer.role === 'string' && cleanPeerText(peer.role, 64).length > 0
      ? cleanPeerText(peer.role, 64)
      : previous?.role || 'peer';
  const mode =
    peer.mode === 'build' || peer.mode === 'plan' ? peer.mode : previous?.mode || 'build';
  const model =
    typeof peer.model === 'string' && cleanPeerText(peer.model, 128).length > 0
      ? cleanPeerText(peer.model, 128)
      : previous?.model || 'unknown';
  const provider =
    typeof peer.provider === 'string' && cleanPeerText(peer.provider, 64).length > 0
      ? cleanPeerText(peer.provider, 64)
      : previous?.provider || 'unknown';
  const workspace =
    typeof peer.workspace === 'string' && cleanPeerText(peer.workspace, 512).length > 0
      ? cleanPeerText(peer.workspace, 512)
      : previous?.workspace || '';
  const connectedAt =
    typeof peer.connectedAt === 'number' && Number.isFinite(peer.connectedAt)
      ? peer.connectedAt
      : previous?.connectedAt || Date.now();

  return {
    nodeId,
    role,
    workspace,
    mode,
    model,
    provider,
    connectedAt,
    // A remote peer can never claim to be the broker host.
    isHost: false,
  };
}

export interface MeshNodeOptions {
  role?: string;
  port?: number;
  token?: string;
  mode?: 'build' | 'plan';
  model?: string;
  provider?: string;
  workspace?: string;
  onRemoteToolExecution?: (
    tool: string,
    args: Record<string, any>,
    fromRole: string
  ) => Promise<string>;
  onPeerMessage?: (message: string, fromRole: string, fromNodeId: string) => void;
  onPeerConnect?: (peer: MeshPeerInfo) => void;
  onPeerDisconnect?: (peer: MeshPeerInfo) => void;
}

/**
 * Retrieve or generate shared local mesh authentication secret token.
 * Kept secure in ~/.iubcli/mesh.token with restricted file permissions.
 */
export function getOrCreateMeshToken(customToken?: string): string {
  if (customToken && customToken.trim().length > 0) {
    return customToken.trim();
  }
  if (process.env.IUBCLI_MESH_TOKEN && process.env.IUBCLI_MESH_TOKEN.trim().length > 0) {
    return process.env.IUBCLI_MESH_TOKEN.trim();
  }

  const dir = path.join(os.homedir(), '.iubcli');
  const tokenFile = path.join(dir, 'mesh.token');

  try {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(dir, 0o700);
      } catch {}
    }

    if (fs.existsSync(tokenFile)) {
      if (process.platform !== 'win32') {
        try {
          fs.chmodSync(tokenFile, 0o600);
        } catch {}
      }
      const existing = fs.readFileSync(tokenFile, 'utf8').trim();
      if (existing.length >= 16) {
        return existing;
      }
    }

    const newToken = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(tokenFile, newToken, { encoding: 'utf8', mode: 0o600 });
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(tokenFile, 0o600);
      } catch {}
    }
    return newToken;
  } catch {
    // Never fall back to a hardcoded/predictable token: generate an ephemeral
    // per-process secret instead. Peers must share a token via --mesh-token or
    // IUBCLI_MESH_TOKEN if the token file cannot be persisted.
    return crypto.randomBytes(32).toString('hex');
  }
}

/**
 * Auto-detect a sensible instance role from workspace files if not explicitly provided.
 */
export function autoDetectRole(workspace = process.cwd()): string {
  const base = path.basename(workspace).toLowerCase();
  if (
    base.includes('front') ||
    base.includes('client') ||
    base.includes('ui') ||
    base.includes('web')
  ) {
    return 'frontend';
  }
  if (base.includes('back') || base.includes('server') || base.includes('api')) {
    return 'backend';
  }

  try {
    const pkgPath = path.join(workspace, 'package.json');
    if (fs.existsSync(pkgPath)) {
      const raw = fs.readFileSync(pkgPath, 'utf8');
      const pkg = JSON.parse(raw);
      const allDeps = { ...pkg.dependencies, ...pkg.devDependencies };
      if (
        allDeps['next'] ||
        allDeps['react'] ||
        allDeps['vue'] ||
        allDeps['vite'] ||
        allDeps['svelte']
      ) {
        return 'frontend';
      }
      if (
        allDeps['express'] ||
        allDeps['@nestjs/core'] ||
        allDeps['fastify'] ||
        allDeps['koa'] ||
        allDeps['prisma']
      ) {
        return 'backend';
      }
    }
  } catch {}

  return base || 'agent';
}

export class MeshNode extends EventEmitter {
  public readonly nodeId: string;
  public role: string;
  public workspace: string;
  public mode: 'build' | 'plan';
  public model: string;
  public provider: string;
  public readonly port: number;
  public readonly token: string;

  private isHost = false;
  private wss: WebSocketServer | null = null;
  private clientWs: WebSocket | null = null;
  private connectedClients = new Map<WebSocket, MeshPeerInfo>();
  private peers = new Map<string, MeshPeerInfo>(); // nodeId -> MeshPeerInfo
  private pendingRequests = new Map<
    string,
    {
      resolve: (value: MeshRPCResponse) => void;
      reject: (reason: any) => void;
      timeoutTimer: NodeJS.Timeout;
      expectedPeerId?: string;
    }
  >();
  private reconnectTimer: NodeJS.Timeout | null = null;
  private running = false;

  private onRemoteToolExecution?: (
    tool: string,
    args: Record<string, any>,
    fromRole: string
  ) => Promise<string>;
  private onPeerMessage?: (message: string, fromRole: string, fromNodeId: string) => void;
  private onPeerConnectCallback?: (peer: MeshPeerInfo) => void;
  private onPeerDisconnectCallback?: (peer: MeshPeerInfo) => void;

  constructor(options: MeshNodeOptions = {}) {
    super();
    this.nodeId = `node-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
    this.workspace = options.workspace || process.cwd();
    this.role = options.role || autoDetectRole(this.workspace);
    this.port = options.port || DEFAULT_MESH_PORT;
    this.token = getOrCreateMeshToken(options.token);
    this.mode = options.mode || 'build';
    this.model = options.model || 'unknown';
    this.provider = options.provider || 'unknown';

    this.onRemoteToolExecution = options.onRemoteToolExecution;
    this.onPeerMessage = options.onPeerMessage;
    this.onPeerConnectCallback = options.onPeerConnect;
    this.onPeerDisconnectCallback = options.onPeerDisconnect;
  }

  public getMyPeerInfo(): MeshPeerInfo {
    return {
      nodeId: this.nodeId,
      role: this.role,
      workspace: this.workspace,
      mode: this.mode,
      model: this.model,
      provider: this.provider,
      connectedAt: Date.now(),
      isHost: this.isHost,
    };
  }

  /**
   * Start the mesh node: auto-negotiates Broker Host or Peer Client.
   */
  public async start(): Promise<void> {
    if (this.running) return;
    this.running = true;

    try {
      await this.tryStartAsHost();
    } catch {
      await this.startAsClient();
    }
  }

  /**
   * Attempt to bind port 49152 as the mesh Broker Host.
   */
  private tryStartAsHost(): Promise<void> {
    return new Promise((resolve, reject) => {
      const server = new WebSocketServer({
        host: '127.0.0.1',
        port: this.port,
        maxPayload: 1024 * 1024,
      });

      server.once('error', (err: any) => {
        if (err.code === 'EADDRINUSE') {
          reject(err);
        } else {
          reject(err);
        }
      });

      server.once('listening', () => {
        server.on('error', () => {});
        this.wss = server;
        this.isHost = true;
        this.setupHostServer();
        resolve();
      });
    });
  }

  /**
   * Broker Host listener & connection routing logic.
   */
  private setupHostServer(): void {
    if (!this.wss) return;

    this.wss.on('connection', (ws: WebSocket) => {
      let authedPeer: MeshPeerInfo | null = null;
      ws.on('error', () => {});

      // Impose a 5-second authentication timeout on unauthenticated sockets
      const authTimeout = setTimeout(() => {
        if (!authedPeer) {
          try {
            ws.send(JSON.stringify({ type: 'AUTH_FAIL', reason: 'Authentication timeout' }));
            ws.close(4001, 'Auth Timeout');
          } catch {}
        }
      }, 5000);

      ws.on('message', async (data: Buffer | string) => {
        try {
          const msg = JSON.parse(data.toString('utf-8')) as MeshMessage;

          // 1. Handshake Authentication
          if (msg.type === 'AUTH') {
            if (!tokensMatch(this.token, msg.token)) {
              ws.send(JSON.stringify({ type: 'AUTH_FAIL', reason: 'Invalid mesh secret token' }));
              ws.close(4001, 'Unauthorized');
              return;
            }

            const previousPeer = authedPeer;
            if (previousPeer && msg.peer?.nodeId !== previousPeer.nodeId) {
              ws.send(
                JSON.stringify({
                  type: 'AUTH_FAIL',
                  reason: 'Node identity cannot change after authentication',
                })
              );
              ws.close(4003, 'Identity Change Rejected');
              return;
            }

            // A re-AUTH on the same socket is the only sanctioned way to change
            // the role, because it proves possession of the mesh token again.
            const authed = sanitizeAuthPeer(msg.peer, previousPeer ?? undefined);
            if (!authed) {
              ws.send(JSON.stringify({ type: 'AUTH_FAIL', reason: 'Invalid peer identity' }));
              ws.close(4001, 'Invalid Identity');
              return;
            }

            clearTimeout(authTimeout);

            authedPeer = authed;
            this.connectedClients.set(ws, authed);
            this.peers.set(authed.nodeId, authed);

            // Send back current peer list to the new connection
            const peerList = this.listPeers();
            ws.send(
              JSON.stringify({
                type: 'AUTH_OK',
                assignedNodeId: authed.nodeId,
                peers: peerList,
              })
            );

            // Announce the (re)authenticated identity to other connected nodes
            this.broadcast(
              {
                type: 'PEER_JOINED',
                peer: authed,
              },
              ws
            );

            if (previousPeer) {
              this.emit('peer_updated', authed);
            } else {
              this.emit('peer_connected', authed);
              this.onPeerConnectCallback?.(authed);
            }
            return;
          }

          if (!authedPeer) {
            ws.close(4001, 'Unauthenticated');
            return;
          }

          // 2. Route RPC requests & responses
          if (msg.type === 'RPC_REQUEST') {
            await this.handleIncomingRPCRequest(msg, ws, authedPeer);
            return;
          }

          if (msg.type === 'RPC_RESPONSE') {
            this.handleIncomingRPCResponse(msg, authedPeer);
            return;
          }

          if (msg.type === 'PEER_UPDATE') {
            const updated = mergePeerUpdate(authedPeer, msg.peer);
            if (!updated) {
              // Silently ignore identity spoofing attempts: nodeId/role are
              // fixed at AUTH and must never be changed through an update.
              return;
            }
            authedPeer = updated;
            this.connectedClients.set(ws, updated);
            this.peers.set(updated.nodeId, updated);
            this.broadcast({ type: 'PEER_UPDATE', peer: updated }, ws);
            this.emit('peer_updated', updated);
            return;
          }
        } catch {}
      });

      ws.on('close', () => {
        clearTimeout(authTimeout);
        if (authedPeer) {
          const departing = authedPeer;
          this.connectedClients.delete(ws);
          // Only remove the peer entry if it still belongs to this socket.
          if (this.peers.get(departing.nodeId) === departing) {
            this.peers.delete(departing.nodeId);
          }
          this.broadcast({ type: 'PEER_LEFT', nodeId: departing.nodeId });
          this.emit('peer_disconnected', departing);
          this.onPeerDisconnectCallback?.(departing);
        }
      });
    });
  }

  /**
   * Connect as a Peer Client to an existing Broker Host.
   */
  private startAsClient(): Promise<void> {
    return new Promise((resolve) => {
      const url = `ws://127.0.0.1:${this.port}`;
      const ws = new WebSocket(url, { maxPayload: 1024 * 1024 });
      this.clientWs = ws;
      this.isHost = false;
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(connectTimer);
        resolve();
      };
      const connectTimer = setTimeout(() => {
        try {
          ws.terminate();
        } catch {}
        done();
      }, 2500);

      ws.on('open', () => {
        // Send AUTH handshake
        const authMsg: MeshMessage = {
          type: 'AUTH',
          token: this.token,
          peer: this.getMyPeerInfo(),
        };
        ws.send(JSON.stringify(authMsg));
      });

      ws.on('message', async (data: Buffer | string) => {
        try {
          const msg = JSON.parse(data.toString('utf-8')) as MeshMessage;

          if (msg.type === 'AUTH_OK') {
            this.peers.clear();
            for (const p of msg.peers) {
              if (p.nodeId !== this.nodeId) {
                this.peers.set(p.nodeId, p);
              }
            }
            done();
            return;
          }

          if (msg.type === 'AUTH_FAIL') {
            this.running = false;
            try {
              ws.close();
            } catch {}
            done();
            return;
          }

          if (msg.type === 'PEER_JOINED') {
            if (msg.peer.nodeId !== this.nodeId) {
              const existing = this.peers.get(msg.peer.nodeId);
              this.peers.set(msg.peer.nodeId, msg.peer);
              if (existing) {
                this.emit('peer_updated', msg.peer);
              } else {
                this.emit('peer_connected', msg.peer);
                this.onPeerConnectCallback?.(msg.peer);
              }
            }
            return;
          }

          if (msg.type === 'PEER_LEFT') {
            const departed = this.peers.get(msg.nodeId);
            if (departed) {
              this.peers.delete(msg.nodeId);
              this.emit('peer_disconnected', departed);
              this.onPeerDisconnectCallback?.(departed);
            }
            return;
          }

          if (msg.type === 'PEER_UPDATE') {
            const current = this.peers.get(msg.peer.nodeId);
            if (!current) return;
            const updated = mergePeerUpdate(current, msg.peer);
            if (!updated) return;
            this.peers.set(updated.nodeId, updated);
            this.emit('peer_updated', updated);
            return;
          }

          if (msg.type === 'RPC_REQUEST') {
            await this.handleIncomingRPCRequest(msg);
            return;
          }

          if (msg.type === 'RPC_RESPONSE') {
            this.handleIncomingRPCResponse(msg);
            return;
          }
        } catch {}
      });

      ws.on('error', () => {
        done(); // proceed even if initial connection fails, retry in background
      });

      ws.on('close', () => {
        this.peers.clear();
        this.clientWs = null;
        done();
        if (this.running) {
          this.scheduleReconnect();
        }
      });
    });
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      if (!this.running) return;
      try {
        await this.tryStartAsHost();
      } catch {
        await this.startAsClient();
      }
    }, 3000);
  }

  /**
   * Broadcast a message to all connected clients (if Host).
   */
  private broadcast(msg: MeshMessage, excludeWs?: WebSocket): void {
    const raw = JSON.stringify(msg);
    for (const [client] of this.connectedClients) {
      if (client !== excludeWs && client.readyState === WebSocket.OPEN) {
        try {
          client.send(raw);
        } catch {}
      }
    }
  }

  /**
   * Process incoming RPC Request (e.g. tool execution or message).
   */
  private async handleIncomingRPCRequest(
    req: MeshRPCRequest,
    fromWs?: WebSocket,
    sender?: MeshPeerInfo
  ): Promise<void> {
    // Bind the request identity to the authenticated socket when available so
    // peers cannot spoof another node's nodeId/role in routed messages.
    const effectiveFrom = sender?.nodeId ?? req.from;
    const effectiveFromRole = sender?.role ?? req.fromRole;
    const target = typeof req.to === 'string' ? req.to : '';
    const targetLower = target.toLowerCase();
    const targetMatch =
      target === this.nodeId ||
      targetLower === this.role.toLowerCase() ||
      targetLower === 'all' ||
      targetLower === '*';

    const sanitizedReq: MeshRPCRequest = {
      ...req,
      from: effectiveFrom,
      fromRole: effectiveFromRole,
    };

    // If I am Host and the request is intended for another client, route it!
    if (this.isHost && !targetMatch) {
      for (const [client, peer] of this.connectedClients) {
        if (
          client !== fromWs &&
          (peer.nodeId === target || peer.role.toLowerCase() === targetLower)
        ) {
          if (client.readyState === WebSocket.OPEN) {
            client.send(JSON.stringify(sanitizedReq));
            return;
          }
        }
      }
      // Target peer was not found
      this.sendRPCResponse({
        type: 'RPC_RESPONSE',
        id: req.id,
        from: this.nodeId,
        fromRole: this.role,
        to: effectiveFrom,
        success: false,
        error: `Mesh peer "${target}" not found or disconnected.`,
      });
      return;
    }

    if (!targetMatch) return;

    // Handle peer message
    if (req.action === 'peer_message') {
      const msgText = typeof req.message === 'string' ? req.message : '';
      this.emit('peer_message', {
        message: msgText,
        fromRole: effectiveFromRole,
        fromNodeId: effectiveFrom,
      });
      this.onPeerMessage?.(msgText, effectiveFromRole, effectiveFrom);

      this.sendRPCResponse({
        type: 'RPC_RESPONSE',
        id: req.id,
        from: this.nodeId,
        fromRole: this.role,
        to: effectiveFrom,
        success: true,
        result: `Message delivered to ${this.role} (${this.nodeId}).`,
      });
      return;
    }

    // Handle tool execution request
    if (req.action === 'execute_tool') {
      const toolName = typeof req.tool === 'string' ? req.tool : '';
      const toolArgs = req.args && typeof req.args === 'object' ? req.args : {};

      try {
        if (!this.onRemoteToolExecution) {
          throw new Error(
            `Instance "${this.role}" does not have a tool execution handler configured.`
          );
        }

        const result = await this.onRemoteToolExecution(toolName, toolArgs, effectiveFromRole);
        this.sendRPCResponse({
          type: 'RPC_RESPONSE',
          id: req.id,
          from: this.nodeId,
          fromRole: this.role,
          to: effectiveFrom,
          success: !result.startsWith('Error:'),
          result,
        });
      } catch (err: any) {
        this.sendRPCResponse({
          type: 'RPC_RESPONSE',
          id: req.id,
          from: this.nodeId,
          fromRole: this.role,
          to: effectiveFrom,
          success: false,
          error: err.message || String(err),
        });
      }
      return;
    }

    if (req.action === 'get_status') {
      this.sendRPCResponse({
        type: 'RPC_RESPONSE',
        id: req.id,
        from: this.nodeId,
        fromRole: this.role,
        to: effectiveFrom,
        success: true,
        result: this.getMyPeerInfo(),
      });
    }
  }

  /**
   * Handle incoming RPC response and resolve pending request promise.
   */
  private handleIncomingRPCResponse(res: MeshRPCResponse, sender?: MeshPeerInfo): void {
    // Bind the response identity to the authenticated socket when it arrives
    // directly from a client, so peers cannot spoof another peer's response.
    if (sender) {
      if (typeof res.from === 'string' && res.from !== sender.nodeId) {
        return;
      }
      res = { ...res, from: sender.nodeId, fromRole: sender.role };
    }

    // If I am Host and response is for someone else, forward it
    if (this.isHost && res.to !== this.nodeId) {
      for (const [client, peer] of this.connectedClients) {
        if (peer.nodeId === res.to || peer.role.toLowerCase() === res.to.toLowerCase()) {
          if (client.readyState === WebSocket.OPEN) {
            client.send(JSON.stringify(res));
            return;
          }
        }
      }
    }

    const pending = this.pendingRequests.get(res.id);
    if (pending) {
      if (pending.expectedPeerId) {
        if (sender && sender.nodeId !== pending.expectedPeerId) return;
        // On a client the broker is the transport, so only enforce the
        // responder identity for successful results (broker-generated errors
        // may legitimately come from the host node).
        if (!sender && res.success && res.from !== pending.expectedPeerId) return;
      }
      clearTimeout(pending.timeoutTimer);
      this.pendingRequests.delete(res.id);
      pending.resolve(res);
    }
  }

  private sendRPCResponse(res: MeshRPCResponse): void {
    const raw = JSON.stringify(res);
    if (this.isHost) {
      // Find client socket for res.to
      for (const [client, peer] of this.connectedClients) {
        if (peer.nodeId === res.to || peer.role.toLowerCase() === res.to.toLowerCase()) {
          if (client.readyState === WebSocket.OPEN) {
            client.send(raw);
            return;
          }
        }
      }
    } else if (this.clientWs && this.clientWs.readyState === WebSocket.OPEN) {
      this.clientWs.send(raw);
    }
  }

  /**
   * List all other active connected peers in the mesh.
   */
  public listPeers(): MeshPeerInfo[] {
    const list: MeshPeerInfo[] = [];
    // If I am host, include myself first
    if (this.isHost) {
      list.push(this.getMyPeerInfo());
    }
    for (const p of this.peers.values()) {
      list.push(p);
    }
    return list;
  }

  /**
   * Find a peer by role name (e.g. "backend", "frontend") or exact nodeId.
   * Prefers remote peers over self when multiple instances share a role.
   */
  public findPeer(roleOrId: string): MeshPeerInfo | null {
    const query = roleOrId.toLowerCase().trim();
    for (const p of this.peers.values()) {
      if (p.nodeId.toLowerCase() === query || p.role.toLowerCase() === query) {
        return p;
      }
    }
    if (this.nodeId.toLowerCase() === query || this.role.toLowerCase() === query) {
      return this.getMyPeerInfo();
    }
    return null;
  }

  /**
   * Execute a tool on a remote peer instance over the WebSocket mesh RPC.
   */
  public async callRemoteTool(
    targetRoleOrId: string,
    toolName: string,
    args: Record<string, any> = {},
    timeoutMs = 45000
  ): Promise<string> {
    if (targetRoleOrId === 'all' || targetRoleOrId === '*') {
      const remotePeers = this.listPeers().filter((p) => p.nodeId !== this.nodeId);
      if (remotePeers.length === 0) {
        return 'Error: No other IUB CLI peer instances are currently connected in the mesh.';
      }
      const results = await Promise.all(
        remotePeers.map(async (p) => {
          const out = await this.callRemoteTool(p.nodeId, toolName, args, timeoutMs);
          return `[Peer ${p.role} (${p.nodeId})]:\n${out}`;
        })
      );
      return results.join('\n\n');
    }

    const peer = this.findPeer(targetRoleOrId);
    if (!peer) {
      const activePeers = this.listPeers().filter((p) => p.nodeId !== this.nodeId);
      const peerSummary =
        activePeers.length > 0
          ? `Connected peers: ${activePeers.map((p) => `"${p.role}" (${p.workspace})`).join(', ')}`
          : 'No other IUB CLI instances are currently connected.';
      return `Error: Peer instance "${targetRoleOrId}" not found in mesh. ${peerSummary}`;
    }

    if (peer.nodeId === this.nodeId) {
      return `Error: Target "${targetRoleOrId}" resolves to this local instance. Use local tools directly instead of peer_call_tool.`;
    }

    const reqId = `rpc-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
    const req: MeshRPCRequest = {
      type: 'RPC_REQUEST',
      id: reqId,
      from: this.nodeId,
      fromRole: this.role,
      to: peer ? peer.nodeId : targetRoleOrId,
      action: 'execute_tool',
      tool: toolName,
      args,
    };

    return new Promise((resolve) => {
      const timeoutTimer = setTimeout(() => {
        this.pendingRequests.delete(reqId);
        resolve(
          `Error: Remote tool call "${toolName}" on "${targetRoleOrId}" timed out (${Math.round(timeoutMs / 1000)}s).`
        );
      }, timeoutMs);

      this.pendingRequests.set(reqId, {
        resolve: (res) => {
          if (res.success) {
            resolve(res.result !== undefined ? String(res.result) : 'Tool completed successfully.');
          } else {
            resolve(`Error on remote peer [${res.fromRole}]: ${res.error || 'Execution failed'}`);
          }
        },
        reject: (err) => {
          resolve(`Error invoking remote tool: ${err.message || String(err)}`);
        },
        timeoutTimer,
        expectedPeerId: peer.nodeId,
      });

      const raw = JSON.stringify(req);
      if (this.isHost) {
        if (peer) {
          for (const [client, p] of this.connectedClients) {
            if (p.nodeId === peer.nodeId && client.readyState === WebSocket.OPEN) {
              client.send(raw);
              return;
            }
          }
        }
        // Peer socket missing or already closed: fail fast instead of
        // leaving the request pending until the RPC timeout fires.
        clearTimeout(timeoutTimer);
        this.pendingRequests.delete(reqId);
        resolve(
          `Error: Peer "${targetRoleOrId}" is not reachable (socket closed or disconnected).`
        );
      } else if (this.clientWs && this.clientWs.readyState === WebSocket.OPEN) {
        this.clientWs.send(raw);
      } else {
        clearTimeout(timeoutTimer);
        this.pendingRequests.delete(reqId);
        resolve(`Error: Mesh client is not connected to host broker.`);
      }
    });
  }

  /**
   * Send a direct structured communication message to a peer instance.
   */
  public async sendMessage(
    targetRoleOrId: string,
    message: string,
    timeoutMs = 10000
  ): Promise<string> {
    const peer = this.findPeer(targetRoleOrId);
    if (!peer) {
      return `Error: Peer "${targetRoleOrId}" is not connected to the mesh.`;
    }
    if (peer.nodeId === this.nodeId) {
      return `Error: Target "${targetRoleOrId}" resolves to this local instance.`;
    }

    const reqId = `msg-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
    const req: MeshRPCRequest = {
      type: 'RPC_REQUEST',
      id: reqId,
      from: this.nodeId,
      fromRole: this.role,
      to: peer.nodeId,
      action: 'peer_message',
      message,
    };

    return new Promise((resolve) => {
      const timeoutTimer = setTimeout(() => {
        this.pendingRequests.delete(reqId);
        resolve(`Error: Message to "${targetRoleOrId}" timed out.`);
      }, timeoutMs);

      this.pendingRequests.set(reqId, {
        resolve: (res) => {
          if (res.success) {
            resolve(String(res.result || 'Message delivered successfully.'));
          } else {
            resolve(`Failed to deliver message: ${res.error}`);
          }
        },
        reject: (err) => {
          resolve(`Error sending message: ${err.message}`);
        },
        timeoutTimer,
        expectedPeerId: peer.nodeId,
      });

      const raw = JSON.stringify(req);
      if (this.isHost) {
        for (const [client, p] of this.connectedClients) {
          if (p.nodeId === peer.nodeId && client.readyState === WebSocket.OPEN) {
            client.send(raw);
            return;
          }
        }
        clearTimeout(timeoutTimer);
        this.pendingRequests.delete(reqId);
        resolve(
          `Error: Peer "${targetRoleOrId}" is not reachable (socket closed or disconnected).`
        );
      } else if (this.clientWs && this.clientWs.readyState === WebSocket.OPEN) {
        this.clientWs.send(raw);
      } else {
        clearTimeout(timeoutTimer);
        this.pendingRequests.delete(reqId);
        resolve(`Error: Not connected to mesh broker.`);
      }
    });
  }

  /**
   * Broadcast state update (e.g. mode change or model change).
   */
  public updateState(updates: { mode?: 'build' | 'plan'; model?: string; role?: string }): void {
    const roleChanged = updates.role !== undefined && updates.role !== this.role;

    if (updates.mode) this.mode = updates.mode;
    if (updates.model) this.model = updates.model;
    if (updates.role) this.role = updates.role;

    const myInfo = this.getMyPeerInfo();

    if (roleChanged) {
      // Role is an authenticated identity field. It cannot be changed with a
      // PEER_UPDATE, so re-announce it through an authenticated AUTH/PEER_JOINED
      // path instead of letting peers merge an unverified identity.
      if (this.isHost) {
        this.broadcast({ type: 'PEER_JOINED', peer: myInfo });
      } else if (this.clientWs && this.clientWs.readyState === WebSocket.OPEN) {
        const authMsg: MeshMessage = {
          type: 'AUTH',
          token: this.token,
          peer: myInfo,
        };
        this.clientWs.send(JSON.stringify(authMsg));
      }
      return;
    }

    const updateMsg: MeshMessage = {
      type: 'PEER_UPDATE',
      peer: myInfo,
    };

    if (this.isHost) {
      this.broadcast(updateMsg);
    } else if (this.clientWs && this.clientWs.readyState === WebSocket.OPEN) {
      this.clientWs.send(JSON.stringify(updateMsg));
    }
  }

  public setToolHandler(
    fn: (tool: string, args: Record<string, any>, fromRole: string) => Promise<string>
  ): void {
    this.onRemoteToolExecution = fn;
  }

  public setMessageHandler(
    fn: (message: string, fromRole: string, fromNodeId: string) => void
  ): void {
    this.onPeerMessage = fn;
  }

  public stop(): void {
    this.running = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    for (const [, req] of this.pendingRequests) {
      clearTimeout(req.timeoutTimer);
    }
    this.pendingRequests.clear();

    if (this.clientWs) {
      try {
        this.clientWs.close();
      } catch {}
      this.clientWs = null;
    }

    if (this.wss) {
      try {
        for (const [client] of this.connectedClients) {
          try {
            client.close();
          } catch {}
        }
        this.connectedClients.clear();
        this.wss.close();
      } catch {}
      this.wss = null;
    }
    this.peers.clear();
  }
}
