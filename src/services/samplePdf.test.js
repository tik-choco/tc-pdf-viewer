import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const blobs = vi.hoisted(() => new Map());
// Like mistlib, the CID depends on the name as well as the content.
vi.mock('@tik-choco/mistlib-web', async () => {
    const { createHash } = await import('node:crypto');
    return {
        storage_add: vi.fn(async (name, bytes) => {
            const cid = `cid:${createHash('sha256').update(name).update('\0').update(bytes).digest('hex')}`;
            blobs.set(cid, Uint8Array.from(bytes));
            return cid;
        }),
        storage_get: async cid => {
            if (!blobs.has(cid)) throw new Error('No reachable peers on the queried discovery paths');
            return Uint8Array.from(blobs.get(cid));
        },
    };
});
vi.mock('../utils/mist.js', () => ({ getMistNode: async () => ({}) }));
vi.mock('./driveExport.js', () => ({ scheduleDriveExport: vi.fn() }));
vi.mock('./sharedBus.js', () => ({ publishShared: vi.fn() }));

import { getPdfList, loadPdf, savePdf } from './storage';

const sample = new Uint8Array(readFileSync(new URL('../../public/sample.pdf', import.meta.url)));
const own = new TextEncoder().encode('%PDF-1.7 synthetic user file');
let fetchSample;

beforeEach(() => {
    const data = new Map();
    vi.stubGlobal('localStorage', {
        get length() { return data.size; },
        key: index => [...data.keys()][index] ?? null,
        getItem: key => data.get(key) ?? null,
        setItem: (key, value) => data.set(key, String(value)),
        removeItem: key => data.delete(key),
    });
    vi.stubGlobal('window', new EventTarget());
    fetchSample = vi.fn(async () => new Response(sample));
    vi.stubGlobal('fetch', fetchSample);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    blobs.clear();
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('opens a stored sample without downloading it again', async () => {
    await savePdf('Sample.pdf', sample);
    expect(await loadPdf('Sample.pdf')).toEqual(sample);
    expect(fetchSample).not.toHaveBeenCalled();
});

it.each(['Sample.pdf', 'Sample (2).pdf'])('restores %s once when only the index survived', async name => {
    await savePdf(name, sample, 'Papers');
    const before = await getPdfList();
    blobs.clear();

    expect(await loadPdf(name)).toEqual(sample);
    expect(await getPdfList()).toEqual(before);
    expect(await loadPdf(name)).toEqual(sample);
    expect(fetchSample).toHaveBeenCalledTimes(1);
});

it('does not replace a user file that shares the sample name', async () => {
    await savePdf('Sample.pdf', own);
    const before = await getPdfList();
    blobs.clear();

    await expect(loadPdf('Sample.pdf')).rejects.toThrow('No reachable peers');
    expect(await getPdfList()).toEqual(before);
});

it('keeps the original error for other PDFs until the same file is opened again', async () => {
    await savePdf('own.pdf', own, 'Papers');
    const [{ cid }] = await getPdfList();
    blobs.clear();

    await expect(loadPdf('own.pdf')).rejects.toThrow('No reachable peers');
    expect(fetchSample).not.toHaveBeenCalled();

    await savePdf('own.pdf', own);
    expect(await getPdfList()).toEqual([expect.objectContaining({ name: 'own.pdf', cid, folder: 'Papers' })]);
    expect(await loadPdf('own.pdf')).toEqual(own);
});

it('keeps the original error when the sample cannot be downloaded', async () => {
    await savePdf('Sample.pdf', sample);
    blobs.clear();
    fetchSample.mockRejectedValueOnce(new TypeError('Failed to fetch'));

    await expect(loadPdf('Sample.pdf')).rejects.toThrow('No reachable peers');
    expect(await loadPdf('Sample.pdf')).toEqual(sample);
});
