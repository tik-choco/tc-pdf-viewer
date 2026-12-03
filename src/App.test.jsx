import { render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { App } from './App';
import { getAiSettings, saveAiSettings } from './services/aiSettings.js';

vi.mock('./services/ai', async () => {
    const { getAiSettings, saveAiSettings } = await import('./services/aiSettings.js');
    return { getAiSettings, saveAiSettings };
});
vi.mock('./components/Sidebar', () => ({ default: () => null }));
vi.mock('./components/PdfViewer', () => ({ default: () => null }));
vi.mock('./components/Onboarding', () => ({ Onboarding: () => null }));
vi.mock('./services/pdf', () => ({}));
vi.mock('./services/storage', () => ({
    getExplanationsIndex: () => ({}),
    getPdfList: async () => [],
    migrateMarkdownIndexesToCid: async () => {},
    getOcrMarkdownIndexSnapshot: () => ({}),
    getTranslatedMarkdownIndexSnapshot: () => ({}),
}));
vi.mock('./services/driveExport', () => ({ scheduleDriveExport: () => {} }));
vi.mock('./services/storageHandoffInbox', () => ({ inboxTopic: 'test-inbox' }));
vi.mock('./services/sharedBus', () => ({
    readShared: () => null,
    subscribeShared: () => () => {},
}));
vi.mock('./hooks/useAiRooms', () => ({ useAiRooms: () => {} }));
vi.mock('./hooks/useSync', () => ({ useSync: () => ({}) }));
vi.mock('./hooks/useTts', () => ({ useTts: () => ({}) }));

// Mount App with real Preact hooks without creating its child DOM.
function AppEffects() {
    App();
    return null;
}

let container;

beforeEach(() => {
    const settings = new Map();
    vi.stubGlobal('localStorage', {
        getItem: key => settings.get(key) ?? null,
        setItem: (key, value) => settings.set(key, value),
    });
    vi.stubGlobal('window', new EventTarget());
    vi.stubGlobal('document', { documentElement: { lang: '' } });
    container = {};
});

afterEach(async () => {
    try {
        await act(() => render(null, container));
    } finally {
        vi.unstubAllGlobals();
    }
});

test.each([
    { languages: ['en-US'], locale: 'en' },
    { languages: ['zh-TW'], locale: 'zh-TW' },
    { languages: ['zh-CN'], locale: 'zh-CN' },
    { languages: ['fr'], locale: 'ja' },
    { languages: ['fr', 'zh-Hant-HK', 'en-US'], locale: 'zh-TW' },
])('starts in $locale for browser preferences $languages', async ({ languages, locale }) => {
    vi.stubGlobal('navigator', { languages });
    expect(getAiSettings().locale).toBe(locale);
    await act(() => render(<AppEffects />, container));
    expect(document.documentElement.lang).toBe(locale);
});

test.each(['ja', 'en', 'zh-CN', 'zh-TW'])('prefers the saved document language %s', async locale => {
    vi.stubGlobal('navigator', { languages: [locale === 'en' ? 'ja-JP' : 'en-US'] });
    saveAiSettings({ ...getAiSettings(), locale });
    expect(getAiSettings().locale).toBe(locale);
    await act(() => render(<AppEffects />, container));
    expect(document.documentElement.lang).toBe(locale);

    const nextLocale = locale === 'en' ? 'ja' : 'en';
    await act(() => saveAiSettings({ ...getAiSettings(), locale: nextLocale }));
    expect(document.documentElement.lang).toBe(nextLocale);
});
