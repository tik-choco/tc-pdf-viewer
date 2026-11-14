import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';

export const META_KEY = 'tc-pdf-viewer-vault-meta-v1';
export const PARTS_KEY = 'tc-pdf-viewer-vault-parts-v1';
export const CHANGE_EVENT = 'pdf-viewer-data-changed';
export const APPLIED_EVENT = 'pdf-viewer-vault-applied';
export const CATEGORIES = ['files', 'folders', 'explanations', 'ocr', 'translations', 'chats'];
export const SOURCE_KEYS = ['mist_files_index', 'mist_custom_folders', 'mist_explanations_index', 'mist_ocr_markdown_index', 'mist_translated_markdown_index', 'tc-pdf-viewer-chat-index-v1'];
const LEGACY_CHAT_PREFIX = 'mist_chat_';
export const TOMBSTONE_AGE = 90 * 24 * 60 * 60 * 1000;
export const MAX_CLOCK_AHEAD = 366 * 24 * 60 * 60 * 1000;

function readJson(key, fallback, overrides) {
    const raw = overrides?.has(key) ? overrides.get(key) : localStorage.getItem(key);
    return raw === null ? fallback : JSON.parse(raw);
}
function object(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid stored index');
    return value;
}
export function readSourceRecords({ only = CATEGORIES, tolerant = false, overrides = new Map() } = {}) {
    /** @type {Record<string, Map<string, any>>} */
    const records = {};
    for (const category of only) {
        try {
            const entries = new Map();
            const key = SOURCE_KEYS[CATEGORIES.indexOf(category)];
            if (category === 'files' || category === 'folders') {
                const values = readJson(key, category === 'files' ? [] : ['Default'], overrides);
                if (!Array.isArray(values)) throw new Error('Invalid stored list');
                values.forEach((value, position) => {
                    const id = category === 'files' ? value?.name : value;
                    if (typeof id !== 'string' || !id || entries.has(id)) throw new Error('Invalid stored record');
                    entries.set(id, category === 'files' ? { ...value, position } : { position });
                });
            } else if (category === 'translations') {
                for (const [name, languages] of Object.entries(object(readJson(key, {}, overrides)))) {
                    for (const [language, value] of Object.entries(object(languages))) entries.set(JSON.stringify([name, language]), value);
                }
            } else if (category === 'chats') {
                const keys = new Set(overrides.keys());
                for (let index = 0; index < localStorage.length; index += 1) keys.add(localStorage.key(index));
                for (const legacyKey of keys) {
                    if (legacyKey?.startsWith(LEGACY_CHAT_PREFIX)) {
                        const inline = readJson(legacyKey, null, overrides);
                        if (inline !== null) entries.set(legacyKey.slice(LEGACY_CHAT_PREFIX.length), { inline });
                    }
                }
                for (const [id, value] of Object.entries(object(readJson(key, {}, overrides)))) {
                    if (value?.cid || !entries.has(id)) entries.set(id, { indexed: value });
                }
            } else {
                for (const [id, value] of Object.entries(object(readJson(key, {}, overrides)))) entries.set(id, value);
            }
            records[category] = entries;
        } catch (error) { if (!tolerant) throw error; }
    }
    return records;
}
export function fingerprint(value) {
    return bytesToHex(sha256(new TextEncoder().encode(JSON.stringify(value))));
}
export function validTime(value) {
    return Number.isSafeInteger(value) && value >= 0 && value <= Date.now() + MAX_CLOCK_AHEAD;
}
function emptyMeta() {
    return { v: 1, baseline: Date.now(), revision: 0, clock: 0, records: Object.fromEntries(CATEGORIES.map(category => [category, {}])) };
}
export function readMeta({ persist = true } = {}) {
    let value;
    try { value = readJson(META_KEY, null); } catch { value = null; }
    let changed = false;
    if (!value || value.v !== 1 || !validTime(value.clock) || !validTime(value.revision) || !value.records || typeof value.records !== 'object' || Array.isArray(value.records)) {
        value = emptyMeta(); changed = true;
    }
    const upgrade = !validTime(value.baseline);
    if (upgrade) { value.baseline = Date.now(); changed = true; }
    for (const category of CATEGORIES) {
        try { object(value.records[category]); } catch { value.records[category] = {}; changed = true; }
        for (const [id, entry] of Object.entries(value.records[category])) {
            if (!entry || typeof entry !== 'object' || Array.isArray(entry) || (entry.updatedAt !== undefined && !validTime(entry.updatedAt)) || (entry.deletedAt !== undefined && !validTime(entry.deletedAt))) {
                delete value.records[category][id]; changed = true;
            } else if (upgrade && entry.fingerprint && entry.updatedAt <= 1) {
                entry.updatedAt = value.baseline; changed = true;
            }
        }
        value.records[category] = Object.assign(Object.create(null), value.records[category]);
    }
    if (changed && persist) localStorage.setItem(META_KEY, JSON.stringify(value));
    return value;
}
function stamp(meta, previous = 0) {
    const next = Math.max(Date.now(), meta.clock + 1, previous + 1);
    meta.clock = next;
    return next;
}
export function newestEditTime(value) {
    if (!value || typeof value !== 'object') return 0;
    let latest = 0;
    for (const [key, child] of Object.entries(value)) {
        if (['updatedAt', 'summaryUpdatedAt', 'askedAt'].includes(key) && validTime(child)) latest = Math.max(latest, child);
        else if (child && typeof child === 'object') latest = Math.max(latest, newestEditTime(child));
    }
    return latest;
}
function reconcile(meta, source, edits = false) {
    let changed = false;
    for (const category of Object.keys(source)) {
        const previous = meta.records[category];
        const next = Object.assign(Object.create(null), previous);
        for (const [id, value] of source[category]) {
            const signature = fingerprint(value);
            const old = Object.hasOwn(previous, id) ? previous[id] : undefined;
            if (!old) {
                const updatedAt = edits ? stamp(meta) : Math.max(meta.baseline, newestEditTime(value));
                next[id] = { updatedAt, fingerprint: signature };
                meta.clock = Math.max(meta.clock, updatedAt); changed = true;
            } else if (old.fingerprint !== signature || old.updatedAt === undefined) {
                next[id] = { ...old, updatedAt: stamp(meta, Math.max(old.updatedAt || 0, old.deletedAt || 0)), fingerprint: signature };
                delete next[id].pending; delete next[id].textParts;
                if (category === 'files' && old.part?.actualCid !== value.cid) { delete next[id].part; delete next[id].localCid; }
                changed = true;
            } else if (newestEditTime(value) > old.updatedAt) {
                next[id] = { ...old, updatedAt: newestEditTime(value) };
                meta.clock = Math.max(meta.clock, next[id].updatedAt);
                changed = true;
            }
        }
        for (const [id, old] of Object.entries(previous)) {
            if (source[category].has(id) || !old.fingerprint || (old.pending && !edits)) continue;
            next[id] = { deletedAt: stamp(meta, Math.max(old.updatedAt || 0, old.deletedAt || 0)) }; changed = true;
        }
        meta.records[category] = next;
    }
    return changed;
}
function pruneMetadata(meta) {
    let changed = false;
    const cutoff = Date.now() - TOMBSTONE_AGE;
    for (const category of CATEGORIES) {
        for (const [id, entry] of Object.entries(meta.records[category])) {
            if (entry.deletedAt === undefined || entry.deletedAt >= cutoff) continue;
            if (entry.fingerprint || entry.pending) delete entry.deletedAt;
            else delete meta.records[category][id];
            changed = true;
        }
    }
    return changed;
}
export function trackedSnapshot() {
    const meta = readMeta();
    const source = readSourceRecords();
    const reconciled = reconcile(meta, source);
    const pruned = pruneMetadata(meta);
    if (reconciled || pruned) {
        meta.revision += 1; meta.origin = reconciled ? 'reconcile' : 'cache';
        localStorage.setItem(META_KEY, JSON.stringify(meta));
    }
    return { source, meta };
}
function put(key, value) {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
}
// Reverse rollback frees space before restoring keys that previously shrank.
function rollback(saved) {
    const failed = [];
    for (const [key, value] of [...saved].reverse()) {
        try { put(key, value); } catch { failed.push([key, value]); }
    }
    for (const [key, value] of failed) {
        try { put(key, value); } catch { /* Preserve the original persistence error. */ }
    }
}
export function writeAtomic(operations) {
    const saved = operations.map(([key]) => [key, localStorage.getItem(key)]);
    try { for (const [key, value] of operations) put(key, value); }
    catch (error) { rollback(saved); throw error; }
}
// Each operation is [key, value], where null removes the key.
export function writeTracked(operations, { representationOnly = false, deletions = {}, renames = {} } = {}) {
    const only = CATEGORIES.filter((category, index) => operations.some(([key]) => key === SOURCE_KEYS[index] || (category === 'chats' && key.startsWith(LEGACY_CHAT_PREFIX))));
    const meta = readMeta({ persist: false });
    const before = readSourceRecords({ only, tolerant: true });
    const initialized = reconcile(meta, before);
    const pendingRenames = [];
    for (const [category, pairs] of Object.entries(renames)) {
        for (const [oldId, newId] of pairs) {
            const entry = meta.records[category][oldId];
            if (entry?.pending) pendingRenames.push({ category, oldId, newId, entry });
        }
    }
    const after = readSourceRecords({ only, overrides: new Map(operations) });
    let changed = false;
    if (representationOnly) {
        for (const category of only) {
            if (!before[category] || before[category].size !== after[category].size || [...before[category].keys()].some(id => !after[category].has(id))) throw new Error('Representation update changed record identities');
            for (const [id, value] of after[category]) {
                const signature = fingerprint(value);
                if (meta.records[category][id].fingerprint !== signature) { meta.records[category][id].fingerprint = signature; changed = true; }
            }
        }
    } else {
        changed = reconcile(meta, after, true);
        for (const { category, oldId, newId, entry } of pendingRenames) {
            const target = meta.records[category][newId];
            const updatedAt = stamp(meta, Math.max(entry.updatedAt || 0, entry.deletedAt || 0, target?.updatedAt || 0, target?.deletedAt || 0));
            const pending = structuredClone(entry.pending);
            pending.id = newId;
            pending.updatedAt = updatedAt;
            if (category === 'translations') pending.value.pdfName = JSON.parse(newId)[0];
            const renamed = { ...entry, updatedAt, pending };
            delete renamed.deletedAt;
            if (after[category].has(newId)) renamed.fingerprint = fingerprint(after[category].get(newId));
            else delete renamed.fingerprint;
            meta.records[category][oldId] = { deletedAt: updatedAt };
            meta.records[category][newId] = renamed;
            changed = true;
        }
        for (const [category, ids] of Object.entries(deletions)) {
            for (const id of ids) {
                const old = meta.records[category][id];
                if (!old || (!old.pending && !old.fingerprint)) continue;
                meta.records[category][id] = { deletedAt: stamp(meta, Math.max(old.updatedAt || 0, old.deletedAt || 0)) };
                changed = true;
            }
        }
    }
    const writes = [...operations];
    if (changed || initialized || localStorage.getItem(META_KEY) !== JSON.stringify(meta)) {
        meta.revision += 1; meta.origin = representationOnly ? 'cache' : changed ? 'local' : 'reconcile';
        writes.push([META_KEY, JSON.stringify(meta)]);
    }
    writeAtomic(writes);
    if (changed && !representationOnly && typeof window !== 'undefined') window.dispatchEvent(new Event(CHANGE_EVENT));
}
export function savePartLink(name, expectedFingerprint, part) {
    const meta = readMeta();
    const entry = Object.hasOwn(meta.records.files, name) ? meta.records.files[name] : null;
    if (!entry || entry.fingerprint !== expectedFingerprint) return;
    entry.part = part; entry.localCid = part.actualCid; meta.origin = 'cache';
    localStorage.setItem(META_KEY, JSON.stringify(meta));
}
export function readPartMap() {
    try { return object(readJson(PARTS_KEY, {})); } catch { return {}; }
}
export function savePartMapping(id, cid) {
    const entries = Object.fromEntries(Object.entries(readPartMap()));
    entries[id] = cid; localStorage.setItem(PARTS_KEY, JSON.stringify(entries));
}
function serializeCategory(category, records) {
    const entries = [...records];
    if (category === 'files') return JSON.stringify(entries.sort((a, b) => a[1].position - b[1].position).map(([name, { position, ...file }]) => ({ ...file, name })));
    if (category === 'folders') return JSON.stringify(entries.sort((a, b) => a[1].position - b[1].position).map(([id]) => id));
    if (category === 'translations') {
        const values = Object.create(null);
        for (const [id, value] of entries) { const [name, language] = JSON.parse(id); values[name] ??= Object.create(null); values[name][language] = value; }
        return JSON.stringify(values);
    }
    return JSON.stringify(Object.fromEntries(entries.map(([id, value]) => [id, category === 'chats' ? value.indexed : value])));
}
export function applyTracked(operations, versions, fileLinks, expected) {
    const desired = readSourceRecords({ overrides: new Map(operations) });
    const saved = [];
    const accepted = Object.fromEntries(CATEGORIES.map(category => [category, new Map()]));
    const write = (key, value) => { saved.push([key, localStorage.getItem(key)]); put(key, value); };
    try {
        const order = [...CATEGORIES].sort((a, b) => {
            const shrinks = category => {
                const key = SOURCE_KEYS[CATEGORIES.indexOf(category)];
                return serializeCategory(category, desired[category]).length < (localStorage.getItem(key)?.length ?? 0);
            };
            return Number(shrinks(a)) - Number(shrinks(b));
        });
        // Check each category's records immediately before its synchronous write.
        for (const category of order) {
            const source = readSourceRecords({ only: [category] })[category];
            const meta = readMeta();
            const baseline = expected.meta.records[category];
            const ids = new Set([...source.keys(), ...desired[category].keys(), ...Object.keys(versions[category]), ...Object.keys(meta.records[category])]);
            for (const id of ids) {
                const current = meta.records[category][id];
                if (JSON.stringify(current) !== JSON.stringify(baseline[id]) || fingerprint(source.get(id)) !== fingerprint(expected.source[category].get(id))) continue;
                const version = versions[category][id];
                if (!version?.pending) {
                    if (desired[category].has(id)) source.set(id, desired[category].get(id)); else source.delete(id);
                }
                const entry = { ...(version || {}) };
                if (current?.deletedAt !== undefined) entry.deletedAt = Math.max(entry.deletedAt ?? 0, current.deletedAt);
                if (source.has(id)) entry.fingerprint = fingerprint(source.get(id));
                if (category === 'files' && fileLinks[id]) {
                    entry.part = fileLinks[id];
                    if (current?.localCid === entry.part.actualCid) entry.localCid = current.localCid;
                }
                accepted[category].set(id, Object.keys(entry).length ? entry : null);
            }
            write(SOURCE_KEYS[CATEGORIES.indexOf(category)], serializeCategory(category, source));
            if (category === 'chats') {
                for (const [id] of accepted.chats) {
                    const legacyKey = `${LEGACY_CHAT_PREFIX}${id}`;
                    if (localStorage.getItem(legacyKey) !== null && !source.get(id)?.inline) write(legacyKey, null);
                }
            }
        }
        const old = readMeta();
        for (const category of CATEGORIES) {
            for (const [id, entry] of accepted[category]) {
                if (JSON.stringify(old.records[category][id]) !== JSON.stringify(expected.meta.records[category][id])) continue;
                if (entry) old.records[category][id] = entry; else delete old.records[category][id];
            }
            for (const entry of Object.values(old.records[category])) old.clock = Math.max(old.clock, entry.updatedAt || 0, entry.deletedAt || 0);
        }
        old.revision += 1; old.origin = 'apply';
        const mapping = { ...JSON.parse(operations.find(([key]) => key === PARTS_KEY)?.[1] || '{}'), ...readPartMap() };
        write(PARTS_KEY, JSON.stringify(mapping));
        write(META_KEY, JSON.stringify(old));
    } catch (error) { rollback(saved); throw error; }
}
export function updateRestoredPart(id, cid, extraOperations = []) {
    const meta = readMeta();
    const source = readSourceRecords({ only: ['files', 'ocr', 'translations'], tolerant: true });
    let changed = false;
    for (const [name, file] of source.files || []) {
        const part = meta.records.files[name]?.part;
        if (!part || part.id !== id || part.actualCid !== file.cid) continue;
        const previousCid = file.cid; file.cid = cid; part.actualCid = cid;
        meta.records.files[name].localCid = cid;
        const ocr = source.ocr?.get(name);
        if (ocr && typeof ocr === 'object' && ocr.sourcePdfCid === previousCid) ocr.sourcePdfCid = cid;
        for (const [key, translation] of source.translations || []) {
            if (JSON.parse(key)[0] === name && translation && typeof translation === 'object' && translation.sourcePdfCid === previousCid) translation.sourcePdfCid = cid;
        }
        changed = true;
    }
    const mapping = Object.fromEntries(Object.entries(readPartMap()));
    mapping[id] = cid;
    if (!changed) {
        writeAtomic([[PARTS_KEY, JSON.stringify(mapping)], ...extraOperations]);
        return false;
    }
    const operations = [[PARTS_KEY, JSON.stringify(mapping)], ...extraOperations];
    for (const category of Object.keys(source)) {
        operations.push([SOURCE_KEYS[CATEGORIES.indexOf(category)], serializeCategory(category, source[category])]);
        for (const [name, value] of source[category]) {
            const version = meta.records[category][name];
            if (version?.fingerprint) version.fingerprint = fingerprint(value);
        }
    }
    meta.revision += 1; meta.origin = 'apply';
    operations.push([META_KEY, JSON.stringify(meta)]);
    writeAtomic(operations);
    return true;
}
export function refreshApplied() {
    if (typeof window === 'undefined') return;
    window.dispatchEvent(new Event('sync-data-updated'));
    window.dispatchEvent(new Event(APPLIED_EVENT));
}
