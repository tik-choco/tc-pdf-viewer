import { describe, expect, it, vi } from 'vitest';

const doubles = vi.hoisted(() => ({
  options: null, transport: null, events: [],
  adapter: { app: 'tc-pdf-viewer', schema: 'tc-pdf-viewer/vault/1' },
  controller: {}, handles: [],
}));

vi.mock('@tik-choco/mistvault', () => ({
  createVault: options => { doubles.options = options; return doubles.controller; },
  createMistVaultTransport: options => { doubles.transport = options; return {}; },
}));
vi.mock('./adapter', () => ({ createVaultAdapter: () => doubles.adapter }));
vi.mock('../../services/mistllm.js', () => ({
  createSharedMistNode: id => { const handle = { id }; doubles.handles.push(handle); return handle; },
}));
vi.mock('../../utils/device.js', () => ({ readDeviceId: () => 'shared-device' }));
vi.mock('../../services/storage.js', () => ({ initMist: async () => { doubles.events.push('init'); } }));
vi.mock('@tik-choco/mistlib-web', () => ({
  storage_add: async (name, bytes) => { doubles.events.push(['add', name, bytes]); return 'cid'; },
  storage_get: async cid => { doubles.events.push(['get', cid]); return new Uint8Array([9]); },
}));

describe('vault connection', () => {
  it('defers transport setup, creates separate shared handles, and initializes storage first', async () => {
    const { vault } = await import('./index');
    expect(vault).toBe(doubles.controller);
    expect(doubles.options.adapter).toBe(doubles.adapter);
    expect(doubles.transport).toBeNull();
    expect(doubles.handles).toHaveLength(0);

    doubles.options.transport();
    const first = doubles.transport.createNode();
    const second = doubles.transport.createNode();
    expect(first).not.toBe(second);
    expect(first.id).toBe('shared-device');
    expect(second.id).toBe('shared-device');

    const bytes = new Uint8Array([1, 2]);
    expect(await doubles.transport.storageAdd('file', bytes)).toBe('cid');
    expect(await doubles.transport.storageGet('cid')).toEqual(new Uint8Array([9]));
    expect(doubles.events).toEqual(['init', ['add', 'file', bytes], 'init', ['get', 'cid']]);
  });
});
