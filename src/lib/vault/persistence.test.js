import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { storage_add } from '@tik-choco/mistlib-web';

const backend = vi.hoisted(() => ({ blobs: new Map(), hold: null }));

vi.mock('@tik-choco/mistlib-web', async () => {
  const { createHash } = await import('node:crypto');
  return {
  storage_add: async (name, bytes) => {
    if (backend.hold) await backend.hold(name);
    const digest = createHash('sha256').update(bytes).digest('hex');
    const cid = `cid:${name}:${digest}`;
    backend.blobs.set(cid, Uint8Array.from(bytes));
    return cid;
  },
  storage_get: async (cid) => {
    const bytes = backend.blobs.get(cid);
    if (!bytes) throw new Error('Missing blob');
    return Uint8Array.from(bytes);
  },
  };
});
vi.mock('../../utils/mist.js', () => ({ getMistNode: async () => ({}) }));
vi.mock('../../services/driveExport.js', () => ({ scheduleDriveExport: vi.fn() }));
vi.mock('../../services/sharedBus.js', () => ({ publishShared: vi.fn() }));

import { createVaultAdapter } from './adapter';
import { APPLIED_EVENT, META_KEY, PARTS_KEY, writeTracked, readMeta, writeAtomic, MAX_CLOCK_AHEAD } from './tracking';
import {
  clearChatMessages, deletePdf, getExplanation, getOcrMarkdown, getPdfList, getTranslatedMarkdown,
  loadChatMessages, loadPdf, migrateMarkdownIndexesToCid, renamePdf, saveChatMessages, saveExplanation, saveOcrMarkdown,
  saveTranslatedMarkdown, savePdf, updatePdfList, updatePdfFolder, saveOcrMarkdownSummary,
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
  vi.clearAllMocks();
});
afterEach(async () => { await nextTurn(); vi.useRealTimers(); vi.unstubAllGlobals(); });


describe('data preservation', () => {
  it('preserves a newer legacy explanation against an older remote checkpoint', async () => {
    const adapter = createVaultAdapter();
    // Remote device checkpointed yesterday; this legacy device edited today
    // using the prior release, which did not timestamp explanations.
    const yesterday = Date.now() - 86400000;
    const cid = await storage_add('selection', bytes('today: local correction'));
    localStorage.setItem('mist_explanations_index', JSON.stringify({ selection: cid }));
    const remote = clone(await adapter.snapshot());
    remote.explanations = [makeRecord('selection', yesterday, { content: 'yesterday: stale remote' })];
    await adapter.apply(remote);
    expect(await getExplanation('selection')).toBe('today: local correction');
  });

  it('allows an independent PDF edit when an unrelated index contains malformed JSON', async () => {
    await savePdf('one.pdf', bytes('pdf'), 'Default');
    localStorage.setItem('mist_explanations_index', '{');
    await expect(updatePdfFolder('one.pdf', 'Work')).resolves.toBeUndefined();
    expect((await getPdfList())[0].folder).toBe('Work');
  });

  it('can replace a malformed OCR index through the existing recovery writer', async () => {
    localStorage.setItem('mist_ocr_markdown_index', '{');
    await saveOcrMarkdown('one.pdf', 'new saved content');
    expect(await getOcrMarkdown('one.pdf')).toBe('new saved content');
  });

  it('restores every original key when a quota failure follows a shrink then a growth', async () => {
    await savePdf('one.pdf', bytes('pdf'), 'F'.repeat(3000));
    const adapter = createVaultAdapter();
    const local = await adapter.snapshot();
    const remote = clone(local);
    remote.tombstones.files.push({ id: 'one.pdf', deletedAt: remote.files[0].updatedAt + 100 });
    remote.files = [];
    remote.folders.push(makeRecord('G'.repeat(2000), Date.now() + 200, { position: 1 }));
    // This later index write overflows after the file shrink made room for folders.
    remote.explanations.push(makeRecord('E'.repeat(5000), Date.now() + 300, { content: 'body' }));
    const beforeFiles = localStorage.getItem('mist_files_index');
    const beforeFolders = localStorage.getItem('mist_custom_folders');
    const beforeMeta = localStorage.getItem(META_KEY);
    const size = () => [...localStorage.data].reduce((sum, [k,v]) => sum+k.length+v.length, 0);
    const quota = size();
    const originalSet = localStorage.setItem.bind(localStorage);
    vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
      const previous = localStorage.getItem(key);
      const nextSize = size() - (previous === null ? 0 : key.length + previous.length) + key.length + String(value).length;
      if (nextSize > quota) throw new Error('QuotaExceededError');
      originalSet(key, value);
    });
    await expect(adapter.apply(remote)).rejects.toThrow('QuotaExceededError');
    expect(localStorage.getItem('mist_custom_folders')).toBe(beforeFolders);
    expect(localStorage.getItem(META_KEY)).toBe(beforeMeta);
    expect(localStorage.getItem('mist_files_index')).toBe(beforeFiles);
  });
});

describe('concurrent tabs', () => {
  it('preserves a second-tab edit after the final revision check', async () => {
    await saveExplanation('selection', 'original');
    const adapter = createVaultAdapter();
    const remote = clone(await adapter.snapshot());
    remote.explanations.push(makeRecord('remote', Date.now() + 10, { content: 'remote data' }));
    const cid = await storage_add('selection', bytes('second-tab correction'));
    const originalSet = localStorage.setItem.bind(localStorage);
    let interleaved = false;
    vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
      if (key === 'mist_files_index' && !interleaved) {
        interleaved = true;
        // Deterministic interleaving: another tab finishes saveExplanation's
        // tracked write after apply checked revision, before its index writes.
        writeTracked([['mist_explanations_index', JSON.stringify({ selection: cid })]]);
      }
      originalSet(key, value);
    });
    await adapter.apply(remote);
    expect(interleaved).toBe(true);
    expect(await getExplanation('selection')).toBe('second-tab correction');
    expect(await getExplanation('remote')).toBe('remote data');
  });
});

describe('all persisted edit notifications', () => {
  const paths = [
    ['upload PDF / handoff import', () => savePdf('new.pdf', bytes('new pdf'), 'Default')],
    ['replace PDF', () => savePdf('one.pdf', bytes('replacement'), 'Default')],
    ['rename PDF and attached content', () => renamePdf('one.pdf', 'renamed.pdf')],
    ['delete PDF and attached content', () => deletePdf('one.pdf')],
    ['move PDF', () => updatePdfFolder('one.pdf', 'Work')],
    ['reorder PDF list', async () => updatePdfList((await getPdfList()).reverse())],
    ['add folder', () => persistCustomFolders(['Default', 'Work', 'Added'])],
    ['delete folder', () => persistCustomFolders(['Default'])],
    ['rename folder', () => persistCustomFolders(['Default', 'Renamed'])],
    ['reorder folders', () => persistCustomFolders(['Work', 'Default'])],
    ['explanation', () => saveExplanation('selection', 'new explanation')],
    ['OCR generation / manual Save', () => saveOcrMarkdown('one.pdf', 'new OCR')],
    ['OCR summary', () => saveOcrMarkdownSummary('one.pdf', 'new summary')],
    ['translation generation', () => saveTranslatedMarkdown('one.pdf', 'English', 'new translation')],
    ['chat user / assistant / error saves', () => saveChatMessages('one.pdf', [{ role: 'user', content: 'new turn' }])],
    ['clear chat', () => clearChatMessages('one.pdf')],
    ['peer-sync replacement', () => writeTracked([['mist_files_index', '[]']])],
  ];
  it.each(paths)('%s notifies subscribers', async (_name, edit) => {
    await savePdf('one.pdf', bytes('pdf 1'), 'Default');
    await savePdf('two.pdf', bytes('pdf 2'), 'Work');
    persistCustomFolders(['Default', 'Work']);
    await saveExplanation('selection', 'explanation');
    await saveOcrMarkdown('one.pdf', 'OCR');
    await saveTranslatedMarkdown('one.pdf', 'English', 'translation');
    await saveChatMessages('one.pdf', [{ role: 'user', content: 'turn' }]);
    const adapter = createVaultAdapter();
    const changed = vi.fn();
    const dispose = adapter.subscribe(changed);
    try { await edit(); expect(changed).toHaveBeenCalled(); } finally { dispose(); }
  });
  it('apply, part restore and legacy migrations do not notify subscribers', async () => {
    await savePdf('one.pdf', bytes('pdf 1'), 'Default');
    localStorage.setItem('mist_ocr_markdown_index', JSON.stringify({ 'one.pdf': { content: 'legacy' } }));
    localStorage.setItem('mist_chat_one.pdf', JSON.stringify([{ role: 'user', content: 'legacy' }]));
    const adapter = createVaultAdapter();
    const state = await adapter.snapshot();
    const changed = vi.fn();
    const dispose = adapter.subscribe(changed);
    await adapter.apply(state);
    await adapter.parts.write(state.files[0].value.part.id, bytes('pdf 1'));
    await migrateMarkdownIndexesToCid();
    await loadChatMessages('one.pdf');
    await nextTurn();
    expect(changed).not.toHaveBeenCalled();
    dispose();
  });
});

describe('revision and attachment preservation', () => {
  it('persists one legacy baseline, ignores creation dates, and honors later child edits', async () => {
    const initializedAt = Date.now();
    const cid = await storage_add('legacy.pdf', bytes('pdf'));
    localStorage.setItem('mist_files_index', JSON.stringify([{ name: 'legacy.pdf', cid, createdAt: 100 }]));
    const chatCid = await storage_add('chat', bytes(JSON.stringify([{ role: 'user', content: 'recent', askedAt: initializedAt + 500 }])));
    localStorage.setItem('tc-pdf-viewer-chat-index-v1', JSON.stringify({ 'legacy.pdf': { cid: chatCid } }));
    const adapter = createVaultAdapter();
    const first = await adapter.snapshot();
    expect(first.files[0].updatedAt).toBe(initializedAt);
    expect(first.chats[0].updatedAt).toBe(initializedAt + 500);
    vi.setSystemTime(initializedAt + 100);
    expect((await createVaultAdapter().snapshot()).files[0].updatedAt).toBe(initializedAt);
    expect(readMeta().baseline).toBe(initializedAt);
    await saveChatMessages('legacy.pdf', [{ role: 'user', content: 'later local edit' }]);
    expect((await adapter.snapshot()).chats[0].updatedAt).toBeGreaterThan(initializedAt + 500);
  });

  it('rejects invalid and implausibly future timestamps in every timestamp field', async () => {
    const adapter = createVaultAdapter();
    const base = await adapter.snapshot();
    const cases = [
      state => { state.folders[0].updatedAt = Date.now() + MAX_CLOCK_AHEAD + 1; },
      state => { state.folders[0].updatedAt = Number.MAX_SAFE_INTEGER; },
      state => { state.folders[0].updatedAt = 0.5; },
      state => { state.tombstones.explanations.push({ id: 'gone', deletedAt: -1 }); },
      state => { state.tombstones.explanations.push({ id: 'gone', deletedAt: Date.now() + MAX_CLOCK_AHEAD + 1 }); },
      state => { state.ocr.push(makeRecord('one.pdf', Date.now(), { content: 'body', sourcePdfCid: null, summary: 's', summaryUpdatedAt: Date.now() + MAX_CLOCK_AHEAD + 1 })); },
    ];
    for (const change of cases) { const state = clone(base); change(state); expect(() => adapter.parse(state)).toThrow(); }
    const zero = clone(base); zero.folders[0].updatedAt = 0;
    expect(adapter.parse(zero)).toEqual(zero);
  });

  it('bumps valid future local clocks without overflowing stored revisions', async () => {
    await saveExplanation('entry', 'old');
    const meta = readMeta();
    const future = Date.now() + MAX_CLOCK_AHEAD;
    meta.clock = future;
    meta.records.explanations.entry.updatedAt = future;
    localStorage.setItem(META_KEY, JSON.stringify(meta));
    await expect(saveExplanation('entry', 'new')).resolves.toBeUndefined();
    expect(JSON.parse(localStorage.getItem(META_KEY)).records.explanations.entry.updatedAt).toBe(future + 1);
  });

  it('keeps merge deterministic across clock changes and prunes only in snapshot', async () => {
    const adapter = createVaultAdapter();
    const left = await adapter.snapshot();
    const right = clone(left);
    right.tombstones.explanations.push({ id: 'gone', deletedAt: Date.now() - 100 * 86400000 });
    const before = clone([left, right]);
    const result = adapter.merge(left, right);
    vi.setSystemTime(Date.now() + 200 * 86400000);
    expect(adapter.merge(left, right)).toEqual(result);
    expect([left, right]).toEqual(before);
    expect(result.tombstones.explanations).toHaveLength(1);
  });

  it('rolls back a deletion when writing its tombstone fails', async () => {
    await savePdf('one.pdf', bytes('pdf'), 'Default');
    const before = new Map(localStorage.data);
    const original = localStorage.setItem.bind(localStorage);
    let failed = false;
    vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
      if (key === META_KEY && !failed) { failed = true; throw new Error('quota'); }
      original(key, value);
    });
    await expect(deletePdf('one.pdf')).rejects.toThrow('quota');
    expect(localStorage.data).toEqual(before);
    expect((await getPdfList()).map(file => file.name)).toEqual(['one.pdf']);
  });

  it('retries failed rollback keys after undoing the remaining writes', () => {
    localStorage.setItem('first', 'original');
    localStorage.setItem('second', 'original');
    const original = localStorage.setItem.bind(localStorage);
    let failedRollback = false;
    vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
      if (key === 'third') throw new Error('quota');
      if (key === 'second' && value === 'original' && !failedRollback) { failedRollback = true; throw new Error('quota'); }
      original(key, value);
    });
    expect(() => writeAtomic([['first', 'changed'], ['second', 'changed'], ['third', 'new']])).toThrow('quota');
    expect(failedRollback).toBe(true);
    expect(localStorage.getItem('first')).toBe('original');
    expect(localStorage.getItem('second')).toBe('original');
    expect(localStorage.getItem('third')).toBeNull();
  });

  it('keeps a concurrent deletion and its tombstone during apply', async () => {
    await saveExplanation('selection', 'original');
    const adapter = createVaultAdapter();
    const remote = clone(await adapter.snapshot());
    remote.explanations[0].updatedAt += 10;
    const original = localStorage.setItem.bind(localStorage);
    let interleaved = false;
    vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
      if (key === 'mist_files_index' && !interleaved) {
        interleaved = true;
        writeTracked([['mist_explanations_index', '{}']]);
      }
      original(key, value);
    });
    await adapter.apply(remote);
    expect(await getExplanation('selection')).toBeNull();
    expect(readMeta().records.explanations.selection.deletedAt).toBeGreaterThan(0);
  });

  it('extracts large inline attachments from text and history and restores after parts arrive', async () => {
    const url = `data:image/png;base64,${'a'.repeat(20000)}`;
    const text = `before ![image](${url}) after`;
    await saveExplanation('selection', text);
    await saveOcrMarkdown('one.pdf', text);
    await saveTranslatedMarkdown('one.pdf', 'English', text);
    await saveChatMessages('one.pdf', [{ role: 'user', content: text }]);
    const adapter = createVaultAdapter();
    const state = await adapter.snapshot();
    expect(JSON.stringify(state)).not.toContain(url);
    expect(JSON.stringify(state).length).toBeLessThan(8000);
    expect(state.textParts).toHaveLength(1);
    const part = state.textParts[0];
    expect(adapter.parts.list(state)).toEqual([part]);
    const data = await adapter.parts.read(part.id);
    expect(new TextDecoder().decode(data)).toBe(url);
    localStorage.clear(); backend.blobs.clear();
    await adapter.apply(state);
    expect(await getOcrMarkdown('one.pdf')).toBeNull();
    expect(await loadChatMessages('one.pdf')).toEqual([]);
    expect(await createVaultAdapter().snapshot()).toEqual(state);
    expect(await adapter.parts.has(part.id)).toBe(false);
    await createVaultAdapter().parts.write(part.id, data);
    expect(await getExplanation('selection')).toBe(text);
    expect(await getOcrMarkdown('one.pdf')).toBe(text);
    expect(await getTranslatedMarkdown('one.pdf', 'English')).toBe(text);
    expect(await loadChatMessages('one.pdf')).toEqual([{ role: 'user', content: text }]);
    expect(await adapter.snapshot()).toEqual(state);
  });

  it('preserves a local edit while an inline attachment is pending', async () => {
    const adapter = createVaultAdapter();
    const url = `data:image/png;base64,${'b'.repeat(20000)}`;
    await saveOcrMarkdown('one.pdf', `![image](${url})`);
    const state = await adapter.snapshot();
    const part = state.textParts[0];
    const data = await adapter.parts.read(part.id);
    localStorage.clear(); backend.blobs.clear();
    await adapter.apply(state);
    await saveOcrMarkdown('one.pdf', 'new local text');
    await adapter.parts.write(part.id, data);
    expect(await getOcrMarkdown('one.pdf')).toBe('new local text');
    expect((await adapter.snapshot()).textParts).toBeUndefined();
  });

  it('keeps existing text visible until every attachment for the record arrives', async () => {
    const adapter = createVaultAdapter();
    const text = ['c', 'd'].map(char => `![image](data:image/png;base64,${char.repeat(20000)})`).join('\n');
    await saveOcrMarkdown('one.pdf', text);
    const remote = await adapter.snapshot();
    remote.ocr[0].updatedAt += 100;
    const parts = await Promise.all(remote.textParts.map(async part => [part.id, await adapter.parts.read(part.id)]));
    localStorage.clear(); backend.blobs.clear();
    await saveOcrMarkdown('one.pdf', 'existing local text');
    await adapter.apply(remote);
    expect(await getOcrMarkdown('one.pdf')).toBe('existing local text');
    await adapter.parts.write(...parts[0]);
    expect(await getOcrMarkdown('one.pdf')).toBe('existing local text');
    expect(await createVaultAdapter().snapshot()).toEqual(remote);
    await adapter.parts.write(...parts[1]);
    expect(await getOcrMarkdown('one.pdf')).toBe(text);
  });

  it('deletes pending text with its PDF and prevents later part arrival from restoring it', async () => {
    const adapter = createVaultAdapter();
    await savePdf('one.pdf', bytes('pdf'), 'Default');
    await saveOcrMarkdown('one.pdf', `![image](data:image/png;base64,${'e'.repeat(20000)})`);
    await saveChatMessages('one.pdf', [{ role: 'user', content: `data:image/png;base64,${'e'.repeat(20000)}` }]);
    const state = await adapter.snapshot();
    const part = state.textParts[0];
    const data = await adapter.parts.read(part.id);
    localStorage.clear(); backend.blobs.clear();
    await adapter.apply(state);
    await deletePdf('one.pdf');
    await adapter.parts.write(part.id, data);
    expect(await getOcrMarkdown('one.pdf')).toBeNull();
    expect(await loadChatMessages('one.pdf')).toEqual([]);
    const after = await adapter.snapshot();
    for (const category of ['files', 'ocr', 'chats']) {
      expect(after[category]).toEqual([]);
      expect(after.tombstones[category].map(item => item.id)).toContain('one.pdf');
    }
    expect(after.textParts).toBeUndefined();
  });

  it('restores the PDF and all attached indexes if a multi-store delete exceeds quota', async () => {
    await savePdf('one.pdf', bytes('pdf'), 'Default');
    await saveOcrMarkdown('one.pdf', 'OCR');
    await saveTranslatedMarkdown('one.pdf', 'English', 'translation');
    await saveChatMessages('one.pdf', [{ role: 'user', content: 'history' }]);
    localStorage.setItem('mist_chat_one.pdf', JSON.stringify([{ role: 'user', content: 'legacy' }]));
    await createVaultAdapter().snapshot();
    const before = new Map(localStorage.data);
    const original = localStorage.setItem.bind(localStorage);
    let failed = false;
    vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
      if (key === META_KEY && !failed) { failed = true; throw new Error('quota'); }
      original(key, value);
    });
    await expect(deletePdf('one.pdf')).rejects.toThrow('quota');
    expect(localStorage.data).toEqual(before);
  });

  it('restores a shrink followed by growth under a real storage capacity limit', () => {
    localStorage.setItem('first', 'a'.repeat(3000));
    localStorage.setItem('second', 'b');
    const before = new Map(localStorage.data);
    const size = () => [...localStorage.data].reduce((sum, [key, value]) => sum + key.length + value.length, 0);
    const quota = size();
    const original = localStorage.setItem.bind(localStorage);
    vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
      const previous = localStorage.getItem(key);
      if (size() - (previous === null ? 0 : key.length + previous.length) + key.length + value.length > quota) throw new Error('quota');
      original(key, value);
    });
    expect(() => writeAtomic([['first', ''], ['second', 'b'.repeat(2000)], ['third', 'c'.repeat(5000)]])).toThrow('quota');
    expect(localStorage.data).toEqual(before);
  });

  it('can delete legacy content at capacity before metadata has been initialized', async () => {
    localStorage.setItem('mist_files_index', JSON.stringify([{ name: 'legacy.pdf', cid: 'legacy-cid', folder: 'x'.repeat(4000) }]));
    const size = () => [...localStorage.data].reduce((sum, [key, value]) => sum + key.length + value.length, 0);
    const quota = size();
    const original = localStorage.setItem.bind(localStorage);
    vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
      const previous = localStorage.getItem(key);
      if (size() - (previous === null ? 0 : key.length + previous.length) + key.length + value.length > quota) throw new Error('quota');
      original(key, value);
    });
    await deletePdf('legacy.pdf');
    expect(await getPdfList()).toEqual([]);
    expect(readMeta().records.files['legacy.pdf'].deletedAt).toBeGreaterThan(0);
  });

  it('rolls back part mappings with PDF indexes when restoring a part exceeds quota', async () => {
    const adapter = createVaultAdapter();
    const pdf = bytes('pdf');
    await savePdf('one.pdf', pdf, 'Default');
    const state = await adapter.snapshot();
    localStorage.clear(); backend.blobs.clear();
    await adapter.apply(state);
    const before = new Map(localStorage.data);
    const original = localStorage.setItem.bind(localStorage);
    let failed = false;
    vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
      if (key === META_KEY && !failed) { failed = true; throw new Error('quota'); }
      original(key, value);
    });
    const id = state.files[0].value.part.id;
    await expect(adapter.parts.write(id, pdf)).rejects.toThrow('quota');
    expect(localStorage.data).toEqual(before);
    expect(await adapter.parts.has(id)).toBe(false);
    await adapter.parts.write(id, pdf);
    expect(await loadPdf('one.pdf')).toEqual(pdf);
  });

  it('retries pending text materialization after a quota failure', async () => {
    const adapter = createVaultAdapter();
    const text = `![image](data:image/png;base64,${'f'.repeat(20000)})`;
    await saveOcrMarkdown('one.pdf', text);
    const state = await adapter.snapshot();
    const part = state.textParts[0];
    const data = await adapter.parts.read(part.id);
    localStorage.clear(); backend.blobs.clear();
    await adapter.apply(state);
    const original = localStorage.setItem.bind(localStorage);
    let failed = false;
    vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
      if (key === 'mist_ocr_markdown_index' && !failed) { failed = true; throw new Error('quota'); }
      original(key, value);
    });
    await expect(adapter.parts.write(part.id, data)).rejects.toThrow('quota');
    expect(await getOcrMarkdown('one.pdf')).toBeNull();
    expect(await createVaultAdapter().parts.has(part.id)).toBe(true);
    expect(await getOcrMarkdown('one.pdf')).toBe(text);
  });

  it('validates inline part references and drops unreferenced parts during merge', async () => {
    const adapter = createVaultAdapter();
    await saveOcrMarkdown('one.pdf', `![image](data:image/png;base64,${'g'.repeat(20000)})`);
    const state = await adapter.snapshot();
    const wrong = clone(state);
    wrong.textParts[0].id = `f:${'0'.repeat(64)}`;
    expect(() => adapter.parse(wrong)).toThrow('references');
    const deleted = clone(state);
    deleted.ocr = [];
    delete deleted.textParts;
    deleted.tombstones.ocr = [{ id: 'one.pdf', deletedAt: state.ocr[0].updatedAt + 1 }];
    const result = adapter.merge(state, deleted);
    expect(result.ocr).toEqual([]);
    expect(result.textParts).toBeUndefined();
    expect(adapter.merge(state, deleted)).toEqual(adapter.merge(deleted, state));
  });
});

