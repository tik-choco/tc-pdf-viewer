import { beforeEach, afterEach, expect, it, vi } from 'vitest';

const backend = vi.hoisted(() => ({ blobs: new Map() }));
vi.mock('@tik-choco/mistlib-web', async () => {
  const { createHash } = await import('node:crypto');
  return {
    storage_add: async (name, bytes) => {
      const cid = 'cid:' + createHash('sha256').update(bytes).digest('hex');
      backend.blobs.set(cid, Uint8Array.from(bytes));
      return cid;
    },
    storage_get: async cid => {
      if (!backend.blobs.has(cid)) throw new Error('Missing blob');
      return Uint8Array.from(backend.blobs.get(cid));
    },
  };
});
vi.mock('../../utils/mist.js', () => ({ getMistNode: async () => ({}) }));
vi.mock('../../services/driveExport.js', () => ({ scheduleDriveExport: vi.fn() }));
vi.mock('../../services/sharedBus.js', () => ({ publishShared: vi.fn() }));

import { createVaultAdapter } from './adapter';
import {
  loadPdf, savePdf, saveOcrMarkdown, getOcrMarkdown, renamePdf,
  saveTranslatedMarkdown, getTranslatedMarkdown, saveChatMessages, loadChatMessages,
} from '../../services/storage';
import { META_KEY } from './tracking';
import { storage_add } from '@tik-choco/mistlib-web';

class MemoryStorage {
  data = new Map();
  get length() { return this.data.size; }
  key(i) { return [...this.data.keys()][i] ?? null; }
  getItem(key) { return this.data.get(String(key)) ?? null; }
  setItem(key, value) { this.data.set(String(key), String(value)); }
  removeItem(key) { this.data.delete(String(key)); }
  clear() { this.data.clear(); }
}
const bytes = text => new TextEncoder().encode(text);
const imageText = '![image](data:image/png;base64,' + 'a'.repeat(20000) + ')';
beforeEach(() => {
  vi.stubGlobal('localStorage', new MemoryStorage());
  vi.stubGlobal('window', new EventTarget());
  backend.blobs.clear();
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('opens an existing PDF with the vault off when localStorage is at capacity', async () => {
  const pdf = bytes('%PDF-1.7 existing local PDF');
  const cid = await storage_add('legacy.pdf', pdf);
  localStorage.setItem('mist_files_index', JSON.stringify([{ name: 'legacy.pdf', cid }]));
  // A legacy install has PDF bytes and an index, but no vault metadata.
  expect(localStorage.getItem('tc-vault:settings-v1')).toBeNull();
  const capacity = [...localStorage.data].reduce((n, [k,v]) => n + k.length + v.length, 0);
  const set = localStorage.setItem.bind(localStorage);
  vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
    const old = localStorage.getItem(key);
    const size = [...localStorage.data].reduce((n, [k,v]) => n + k.length + v.length, 0);
    if (size - (old === null ? 0 : key.length + old.length) + key.length + String(value).length > capacity) throw new Error('QuotaExceededError');
    set(key, value);
  });
  const before = new Map(localStorage.data);
  await expect(loadPdf('legacy.pdf')).resolves.toEqual(pdf);
  expect(localStorage.data).toEqual(before);
});

async function restorePendingOcr(withPdf = false, withRelatedText = false) {
  const adapter = createVaultAdapter();
  if (withPdf) await savePdf('one.pdf', bytes('%PDF-1.7'), 'Default');
  await saveOcrMarkdown('one.pdf', imageText);
  if (withRelatedText) {
    await saveTranslatedMarkdown('one.pdf', 'English', imageText);
    await saveChatMessages('one.pdf', [{ role: 'user', content: imageText }]);
  }
  const state = await adapter.snapshot();
  const part = state.textParts[0];
  const data = await adapter.parts.read(part.id);
  localStorage.clear();
  backend.blobs.clear();
  await adapter.apply(state);
  expect(await getOcrMarkdown('one.pdf')).toBeNull();
  if (withPdf) await adapter.parts.write(state.files[0].value.part.id, bytes('%PDF-1.7'));
  return { adapter, part, data };
}

it('moves pending restored OCR with its PDF when the user renames the PDF', async () => {
  const { adapter, part, data } = await restorePendingOcr(true);
  expect(await renamePdf('one.pdf', 'renamed.pdf')).toBe(true);
  await adapter.parts.write(part.id, data);
  expect({
    restoredUnderNewName: await getOcrMarkdown('renamed.pdf') === imageText,
    orphanUnderOldName: await getOcrMarkdown('one.pdf') !== null,
  }).toEqual({ restoredUnderNewName: true, orphanUnderOldName: false });
});

it('moves pending translations and chats and records the rename before attachments arrive', async () => {
  const { adapter, part, data } = await restorePendingOcr(true, true);
  await renamePdf('one.pdf', 'renamed.pdf');
  const renamed = await adapter.snapshot();
  for (const category of ['ocr', 'translations', 'chats']) {
    const oldId = category === 'translations' ? JSON.stringify(['one.pdf', 'English']) : 'one.pdf';
    const newId = category === 'translations' ? JSON.stringify(['renamed.pdf', 'English']) : 'renamed.pdf';
    expect(renamed[category].map(record => record.id)).toEqual([newId]);
    expect(renamed.tombstones[category].map(record => record.id)).toContain(oldId);
  }
  expect(renamed.translations[0].value.pdfName).toBe('renamed.pdf');
  await adapter.parts.write(part.id, data);
  expect(await getTranslatedMarkdown('renamed.pdf', 'English')).toBe(imageText);
  expect(await getTranslatedMarkdown('one.pdf', 'English')).toBeNull();
  expect(await loadChatMessages('renamed.pdf')).toEqual([{ role: 'user', content: imageText }]);
  expect(await loadChatMessages('one.pdf')).toEqual([]);
});

it('rolls back the file rename and pending text together when metadata persistence fails', async () => {
  const { adapter, part, data } = await restorePendingOcr(true, true);
  const before = new Map(localStorage.data);
  const set = localStorage.setItem.bind(localStorage);
  let failed = false;
  vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
    if (key === META_KEY && !failed) { failed = true; throw new Error('QuotaExceededError'); }
    set(key, value);
  });
  await expect(renamePdf('one.pdf', 'renamed.pdf')).rejects.toThrow('QuotaExceededError');
  expect(localStorage.data).toEqual(before);
  await adapter.parts.write(part.id, data);
  expect(await getOcrMarkdown('one.pdf')).toBe(imageText);
  expect(await getOcrMarkdown('renamed.pdf')).toBeNull();
});
