import { render } from 'preact';
import { act } from 'preact/test-utils';
import { expect, test, vi } from 'vitest';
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

test.each(['ja', 'en', 'zh-CN', 'zh-TW'])('sets the document language to %s', async locale => {
    const settings = new Map();
    vi.stubGlobal('localStorage', {
        getItem: key => settings.get(key) ?? null,
        setItem: (key, value) => settings.set(key, value),
    });
    vi.stubGlobal('window', new EventTarget());
    vi.stubGlobal('document', { documentElement: { lang: 'ja' } });

    const container = {};
    try {
        saveAiSettings({ ...getAiSettings(), locale });
        await act(() => render(<AppEffects />, container));
        expect(document.documentElement.lang).toBe(locale);

        const nextLocale = locale === 'en' ? 'ja' : 'en';
        await act(() => saveAiSettings({ ...getAiSettings(), locale: nextLocale }));
        expect(document.documentElement.lang).toBe(nextLocale);
    } finally {
        await act(() => render(null, container));
        vi.unstubAllGlobals();
    }
});
