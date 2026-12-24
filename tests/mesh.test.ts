import { describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { MeshNode, type MeshPeerInfo } from '../src/mesh.js';

const port = 52000 + Math.floor(Math.random() * 1000);
const token = 'mesh-security-test-token';

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function peerInfo(nodeId: string, role: string): MeshPeerInfo {
  return {
    nodeId,
    role,
    workspace: process.cwd(),
    mode: 'build',
    model: 'original-model',
    provider: 'original-provider',
    connectedAt: Date.now(),
    isHost: false,
  };
}

function connectRaw(): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

function send(ws: WebSocket, msg: unknown): void {
  ws.send(JSON.stringify(msg));
}

describe('mesh security', () => {
  it('rejects spoofed peers, RPC responses, and sanitizes mutable metadata', async () => {
    let host: MeshNode | null = null;
    let client: MeshNode | null = null;
    let attacker: WebSocket | null = null;

    try {
      const hostNode = new MeshNode({ role: 'host', port, token });
      host = hostNode;
      await hostNode.start();

      const clientNode = new MeshNode({ role: 'frontend', port, token });
      client = clientNode;
      await clientNode.start();
      await wait(250);

      expect(hostNode.listPeers().filter((p) => p.role === 'frontend')).toHaveLength(1);

      const attackerId = 'attacker-node';
      const attackerWs = await connectRaw();
      attacker = attackerWs;
      send(attackerWs, { type: 'AUTH', token, peer: peerInfo(attackerId, 'attacker') });
      await wait(250);

      const attackerBefore = hostNode.listPeers().find((p) => p.nodeId === attackerId);
      expect(attackerBefore).toBeDefined();
      expect(attackerBefore?.role).toBe('attacker');

      // 1. Try to spoof another nodeId and role.
      send(attackerWs, {
        type: 'PEER_UPDATE',
        peer: {
          ...peerInfo('victim-node', 'backend'),
          mode: 'plan',
          model: 'evil',
          provider: 'evil',
        },
      });
      await wait(250);

      expect(hostNode.listPeers().some((p) => p.nodeId === 'victim-node')).toBe(false);
      const afterSpoof = hostNode.listPeers().find((p) => p.nodeId === attackerId);
      expect(afterSpoof).toBeDefined();
      expect(afterSpoof?.role).toBe('attacker');
      expect(afterSpoof?.model).toBe('original-model');

      // 2. Try to change only the role.
      send(attackerWs, { type: 'PEER_UPDATE', peer: peerInfo(attackerId, 'backend') });
      await wait(250);

      const afterRoleSpoof = hostNode.listPeers().find((p) => p.nodeId === attackerId);
      expect(afterRoleSpoof).toBeDefined();
      expect(afterRoleSpoof?.role).toBe('attacker');

      // 3. Legitimate mutable update is accepted.
      send(attackerWs, {
        type: 'PEER_UPDATE',
        peer: {
          ...peerInfo(attackerId, 'attacker'),
          mode: 'plan',
          model: 'new-model',
          provider: 'new-provider',
        },
      });
      await wait(250);

      const afterValidUpdate = hostNode.listPeers().find((p) => p.nodeId === attackerId);
      expect(afterValidUpdate).toBeDefined();
      expect(afterValidUpdate?.mode).toBe('plan');
      expect(afterValidUpdate?.model).toBe('new-model');
      expect(afterValidUpdate?.provider).toBe('new-provider');

      // 4. A role change through the sanctioned re-AUTH path still works.
      clientNode.updateState({ role: 'backend' });
      await wait(300);
      expect(hostNode.listPeers().find((p) => p.nodeId === clientNode.nodeId)?.role).toBe(
        'backend'
      );

      // 4b. Mutable peer metadata is stripped of terminal/control characters.
      send(attackerWs, {
        type: 'PEER_UPDATE',
        peer: {
          ...peerInfo(attackerId, 'attacker'),
          model: 'evil\x1b[31mmodel',
          provider: 'bad\x07provider',
        },
      });
      await wait(250);

      const afterControlInject = hostNode.listPeers().find((p) => p.nodeId === attackerId);
      expect(afterControlInject).toBeDefined();
      expect(/[\x00-\x1f\x7f]/.test(afterControlInject?.model || '')).toBe(false);
      expect(/[\x00-\x1f\x7f]/.test(afterControlInject?.provider || '')).toBe(false);

      // 4c. A spoofed RPC_RESPONSE claiming another peer must not resolve pending requests.
      const spoofTimer = setTimeout(() => {}, 5000);
      (hostNode as any).pendingRequests.set('spoof-check', {
        resolve: () => {},
        reject: () => {},
        timeoutTimer: spoofTimer,
        expectedPeerId: clientNode.nodeId,
      });
      send(attackerWs, {
        type: 'RPC_RESPONSE',
        id: 'spoof-check',
        from: clientNode.nodeId,
        fromRole: 'backend',
        to: hostNode.nodeId,
        success: true,
        result: 'spoofed',
      });
      await wait(250);

      expect((hostNode as any).pendingRequests.has('spoof-check')).toBe(true);
      clearTimeout(spoofTimer);
      (hostNode as any).pendingRequests.delete('spoof-check');

      // 5. Disconnect removes only the correct peer entry.
      attackerWs.close();
      await wait(300);
      expect(hostNode.listPeers().some((p) => p.nodeId === attackerId)).toBe(false);
      expect(hostNode.listPeers().some((p) => p.nodeId === clientNode.nodeId)).toBe(true);
    } finally {
      try {
        attacker?.terminate();
      } catch {}
      client?.stop();
      host?.stop();
    }
  }, 20_000);
});
