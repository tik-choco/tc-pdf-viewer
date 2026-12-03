import { storage_add, storage_get } from '@tik-choco/mistlib-web';
import { initMist, publishOcrMarkdownIndex } from '../../services/storage.js';
import { sha256 as sha256Hex } from '@tik-choco/mistvault';
import {
  CATEGORIES, CHANGE_EVENT, META_KEY, PARTS_KEY, TOMBSTONE_AGE, applyTracked,
  readMeta, readPartMap, refreshApplied, savePartLink, savePartMapping,
  trackedSnapshot, updateRestoredPart, MAX_CLOCK_AHEAD, newestEditTime,
} from './tracking.js';
import { hasLocalPart, rememberLocalPart, markLocalPart, forgetLocalPart, localPartWrites } from './localParts.js';
import type { VaultAdapter } from './types';

type Category = 'files' | 'folders' | 'explanations' | 'ocr' | 'translations' | 'chats';
type RecordValue<T> = { id: string; updatedAt: number; value: T };
type Tombstone = { id: string; deletedAt: number };
type FileValue = { folder: string; position: number; createdAt: number | null; sourceCid: string; part: { id: string; size: number } };
type MarkdownValue = { content: string | null; sourcePdfCid: string | null };
type OcrValue = MarkdownValue & { summary: string | null; summaryUpdatedAt: number | null };
type TranslationValue = MarkdownValue & { pdfName: string; language: string; content: string };
type ChatMessage = { role: string; content: string };
type TextPart = { id: string; size: number };
export type VaultState = {
  v: 1;
  files: RecordValue<FileValue>[];
  folders: RecordValue<{ position: number }>[];
  explanations: RecordValue<{ content: string }>[];
  ocr: RecordValue<OcrValue>[];
  translations: RecordValue<TranslationValue>[];
  chats: RecordValue<{ messages: ChatMessage[] }>[];
  tombstones: Record<Category, Tombstone[]>;
  textParts?: TextPart[];
};

const categories = CATEGORIES as Category[];
const MAX_CHECKPOINT_BYTES = 24 * 1024 * 1024;
const MAX_TEXT_LENGTH = 8 * 1024 * 1024;
const MAX_ID_LENGTH = 256 * 1024;
const MAX_RECORDS = 50000;
const MAX_PART_SIZE = 2 * 1024 * 1024 * 1024;
const MAX_UPLOAD_SIZE = 32 * 1024 * 1024 - 64 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const partPattern = /^f:[0-9a-f]{64}$/;
const textPartPattern = /\{\{tc-pdf-data:(f:[0-9a-f]{64})\}\}/g;
const dataUrlPattern = /data:[^\s<>"'()\[\]]+/g;
let preparedTextCommit: { storage: Storage; meta: string | null; mapping: string | null; ids: Set<string>; commit: () => void } | undefined;

function retryPreparedText(id: string) {
  const prepared = preparedTextCommit;
  if (!prepared || !prepared.ids.has(id)) return;
  if (prepared.storage !== localStorage || prepared.meta !== localStorage.getItem(META_KEY) || prepared.mapping !== localStorage.getItem(PARTS_KEY)) {
    preparedTextCommit = undefined;
    return;
  }
  // Only retry the prepared local writes; presence checks never read or add bytes.
  prepared.commit();
  preparedTextCommit = undefined;
  refreshApplied();
}

function mapStrings(value: any, transform: (text: string) => string): any {
  if (typeof value === 'string') return transform(value);
  if (Array.isArray(value)) return value.map(item => mapStrings(item, transform));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mapStrings(item, transform)]));
  return value;
}

function referencedTextParts(value: unknown): Set<string> {
  const ids = new Set<string>();
  mapStrings(value, text => { for (const match of text.matchAll(textPartPattern)) ids.add(match[1]); return text; });
  return ids;
}

function textPartsFor(state: VaultState, value: unknown): TextPart[] {
  const ids = referencedTextParts(value);
  return (state.textParts ?? []).filter(part => ids.has(part.id));
}

function emptyState(): VaultState {
  return { v: 1, files: [], folders: [], explanations: [], ocr: [], translations: [], chats: [],
    tombstones: { files: [], folders: [], explanations: [], ocr: [], translations: [], chats: [] } };
}

function assertObject(value: unknown): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) throw new Error('Invalid vault object');
}

function keys(value: Record<string, unknown>, expected: string[]) {
  const actual = Object.keys(value).sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== [...expected].sort()[index])) throw new Error('Unexpected vault fields');
}

function string(value: unknown, max: number, empty = false): asserts value is string {
  if (typeof value !== 'string' || value.length > max || (!empty && !value.length)) throw new Error('Invalid vault string');
}

function integer(value: unknown, max = Number.MAX_SAFE_INTEGER): asserts value is number {
  if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > max) throw new Error('Invalid vault number');
}

function time(value: unknown): asserts value is number { integer(value, Date.now() + MAX_CLOCK_AHEAD); }
function nullableString(value: unknown, max: number) { if (value !== null) string(value, max, true); }
function nullableTime(value: unknown) { if (value !== null) time(value); }

function validateRecord(category: Category, raw: unknown) {
  assertObject(raw);
  keys(raw, ['id', 'updatedAt', 'value']);
  string(raw.id, MAX_ID_LENGTH);
  time(raw.updatedAt);
  const value = raw.value;
  assertObject(value);
  switch (category) {
    case 'files':
      keys(value, ['folder', 'position', 'createdAt', 'sourceCid', 'part']);
      string(raw.id, 4096); string(value.folder, 4096); integer(value.position, MAX_RECORDS); nullableTime(value.createdAt); string(value.sourceCid, 4096);
      assertObject(value.part); keys(value.part, ['id', 'size']); string(value.part.id, 66);
      if (!partPattern.test(value.part.id)) throw new Error('Invalid part id');
      integer(value.part.size, MAX_PART_SIZE);
      break;
    case 'folders':
      keys(value, ['position']); string(raw.id, 4096); integer(value.position, MAX_RECORDS);
      break;
    case 'explanations':
      keys(value, ['content']); string(value.content, MAX_TEXT_LENGTH, true);
      break;
    case 'ocr':
      keys(value, ['content', 'sourcePdfCid', 'summary', 'summaryUpdatedAt']); string(raw.id, 4096);
      nullableString(value.content, MAX_TEXT_LENGTH); nullableString(value.sourcePdfCid, 4096);
      nullableString(value.summary, MAX_TEXT_LENGTH); nullableTime(value.summaryUpdatedAt);
      if (value.content === null && value.summary === null) throw new Error('Empty OCR record');
      break;
    case 'translations':
      keys(value, ['pdfName', 'language', 'content', 'sourcePdfCid']);
      string(value.pdfName, 4096); string(value.language, 4096); string(value.content, MAX_TEXT_LENGTH, true);
      nullableString(value.sourcePdfCid, 4096);
      if (raw.id !== JSON.stringify([value.pdfName, value.language])) throw new Error('Invalid translation id');
      break;
    case 'chats':
      keys(value, ['messages']); string(raw.id, 4096);
      if (!Array.isArray(value.messages) || value.messages.length > MAX_RECORDS) throw new Error('Invalid chat');
      for (const message of value.messages) {
        assertObject(message); keys(message, ['role', 'content']); string(message.role, 128); string(message.content, MAX_TEXT_LENGTH, true);
      }
  }
}

function parse(value: unknown): VaultState {
  let serialized: string;
  try { serialized = JSON.stringify(value); } catch { throw new Error('Invalid vault JSON'); }
  if (typeof serialized !== 'string' || encoder.encode(serialized).byteLength > MAX_CHECKPOINT_BYTES) throw new Error('Vault checkpoint is too large');
  assertObject(value);
  keys(value, ['v', ...categories, 'tombstones', ...(value.textParts === undefined ? [] : ['textParts'])]);
  if (value.v !== 1) throw new Error('Unsupported vault version');
  assertObject(value.tombstones); keys(value.tombstones, categories);
  let count = 0;
  const partSizes = new Map<string, number>();
  if (value.textParts !== undefined) {
    if (!Array.isArray(value.textParts) || value.textParts.length > MAX_RECORDS) throw new Error('Invalid text parts');
    for (const part of value.textParts) {
      assertObject(part); keys(part, ['id', 'size']); string(part.id, 66); integer(part.size, MAX_PART_SIZE);
      if (!partPattern.test(part.id) || partSizes.has(part.id)) throw new Error('Invalid text part');
      partSizes.set(part.id, part.size);
    }
  }
  for (const category of categories) {
    const records = value[category];
    const deleted = value.tombstones[category];
    if (!Array.isArray(records) || !Array.isArray(deleted)) throw new Error('Invalid vault records');
    count += records.length + deleted.length;
    if (count > MAX_RECORDS) throw new Error('Too many vault records');
    const ids = new Map<string, number>();
    for (const record of records) {
      validateRecord(category, record);
      if (ids.has(record.id)) throw new Error('Duplicate vault record');
      ids.set(record.id, record.updatedAt);
      if (category === 'files') {
        const { id, size } = record.value.part;
        if (partSizes.has(id) && partSizes.get(id) !== size) throw new Error('Conflicting part sizes');
        partSizes.set(id, size);
      }
    }
    const tombstoneIds = new Set<string>();
    for (const tombstone of deleted) {
      assertObject(tombstone); keys(tombstone, ['id', 'deletedAt']); string(tombstone.id, MAX_ID_LENGTH); time(tombstone.deletedAt);
      if (tombstoneIds.has(tombstone.id)) throw new Error('Invalid tombstone');
      tombstoneIds.add(tombstone.id);
      const updatedAt = ids.get(tombstone.id);
      if (updatedAt !== undefined && updatedAt <= tombstone.deletedAt) throw new Error('Deleted record is present');
    }
  }
  if (value.textParts !== undefined) {
    const referenced = referencedTextParts(categories.flatMap(category => (value[category] as any[]).map(record => record.value)));
    const declared = new Set((value.textParts as TextPart[]).map(part => part.id));
    if ([...referenced].some(id => !declared.has(id)) || [...declared].some(id => !referenced.has(id))) throw new Error('Invalid text part references');
  }
  return value as VaultState;
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stable((value as Record<string, unknown>)[key])}`).join(',')}}`;
  return JSON.stringify(value);
}

function compareIds(a: { id: string }, b: { id: string }) { return a.id < b.id ? -1 : a.id > b.id ? 1 : 0; }

function merge(local: VaultState, remote: VaultState): VaultState {
  if (stable(local) === stable(remote)) return local;
  const result = emptyState();
  for (const category of categories) {
    const records = new Map<string, RecordValue<unknown>>();
    const deleted = new Map<string, number>();
    for (const state of [local, remote]) {
      for (const item of state[category] as RecordValue<unknown>[]) {
        const old = records.get(item.id);
        if (!old || item.updatedAt > old.updatedAt || (item.updatedAt === old.updatedAt && stable(item.value) > stable(old.value))) records.set(item.id, item);
      }
      for (const item of state.tombstones[category]) deleted.set(item.id, Math.max(deleted.get(item.id) ?? 0, item.deletedAt));
    }
    for (const [id, deletedAt] of deleted) {
      const record = records.get(id);
      if (record && record.updatedAt <= deletedAt) records.delete(id);
    }
    (result[category] as RecordValue<unknown>[]) = [...records.values()].sort(compareIds);
    result.tombstones[category] = [...deleted]
      .map(([id, deletedAt]) => ({ id, deletedAt })).sort(compareIds);
  }
  const referenced = referencedTextParts(categories.flatMap(category => result[category].map(record => record.value)));
  const textParts = new Map<string, TextPart>();
  for (const state of [local, remote]) {
    for (const part of state.textParts ?? []) {
      if (!referenced.has(part.id)) continue;
      const old = textParts.get(part.id);
      if (!old || part.size > old.size) textParts.set(part.id, part);
    }
  }
  if (textParts.size) result.textParts = [...textParts.values()].sort(compareIds);
  return result;
}

async function getBytes(cid: string): Promise<Uint8Array> {
  await initMist();
  const bytes = await storage_get(cid);
  if (!(bytes instanceof Uint8Array)) throw new Error('Invalid stored bytes');
  return bytes;
}

async function getText(entry: unknown): Promise<string | null> {
  if (typeof entry === 'string') return decoder.decode(await getBytes(entry));
  assertObject(entry);
  if (entry.content !== undefined && entry.content !== null) { string(entry.content, MAX_PART_SIZE, true); return entry.content; }
  if (entry.cid === undefined || entry.cid === null || entry.cid === '') return null;
  string(entry.cid, 4096);
  return decoder.decode(await getBytes(entry.cid));
}

async function extractTextParts(state: VaultState) {
  const parts = new Map<string, TextPart>((state.textParts ?? []).map(part => [part.id, part]));
  const replacements = new Map<string, string>();
  for (const category of categories) {
    for (const record of state[category]) {
      mapStrings(record.value, text => {
        for (const match of text.matchAll(dataUrlPattern)) {
          if (encoder.encode(match[0]).byteLength >= 16 * 1024) replacements.set(match[0], '');
        }
        return text;
      });
    }
  }
  for (const text of replacements.keys()) {
    const bytes = encoder.encode(text);
    const id = `f:${await sha256Hex(bytes)}`;
    const cid = await storage_add(`vault:${id}`, bytes);
    rememberLocalPart(id, cid);
    parts.set(id, { id, size: bytes.byteLength });
    replacements.set(text, `{{tc-pdf-data:${id}}}`);
  }
  for (const category of categories) {
    for (const record of state[category]) record.value = mapStrings(record.value, text => text.replace(dataUrlPattern, url => replacements.get(url) ?? url));
  }
  const referenced = referencedTextParts(categories.flatMap(category => state[category].map(record => record.value)));
  const used = [...parts.values()].filter(part => referenced.has(part.id)).sort(compareIds);
  if (used.length) state.textParts = used;
  else delete state.textParts;
}

function sourceCid(entry: unknown, pdfName: string, fileSources: Map<string, { actual: string; source: string }>): string | null {
  if (!entry || typeof entry !== 'object' || !('sourcePdfCid' in entry) || entry.sourcePdfCid == null) return null;
  string(entry.sourcePdfCid, 4096, true);
  const source = fileSources.get(pdfName);
  return source && source.actual === entry.sourcePdfCid ? source.source : entry.sourcePdfCid;
}

async function snapshotDetailed() {
  const { source, meta } = trackedSnapshot();
  let revision: number = meta.revision;
  const state = emptyState();
  const fileSources = new Map<string, { actual: string; source: string }>();
  const cutoff = Date.now() - TOMBSTONE_AGE;
  for (const category of categories) {
    for (const [id, record] of Object.entries(meta.records[category]) as [string, any][]) {
      if (record.deletedAt >= cutoff) state.tombstones[category].push({ id, deletedAt: record.deletedAt });
    }
    state.tombstones[category].sort(compareIds);
  }
  for (const [id, file] of source.files) {
    string(file.cid, 4096);
    const version = meta.records.files[id];
    let part = version.part;
    if (!part || part.actualCid !== file.cid || !partPattern.test(part.id) || !Number.isSafeInteger(part.size)) {
      const bytes = await getBytes(file.cid);
      part = { id: `f:${await sha256Hex(bytes)}`, size: bytes.byteLength, sourceCid: file.cid, actualCid: file.cid };
      savePartLink(id, version.fingerprint, part);
      rememberLocalPart(part.id, file.cid);
    }
    if (typeof readPartMap()[part.id] !== 'string') savePartMapping(part.id, file.cid);
    if (version.localCid === file.cid) markLocalPart(part.id);
    fileSources.set(id, { actual: file.cid, source: part.sourceCid });
    state.files.push({ id, updatedAt: version.updatedAt, value: {
      folder: file.folder || 'Default', position: file.position, createdAt: file.createdAt ?? null,
      sourceCid: part.sourceCid, part: { id: part.id, size: part.size },
    } });
  }
  for (const [id, folder] of source.folders) state.folders.push({ id, updatedAt: meta.records.folders[id].updatedAt, value: { position: folder.position } });
  for (const [id, cid] of source.explanations) {
    if (meta.records.explanations[id].pending) continue;
    const content = await getText(cid);
    if (content === null) throw new Error('Missing explanation');
    state.explanations.push({ id, updatedAt: meta.records.explanations[id].updatedAt, value: { content } });
  }
  for (const [id, entry] of source.ocr) {
    if (meta.records.ocr[id].pending) continue;
    const content = await getText(entry);
    const info = typeof entry === 'object' && entry !== null ? entry : {};
    state.ocr.push({ id, updatedAt: meta.records.ocr[id].updatedAt, value: {
      content, sourcePdfCid: sourceCid(entry, id, fileSources), summary: info.summary ?? null, summaryUpdatedAt: info.summaryUpdatedAt ?? null,
    } });
  }
  for (const [id, entry] of source.translations) {
    if (meta.records.translations[id].pending) continue;
    const [pdfName, language] = JSON.parse(id);
    const content = await getText(entry);
    if (content === null) throw new Error('Missing translation');
    state.translations.push({ id, updatedAt: meta.records.translations[id].updatedAt, value: { pdfName, language, content, sourcePdfCid: sourceCid(entry, pdfName, fileSources) } });
  }
  for (const [id, entry] of source.chats) {
    if (meta.records.chats[id].pending) continue;
    let messages: unknown = entry.inline;
    if (entry.indexed) {
      assertObject(entry.indexed); string(entry.indexed.cid, 4096);
      messages = JSON.parse(decoder.decode(await getBytes(entry.indexed.cid)));
    }
    if (!Array.isArray(messages)) throw new Error('Invalid chat history');
    const clean = messages.map(message => {
      assertObject(message); string(message.role, 128); string(message.content, MAX_PART_SIZE, true);
      return { role: message.role, content: message.content };
    });
    const updatedAt = Math.max(meta.records.chats[id].updatedAt, newestEditTime(messages));
    if (updatedAt > meta.records.chats[id].updatedAt) {
      const latest = readMeta();
      if (latest.revision === revision) {
        latest.records.chats[id].updatedAt = updatedAt;
        latest.clock = Math.max(latest.clock, updatedAt);
        latest.revision += 1;
        latest.origin = 'cache';
        localStorage.setItem(META_KEY, JSON.stringify(latest));
        revision = latest.revision;
      }
    }
    state.chats.push({ id, updatedAt, value: { messages: clean } });
  }
  const pendingParts = new Map<string, TextPart>();
  for (const category of categories) {
    for (const version of Object.values(meta.records[category]) as any[]) {
      if (!version.pending) continue;
      (state[category] as RecordValue<unknown>[]).push(structuredClone(version.pending));
      for (const part of version.textParts ?? []) pendingParts.set(part.id, part);
    }
  }
  if (pendingParts.size) state.textParts = [...pendingParts.values()].sort(compareIds);
  await extractTextParts(state);
  for (const category of categories) (state[category] as RecordValue<unknown>[]).sort(compareIds);
  return { state: parse(state), revision, source, meta: readMeta() };
}

async function snapshot() { return (await snapshotDetailed()).state; }

async function addText(name: string, text: string) {
  await initMist();
  return storage_add(name, encoder.encode(text));
}

async function apply(next: VaultState) {
  parse(next);
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const current = await snapshotDetailed();
    if (readMeta().revision !== current.revision) continue;
    const state = merge(current.state, next);
    const visible = structuredClone(state);
    const pending: Record<string, any> = Object.fromEntries(categories.map(category => [category, Object.create(null)]));
    for (const category of categories) {
      for (const record of visible[category]) {
        const refs = textPartsFor(state, record.value);
        if (!refs.length) continue;
        const replacements = new Map<string, string>();
        for (const part of refs) {
          const bytes = hasLocalPart(part.id) ? await readPart(part.id) : null;
          if (bytes) {
            if (bytes.byteLength !== part.size) throw new Error('Text part size mismatch');
            const text = decoder.decode(bytes);
            if (!text.startsWith('data:')) throw new Error('Invalid text part');
            replacements.set(part.id, text);
          }
        }
        if (replacements.size !== refs.length) pending[category][record.id] = { pending: structuredClone(record), textParts: refs };
        else record.value = mapStrings(record.value, text => text.replace(textPartPattern, (token, id) => replacements.get(id) ?? token));
      }
      (visible[category] as RecordValue<unknown>[]) = visible[category].filter(record => !pending[category][record.id]);
    }
    const mappingVersion = localStorage.getItem(PARTS_KEY);
    const mapping = readPartMap();
    const files: unknown[] = [];
    const links: Record<string, unknown> = Object.create(null);
    const actualCids = new Map<string, string>();
    for (const record of [...state.files].sort((a, b) => a.value.position - b.value.position || compareIds(a, b))) {
      const { value } = record;
      const cid = typeof mapping[value.part.id] === 'string' ? mapping[value.part.id] : value.sourceCid;
      actualCids.set(record.id, cid);
      links[record.id] = { ...value.part, sourceCid: value.sourceCid, actualCid: cid };
      files.push({ name: record.id, cid, folder: value.folder, ...(value.createdAt === null ? {} : { createdAt: value.createdAt }), updatedAt: record.updatedAt });
    }
    const folders = [...state.folders].sort((a, b) => a.value.position - b.value.position || compareIds(a, b)).map(record => record.id);
    const explanations: Record<string, unknown> = Object.create(null);
    for (const record of visible.explanations) explanations[record.id] = await addText(record.id, record.value.content);
    const ocr: Record<string, any> = Object.create(null);
    const translated: Record<string, Record<string, unknown>> = Object.create(null);
    const chat: Record<string, unknown> = Object.create(null);
    const filesByName = new Map(state.files.map(record => [record.id, record]));
    const localSource = (pdfName: string, cid: string | null) => {
      const file = filesByName.get(pdfName);
      return file && cid === file.value.sourceCid ? (actualCids.get(pdfName) ?? cid) : cid;
    };
    for (const record of visible.ocr) {
      const value = record.value;
      ocr[record.id] = {
        ...(value.content === null ? {} : { cid: await addText(`ocr:${record.id}`, value.content) }),
        ...(value.summary === null ? {} : { summary: value.summary }),
        ...(value.summaryUpdatedAt === null ? {} : { summaryUpdatedAt: value.summaryUpdatedAt }),
        ...(value.sourcePdfCid === null ? {} : { sourcePdfCid: localSource(record.id, value.sourcePdfCid) }),
        updatedAt: record.updatedAt,
      };
    }
    for (const record of visible.translations) {
      const value = record.value;
      translated[value.pdfName] ??= Object.create(null);
      translated[value.pdfName][value.language] = {
        cid: await addText(`translated:${value.pdfName}:${value.language}`, value.content),
        ...(value.sourcePdfCid === null ? {} : { sourcePdfCid: localSource(value.pdfName, value.sourcePdfCid) }),
        updatedAt: record.updatedAt,
      };
    }
    for (const record of visible.chats) chat[record.id] = { cid: await addText(`chat:${record.id}`, JSON.stringify(record.value.messages)), updatedAt: record.updatedAt };
    if (readMeta().revision !== current.revision || localStorage.getItem(PARTS_KEY) !== mappingVersion) continue;
    const versions: Record<string, Record<string, unknown>> = Object.fromEntries(categories.map(category => [category, Object.create(null)]));
    for (const category of categories) {
      for (const record of state[category]) versions[category][record.id] = { updatedAt: record.updatedAt, ...pending[category][record.id] };
      for (const tombstone of state.tombstones[category]) {
        const entry = (versions[category][tombstone.id] ?? {}) as Record<string, unknown>;
        entry.deletedAt = tombstone.deletedAt;
        versions[category][tombstone.id] = entry;
      }
    }
    const operations: [string, string | null][] = [
      ['mist_files_index', JSON.stringify(files)], ['mist_custom_folders', JSON.stringify(folders)],
      ['mist_explanations_index', JSON.stringify(explanations)], ['mist_ocr_markdown_index', JSON.stringify(ocr)],
      ['mist_translated_markdown_index', JSON.stringify(translated)], ['tc-pdf-viewer-chat-index-v1', JSON.stringify(chat)],
    ];
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (key?.startsWith('mist_chat_')) operations.push([key, null]);
    }
    const nextMapping = Object.fromEntries(Object.entries(mapping));
    for (const record of state.files) nextMapping[record.value.part.id] ??= actualCids.get(record.id);
    operations.push([PARTS_KEY, JSON.stringify(nextMapping)]);
    try { applyTracked(operations, versions, links, current); }
    catch (error) {
      const ids = new Set<string>();
      for (const category of categories) {
        for (const [id, version] of Object.entries(current.meta.records[category]) as [string, any][]) {
          if (version.pending && !pending[category][id]) for (const part of version.textParts ?? []) ids.add(part.id);
        }
      }
      if (ids.size) preparedTextCommit = { storage: localStorage, meta: localStorage.getItem(META_KEY), mapping: localStorage.getItem(PARTS_KEY), ids,
        commit: () => applyTracked(operations, versions, links, current) };
      throw error;
    }
    preparedTextCommit = undefined;
    void publishOcrMarkdownIndex(ocr);
    refreshApplied();
    return;
  }
  throw new Error('Vault restore could not finish while data was changing');
}

function subscribe(onChange: () => void) {
  const onStorage = (event: StorageEvent) => {
    if (event.key !== META_KEY || !event.newValue) return;
    try {
      const origin = JSON.parse(event.newValue).origin;
      if (origin === 'local') onChange();
      if (origin === 'apply') refreshApplied();
    } catch { /* ignore malformed metadata */ }
  };
  window.addEventListener(CHANGE_EVENT, onChange);
  window.addEventListener('storage', onStorage);
  return () => { window.removeEventListener(CHANGE_EVENT, onChange); window.removeEventListener('storage', onStorage); };
}

async function readPart(id: string): Promise<Uint8Array | null> {
  if (!partPattern.test(id)) throw new Error('Invalid part id');
  const cid = readPartMap()[id];
  if (typeof cid !== 'string') return null;
  const local = hasLocalPart(id);
  const forget = () => { if (local && readPartMap()[id] === cid) forgetLocalPart(id); };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const read = getBytes(cid);
    const bytes = local ? await read : await Promise.race([
      read,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Part read timed out')), 10000); }),
    ]);
    if (!partSizeMatches(id, bytes.byteLength) || `f:${await sha256Hex(bytes)}` !== id) {
      forget();
      return null;
    }
    markLocalPart(id);
    return bytes;
  } catch { forget(); return null; }
  finally { if (timer !== undefined) clearTimeout(timer); }
}

function partSizeMatches(id: string, size: number) {
  const meta = readMeta();
  return categories.every(category => Object.values(meta.records[category]).every((record: any) =>
    (!record.part || record.part.id !== id || record.part.size === size) &&
    (record.textParts ?? []).every((part: TextPart) => part.id !== id || part.size === size)));
}

export function createVaultAdapter(): VaultAdapter<VaultState> {
  return {
    app: 'tc-pdf-viewer', schema: 'tc-pdf-viewer/vault/1', snapshot, parse, merge, apply, subscribe,
    parts: {
      maxBytes: MAX_UPLOAD_SIZE,
      list(state) {
        parse(state);
        const parts = new Map<string, number>();
        for (const record of state.files) parts.set(record.value.part.id, record.value.part.size);
        for (const part of state.textParts ?? []) parts.set(part.id, part.size);
        return [...parts].map(([id, size]) => ({ id, size })).sort(compareIds);
      },
      read: readPart,
      async has(id) {
        if (!hasLocalPart(id)) return false;
        retryPreparedText(id);
        return true;
      },
      async write(id, bytes) {
        if (!partPattern.test(id) || !(bytes instanceof Uint8Array) || bytes.byteLength > MAX_PART_SIZE || !partSizeMatches(id, bytes.byteLength) || `f:${await sha256Hex(bytes)}` !== id) throw new Error('Part checksum or size mismatch');
        await initMist();
        const cid = await storage_add(`vault:${id}`, bytes);
        const updated = updateRestoredPart(id, cid, localPartWrites(id));
        if (updated) {
          const raw = localStorage.getItem('mist_ocr_markdown_index');
          if (raw) void publishOcrMarkdownIndex(JSON.parse(raw));
          refreshApplied();
        }
        await completePendingText(id);
      },
    },
  };
}

async function completePendingText(id: string) {
  const meta = readMeta();
  if (categories.some(category => Object.values(meta.records[category]).some((record: any) => record.pending && record.textParts?.some((part: TextPart) => part.id === id)))) {
    await apply(await snapshot());
  }
}
