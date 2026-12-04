import { render, toChildArray } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, expect, test, vi } from 'vitest';
import MarkdownViewer from './MarkdownViewer';
import { viewerMessages } from '../i18n/viewer';

const modeKey = 'tc-pdf-markdown-mode';
const scaleKey = 'tc-pdf-markdown-font-scale';

function findNode(node, matches) {
    if (node?.props && matches(node)) return node;
    if (node?.type?.name === 'SourceBadge') return findNode(node.type(node.props), matches);
    for (const child of toChildArray(node?.props?.children)) {
        const control = findNode(child, matches);
        if (control) return control;
    }
}

function findControl(node, title) {
    return findNode(node, candidate => candidate.props.title === title);
}

function mountViewer(preferences) {
    vi.stubGlobal('document', {});
    vi.stubGlobal('localStorage', {
        getItem: key => preferences.get(key) ?? null,
        setItem: (key, value) => preferences.set(key, value),
    });
    const container = {};
    let view;
    // Mount with real hooks and inspect the controls without a browser DOM.
    function ViewerControls({ modeRequest, viewerProps }) {
        view = MarkdownViewer({ markdown: 'Fixture OCR', modeRequest, ...viewerProps });
        return null;
    }
    return {
        render: (modeRequest, viewerProps) => act(() => render(<ViewerControls modeRequest={modeRequest} viewerProps={viewerProps} />, container)),
        find: matches => findNode(view, matches),
        unmount: () => act(() => render(null, container)),
        control: title => findControl(view, title).props,
        scale: () => toChildArray(findControl(view, 'Reset text size').props.children).join(''),
    };
}

afterEach(() => vi.unstubAllGlobals());

test.each(['en', 'ja', 'zh-CN', 'zh-TW'])('%s regenerates stale OCR Markdown', async (locale) => {
    const viewer = mountViewer(new Map());
    const onRunOcr = vi.fn();
    const props = {
        locale, hasPdf: true, isLoadingPdf: false, onRunOcr, currentPdfCid: 'current-pdf',
        ocrSource: { cid: 'markdown', sourcePdfCid: 'previous-pdf' },
    };
    const action = () => viewer.find(node => node.type === 'button' && node.props.children === viewerMessages(locale).regenerateSource);

    await viewer.render(undefined, props);
    expect(action().props.disabled).toBe(false);
    await act(() => action().props.onClick());
    expect(onRunOcr).toHaveBeenCalledTimes(1);

    await viewer.render(undefined, { ...props, isRunning: true });
    expect(action().props.disabled).toBe(true);

    await viewer.render(undefined, { ...props, currentPdfCid: 'previous-pdf' });
    expect(action()).toBeUndefined();

    await viewer.render(undefined, { ...props, ocrSource: { cid: 'markdown' } });
    expect(action()).toBeUndefined();
    await viewer.unmount();
});

test('regenerates a stale translation from current Markdown', async () => {
    const viewer = mountViewer(new Map());
    const onTranslate = vi.fn();
    const props = {
        locale: 'en', onTranslate, targetLanguage: '日本語', currentPdfCid: 'current-pdf',
        ocrSource: { cid: 'markdown', sourcePdfCid: 'current-pdf' },
        translationSources: { 日本語: { cid: 'translation', sourcePdfCid: 'previous-pdf' } },
    };
    const action = () => viewer.find(node => node.type === 'button' && node.props.children === 'Regenerate');

    await viewer.render(undefined, props);
    expect(action().props.disabled).toBe(false);
    await act(() => action().props.onClick());
    expect(onTranslate).toHaveBeenCalledWith('日本語', { force: true });

    await viewer.render(undefined, { ...props, ocrSource: { cid: 'markdown', sourcePdfCid: 'previous-pdf' } });
    expect(action().props.disabled).toBe(true);
    await viewer.unmount();
});

test('restores the Markdown text size and view mode after remounting', async () => {
    const viewer = mountViewer(new Map());
    await viewer.render();
    await act(() => viewer.control('Larger text').onClick());
    await act(() => viewer.control('Source').onClick());
    await viewer.unmount();

    await viewer.render();
    expect(viewer.scale()).toBe('110%');
    expect(viewer.control('Source').className).toBe('active');

    await viewer.render({ mode: 'translation', id: 1 });
    expect(viewer.control('Translation').className).toBe('active');
    await viewer.unmount();
});

test.each([
    ['invalid', '100%'],
    ['20', '70%'],
    ['200', '180%'],
])('validates stored preferences with text size %s', async (scale, expected) => {
    const viewer = mountViewer(new Map([[modeKey, 'invalid'], [scaleKey, scale]]));
    await viewer.render();
    expect(viewer.scale()).toBe(expected);
    expect(viewer.control('Preview').className).toBe('active');
    await viewer.unmount();
});

test.each([
    ['en', 'English'],
    ['ja', '日本語'],
    ['zh', '简体中文'],
    ['zh-CN', '简体中文'],
    ['zh-TW', '繁體中文'],
])('defaults the translation target to the %s UI language', async (locale, expected) => {
    vi.stubGlobal('document', {});
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {} });
    const container = {};
    let view;
    function Harness() {
        view = MarkdownViewer({ markdown: 'Fixture OCR', locale });
        return null;
    }
    await act(() => render(<Harness />, container));
    const select = findControl(view, 'Translation language').props;
    expect(select.value).toBe(expected);
    expect(toChildArray(select.children).map(option => option.props.value))
        .toEqual(['日本語', 'English', '简体中文', '繁體中文']);
    await act(() => render(null, container));
});

test.each(['en', 'ja', 'zh-CN', 'zh-TW'])('%s offers PDF text and shows OCR guidance for scans', async (locale) => {
    const messages = viewerMessages(locale);
    const viewer = mountViewer(new Map());
    const onRunOcr = vi.fn();
    const onUsePdfText = vi.fn();
    const props = { locale, hasPdf: true, markdown: '', isRunning: false, onRunOcr, onUsePdfText };
    const emptyState = () => viewer.find(node => node.props.className === 'markdown-empty-state');
    const action = () => findNode(emptyState(), node => node.type === 'button');

    await viewer.render(undefined, props);
    expect(findNode(emptyState(), node => node.type === 'p').props.children).toBe(messages.emptyMarkdown);
    expect(toChildArray(action().props.children)).toContain(messages.usePdfText);
    await act(() => action().props.onClick());
    expect(onUsePdfText).toHaveBeenCalledTimes(1);

    await viewer.render(undefined, { ...props, pdfTextStatus: 'empty' });
    expect(findNode(emptyState(), node => node.type === 'p').props.children).toBe(messages.pdfTextNeedsOcr);
    expect(toChildArray(action().props.children)).toContain(messages.runOcr);
    expect(action().props.disabled).toBe(false);
    await act(() => action().props.onClick());
    expect(onRunOcr).toHaveBeenCalledTimes(1);

    await viewer.render(undefined, { ...props, isRunning: true });
    expect(action().props.disabled).toBe(true);

    await viewer.render(undefined, { ...props, markdown: '# Extracted text' });
    expect(emptyState()).toBeUndefined();
    const document = viewer.find(node => node.props.className === 'markdown-document markdown-body');
    expect(document.props.dangerouslySetInnerHTML.__html).toContain('<h1>Extracted text</h1>');
    await viewer.unmount();
});
