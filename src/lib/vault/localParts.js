import { META_KEY, PARTS_KEY, readMeta, readPartMap, writeAtomic } from './tracking.js';

export const LOCAL_PARTS_KEY = 'tc-pdf-viewer-vault-local-parts-v1';
const pattern = /^f:[0-9a-f]{64}$/;
let cachedRaw;
let cachedIds = new Set();

function localIds() {
    const raw = localStorage.getItem(LOCAL_PARTS_KEY);
    if (raw !== cachedRaw) {
        let ids;
        try { ids = JSON.parse(raw || '[]'); } catch { ids = []; }
        cachedIds = new Set(Array.isArray(ids) ? ids.filter(id => typeof id === 'string' && pattern.test(id)) : []);
        cachedRaw = raw;
    }
    return cachedIds;
}

export function markLocalPart(id) {
    const ids = localIds();
    if (ids.has(id)) return;
    // Update the cache only after persistence succeeds.
    localStorage.setItem(LOCAL_PARTS_KEY, JSON.stringify([...ids, id]));
}

export function forgetLocalPart(id) {
    const meta = readMeta();
    let changed = false;
    for (const record of Object.values(meta.records.files)) {
        if (record.part?.id === id && record.localCid) { delete record.localCid; changed = true; }
    }
    if (changed) localStorage.setItem(META_KEY, JSON.stringify(meta));
    const ids = localIds();
    if (ids.has(id)) localStorage.setItem(LOCAL_PARTS_KEY, JSON.stringify([...ids].filter(value => value !== id)));
}

export function localPartWrites(id) {
    const ids = localIds();
    return ids.has(id) ? [] : [[LOCAL_PARTS_KEY, JSON.stringify([...ids, id])]];
}

export function rememberLocalPart(id, cid) {
    const mapping = { ...readPartMap(), [id]: cid };
    writeAtomic([[PARTS_KEY, JSON.stringify(mapping)], ...localPartWrites(id)]);
}

export function hasLocalPart(id) {
    if (!pattern.test(id)) throw new Error('Invalid part id');
    if (localIds().has(id)) return true;
    // Old local records can acquire their part link later, during snapshot.
    // A vault-applied CID is a reference, not evidence of local bytes.
    const mapping = readPartMap();
    const local = Object.values(readMeta().records.files).some(record =>
        record.part?.id === id && record.localCid === record.part.actualCid && mapping[id] === record.localCid);
    if (local) markLocalPart(id);
    return local;
}
