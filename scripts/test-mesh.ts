import assert from 'node:assert/strict';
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

async function testMeshSecurity(): Promise<void> {
  let host: MeshNode | null = null;
  let client: MeshNode | null = null;
  let attacker: WebSocket | null = null;

  try {
    host = new MeshNode({ role: 'host', port, token });
    await host.start();

    client = new MeshNode({ role: 'frontend', port, token });
    await client.start();
    await wait(250);

    assert.equal(
      host.listPeers().filter((p) => p.role === 'frontend').length,
      1,
      'frontend should join'
    );

    const attackerId = 'attacker-node';
    attacker = await connectRaw();
    send(attacker, { type: 'AUTH', token, peer: peerInfo(attackerId, 'attacker') });
    await wait(250);

    const attackerBefore = host.listPeers().find((p) => p.nodeId === attackerId);
    assert.ok(attackerBefore, 'attacker should be registered');
    assert.equal(attackerBefore.role, 'attacker');

    // 1. Try to spoof another nodeId and role.
    send(attacker, {
      type: 'PEER_UPDATE',
      peer: {
        ...peerInfo('victim-node', 'backend'),
        mode: 'plan',
        model: 'evil',
        provider: 'evil',
      },
    });
    await wait(250);

    assert.equal(
      host.listPeers().some((p) => p.nodeId === 'victim-node'),
      false,
      'victim node must not appear'
    );
    const afterSpoof = host.listPeers().find((p) => p.nodeId === attackerId);
    assert.ok(afterSpoof, 'attacker identity must remain');
    assert.equal(afterSpoof.role, 'attacker');
    assert.equal(
      afterSpoof.model,
      'original-model',
      'rejected update must not mutate mutable fields'
    );

    // 2. Try to change only the role.
    send(attacker, { type: 'PEER_UPDATE', peer: peerInfo(attackerId, 'backend') });
    await wait(250);

    const afterRoleSpoof = host.listPeers().find((p) => p.nodeId === attackerId);
    assert.ok(afterRoleSpoof);
    assert.equal(afterRoleSpoof.role, 'attacker', 'role must not change via PEER_UPDATE');

    // 3. Legitimate mutable update is accepted.
    send(attacker, {
      type: 'PEER_UPDATE',
      peer: {
        ...peerInfo(attackerId, 'attacker'),
        mode: 'plan',
        model: 'new-model',
        provider: 'new-provider',
      },
    });
    await wait(250);

    const afterValidUpdate = host.listPeers().find((p) => p.nodeId === attackerId);
    assert.ok(afterValidUpdate);
    assert.equal(afterValidUpdate.mode, 'plan');
    assert.equal(afterValidUpdate.model, 'new-model');
    assert.equal(afterValidUpdate.provider, 'new-provider');

    // 4. A role change through the sanctioned re-AUTH path still works.
    client.updateState({ role: 'backend' });
    await wait(300);
    assert.equal(host.listPeers().find((p) => p.nodeId === client!.nodeId)?.role, 'backend');

    // 4b. Mutable peer metadata is stripped of terminal/control characters.
    send(attacker, {
      type: 'PEER_UPDATE',
      peer: {
        ...peerInfo(attackerId, 'attacker'),
        model: 'evil\x1b[31mmodel',
        provider: 'bad\x07provider',
      },
    });
    await wait(250);
    const afterControlInject = host.listPeers().find((p) => p.nodeId === attackerId);
    assert.ok(afterControlInject);
    assert.equal(
      /[\x00-\x1f\x7f]/.test(afterControlInject.model || ''),
      false,
      'model must not contain control chars'
    );
    assert.equal(
      /[\x00-\x1f\x7f]/.test(afterControlInject.provider || ''),
      false,
      'provider must not contain control chars'
    );

    // 4c. A spoofed RPC_RESPONSE claiming another peer must not resolve pending requests.
    const spoofTimer = setTimeout(() => {}, 5000);
    (host as any).pendingRequests.set('spoof-check', {
      resolve: () => {},
      reject: () => {},
      timeoutTimer: spoofTimer,
      expectedPeerId: client.nodeId,
    });
    send(attacker, {
      type: 'RPC_RESPONSE',
      id: 'spoof-check',
      from: client.nodeId,
      fromRole: 'backend',
      to: host.nodeId,
      success: true,
      result: 'spoofed',
    });
    await wait(250);
    assert.equal(
      (host as any).pendingRequests.has('spoof-check'),
      true,
      'spoofed RPC_RESPONSE must be ignored'
    );
    clearTimeout(spoofTimer);
    (host as any).pendingRequests.delete('spoof-check');

    // 5. Disconnect removes only the correct peer entry.
    attacker.close();
    await wait(300);
    assert.equal(
      host.listPeers().some((p) => p.nodeId === attackerId),
      false,
      'attacker must be removed'
    );
    assert.ok(
      host.listPeers().some((p) => p.nodeId === client!.nodeId),
      'legitimate peer must remain'
    );
  } finally {
    try {
      attacker?.terminate();
    } catch {}
    client?.stop();
    host?.stop();
  }
}

testMeshSecurity()
  .then(() => console.log('Testing mesh security... OK'))
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
