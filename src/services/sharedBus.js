import { createSharedBus } from '@tik-choco/mistseed/bus';

export const { publish: publishShared, read: readShared, subscribe: subscribeShared } =
    createSharedBus('tc-pdf-viewer');
