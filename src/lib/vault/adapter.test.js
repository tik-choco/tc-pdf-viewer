import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { fetchParts, PART_SCHEMA } from '../../../node_modules/@tik-choco/mistvault/dist/parts.js';
import { derivePartKeys } from '../../../node_modules/@tik-choco/mistvault/dist/core/crypto.js';
import { buildHead } from '../../../node_modules/@tik-choco/mistvault/dist/core/head.js';
import { LOCAL_PARTS_KEY } from './localParts';
import { storage_add, storage_get } from '@tik-choco/mistlib-web';

const backend = vi.hoisted(() => ({ blobs: new Map(), hold: null, unknown: null }));

vi.mock('@tik-choco/mistlib-web', async () => {
  const { createHash } = await import('node:crypto');
  return {
  storage_add: vi.fn(async (name, bytes) => {
    if (backend.hold) await backend.hold(name);
    const digest = createHash('sha256').update(bytes).digest('hex');
    const cid = `cid:${name}:${digest}`;
    backend.blobs.set(cid, Uint8Array.from(bytes));
    return cid;
  }),
  storage_get: vi.fn(async (cid) => {
    const bytes = backend.blobs.get(cid);
    if (!bytes) {
      if (backend.unknown) return backend.unknown(cid);
      throw new Error('Missing blob');
    }
    return Uint8Array.from(bytes);
  }),
  };
});
vi.mock('../../utils/mist.js', () => ({ getMistNode: async () => ({}) }));
vi.mock('../../services/driveExport.js', () => ({ scheduleDriveExport: vi.fn() }));
vi.mock('../../services/sharedBus.js', () => ({ publishShared: vi.fn() }));

import { createVaultAdapter } from './adapter';
import { APPLIED_EVENT, META_KEY, PARTS_KEY, writeTracked } from './tracking';
import {
  clearChatMessages, deletePdf, getExplanation, getOcrMarkdown, getPdfList, getTranslatedMarkdown,
  loadChatMessages, loadPdf, migrateMarkdownIndexesToCid, renamePdf, saveChatMessages, saveExplanation, saveOcrMarkdown,
  saveTranslatedMarkdown, savePdf, updatePdfList,
} from '../../services/storage';
import { persistCustomFolders } from '../../components/sidebar/sidebarUtils';
import { publishShared } from '../../services/sharedBus';

class MemoryStorage {
  data = new Map();
  get length() { return this.data.size; }
  key(index) { return [...this.data.keys()][index] ?? null; }
  getItem(key) { return this.data.has(String(key)) ? this.data.get(String(key)) : null; }
  setItem(key, value) { this.data.set(String(key), String(value)); }
  removeItem(key) { this.data.delete(String(key)); }
  clear() { this.data.clear(); }
}

const bytes = text => new TextEncoder().encode(text);
const partId = data => `f:${createHash('sha256').update(data).digest('hex')}`;
const clone = value => JSON.parse(JSON.stringify(value));
const makeRecord = (id, updatedAt, value) => ({ id, updatedAt, value });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-14T00:00:00Z'));
  vi.stubGlobal('localStorage', new MemoryStorage());
  vi.stubGlobal('window', new EventTarget());
  backend.blobs.clear();
  backend.hold = null;
  backend.unknown = null;
  vi.clearAllMocks();
});
afterEach(async () => { await nextTurn(); vi.useRealTimers(); vi.unstubAllGlobals(); });

async function populatedLibrary() {
  const pdf = bytes('%PDF-1.7 example');
  const cid = await savePdf('one.pdf', pdf, 'Work');
  persistCustomFolders(['Default', 'Work']);
  await saveExplanation('selected passage', 'Explanation body');
  await saveOcrMarkdown('one.pdf', '# OCR body', { sourcePdfCid: cid });
  await saveTranslatedMarkdown('one.pdf', 'English', '# Translated body', { sourcePdfCid: cid });
  await saveChatMessages('one.pdf', [{ role: 'user', content: 'Question' }, { role: 'assistant', content: 'Answer' }]);
  return { pdf, cid };
}

describe('vault adapter', () => {
  async function missingPdf() {
    const pdf = bytes('remote PDF');
    const adapter = createVaultAdapter();
    const state = await adapter.snapshot();
    state.files.push(makeRecord('remote.pdf', Date.now(), {
      folder: 'Default', position: 0, createdAt: null, sourceCid: 'unknown', part: { id: partId(pdf), size: pdf.length },
    }));
    backend.unknown = () => new Promise(() => {});
    await adapter.apply(state);
    return { adapter, state, pdf, id: partId(pdf) };
  }

  it('checks missing and present parts without any storage reads or timers', async () => {
    const { adapter, pdf, id } = await missingPdf();
    storage_get.mockClear();
    const start = Date.now();
    expect(await adapter.parts.has(id)).toBe(false);
    expect(await createVaultAdapter().parts.has(id)).toBe(false);
    expect(storage_get).not.toHaveBeenCalled();
    await adapter.parts.write(id, pdf);
    expect(await createVaultAdapter().parts.has(id)).toBe(true);
    expect(Date.now()).toBe(start);
    expect(storage_get).not.toHaveBeenCalled();
    localStorage.removeItem(LOCAL_PARTS_KEY);
    expect(await adapter.parts.has(id)).toBe(true);
    expect(storage_get).not.toHaveBeenCalled();
    localStorage.clear();
    expect(await adapter.parts.has(id)).toBe(false);
  });

  it('fetches the vault part immediately when the original CID never resolves', async () => {
    const { adapter, state, pdf, id } = await missingPdf();
    const code = 'restore-regression';
    const keys = await derivePartKeys(adapter.app, code, id);
    const head = await buildHead(keys, { seq: 1, parent: null, cid: 'encrypted-part', size: pdf.length + 28,
      sha256: '0'.repeat(64), comp: 'none', schema: PART_SCHEMA });
    const client = { getHead: vi.fn(async () => head), fetchLatestWithKeys: vi.fn(async () => ({ head, plaintext: pdf })) };
    const start = Date.now();
    storage_get.mockClear();
    expect(await fetchParts({ adapter: adapter.parts, app: adapter.app, code, client, state: { parts: {} },
      active: () => true, persist: vi.fn() }, state)).toBe(0);
    expect(client.fetchLatestWithKeys).toHaveBeenCalledOnce();
    expect(Date.now()).toBe(start);
    expect(storage_get).not.toHaveBeenCalled();
    expect(await loadPdf('remote.pdf')).toEqual(pdf);
  });

  it('bounds reads of unknown CIDs and ignores bytes that arrive after timeout', async () => {
    const { adapter, pdf, id } = await missingPdf();
    let resolve;
    backend.unknown = () => new Promise(done => { resolve = done; });
    let finished = false;
    const reading = adapter.parts.read(id).then(value => { finished = true; return value; });
    await vi.advanceTimersByTimeAsync(9999);
    expect(finished).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await reading).toBeNull();
    resolve(pdf);
    await nextTurn();
    expect(await adapter.parts.has(id)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('indexes a successful unknown-part read and clears its timeout', async () => {
    const { adapter, pdf, id } = await missingPdf();
    backend.blobs.set('unknown', pdf);
    expect(await adapter.parts.read(id)).toEqual(pdf);
    expect(JSON.parse(localStorage.getItem(LOCAL_PARTS_KEY))).toContain(id);
    expect(vi.getTimerCount()).toBe(0);
    storage_get.mockClear();
    expect(await adapter.parts.has(id)).toBe(true);
    expect(storage_get).not.toHaveBeenCalled();
  });

  it('keeps a concurrent part write indexed when an earlier read times out', async () => {
    const { adapter, pdf, id } = await missingPdf();
    const reading = adapter.parts.read(id);
    await nextTurn();
    await adapter.parts.write(id, pdf);
    await vi.advanceTimersByTimeAsync(10000);
    expect(await reading).toBeNull();
    expect(await adapter.parts.has(id)).toBe(true);
    expect(await adapter.parts.read(id)).toEqual(pdf);
  });

  it('rolls back restored indexes if the presence index cannot be persisted', async () => {
    const { adapter, pdf, id } = await missingPdf();
    const before = new Map(localStorage.data);
    const set = localStorage.setItem.bind(localStorage);
    vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
      if (key === LOCAL_PARTS_KEY) throw new Error('quota');
      set(key, value);
    });
    await expect(adapter.parts.write(id, pdf)).rejects.toThrow('quota');
    expect(localStorage.data).toEqual(before);
    expect(await adapter.parts.has(id)).toBe(false);
  });

  it('retries prepared text writes without storage reads or adds in has', async () => {
    const adapter = createVaultAdapter();
    const text = '![image](data:image/png;base64,' + 'a'.repeat(20000) + ')';
    await saveOcrMarkdown('one.pdf', text);
    const state = await adapter.snapshot();
    const part = state.textParts[0];
    const data = await adapter.parts.read(part.id);
    localStorage.clear(); backend.blobs.clear();
    await adapter.apply(state);
    const set = localStorage.setItem.bind(localStorage);
    let fail = true;
    vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
      if (key === 'mist_ocr_markdown_index' && fail) { fail = false; throw new Error('quota'); }
      set(key, value);
    });
    await expect(adapter.parts.write(part.id, data)).rejects.toThrow('quota');
    storage_get.mockClear(); storage_add.mockClear();
    expect(await createVaultAdapter().parts.has(part.id)).toBe(true);
    expect(storage_get).not.toHaveBeenCalled();
    expect(storage_add).not.toHaveBeenCalled();
    expect(await getOcrMarkdown('one.pdf')).toBe(text);
  });

  it('indexes successful PDF reads and lazily migrates local file records', async () => {
    const pdf = bytes('legacy PDF');
    const cid = await storage_add('legacy.pdf', pdf);
    localStorage.setItem('mist_files_index', JSON.stringify([{ name: 'legacy.pdf', cid }]));
    const adapter = createVaultAdapter();
    await adapter.snapshot();
    storage_get.mockClear();
    localStorage.removeItem(LOCAL_PARTS_KEY);
    expect(await adapter.parts.has(partId(pdf))).toBe(true);
    expect(storage_get).not.toHaveBeenCalled();
    localStorage.removeItem(LOCAL_PARTS_KEY);
    await loadPdf('legacy.pdf');
    expect(JSON.parse(localStorage.getItem(LOCAL_PARTS_KEY))).toContain(partId(pdf));
  });

  it('does not wait for unknown text parts while applying their records', async () => {
    const adapter = createVaultAdapter();
    const state = await adapter.snapshot();
    const data = bytes('data:image/png;base64,' + 'a'.repeat(20000));
    const id = partId(data);
    localStorage.setItem(PARTS_KEY, JSON.stringify({ [id]: 'unknown-text' }));
    backend.unknown = () => new Promise(() => {});
    state.explanations.push(makeRecord('image', Date.now(), { content: '{{tc-pdf-data:' + id + '}}' }));
    state.textParts = [{ id, size: data.length }];
    storage_get.mockClear();
    await adapter.apply(state);
    expect(await adapter.parts.has(id)).toBe(false);
    expect(storage_get).not.toHaveBeenCalled();
    await adapter.parts.write(id, data);
    expect(await getExplanation('image')).toBe(new TextDecoder().decode(data));
    expect(await adapter.parts.has(id)).toBe(true);
  });

  it('round-trips all stores and restores PDF parts without emitting a local edit', async () => {
    const { pdf } = await populatedLibrary();
    const adapter = createVaultAdapter();
    const original = await adapter.snapshot();
    expect(adapter.parse(clone(original))).toEqual(original);
    expect(adapter.parts.list(original)).toEqual([{ id: partId(pdf), size: pdf.length }]);
    expect(await adapter.parts.read(partId(pdf))).toEqual(pdf);
    expect(await adapter.parts.has(partId(pdf))).toBe(true);

    localStorage.clear();
    backend.blobs.clear();
    localStorage.setItem('tc-pdf-viewer-ai-settings-v1', '{"apiKey":"device-only"}');
    const changed = vi.fn();
    const refreshed = vi.fn();
    window.addEventListener(APPLIED_EVENT, refreshed);
    const unsubscribe = adapter.subscribe(changed);
    await adapter.apply(adapter.parse(clone(original)));
    expect(changed).not.toHaveBeenCalled();
    expect(refreshed).toHaveBeenCalledTimes(1);
    expect(await getExplanation('selected passage')).toBe('Explanation body');
    expect(await getOcrMarkdown('one.pdf')).toBe('# OCR body');
    expect(await getTranslatedMarkdown('one.pdf', 'English')).toBe('# Translated body');
    expect(await loadChatMessages('one.pdf')).toEqual(original.chats[0].value.messages);
    expect(localStorage.getItem('tc-pdf-viewer-ai-settings-v1')).toContain('device-only');
    expect(await adapter.parts.has(partId(pdf))).toBe(false);
    expect(await adapter.snapshot()).toEqual(original);

    await adapter.parts.write(partId(pdf), pdf);
    expect(await adapter.parts.has(partId(pdf))).toBe(true);
    expect(await adapter.parts.read(partId(pdf))).toEqual(pdf);
    expect(await loadPdf('one.pdf')).toEqual(pdf);
    expect(await adapter.snapshot()).toEqual(original);
    expect(changed).not.toHaveBeenCalled();
    expect(refreshed).toHaveBeenCalledTimes(2);
    const actualCid = (await getPdfList())[0].cid;
    expect(JSON.parse(localStorage.getItem('mist_ocr_markdown_index'))['one.pdf'].sourcePdfCid).toBe(actualCid);
    expect(JSON.parse(localStorage.getItem('mist_translated_markdown_index'))['one.pdf'].English.sourcePdfCid).toBe(actualCid);

    await saveChatMessages('one.pdf', [{ role: 'user', content: 'Later' }]);
    expect(changed).toHaveBeenCalled();
    unsubscribe();
    changed.mockClear();
    await clearChatMessages('one.pdf');
    expect(changed).not.toHaveBeenCalled();
  });

  it('merges disjoint changes commutatively and picks the newer record', async () => {
    const adapter = createVaultAdapter();
    const base = await adapter.snapshot();
    const left = clone(base);
    const right = clone(base);
    left.explanations.push(makeRecord('left', Date.now(), { content: 'one' }));
    right.explanations.push(makeRecord('right', Date.now(), { content: 'two' }));
    expect(adapter.merge(left, right)).toEqual(adapter.merge(right, left));
    expect(adapter.merge(left, right).explanations.map(record => record.id)).toEqual(['left', 'right']);
    const older = clone(base);
    const newer = clone(base);
    older.explanations.push(makeRecord('same', Date.now() - 1, { content: 'old' }));
    newer.explanations.push(makeRecord('same', Date.now(), { content: 'new' }));
    expect(adapter.merge(older, newer).explanations[0].value.content).toBe('new');
    expect(adapter.merge(newer, older)).toEqual(adapter.merge(older, newer));
    older.explanations[0].updatedAt = newer.explanations[0].updatedAt;
    expect(adapter.merge(older, newer)).toEqual(adapter.merge(newer, older));
  });

  it('records deletions, prevents resurrection, prunes old tombstones, and is idempotent', async () => {
    await populatedLibrary();
    const adapter = createVaultAdapter();
    const before = await adapter.snapshot();
    await deletePdf('one.pdf');
    const after = await adapter.snapshot();
    for (const category of ['files', 'ocr', 'translations', 'chats']) {
      expect(after[category]).toHaveLength(0);
      expect(after.tombstones[category]).toHaveLength(1);
      expect(adapter.merge(before, after)[category]).toHaveLength(0);
    }
    expect(adapter.merge(after, after)).toEqual(after);
    const merged = adapter.merge(before, after);
    expect(adapter.merge(merged, merged)).toEqual(merged);
    vi.setSystemTime(Date.now() + 91 * 24 * 60 * 60 * 1000);
    expect((await adapter.snapshot()).tombstones.files).toEqual([]);
    expect(JSON.parse(localStorage.getItem(META_KEY)).records.files['one.pdf']).toBeUndefined();
    expect(adapter.merge(before, after).tombstones.files).toEqual(after.tombstones.files);
  });

  it('lets a newer recreation win over a deletion and favors a deletion on a tie', async () => {
    const adapter = createVaultAdapter();
    const base = await adapter.snapshot();
    const live = clone(base);
    const deleted = clone(base);
    live.explanations.push(makeRecord('entry', Date.now(), { content: 'value' }));
    deleted.tombstones.explanations.push({ id: 'entry', deletedAt: Date.now() });
    expect(adapter.merge(live, deleted).explanations).toEqual([]);
    live.explanations[0].updatedAt += 1;
    const revived = adapter.merge(deleted, live);
    expect(revived.explanations[0].value.content).toBe('value');
    expect(revived.tombstones.explanations).toEqual(deleted.tombstones.explanations);
    expect(adapter.merge(revived, revived)).toEqual(revived);
  });

  it('timestamps edits after restored records even when their clock is ahead', async () => {
    const adapter = createVaultAdapter();
    const remote = clone(await adapter.snapshot());
    remote.explanations.push(makeRecord('entry', Date.now() + 1000, { content: 'remote' }));
    await adapter.apply(remote);
    await saveExplanation('entry', 'edited locally');
    const local = await adapter.snapshot();
    expect(local.explanations[0].updatedAt).toBeGreaterThan(remote.explanations[0].updatedAt);
    expect(adapter.merge(local, remote).explanations[0].value.content).toBe('edited locally');
  });

  it('tracks reorders, folder changes, renames and legacy deletions at their write paths', async () => {
    const adapter = createVaultAdapter();
    const first = await savePdf('first.pdf', bytes('first'), 'Default');
    await savePdf('second.pdf', bytes('second'), 'Default');
    localStorage.setItem('mist_chat_first.pdf', JSON.stringify([{ role: 'user', content: 'legacy' }]));
    const previous = await adapter.snapshot();
    persistCustomFolders(['Work', 'Default']);
    const list = await getPdfList();
    await updatePdfList([{ ...list[1], folder: 'Work' }, list[0]]);
    const reordered = await adapter.snapshot();
    expect(reordered.files.find(record => record.id === 'second.pdf').updatedAt).toBeGreaterThan(previous.files.find(record => record.id === 'second.pdf').updatedAt);
    expect(reordered.folders.find(record => record.id === 'Default').updatedAt).toBeGreaterThan(previous.folders[0].updatedAt);
    await renamePdf('first.pdf', 'renamed.pdf');
    const renamed = await adapter.snapshot();
    expect(renamed.tombstones.files.some(record => record.id === 'first.pdf')).toBe(true);
    expect(renamed.tombstones.chats.some(record => record.id === 'first.pdf')).toBe(true);
    expect(renamed.chats.find(record => record.id === 'renamed.pdf').value.messages[0].content).toBe('legacy');
    expect((await getPdfList()).find(file => file.name === 'renamed.pdf').cid).toBe(first);
  });

  it('migrates legacy inline bodies without changing their versions or signaling an edit', async () => {
    const oldCid = await storage_add('old', bytes('old body'));
    localStorage.setItem('mist_ocr_markdown_index', JSON.stringify({ 'one.pdf': { content: 'legacy OCR', summary: 'summary' }, 'two.pdf': oldCid }));
    localStorage.setItem('mist_translated_markdown_index', JSON.stringify({ 'one.pdf': { English: { content: 'legacy translation' } }, 'two.pdf': { French: oldCid } }));
    localStorage.setItem('mist_chat_one.pdf', JSON.stringify([{ role: 'user', content: 'legacy chat' }]));
    const adapter = createVaultAdapter();
    const before = await adapter.snapshot();
    const listener = vi.fn();
    const dispose = adapter.subscribe(listener);
    await migrateMarkdownIndexesToCid();
    await loadChatMessages('one.pdf');
    await nextTurn();
    expect(await adapter.snapshot()).toEqual(before);
    expect(listener).not.toHaveBeenCalled();
    expect(JSON.parse(localStorage.getItem('mist_ocr_markdown_index'))['one.pdf'].cid).toBeTruthy();
    expect(localStorage.getItem('mist_chat_one.pdf')).toBeNull();
    dispose();
  });

  it('does not replace a concurrent edit when migrating legacy content', async () => {
    localStorage.setItem('mist_ocr_markdown_index', JSON.stringify({ 'one.pdf': { content: 'old OCR' } }));
    localStorage.setItem('mist_chat_one.pdf', JSON.stringify([{ role: 'user', content: 'old chat' }]));
    const adapter = createVaultAdapter();
    await adapter.snapshot();
    let release;
    let started;
    let gate = new Promise(resolve => { release = resolve; });
    let startedPromise = new Promise(resolve => { started = resolve; });
    let once = true;
    backend.hold = async name => { if (name === 'ocr:one.pdf' && once) { once = false; started(); await gate; } };
    const migration = migrateMarkdownIndexesToCid();
    await startedPromise;
    await saveOcrMarkdown('one.pdf', 'new OCR');
    release();
    await migration;
    expect(await getOcrMarkdown('one.pdf')).toBe('new OCR');

    gate = new Promise(resolve => { release = resolve; });
    startedPromise = new Promise(resolve => { started = resolve; });
    once = true;
    backend.hold = async name => { if (name === 'chat:one.pdf' && once) { once = false; started(); await gate; } };
    await loadChatMessages('one.pdf');
    await startedPromise;
    await saveChatMessages('one.pdf', [{ role: 'user', content: 'new chat' }]);
    release();
    await nextTurn();
    expect(await loadChatMessages('one.pdf')).toEqual([{ role: 'user', content: 'new chat' }]);
  });

  it('rejects malformed, oversized and inconsistent input', async () => {
    const adapter = createVaultAdapter();
    const base = await adapter.snapshot();
    for (const value of [null, {}, { ...base, v: 2 }, { ...base, apiKey: 'secret' }, { ...base, files: {} }]) {
      expect(() => adapter.parse(value)).toThrow();
    }
    const duplicate = clone(base);
    duplicate.folders.push(clone(duplicate.folders[0]));
    expect(() => adapter.parse(duplicate)).toThrow();
    const badTime = clone(base);
    badTime.folders[0].updatedAt = -1;
    expect(() => adapter.parse(badTime)).toThrow();
    const badDeletion = clone(base);
    badDeletion.tombstones.folders.push({ id: 'Default', deletedAt: badDeletion.folders[0].updatedAt });
    expect(() => adapter.parse(badDeletion)).toThrow();
    const badPart = clone(base);
    badPart.files.push(makeRecord('f.pdf', Date.now(), { folder: 'Default', position: 0, createdAt: null, sourceCid: 'cid', part: { id: 'f:bad', size: -1 } }));
    expect(() => adapter.parse(badPart)).toThrow();
    const huge = clone(base);
    huge.explanations.push(makeRecord('text', Date.now(), { content: 'x'.repeat(8 * 1024 * 1024 + 1) }));
    expect(() => adapter.parse(huge)).toThrow();
    await expect(adapter.parts.write(partId(bytes('real')), bytes('different'))).rejects.toThrow();
    await expect(adapter.parts.read('bad')).rejects.toThrow();
  });

  it('rejects restored bytes if their declared size is inconsistent', async () => {
    const { pdf } = await populatedLibrary();
    const adapter = createVaultAdapter();
    const state = clone(await adapter.snapshot());
    state.files[0].value.part.size += 1;
    localStorage.clear(); backend.blobs.clear();
    await adapter.apply(state);
    await expect(adapter.parts.write(partId(pdf), pdf)).rejects.toThrow('size');
  });

  it('excludes secret and settings keys and strips unrelated fields from stored records', async () => {
    const { cid } = await populatedLibrary();
    localStorage.setItem('tc-vault:settings-v1', '{"code":"super-secret-code"}');
    localStorage.setItem('tc-llm-config-v1', '{"apiKey":"super-secret-api-key"}');
    localStorage.setItem('tc-pdf-viewer-drive-export-v1', '{"passphrase":"super-secret-passphrase"}');
    localStorage.setItem('mist_last_lang', 'French');
    localStorage.setItem('tc-pdf-viewer-job-checkpoints-v1', '{"secret":"temporary"}');
    const files = JSON.parse(localStorage.getItem('mist_files_index'));
    files[0].apiKey = 'super-secret-in-file';
    localStorage.setItem('mist_files_index', JSON.stringify(files));
    const ocr = JSON.parse(localStorage.getItem('mist_ocr_markdown_index'));
    ocr['one.pdf'].token = 'super-secret-in-ocr';
    localStorage.setItem('mist_ocr_markdown_index', JSON.stringify(ocr));
    const result = JSON.stringify(await createVaultAdapter().snapshot());
    expect(result).not.toContain('super-secret');
    expect(result).not.toContain('apiKey');
    expect(result).not.toContain('passphrase');
    expect(result).not.toContain('mist_last_lang');
    expect(result).toContain(cid);
  });

  it('does not silently drop missing blob content', async () => {
    await populatedLibrary();
    const explanationCid = JSON.parse(localStorage.getItem('mist_explanations_index'))['selected passage'];
    backend.blobs.delete(explanationCid);
    await expect(createVaultAdapter().snapshot()).rejects.toThrow('Missing blob');
  });

  it('does not publish an older OCR index after a newer edit', async () => {
    let release;
    let started;
    const startedPromise = new Promise(resolve => { started = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    let once = true;
    backend.hold = async name => { if (name === 'mist_ocr_markdown_index' && once) { once = false; started(); await gate; } };
    const first = saveOcrMarkdown('one.pdf', 'old');
    await startedPromise;
    await saveOcrMarkdown('one.pdf', 'new');
    release();
    await first;
    expect(publishShared).toHaveBeenCalledTimes(1);
    const publishedCid = publishShared.mock.calls[0][1];
    const published = JSON.parse(new TextDecoder().decode(backend.blobs.get(publishedCid)));
    expect(published['one.pdf'].cid).toBe(JSON.parse(localStorage.getItem('mist_ocr_markdown_index'))['one.pdf'].cid);
  });

  it('preserves edits made while a restore is preparing stored bodies', async () => {
    await saveExplanation('shared', 'local');
    const adapter = createVaultAdapter();
    const remote = clone(await adapter.snapshot());
    remote.explanations.push(makeRecord('remote', Date.now() + 100, { content: 'remote' }));
    let release;
    let started;
    const startedPromise = new Promise(resolve => { started = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    let once = true;
    backend.hold = async name => {
      if (name === 'remote' && once) { once = false; started(); await gate; }
    };
    const applying = adapter.apply(remote);
    await startedPromise;
    await saveExplanation('local edit', 'new data');
    release();
    await applying;
    const final = await adapter.snapshot();
    expect(final.explanations.map(record => record.id)).toEqual(['local edit', 'remote', 'shared']);
    expect(await getExplanation('local edit')).toBe('new data');
  });

  it('does not lose a part saved while a restore is preparing', async () => {
    const adapter = createVaultAdapter();
    const remote = clone(await adapter.snapshot());
    const pdf = bytes('concurrent PDF');
    remote.files.push(makeRecord('concurrent.pdf', Date.now(), {
      folder: 'Default', position: 0, createdAt: null, sourceCid: 'unavailable', part: { id: partId(pdf), size: pdf.length },
    }));
    remote.explanations.push(makeRecord('remote', Date.now(), { content: 'content' }));
    let release;
    let started;
    const startedPromise = new Promise(resolve => { started = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    let once = true;
    backend.hold = async name => { if (name === 'remote' && once) { once = false; started(); await gate; } };
    const applying = adapter.apply(remote);
    await startedPromise;
    await adapter.parts.write(partId(pdf), pdf);
    release();
    await applying;
    expect(await adapter.parts.has(partId(pdf))).toBe(true);
    expect(await loadPdf('concurrent.pdf')).toEqual(pdf);
  });

  it('rolls back local indexes when a restore cannot persist all of them', async () => {
    await populatedLibrary();
    const adapter = createVaultAdapter();
    const state = clone(await adapter.snapshot());
    state.explanations.push(makeRecord('other', Date.now() + 1, { content: 'new' }));
    const before = [...localStorage.data];
    const setItem = localStorage.setItem.bind(localStorage);
    let fail = true;
    vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
      if (key === 'mist_custom_folders' && fail) { fail = false; throw new Error('quota'); }
      setItem(key, value);
    });
    const listener = vi.fn();
    const dispose = adapter.subscribe(listener);
    await expect(adapter.apply(state)).rejects.toThrow('quota');
    expect([...localStorage.data]).toEqual(before);
    expect(listener).not.toHaveBeenCalled();
    dispose();
  });

  it('only relays cross-tab local changes to subscribers', async () => {
    const adapter = createVaultAdapter();
    const listener = vi.fn();
    const refreshed = vi.fn();
    window.addEventListener(APPLIED_EVENT, refreshed);
    const dispose = adapter.subscribe(listener);
    const emit = origin => {
      const event = new Event('storage');
      Object.defineProperties(event, { key: { value: META_KEY }, newValue: { value: JSON.stringify({ origin }) } });
      window.dispatchEvent(event);
    };
    emit('apply'); emit('reconcile'); emit('cache');
    expect(listener).not.toHaveBeenCalled();
    expect(refreshed).toHaveBeenCalledTimes(1);
    emit('local');
    expect(listener).toHaveBeenCalledTimes(1);
    dispose();
  });

  it('retains a missing part reference across reload until the bytes arrive', async () => {
    const { pdf } = await populatedLibrary();
    const adapter = createVaultAdapter();
    const state = await adapter.snapshot();
    localStorage.clear(); backend.blobs.clear();
    await adapter.apply(state);
    expect(await createVaultAdapter().snapshot()).toEqual(state);
    expect(await createVaultAdapter().parts.has(partId(pdf))).toBe(false);
    await createVaultAdapter().parts.write(partId(pdf), pdf);
    expect(await loadPdf('one.pdf')).toEqual(pdf);
    expect(localStorage.getItem(PARTS_KEY)).toContain(partId(pdf));
  });
});
