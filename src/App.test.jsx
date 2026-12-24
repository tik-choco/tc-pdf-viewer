import { readFileSync } from 'node:fs';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { App } from './App';
import { Onboarding } from './components/Onboarding';
import { isOnboardingDone } from './services/onboarding';
import { chatAi, ocrImagesToMarkdown, translateMarkdown, translateText } from './services/ai';
import Sidebar from './components/Sidebar';
import { FileBrowser } from './components/sidebar/FileBrowser';
import { DEFAULT_FOLDER } from './components/sidebar/sidebarUtils';
import Chat from './components/Chat';
import MarkdownViewer from './components/MarkdownViewer';
import PdfViewer from './components/PdfViewer';
import Tooltip from './components/Tooltip';
import { SettingsPanel } from './components/sidebar/SettingsPanel';
import { getAiSettings, saveAiSettings } from './services/aiSettings.js';
import { getOcrMarkdown, getPdfList, loadPdf, saveOcrMarkdown, savePdf } from './services/storage';
import { extractText } from './services/pdf';
import { aiMessages } from './i18n/ai.js';
import { APPLIED_EVENT, writeTracked } from './lib/vault/tracking.js';
import { viewerMessages } from './i18n/viewer';

vi.mock('./services/ai', async () => {
    const { getAiSettings, saveAiSettings } = await import('./services/aiSettings.js');
    return {
        getAiSettings, saveAiSettings,
        chatAi: vi.fn(), ocrImagesToMarkdown: vi.fn(), translateMarkdown: vi.fn(), translateText: vi.fn(),
    };
});
vi.mock('./components/sidebar/SettingsPanel', () => ({ SettingsPanel: () => null }));
vi.mock('./components/PdfViewer', () => ({ default: () => null }));
vi.mock('./services/pdf', () => ({
    extractText: vi.fn(async () => 'Fixture document text'),
    getPdfPageCount: async () => 1,
    renderPdfPagesToImages: async () => ['page'],
}));
vi.mock('./services/storage', () => ({
    getExplanationsIndex: () => ({}),
    getPdfList: vi.fn(),
    savePdf: vi.fn(),
    migrateMarkdownIndexesToCid: async () => {},
    loadPdf: vi.fn(async () => new Uint8Array([1])),
    loadChatMessages: async () => [],
    getOcrMarkdown: vi.fn(async name => name === 'fixture.pdf' ? 'Saved source text' : null),
    saveOcrMarkdown: vi.fn(),
    getTranslatedMarkdown: async () => null,
    getOcrMarkdownIndexSnapshot: () => ({ 'fixture.pdf': { summary: 'Saved summary' } }),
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
vi.mock('./hooks/useTts', () => ({ useTts: () => ({ stop: () => {} }) }));

// Capture the rendered controls with real hooks and no browser DOM.
function* elements(node) {
    if (Array.isArray(node)) {
        for (const child of node) yield* elements(child);
    } else if (node?.props) {
        yield node;
        yield* elements(node.props.children);
    }
}

let app, chat, sidebar, onboarding, fileBrowser;

function AppEffects({ captureFileBrowser = false }) {
    app = [...elements(App())];
    chat = [...elements(Chat(app.find(node => node.type === Chat).props))];
    sidebar = [...elements(Sidebar(app.find(node => node.type === Sidebar).props))];
    const onboardingNode = app.find(node => node.type === Onboarding);
    onboarding = [];
    if (captureFileBrowser) {
        return <FileBrowserControls {...sidebar.find(node => node.type === FileBrowser).props} />;
    }
    return onboardingNode ? <OnboardingControls {...onboardingNode.props} /> : null;
}

function FileBrowserControls(props) {
    fileBrowser = [...elements(FileBrowser(props))];
    return null;
}

function OnboardingControls(props) {
    onboarding = [...elements(Onboarding(props))];
    return null;
}

let container;

beforeEach(() => {
    const settings = new Map();
    vi.stubGlobal('localStorage', {
        getItem: key => settings.get(key) ?? null,
        setItem: (key, value) => settings.set(key, value),
    });
    vi.clearAllMocks();
    getPdfList.mockResolvedValue([]);
    vi.stubGlobal('window', Object.assign(new EventTarget(), {
        matchMedia: () => ({ matches: true }),
        setTimeout,
        clearTimeout,
    }));
    vi.stubGlobal('document', { documentElement: { lang: '', dataset: {} }, querySelector: () => null });
    container = {};
});

afterEach(async () => {
    try {
        await act(() => render(null, container));
    } finally {
        vi.unstubAllGlobals();
    }
});

test('opens the sample PDF and completes onboarding from the welcome step', async () => {
    saveAiSettings({ locale: 'zh-CN' });
    const loadSample = vi.fn(async () => new Response(new Uint8Array([1])));
    vi.stubGlobal('fetch', loadSample);
    await act(() => render(<AppEffects />, container));
    expect(isOnboardingDone()).toBe(false);

    const sample = onboarding.find(node => node.type === 'button' && node.props.children === viewerMessages('zh-CN').trySamplePdf);
    await act(() => sample.props.onClick());

    expect(loadSample).toHaveBeenCalledExactlyOnceWith(`${import.meta.env.BASE_URL}sample.pdf`);
    expect(isOnboardingDone()).toBe(true);
    expect(onboarding).toEqual([]);
    expect(savePdf).toHaveBeenCalledWith('Sample.pdf', new Uint8Array([1]), undefined);
    expect(app.find(node => node.type === PdfViewer).props.fileName).toBe('Sample.pdf');

    const copy = viewerMessages('zh-CN');
    const useText = () => app.find(node => node.type === 'button' && node.props.children === copy.usePdfText);
    await vi.waitFor(() => expect(useText()?.props.disabled).toBe(false));
    extractText.mockResolvedValueOnce('Sample text');
    await act(() => useText().props.onClick());
    const editor = app.find(node => node.type === MarkdownViewer);
    expect(editor.props.markdown).toBe('Sample text');
    expect(editor.props.modeRequest.mode).toBe('source');
    expect(useText()).toBeUndefined();
    expect(loadSample).toHaveBeenCalledTimes(1);
});

test.each(['ja', 'en', 'zh-CN', 'zh-TW'])('%s opens a PDF from the empty chat panel', async locale => {
    saveAiSettings({ locale });
    const copy = viewerMessages(locale);

    for (const method of ['file', 'sample']) {
        localStorage.setItem('tc-pdf-onboarding-done', '1');
        const fetchSample = vi.fn(async () => new Response(new Uint8Array([1])));
        vi.stubGlobal('fetch', fetchSample);
        savePdf.mockClear();
        await act(() => render(<AppEffects />, container));
        await act(() => app.find(node => node.props.title === copy.aiChat).props.onClick());

        const button = label => chat.find(node => node.type === 'button' && node.props.children === label);
        const guidance = () => chat.find(node => node.type === 'p' && node.props.children === copy.chatOpenPdfPrompt);
        expect(guidance()).toBeDefined();
        expect(button(copy.chatStarterSummary)).toBeUndefined();
        expect(chat.some(node => node.type === 'textarea')).toBe(false);
        expect(button(copy.openPdfFile).props.disabled).toBe(false);
        expect(button(copy.trySamplePdf).props.disabled).toBe(false);

        const input = app.find(node => node.type === 'input' && node.props.type === 'file');
        const click = vi.fn();
        input.ref.current = { click };
        button(copy.openPdfFile).props.onClick();
        expect(click).toHaveBeenCalledOnce();
        expect(guidance()).toBeDefined();
        expect(savePdf).not.toHaveBeenCalled();

        if (method === 'sample') {
            await act(() => button(copy.trySamplePdf).props.onClick());
            expect(fetchSample).toHaveBeenCalledExactlyOnceWith(`${import.meta.env.BASE_URL}sample.pdf`);
        } else {
            const file = new File([new Uint8Array([1])], 'fixture.pdf', { type: 'application/pdf' });
            await act(() => input.props.onChange({ currentTarget: { files: [file], value: file.name } }));
        }

        expect(savePdf).toHaveBeenCalledWith(method === 'sample' ? 'Sample.pdf' : 'fixture.pdf', new Uint8Array([1]), undefined);
        const dismiss = () => app.find(node => node.type === 'button' && node.props.children === copy.dismissSampleMarkdownPrompt);
        if (method === 'sample') {
            await act(() => dismiss().props.onClick());
        }
        expect(dismiss()).toBeUndefined();
        expect(guidance()).toBeUndefined();
        await vi.waitFor(() => expect(button(copy.chatStarterSummary)).toBeDefined());
        expect(button(copy.chatStarterKeyPoints)).toBeDefined();
        expect(chatAi).not.toHaveBeenCalled();
        await act(() => render(null, container));
    }
});

test('shows the sample PDF without saving when the library cannot store it', async () => {
    saveAiSettings({ locale: 'en' });
    localStorage.setItem('tc-pdf-onboarding-done', '1');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array([1]))));
    savePdf.mockRejectedValueOnce(new Error('mistlib-wasm rejected MistNode options.'));
    loadPdf.mockClear();
    const copy = viewerMessages('en');
    await act(() => render(<AppEffects />, container));

    const sample = app.find(node => node.type === 'button' && node.props.children === copy.trySamplePdf);
    await act(() => sample.props.onClick());

    const viewer = app.find(node => node.type === PdfViewer);
    expect(viewer.props.fileName).toBe('Sample.pdf');
    expect(viewer.props.pdfData).toEqual(new Uint8Array([1]));
    expect(loadPdf).not.toHaveBeenCalled();
    expect(app.find(node => node.props.role === 'status' && node.props.children === copy.pdfNotSaved)).toBeDefined();
    expect(app.some(node => node.props.role === 'alert' && node.props.children === copy.pdfLoadError)).toBe(false);
    expect(localStorage.getItem('mist_last_pdf')).toBeNull();
});

test('shows the sample PDF while the engine never finishes starting, then marks it saved', async () => {
    saveAiSettings({ locale: 'en' });
    localStorage.setItem('tc-pdf-onboarding-done', '1');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array([1]))));
    let finishSave;
    savePdf.mockImplementationOnce(() => new Promise(resolve => { finishSave = resolve; }));
    loadPdf.mockClear();
    const copy = viewerMessages('en');
    const notice = () => app.find(node => node.props.role === 'status' && node.props.children === copy.pdfNotSaved);
    await act(() => render(<AppEffects />, container));

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
        const sample = app.find(node => node.type === 'button' && node.props.children === copy.trySamplePdf);
        await act(() => sample.props.onClick());
        expect(app.find(node => node.type === PdfViewer).props.pdfData).toEqual(new Uint8Array([1]));
        expect(notice()).toBeUndefined();

        // A library refresh from sync must not close a PDF the library lacks.
        await act(async () => { window.dispatchEvent(new Event(APPLIED_EVENT)); });
        expect(app.find(node => node.type === PdfViewer).props.fileName).toBe('Sample.pdf');

        await act(async () => { vi.advanceTimersByTime(10000); });
        expect(notice()).toBeDefined();
        expect(localStorage.getItem('mist_last_pdf')).toBeNull();

        await act(async () => { finishSave('dummy-cid'); await new Promise(resolve => setImmediate(resolve)); });
        expect(notice()).toBeUndefined();
        expect(localStorage.getItem('mist_last_pdf')).toBe('Sample.pdf');
        expect(loadPdf).not.toHaveBeenCalled();
    } finally {
        vi.useRealTimers();
    }
});

test('keeps an existing library sample and saves the new one under another name', async () => {
    saveAiSettings({ locale: 'en' });
    localStorage.setItem('tc-pdf-onboarding-done', '1');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array([1]))));
    getPdfList.mockResolvedValue([{ name: 'Sample.pdf', cid: 'dummy-cid' }]);
    const copy = viewerMessages('en');
    await act(() => render(<AppEffects />, container));

    const sample = app.find(node => node.type === 'button' && node.props.children === copy.trySamplePdf);
    await act(() => sample.props.onClick());

    expect(savePdf.mock.calls.map(([name]) => name)).toEqual(['Sample (2).pdf']);
    expect(app.find(node => node.type === PdfViewer).props.fileName).toBe('Sample (2).pdf');
});

test('says the sample download failed instead of blaming the file', async () => {
    saveAiSettings({ locale: 'en' });
    localStorage.setItem('tc-pdf-onboarding-done', '1');
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
    const copy = viewerMessages('en');
    await act(() => render(<AppEffects />, container));

    const sample = app.find(node => node.type === 'button' && node.props.children === copy.trySamplePdf);
    await act(() => sample.props.onClick());

    const alerts = app.filter(node => node.props.role === 'alert').map(node => node.props.children);
    expect(alerts).toEqual([copy.sampleDownloadError]);
    expect(savePdf).not.toHaveBeenCalled();
});

test('blames the library, not the file, when the engine cannot start for a saved PDF', async () => {
    saveAiSettings({ locale: 'en' });
    localStorage.setItem('tc-pdf-onboarding-done', '1');
    localStorage.setItem('mist_last_pdf', 'fixture.pdf');
    getPdfList.mockResolvedValue([{ name: 'fixture.pdf' }]);
    const copy = viewerMessages('en');
    await act(() => render(<AppEffects />, container));
    await act(async () => {});
    loadPdf.mockRejectedValueOnce(new Error('mistlib-wasm rejected MistNode options.'));

    const resume = app.find(node => node.type === 'button' && node.props.children === copy.continueReadingPdf.replace('{name}', 'fixture.pdf'));
    await act(() => resume.props.onClick());

    const alerts = app.filter(node => node.props.role === 'alert').map(node => node.props.children);
    expect(alerts).toEqual([copy.pdfLibraryError]);
});

test('keeps the welcome step available until a local PDF is selected', async () => {
    saveAiSettings({ locale: 'ja' });
    await act(() => render(<AppEffects />, container));
    const input = app.find(node => node.type === 'input' && node.props.type === 'file');
    const click = vi.fn();
    input.ref.current = { click };
    const open = onboarding.find(node => node.type === 'button' && node.props.children === viewerMessages('ja').openPdfFile);

    open.props.onClick();
    expect(click).toHaveBeenCalledTimes(1);
    expect(isOnboardingDone()).toBe(false);
    expect(onboarding).toContain(open);
    expect(savePdf).not.toHaveBeenCalled();

    open.props.onClick();
    expect(click).toHaveBeenCalledTimes(2);
    const pdf = new File([new Uint8Array([1])], 'fixture.pdf', { type: 'application/pdf' });
    await act(() => input.props.onChange({ currentTarget: { files: [pdf], value: pdf.name } }));

    expect(isOnboardingDone()).toBe(true);
    expect(onboarding).toEqual([]);
    expect(savePdf).toHaveBeenCalledWith(pdf.name, new Uint8Array([1]), undefined);
    expect(app.find(node => node.type === PdfViewer).props.fileName).toBe(pdf.name);
});

test.each(['main viewer', 'sidebar'])('%s opens a PDF without a MIME type and rejects text files', async area => {
    saveAiSettings({ locale: 'ja' });
    const inSidebar = area === 'sidebar';
    const showAlert = vi.fn();
    vi.stubGlobal('alert', showAlert);
    Object.assign(document, { addEventListener: vi.fn(), removeEventListener: vi.fn() });
    await act(() => render(<AppEffects captureFileBrowser={inSidebar} />, container));
    const targetClass = inSidebar ? 'file-section' : 'pdf-start';
    const target = () => (inSidebar ? fileBrowser : app).find(node => node.props.className?.includes(targetClass) && node.props.onDrop);
    const dragEvent = (type, files) => Object.assign(new Event(type, { cancelable: true }), {
        dataTransfer: { types: ['Files'], files },
    });

    const textFile = new File(['text'], 'notes.txt', { type: 'text/plain' });
    const dragOver = dragEvent('dragover', []);
    await act(() => target().props.onDragOver(dragOver));
    expect(dragOver.defaultPrevented).toBe(true);
    if (inSidebar) {
        expect(dragOver.dataTransfer.dropEffect).toBe('copy');
    } else {
        expect(target().props.className).toContain('drag-active');
    }

    const invalidDrop = dragEvent('drop', [textFile]);
    await act(() => target().props.onDrop(invalidDrop));
    expect(invalidDrop.defaultPrevented).toBe(true);
    expect(savePdf).not.toHaveBeenCalled();
    if (inSidebar) {
        expect(showAlert).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^PDFファイルをドロップしてください。$/));
    } else {
        expect(target().props.className).not.toContain('drag-active');
        expect([...elements(target())].find(node => node.props.role === 'alert').props.children)
            .toBe(viewerMessages('ja').invalidPdfDrop);
    }

    const bytes = new Uint8Array(readFileSync(new URL('../public/sample.pdf', import.meta.url)));
    const pdf = new File([bytes], 'sample.PDF');
    expect(pdf.type).toBe('');
    loadPdf.mockResolvedValueOnce(bytes);
    await act(() => target().props.onDrop(dragEvent('drop', [pdf])));
    expect(savePdf).toHaveBeenCalledWith(pdf.name, bytes, inSidebar ? DEFAULT_FOLDER : undefined);
    const opened = app.find(node => node.type === PdfViewer);
    expect(opened.props.fileName).toBe(pdf.name);
    expect(opened.props.pdfData).toEqual(bytes);
    expect(localStorage.getItem('mist_last_pdf')).toBe(pdf.name);
});

test('offers to continue reading the saved PDF when it is in the library', async () => {
    saveAiSettings({ locale: 'en' });
    localStorage.setItem('mist_last_pdf', 'fixture.pdf');
    getPdfList.mockResolvedValue([{ name: 'fixture.pdf' }]);
    await act(() => render(<AppEffects />, container));
    await act(async () => {});

    expect(loadPdf).not.toHaveBeenCalled();
    const resume = app.find(node => node.type === 'button' && node.props.children === 'Continue reading fixture.pdf');
    expect(resume).toBeDefined();
    await act(() => resume.props.onClick());
    expect(loadPdf).toHaveBeenCalledExactlyOnceWith('fixture.pdf');
    expect(app.find(node => node.type === PdfViewer).props.fileName).toBe('fixture.pdf');
    expect(app.find(node => node.type === PdfViewer).props.resumeLastPage).toBe(true);
});

test('hides the continue reading button when the saved PDF is missing from the library', async () => {
    saveAiSettings({ locale: 'en' });
    localStorage.setItem('mist_last_pdf', 'missing.pdf');
    getPdfList.mockResolvedValue([{ name: 'fixture.pdf' }]);
    await act(() => render(<AppEffects />, container));
    await act(async () => {});

    expect(loadPdf).not.toHaveBeenCalled();
    expect(app.some(node => node.type === 'button' && node.props.children === 'Continue reading missing.pdf')).toBe(false);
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


test.each([
    ['ja', '利用できるAIモデルが設定されていません。AI設定でモデルを選択してください。', 'AI設定'],
    ['en', 'No usable AI model is configured. Choose a model in AI settings.', 'AI settings'],
    ['zh-CN', '尚未配置可用的AI模型。请在AI设置中选择模型。', 'AI设置'],
    ['zh-TW', '尚未設定可用的AI模型。請在AI設定中選擇模型。', 'AI設定'],
])('%s guides unconfigured chat, OCR and translation to settings', async (locale, message, settingsLabel) => {
    saveAiSettings({ locale });
    await act(() => render(<AppEffects />, container));
    expect(app[0].props.className).toContain('sidebar-pg-closed');
    expect(sidebar.some(node => node.type === SettingsPanel)).toBe(false);
    await act(() => app.find(node => node.type === Sidebar).props.onSelectPdf('fixture.pdf'));

    const button = title => app.find(node => node.type === 'button' && node.props.title === title);
    await act(() => button(viewerMessages(locale).aiChat).props.onClick());
    await act(() => button('Markdown view').props.onClick());

    const expectSettingsAction = async (request, inChat = false) => {
        await act(request);
        const notice = (inChat ? chat : app).find(node => node.props.className === 'ai-setup-notice');
        if (inChat) expect(app.some(node => node.props.className === 'ai-setup-notice')).toBe(false);
        expect(notice).toBeDefined();
        const controls = [...elements(notice)];
        expect(controls.find(node => node.props.role === 'status').props.children).toBe(inChat ? aiMessages(locale).chatSetup : message);
        const action = controls.find(node => node.type === 'button');
        expect(action.props.children).toBe(settingsLabel);
        await act(() => action.props.onClick());
        expect(app[0].props.className).toContain('sidebar-pg-open');
        const panel = sidebar.find(node => node.type === SettingsPanel);
        expect(panel).toBeDefined();
        await act(() => panel.props.onClose());
        expect(sidebar.some(node => node.type === SettingsPanel)).toBe(false);
        expect([...app, ...chat].some(node => node.props.className === 'ai-setup-notice')).toBe(false);
    };

    const starter = chat.find(node => node.type === 'button' && node.props.children === viewerMessages(locale).chatStarterSummary);
    await expectSettingsAction(() => starter.props.onClick(), true);
    expect(chatAi).not.toHaveBeenCalled();
    await act(() => chat.find(node => node.type === 'textarea').props.onInput({ target: { value: 'A question' } }));
    await expectSettingsAction(() => chat.find(node => node.type === 'form').props.onSubmit({ preventDefault() {} }), true);
    expect(chat.find(node => node.type === 'textarea').props.value).toBe('A question');

    const markdown = () => app.find(node => node.type === MarkdownViewer);
    await expectSettingsAction(() => markdown().props.onRunOcr());
    expect(markdown().props.markdown).toBe('Saved source text');
    expect(markdown().props.isRunning).toBe(false);
    await expectSettingsAction(() => markdown().props.onTranslate('English'));
    expect(markdown().props.isTranslating).toBe(false);

    await act(() => button('PDF view').props.onClick());
    await act(() => app.find(node => node.type === PdfViewer).props.onHoverText('selected text', { x: 0, y: 0 }));
    await expectSettingsAction(() => app.find(node => node.type === Tooltip).props.onRequestTranslation('English'));

    await act(() => app.find(node => node.type === Sidebar).props.onSelectPdf('without-ocr.pdf'));
    for (const title of ['Markdown view', viewerMessages(locale).splitViewTitle]) {
        await act(() => button(title).props.onClick());
        expect(markdown().props.markdown).toBe('');
        expect(markdown().props.isRunning).toBe(false);
        expect(app.some(node => node.props.className === 'ai-setup-notice')).toBe(false);
    }
    await expectSettingsAction(() => markdown().props.onRunOcr());

    for (const service of [chatAi, ocrImagesToMarkdown, translateMarkdown, translateText]) {
        expect(service).not.toHaveBeenCalled();
    }
});

test.each(['ja', 'zh-CN', 'zh-TW'])('%s renders localized view controls', async (locale) => {
    saveAiSettings({ locale });
    await act(() => render(<AppEffects />, container));

    const messages = viewerMessages(locale);
    const switcher = app.find(node => node.props.className === 'document-view-switcher');
    const split = [...elements(switcher)].find(node => node.type === 'button' && node.props.title === messages.splitViewTitle);
    const chatLabel = app.find(node => node.props.className === 'chat-toggle-text');
    expect(split?.props.children).toBe(messages.splitView);
    expect(chatLabel?.props.children).toBe(messages.aiChat);
});


test('creates, saves and reopens literal PDF text without a provider and preserves saved Markdown', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('External requests blocked'); }));
    vi.stubGlobal('CustomEvent', Event);
    const text = '# Page one\n\nPage two with *literal* text';
    const escaped = '\\# Page one\n\nPage two with \\*literal\\* text';
    const selectPdf = name => act(() => app.find(node => node.type === Sidebar).props.onSelectPdf(name));
    const markdown = () => app.find(node => node.type === MarkdownViewer).props;

    await act(() => render(<AppEffects />, container));
    await selectPdf('selectable.pdf');
    await act(() => app.find(node => node.props.title === 'Markdown view').props.onClick());
    await vi.waitFor(() => expect(markdown().isLoadingPdf).toBe(false));
    extractText.mockResolvedValueOnce(text);
    await act(() => markdown().onUsePdfText());

    expect(extractText).toHaveBeenCalledExactlyOnceWith(new Uint8Array([1]), Infinity, { plainText: true });
    expect(markdown().markdown).toBe(escaped);
    await act(() => markdown().onSave());
    expect(saveOcrMarkdown).toHaveBeenCalledExactlyOnceWith('selectable.pdf', escaped);

    await selectPdf('scanned.pdf');
    await vi.waitFor(() => expect(markdown().isLoadingPdf).toBe(false));
    extractText.mockResolvedValueOnce('');
    await act(() => markdown().onUsePdfText());
    expect(markdown().pdfTextStatus).toBe('empty');
    expect(markdown().markdown).toBe('');

    getOcrMarkdown.mockResolvedValueOnce(escaped);
    await selectPdf('selectable.pdf');
    await vi.waitFor(() => expect(markdown().isLoadingPdf).toBe(false));
    await act(() => markdown().onUsePdfText());
    expect(markdown().markdown).toBe(escaped);
    expect(extractText).toHaveBeenCalledTimes(2);
    expect(ocrImagesToMarkdown).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
});
