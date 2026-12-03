import { createRoomConsumers, createSharedNodeScope } from '@tik-choco/mistai';
import { MistNode } from '@tik-choco/mistlib-web';
import { mistSignalingConfig } from '@tik-choco/mistseed/signaling';
import { captureMistBuildInfo, markMistLoadError } from '../lib/mistBuildInfo.js';
import { readDeviceId } from '../utils/device.js';

// Pattern B: storage, PDF sync, consumers and providers all use this one node.
let node;
let ready;

function getOrCreateNode() {
    if (!node) {
        const { signaling } = mistSignalingConfig();
        node = new MistNode(readDeviceId(), { signaling: { ...signaling, mode: 'nostr' } });
    }
    return node;
}

export async function getMistNode() {
    const currentNode = getOrCreateNode();
    ready ??= currentNode.init().catch(error => {
        ready = undefined;
        markMistLoadError();
        throw error;
    });
    await ready;
    captureMistBuildInfo();
    return currentNode;
}

export const createSharedMistNode = createSharedNodeScope(() => ({
    init: async () => { await getMistNode(); },
    onEvent: handler => getOrCreateNode().onEvent(handler),
    joinRoom: room => getOrCreateNode().joinRoom(room),
    joinRoomAsync: room => getOrCreateNode().joinRoomAsync(room),
    leaveRoom: room => getOrCreateNode().leaveRoom(room),
    sendMessage: (to, payload, delivery, room) => getOrCreateNode().sendMessage(to, payload, delivery, room),
}));

export const rooms = createRoomConsumers(createSharedMistNode, {
    nodeIdStorageKey: 'tc-pdf-viewer-device-id',
    requestTimeoutMs: 120000,
    providerWaitTimeoutMs: 20000,
    retry: true,
});

/** A PDF-sync handle owns only its own room, even while AI rooms are active. */
export function createSyncNode(roomId) {
    const handle = createSharedMistNode(readDeviceId());
    handle.getAllNodes = () => getOrCreateNode().getAllNodes(roomId);
    return handle;
}
