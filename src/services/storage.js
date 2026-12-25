import { storage_add, storage_get } from '@tik-choco/mistlib-web';
import { getMistNode } from '../utils/mist.js';
import { readDeviceId } from '../utils/device.js';
import { publishShared } from './sharedBus.js';
import { scheduleDriveExport } from './driveExport.js';
import { fetchSamplePdf, isSamplePdfName } from './samplePdf.js';
import { sha256 as sha256Hex } from '@tik-choco/mistvault';
import { rememberLocalPart } from '../lib/vault/localParts.js';
import { readMeta, writeTracked } from '../lib/vault/tracking.js';

export async function initMist() {
    return await getMistNode();
}

function getFilesIndex() {
    const saved = localStorage.getItem('mist_files_index');
    if (!saved) return [];
    try {
        const parsed = JSON.parse(saved);
        return Array.isArray(parsed) ? parsed : [];
    } catch (error) {
        console.warn('failed to parse mist_files_index', error);
        return [];
    }
}

function saveFileToIndex(name, cid, folder) {
    const index = getFilesIndex();
    const existing = index.find(f => f.name === name);
    if (existing) {
        existing.cid = cid;
        if (folder !== undefined) existing.folder = folder;
        existing.updatedAt = Date.now();
    } else {
        index.push({ name, cid, folder: folder ?? 'Default', createdAt: Date.now(), updatedAt: Date.now() });
    }
    writeTracked([['mist_files_index', JSON.stringify(index)]]);
}

function getOcrMarkdownIndex() {
    try {
        const parsed = JSON.parse(localStorage.getItem('mist_ocr_markdown_index') || '{}');
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (error) {
        console.warn('failed to parse mist_ocr_markdown_index', error);
        return {};
    }
}

// Persists the index locally (small pointer records only, per-entry bodies
// are content-addressed separately via saveOcrMarkdown), then publishes the
// whole index snapshot to the shared bus as a CID so other apps (e.g.
// tc-note) can read it without duplicating the body inline. `meta` stays a
// small summary ({count, updatedAt}) - see
// protocol/docs/data-contracts/docs/SHARED_BUS.md for the rationale.
export async function saveOcrMarkdownIndex(index, options) {
    try {
        writeTracked([['mist_ocr_markdown_index', JSON.stringify(index)]], options);
    } catch (error) {
        console.warn('failed to persist mist_ocr_markdown_index', error);
    }

    await publishOcrMarkdownIndex(index);
}

export async function publishOcrMarkdownIndex(index) {
    try {
        await initMist();
        const serialized = JSON.stringify(index);
        const cid = await storage_add('mist_ocr_markdown_index', new TextEncoder().encode(serialized));
        if (localStorage.getItem('mist_ocr_markdown_index') !== serialized) return;
        publishShared('ocr-markdown-index', cid, {
            count: Object.keys(index).length,
            updatedAt: new Date().toISOString(),
        });
    } catch (error) {
        console.warn('failed to publish shared ocr-markdown-index update', error);
    }
}

function getTranslatedMarkdownIndex() {
    try {
        const parsed = JSON.parse(localStorage.getItem('mist_translated_markdown_index') || '{}');
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (error) {
        console.warn('failed to parse mist_translated_markdown_index', error);
        return {};
    }
}

export async function saveTranslatedMarkdownIndex(index, options) {
    try {
        writeTracked([['mist_translated_markdown_index', JSON.stringify(index)]], options);
    } catch (error) {
        console.warn('failed to persist mist_translated_markdown_index', error);
    }
}

export async function savePdf(name, data, folder) {
    await initMist();
    const cid = await storage_add(name, data);
    console.log(`Stored ${name} with CID: ${cid}`);
    
    rememberLocalPart(`f:${await sha256Hex(data)}`, cid);
    saveFileToIndex(name, cid, folder);
    scheduleDriveExport();
    return cid;
}

export async function renamePdf(oldName, newName) {
    const index = getFilesIndex();
    const file = index.find(f => f.name === oldName);
    if (file) {
        file.name = newName;
        file.updatedAt = Date.now();
        const meta = readMeta({ persist: false });
        const ocrIndex = getOcrMarkdownIndex();
        const translatedIndex = getTranslatedMarkdownIndex();
        const chatIndex = getChatIndex();
        const renames = { ocr: [], translations: [], chats: [] };
        const operations = [['mist_files_index', JSON.stringify(index)]];
        const move = (category, entries, oldId, newId) => {
            if (entries[newId] || meta.records[category][newId]?.pending) return false;
            if (entries[oldId]) {
                entries[newId] = entries[oldId];
                delete entries[oldId];
            }
            renames[category].push([oldId, newId]);
            return true;
        };
        const movedOcr = move('ocr', ocrIndex, oldName, newName);
        operations.push(['mist_ocr_markdown_index', JSON.stringify(ocrIndex)]);

        const oldTranslations = translatedIndex[oldName] || {};
        const newTranslations = translatedIndex[newName] || {};
        const languages = new Set(Object.keys(oldTranslations));
        for (const id of Object.keys(meta.records.translations)) {
            const [name, language] = JSON.parse(id);
            if (name === oldName && meta.records.translations[id].pending) languages.add(language);
        }
        for (const language of languages) {
            const oldId = JSON.stringify([oldName, language]);
            const newId = JSON.stringify([newName, language]);
            if (newTranslations[language] || meta.records.translations[newId]?.pending) continue;
            if (oldTranslations[language]) {
                newTranslations[language] = oldTranslations[language];
                delete oldTranslations[language];
            }
            renames.translations.push([oldId, newId]);
        }
        if (Object.keys(newTranslations).length) translatedIndex[newName] = newTranslations;
        if (!Object.keys(oldTranslations).length) delete translatedIndex[oldName];
        operations.push(['mist_translated_markdown_index', JSON.stringify(translatedIndex)]);

        const oldLegacy = `${CHAT_LEGACY_KEY_PREFIX}${oldName}`;
        const newLegacy = `${CHAT_LEGACY_KEY_PREFIX}${newName}`;
        if (localStorage.getItem(newLegacy) === null && move('chats', chatIndex, oldName, newName)) {
            operations.push([oldLegacy, null], [newLegacy, localStorage.getItem(oldLegacy)]);
        }
        operations.push([CHAT_INDEX_KEY, JSON.stringify(chatIndex)]);
        writeTracked(operations, { renames });
        if (movedOcr && ocrIndex[newName]) await publishOcrMarkdownIndex(ocrIndex);

        renameJobCheckpointsForPdf(oldName, newName);

        scheduleDriveExport();
        return true;
    }
    return false;
}

export async function deletePdf(name) {
    const index = getFilesIndex();
    const newIndex = index.filter(f => f.name !== name);
    const ocrIndex = getOcrMarkdownIndex();
    const translatedIndex = getTranslatedMarkdownIndex();
    const chatIndex = getChatIndex();
    const translationIds = Object.keys(readMeta({ persist: false }).records.translations).filter(id => {
        try { return JSON.parse(id)[0] === name; } catch { return false; }
    });
    const hadOcr = Object.hasOwn(ocrIndex, name);
    delete ocrIndex[name];
    delete translatedIndex[name];
    delete chatIndex[name];
    writeTracked([
        ['mist_files_index', JSON.stringify(newIndex)],
        ['mist_ocr_markdown_index', JSON.stringify(ocrIndex)],
        ['mist_translated_markdown_index', JSON.stringify(translatedIndex)],
        [CHAT_INDEX_KEY, JSON.stringify(chatIndex)],
        [`${CHAT_LEGACY_KEY_PREFIX}${name}`, null],
    ], { deletions: { files: [name], ocr: [name], translations: translationIds, chats: [name] } });
    if (hadOcr) await publishOcrMarkdownIndex(ocrIndex);
    clearJobCheckpointsForPdf(name);

    scheduleDriveExport();
}

export async function updatePdfFolder(name, folder) {
    const index = getFilesIndex();
    const file = index.find(f => f.name === name);
    if (file) {
        file.folder = folder;
        writeTracked([['mist_files_index', JSON.stringify(index)]]);
        scheduleDriveExport();
    }
}

export async function updatePdfList(newIndex) {
    writeTracked([['mist_files_index', JSON.stringify(newIndex)]]);
    scheduleDriveExport();
}

export async function getPdfList() {
    return getFilesIndex();
}

// The browser can lose the stored bytes while the index in localStorage stays.
// For the built-in sample, put the bundled copy back. The CID covers both name
// and content, so a user's own file called "Sample.pdf" (or an older sample)
// never matches and is never replaced. Returns null when nothing was restored.
async function restoreSamplePdf({ name, cid }) {
    if (!isSamplePdfName(name)) return null;
    try {
        const blob = await fetchSamplePdf();
        const bytes = new Uint8Array(await blob.arrayBuffer());
        return await storage_add(name, bytes) === cid ? bytes : null;
    } catch (error) {
        console.warn('Could not restore the sample PDF:', error);
        return null;
    }
}

export async function loadPdf(name) {
    await initMist();
    const index = getFilesIndex();
    const file = index.find(f => f.name === name);

    if (!file || !file.cid) {
        throw new Error(`CID not found locally for PDF: ${name}`);
    }

    let bytes;
    try {
        bytes = await storage_get(file.cid);
    } catch (error) {
        bytes = await restoreSamplePdf(file);
        if (!bytes) throw error;
    }
    try {
        rememberLocalPart(`f:${await sha256Hex(bytes)}`, file.cid);
    } catch {
        // Optional part bookkeeping must not prevent opening available bytes.
    }
    return bytes;
}

export async function prefetchPdf(name) {
    try {
        await loadPdf(name);
    } catch {
    }
}

export function getExplanationsIndex() {
    try {
        const parsed = JSON.parse(localStorage.getItem('mist_explanations_index') || '{}');
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (error) {
        console.warn('failed to parse mist_explanations_index', error);
        return {};
    }
}

export async function saveExplanation(text, explanation) {
    await initMist();
    const cid = await storage_add(text, new TextEncoder().encode(explanation));

    const index = getExplanationsIndex();
    index[text] = cid;
    writeTracked([['mist_explanations_index', JSON.stringify(index)]]);
}

export async function getExplanation(text) {
    await initMist();
    const index = getExplanationsIndex();
    const cid = index[text];
    if (!cid) return null;
    
    try {
        const data = await storage_get(cid);
        return new TextDecoder().decode(data);
    } catch (e) {
        return null;
    }
}

export async function saveOcrMarkdown(pdfName, markdown, source = {}) {
    if (!pdfName) throw new Error('PDF name is required to save OCR Markdown.');

    await initMist();
    const cid = await storage_add(`ocr:${pdfName}`, new TextEncoder().encode(markdown));

    const index = getOcrMarkdownIndex();
    index[pdfName] = {
        ...(typeof index[pdfName] === 'object' ? index[pdfName] : {}),
        cid,
        ...source,
        content: undefined, // new writes are CID-only; JSON.stringify drops undefined
        updatedAt: Date.now(),
    };
    await saveOcrMarkdownIndex(index);
}

export async function getOcrMarkdown(pdfName) {
    if (!pdfName) return null;

    const index = getOcrMarkdownIndex();
    const entry = index[pdfName];
    if (!entry) return null;

    // 旧フォーマット（本文インライン）との dual-read: content があればそれを使い、
    // 無ければ CID（新フォーマット、または更に古い「エントリ自体が文字列のCID」形式）から取得する。
    if (entry.content != null) return entry.content;

    const cid = typeof entry === 'string' ? entry : entry?.cid;
    if (!cid) return null;

    try {
        await initMist();
        const data = await storage_get(cid);
        return new TextDecoder().decode(data);
    } catch (e) {
        return null;
    }
}

export async function saveOcrMarkdownSummary(pdfName, summary) {
    if (!pdfName) throw new Error('PDF name is required to save OCR Markdown summary.');

    const index = getOcrMarkdownIndex();
    index[pdfName] = {
        ...(typeof index[pdfName] === 'object' ? index[pdfName] : {}),
        summary,
        summaryUpdatedAt: Date.now(),
    };
    await saveOcrMarkdownIndex(index);
}

export function getOcrMarkdownSummary(pdfName) {
    if (!pdfName) return '';

    const entry = getOcrMarkdownIndex()[pdfName];
    return typeof entry === 'object' ? (entry.summary || '') : '';
}

export function getOcrMarkdownIndexSnapshot() {
    return getOcrMarkdownIndex();
}

export async function saveTranslatedMarkdown(pdfName, targetLanguage, markdown, source = {}) {
    if (!pdfName) throw new Error('PDF name is required to save translated Markdown.');
    if (!targetLanguage) throw new Error('Target language is required to save translated Markdown.');

    await initMist();
    const cid = await storage_add(`translated:${pdfName}:${targetLanguage}`, new TextEncoder().encode(markdown));

    const index = getTranslatedMarkdownIndex();
    index[pdfName] = {
        ...(index[pdfName] || {}),
        [targetLanguage]: {
            cid,
            ...source,
            content: undefined, // new writes are CID-only; JSON.stringify drops undefined
            updatedAt: Date.now(),
        },
    };
    await saveTranslatedMarkdownIndex(index);
}

export async function getTranslatedMarkdown(pdfName, targetLanguage) {
    if (!pdfName || !targetLanguage) return null;

    const index = getTranslatedMarkdownIndex();
    const entry = index[pdfName]?.[targetLanguage];
    if (!entry) return null;

    // 旧フォーマット（本文インライン）との dual-read: content があればそれを使い、
    // 無ければ CID（新フォーマット、または更に古い「エントリ自体が文字列のCID」形式）から取得する。
    if (entry.content != null) return entry.content;

    const cid = typeof entry === 'string' ? entry : entry?.cid;
    if (!cid) return null;

    try {
        await initMist();
        const data = await storage_get(cid);
        return new TextDecoder().decode(data);
    } catch (e) {
        return null;
    }
}

export function getTranslatedMarkdownIndexSnapshot() {
    return getTranslatedMarkdownIndex();
}

async function migrateInlineEntryToCid(entry, seedName) {
    const cid = await storage_add(seedName, new TextEncoder().encode(entry.content));
    return { ...entry, cid, content: undefined };
}

// One-time, best-effort migration of legacy inline `content` entries (still
// present from before this app wrote `cid`s) into mistlib CID storage. Safe
// to call repeatedly - entries that already have a `cid` (or no `content`)
// are left untouched, and a failed storage_add for one entry just leaves
// that entry's inline content in place rather than losing data.
export async function migrateMarkdownIndexesToCid() {
    try {
        await initMist();
    } catch (error) {
        console.warn('failed to init mist for markdown index CID migration', error);
        return;
    }

    try {
        const ocrIndex = getOcrMarkdownIndex();
        const changes = [];
        for (const pdfName of Object.keys(ocrIndex)) {
            const entry = ocrIndex[pdfName];
            if (entry && typeof entry === 'object' && typeof entry.content === 'string' && !entry.cid) {
                try {
                    changes.push({ pdfName, before: JSON.stringify(entry), after: await migrateInlineEntryToCid(entry, `ocr:${pdfName}`) });
                } catch (error) {
                    console.warn(`failed to migrate OCR markdown for "${pdfName}" to CID`, error);
                }
            } else if (typeof entry === 'string' && entry) {
                // Oldest legacy format: the index entry itself is a bare CID
                // string. Normalize to the object shape so cross-app readers
                // (e.g. tc-note's importDocument) that expect `{cid}` don't
                // skip it.
                changes.push({ pdfName, before: JSON.stringify(entry), after: { cid: entry, updatedAt: 1 } });
            }
        }
        const latest = getOcrMarkdownIndex();
        let changed = false;
        for (const { pdfName, before, after } of changes) {
            if (JSON.stringify(latest[pdfName]) !== before) continue;
            latest[pdfName] = after;
            changed = true;
        }
        if (changed) await saveOcrMarkdownIndex(latest, { representationOnly: true });
    } catch (error) {
        console.warn('failed to migrate mist_ocr_markdown_index to CID form', error);
    }

    try {
        const translatedIndex = getTranslatedMarkdownIndex();
        const changes = [];
        for (const pdfName of Object.keys(translatedIndex)) {
            const langs = translatedIndex[pdfName];
            if (!langs || typeof langs !== 'object') continue;
            for (const lang of Object.keys(langs)) {
                const entry = langs[lang];
                if (entry && typeof entry === 'object' && typeof entry.content === 'string' && !entry.cid) {
                    try {
                        changes.push({ pdfName, lang, before: JSON.stringify(entry), after: await migrateInlineEntryToCid(entry, `translated:${pdfName}:${lang}`) });
                    } catch (error) {
                        console.warn(`failed to migrate translated markdown for "${pdfName}/${lang}" to CID`, error);
                    }
                } else if (typeof entry === 'string' && entry) {
                    // Oldest legacy format: the per-language entry itself is
                    // a bare CID string. Normalize to `{cid}` for the same
                    // reason as the OCR index above.
                    changes.push({ pdfName, lang, before: JSON.stringify(entry), after: { cid: entry, updatedAt: 1 } });
                }
            }
        }
        const latest = getTranslatedMarkdownIndex();
        let changed = false;
        for (const { pdfName, lang, before, after } of changes) {
            if (JSON.stringify(latest[pdfName]?.[lang]) !== before) continue;
            latest[pdfName][lang] = after;
            changed = true;
        }
        if (changed) await saveTranslatedMarkdownIndex(latest, { representationOnly: true });
    } catch (error) {
        console.warn('failed to migrate mist_translated_markdown_index to CID form', error);
    }
}

// --- Per-PDF chat history -------------------------------------------------
//
// Chat transcripts can grow unbounded (many turns of full AI responses), so
// like the OCR/translation indexes above, only a small CID pointer per PDF
// lives in localStorage; the message array itself is content-addressed via
// mistlib storage_add/storage_get. The @tik-choco/mistlib-web wrapper doesn't
// expose the storage_kv_set/get KV API yet, so the pointer index reuses the
// same storage_add/storage_get + small-index pattern as
// mist_ocr_markdown_index above rather than adding a new mistlib import.
const CHAT_INDEX_KEY = 'tc-pdf-viewer-chat-index-v1';
const CHAT_LEGACY_KEY_PREFIX = 'mist_chat_';

function getChatIndex() {
    try {
        return JSON.parse(localStorage.getItem(CHAT_INDEX_KEY) || '{}');
    } catch (error) {
        console.warn('failed to read tc-pdf-viewer-chat-index-v1', error);
        return {};
    }
}

export async function saveChatMessages(pdfName, messages, options = {}) {
    if (!pdfName) return;

    await initMist();
    const cid = await storage_add(`chat:${pdfName}`, new TextEncoder().encode(JSON.stringify(messages)));

    const index = getChatIndex();
    if (options.legacyRaw !== undefined && (localStorage.getItem(`${CHAT_LEGACY_KEY_PREFIX}${pdfName}`) !== options.legacyRaw || index[pdfName]?.cid)) return;
    index[pdfName] = { cid, updatedAt: options.legacyRaw === undefined ? Date.now() : 1 };
    try {
        writeTracked([
            [CHAT_INDEX_KEY, JSON.stringify(index)],
            [`${CHAT_LEGACY_KEY_PREFIX}${pdfName}`, null],
        ], options.legacyRaw === undefined ? undefined : { representationOnly: true });
    } catch (error) {
        console.warn('failed to persist tc-pdf-viewer-chat-index-v1', error);
        return; // index write failed - keep the legacy key around, don't lose data
    }
}

export async function loadChatMessages(pdfName) {
    if (!pdfName) return [];

    const index = getChatIndex();
    const entry = index[pdfName];
    if (entry?.cid) {
        try {
            await initMist();
            const data = await storage_get(entry.cid);
            return JSON.parse(new TextDecoder().decode(data));
        } catch (error) {
            console.warn(`failed to load chat history for "${pdfName}" from CID store`, error);
            return [];
        }
    }

    // 旧フォーマット（localStorageインライン格納）との dual-read。見つかった場合は
    // 一回きりでCIDストアへ移行する（失敗しても旧キーはそのまま残るのでデータは失われない）。
    let legacyRaw;
    try {
        legacyRaw = localStorage.getItem(`${CHAT_LEGACY_KEY_PREFIX}${pdfName}`);
    } catch (error) {
        console.warn(`failed to read legacy chat key for "${pdfName}"`, error);
        return [];
    }
    if (!legacyRaw) return [];

    let legacyMessages;
    try {
        legacyMessages = JSON.parse(legacyRaw);
    } catch (error) {
        console.warn(`failed to parse legacy chat key for "${pdfName}"`, error);
        return [];
    }

    saveChatMessages(pdfName, legacyMessages, { legacyRaw }).catch((error) => {
        console.warn(`failed to migrate chat history for "${pdfName}" to CID storage`, error);
    });

    return legacyMessages;
}

export async function clearChatMessages(pdfName) {
    if (!pdfName) return;

    const index = getChatIndex();
    delete index[pdfName];
    try {
        writeTracked([
            [CHAT_INDEX_KEY, JSON.stringify(index)],
            [`${CHAT_LEGACY_KEY_PREFIX}${pdfName}`, null],
        ], { deletions: { chats: [pdfName] } });
    } catch (error) {
        console.warn(`failed to clear chat history for "${pdfName}"`, error);
    }
}

// --- Resumable OCR/翻訳 job checkpoints ------------------------------------
//
// OCR and translation jobs persist per-unit (page/chunk) output as it
// completes, so a refresh or crash mid-job can resume from the last
// completed unit instead of restarting from scratch. Like the indexes
// above, only small CID pointers live in localStorage; unit bodies are
// content-addressed via mistlib storage_add/storage_get.
const JOB_CHECKPOINT_INDEX_KEY = 'tc-pdf-viewer-job-checkpoints-v1';

export function ocrCheckpointKey(pdfName) {
    return `ocr:${pdfName}`;
}

export function translationCheckpointKey(pdfName, language) {
    return `translation:${pdfName}:${language}`;
}

function getJobCheckpointIndex() {
    try {
        const parsed = JSON.parse(localStorage.getItem(JOB_CHECKPOINT_INDEX_KEY) || '{}');
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (error) {
        console.warn('failed to parse tc-pdf-viewer-job-checkpoints-v1', error);
        return {};
    }
}

function saveJobCheckpointIndex(index) {
    try {
        localStorage.setItem(JOB_CHECKPOINT_INDEX_KEY, JSON.stringify(index));
    } catch (error) {
        console.warn('failed to persist tc-pdf-viewer-job-checkpoints-v1', error);
    }
}

export function getJobCheckpoint(key) {
    const index = getJobCheckpointIndex();
    return index[key] || null;
}

export async function saveJobCheckpointUnit(key, meta, index, text) {
    try {
        await initMist();
        const cid = await storage_add(`ckpt:${key}:u${index}`, new TextEncoder().encode(text));

        const checkpointIndex = getJobCheckpointIndex();
        let entry = checkpointIndex[key];
        if (!entry || entry.sig !== meta.sig || entry.total !== meta.total) {
            entry = { pdfName: meta.pdfName, sig: meta.sig, total: meta.total, units: {}, updatedAt: Date.now() };
        }
        entry.units[index] = { cid, updatedAt: Date.now() };
        entry.updatedAt = Date.now();
        checkpointIndex[key] = entry;
        saveJobCheckpointIndex(checkpointIndex);
    } catch (error) {
        console.warn(`failed to save job checkpoint unit for "${key}" #${index}`, error);
    }
}

export async function loadJobCheckpointUnits(key, meta) {
    try {
        const entry = getJobCheckpointIndex()[key];
        if (!entry || entry.sig !== meta.sig || entry.total !== meta.total) return {};

        await initMist();
        const units = {};
        for (const [unitIndex, unit] of Object.entries(entry.units || {})) {
            try {
                const data = await storage_get(unit.cid);
                units[unitIndex] = new TextDecoder().decode(data);
            } catch (error) {
                console.warn(`failed to load job checkpoint unit for "${key}" #${unitIndex}`, error);
            }
        }
        return units;
    } catch (error) {
        console.warn(`failed to load job checkpoint units for "${key}"`, error);
        return {};
    }
}

export function clearJobCheckpoint(key) {
    const index = getJobCheckpointIndex();
    if (index[key]) {
        delete index[key];
        saveJobCheckpointIndex(index);
    }
}

export function clearJobCheckpointsForPdf(pdfName) {
    const index = getJobCheckpointIndex();
    let changed = false;
    for (const key of Object.keys(index)) {
        if (index[key]?.pdfName === pdfName) {
            delete index[key];
            changed = true;
        }
    }
    if (changed) saveJobCheckpointIndex(index);
}

export function renameJobCheckpointsForPdf(oldName, newName) {
    const index = getJobCheckpointIndex();
    let changed = false;
    for (const key of Object.keys(index)) {
        const entry = index[key];
        if (entry?.pdfName !== oldName) continue;

        let newKey = null;
        if (key === ocrCheckpointKey(oldName)) {
            newKey = ocrCheckpointKey(newName);
        } else {
            const prefix = `translation:${oldName}:`;
            if (key.startsWith(prefix)) {
                newKey = translationCheckpointKey(newName, key.slice(prefix.length));
            }
        }
        if (!newKey) continue;

        entry.pdfName = newName;
        delete index[key];
        index[newKey] = entry;
        changed = true;
    }
    if (changed) saveJobCheckpointIndex(index);
}

export async function computeTextSig(text) {
    return sha256Hex(new TextEncoder().encode(text));
}

export function getPdfFileCid(name) {
    const file = getFilesIndex().find(f => f.name === name);
    return file?.cid || null;
}
