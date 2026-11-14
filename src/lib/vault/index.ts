import { createMistVaultTransport, createVault } from '@tik-choco/mistvault';
import { storage_add, storage_get } from '@tik-choco/mistlib-web';
import { createSharedMistNode } from '../../services/mistllm.js';
import { initMist } from '../../services/storage.js';
import { readDeviceId } from '../../utils/device.js';
import { createVaultAdapter } from './adapter';

const createNode = () => createSharedMistNode(readDeviceId());

async function storageAdd(name: string, bytes: Uint8Array): Promise<string> {
  await initMist();
  return storage_add(name, bytes);
}

async function storageGet(cid: string): Promise<Uint8Array> {
  await initMist();
  return storage_get(cid);
}

export const vault = createVault({
  adapter: createVaultAdapter(),
  transport: () => createMistVaultTransport({ createNode, storageAdd, storageGet }),
});
