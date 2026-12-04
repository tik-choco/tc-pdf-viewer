import { describe, expect, it, vi } from 'vitest';
import { createRoomConsumers } from '@tik-choco/mistai';

vi.mock('@tik-choco/mistai', async importOriginal => {
  const actual = await importOriginal();
  return { ...actual, createRoomConsumers: vi.fn(actual.createRoomConsumers) };
});

const state = vi.hoisted(() => ({ nodes: [] }));
vi.mock('@tik-choco/mistlib-web', () => ({
  MistNode: class {
    constructor(id, options) {
      this.id = id;
      this.options = options;
      this.joins = [];
      this.leaves = [];
      this.sent = [];
      this.initCount = 0;
      state.nodes.push(this);
    }
    async init() { this.initCount += 1; }
    onEvent(handler) { this.handler = handler; }
    async joinRoomAsync(room) { this.joins.push(room); }
    joinRoom(room) { this.joins.push(room); }
    leaveRoom(room) { this.leaves.push(room); }
    sendMessage(to, bytes, delivery, room) { this.sent.push({ to, bytes, delivery, room }); }
    getAllNodes(room) { return [room]; }
  },
}));
vi.mock('../utils/device.js', () => ({ readDeviceId: () => 'shared-device' }));
vi.mock('../lib/mistBuildInfo.js', () => ({ captureMistBuildInfo: () => {}, markMistLoadError: () => {} }));

describe('shared mist node', () => {
  it('enables room consumer failover by default', async () => {
    const { createSharedMistNode } = await import('./mistllm');
    expect(createRoomConsumers).toHaveBeenCalledWith(createSharedMistNode, expect.objectContaining({ retry: true }));
  });

  it('creates the node lazily and keeps independent room handles on the storage identity', async () => {
    const { createSharedMistNode, createSyncNode, getMistNode } = await import('./mistllm');
    expect(state.nodes).toHaveLength(0);
    const vault = createSharedMistNode('shared-device');
    const other = createSyncNode('pdf-sync');
    expect(vault).not.toBe(other);
    expect(state.nodes).toHaveLength(0);

    const received = [];
    vault.onEvent((type, from) => received.push(['vault', type, from]));
    other.onEvent((type, from) => received.push(['sync', type, from]));
    await Promise.all([vault.init(), other.init()]);
    expect(state.nodes).toHaveLength(1);
    const node = state.nodes[0];
    expect(node.id).toBe('shared-device');
    expect(node.options.signaling.mode).toBe('nostr_auto');
    expect(node.initCount).toBe(1);
    expect(await getMistNode()).toBe(node);
    await vault.joinRoom('vault-room');
    await other.joinRoom('pdf-sync');
    node.handler(2, 'provider', null, 'vault-room');
    node.handler(2, 'peer', null, 'pdf-sync');
    expect(received).toEqual([['vault', 2, 'provider'], ['sync', 2, 'peer']]);
    vault.leaveRoom('vault-room');
    expect(node.leaves).toEqual(['vault-room']);
    expect(other.getAllNodes()).toEqual(['pdf-sync']);
    expect(node.joins).toEqual(['vault-room', 'pdf-sync']);
    other.leaveRoom('pdf-sync');
  });
});
