import { render } from 'preact';
import { act } from 'preact/test-utils';
import { expect, test, vi } from 'vitest';
import { Document } from 'react-pdf';
import PdfViewer from './PdfViewer';
import { viewerMessages } from '../i18n/viewer.js';

vi.mock('react-pdf', () => ({
    Document: () => null,
    Page: () => null,
    pdfjs: { GlobalWorkerOptions: {} },
}));

function findNode(node, matches) {
    if (Array.isArray(node)) {
        for (const child of node) {
            const found = findNode(child, matches);
            if (found) return found;
        }
        return null;
    }
    if (!node?.props) return null;
    if (matches(node)) return node;
    return typeof node.type === 'string' ? findNode(node.props.children, matches) : null;
}

test('navigates from the PDF pane and restores each PDF’s saved page after a reload', async () => {
    const container = {};
    const savedPages = new Map();
    const messages = viewerMessages('en');
    const scroll = {
        scrollTop: 0,
        clientTop: 0,
        getBoundingClientRect: () => ({ top: 0 }),
        querySelector(selector) {
            const pageNumber = Number(selector.match(/"(\d+)"/)?.[1] ?? 1);
            if (pageNumber < 1 || pageNumber > 5) return null;
            return {
                querySelector: () => null,
                getBoundingClientRect: () => ({ top: (pageNumber - 1) * 800 - this.scrollTop }),
            };
        },
    };
    let content;

    function ViewerContent(props) {
        const viewer = PdfViewer({ locale: 'en', ...props });
        content = viewer.type(viewer.props);
        const pages = findNode(content, node => node.props.className === 'pdf-pages-scroll');
        if (pages) pages.ref.current = scroll;
        return null;
    }

    async function open(pdfData, resumeLastPage = false) {
        await act(() => render(null, container));
        scroll.scrollTop = 0;
        await act(() => render(<ViewerContent pdfData={pdfData} resumeLastPage={resumeLastPage} />, container));
        const document = findNode(content, node => node.type === Document);
        await act(() => document.props.onLoadSuccess({
            numPages: 5,
            getPage: async () => ({ getViewport: () => ({ width: 600 }) }),
        }));
    }

    async function nextPage() {
        const next = findNode(content, node => node.props.title === messages.pdfNextPage);
        await act(() => next.props.onClick());
    }

    async function enterPage(value) {
        const input = findNode(content, node => node.type === 'input' && node.props.type === 'number');
        expect(input.props.min).toBe(1);
        expect(input.props.max).toBe(5);
        const currentTarget = { value: String(value), valueAsNumber: value };
        await act(() => input.props.onKeyDown({ key: 'Enter', currentTarget, preventDefault() {} }));
        return currentTarget.value;
    }

    vi.stubGlobal('window', new EventTarget());
    vi.stubGlobal('document', {});
    vi.stubGlobal('ResizeObserver', class {
        observe() {}
        disconnect() {}
    });
    vi.stubGlobal('localStorage', {
        getItem: key => savedPages.get(key) ?? null,
        setItem: (key, value) => savedPages.set(key, value),
    });
    try {
        const first = new Uint8Array([1]);
        const second = new Uint8Array([2]);
        await open(first);
        const outsidePageDown = Object.assign(new Event('keydown', { cancelable: true }), { key: 'PageDown' });
        window.dispatchEvent(outsidePageDown);
        expect(outsidePageDown.defaultPrevented).toBe(false);
        expect(scroll.scrollTop).toBe(0);

        const pages = findNode(content, node => node.props.className === 'pdf-pages-scroll');
        expect(pages.props.tabIndex).toBe(0);
        const insidePageDown = { key: 'PageDown', preventDefault: vi.fn() };
        await act(() => content.props.onKeyDown(insidePageDown));
        expect(insidePageDown.preventDefault).toHaveBeenCalledOnce();
        expect(scroll.scrollTop).toBe(800);

        expect(await enterPage(99)).toBe('5');
        expect(scroll.scrollTop).toBe(3200);
        expect(await enterPage(-9)).toBe('1');
        expect(scroll.scrollTop).toBe(0);
        expect(await enterPage(4)).toBe('4');
        expect(scroll.scrollTop).toBe(2400);
        await open(first, true);
        expect(scroll.scrollTop).toBe(2400);

        await open(second, true);
        expect(scroll.scrollTop).toBe(0);
        await nextPage();
        await open(second, true);
        expect(scroll.scrollTop).toBe(800);

        await open(first, true);
        expect(scroll.scrollTop).toBe(2400);
        await open(first);
        expect(scroll.scrollTop).toBe(0);
    } finally {
        await act(() => render(null, container));
        vi.unstubAllGlobals();
    }
});

test.each([
    ['invalid', new Uint8Array([1])],
    ['empty', new Uint8Array(0)],
])('offers Retry and Open another PDF when an %s file fails to load', async (_fixture, pdfData) => {
    const container = {};
    const messages = viewerMessages('en');
    const onOpenPdf = vi.fn();
    let content;

    function ViewerContent() {
        const viewer = PdfViewer({ locale: 'en', pdfData, onOpenPdf });
        content = viewer.type(viewer.props);
        return null;
    }

    const findDocument = () => findNode(content, node => node.type === Document);
    const findButton = text => findNode(content, node => node.type === 'button' && node.props.children === text);

    vi.stubGlobal('window', new EventTarget());
    vi.stubGlobal('document', {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
        await act(() => render(<ViewerContent />, container));
        const firstDocument = findDocument();
        expect(firstDocument).toBeTruthy();
        expect(findButton(messages.pdfRetry)).toBeNull();

        await act(() => firstDocument.props.onLoadError(new Error('broken PDF')));
        expect(findDocument()).toBeNull();
        expect(findNode(content, node => node.props.role === 'alert' && node.type === 'div')).toBeTruthy();
        const retry = findButton(messages.pdfRetry);
        const openAnother = findButton(messages.openAnotherPdf);
        expect(retry).toBeTruthy();
        expect(openAnother).toBeTruthy();

        openAnother.props.onClick();
        expect(onOpenPdf).toHaveBeenCalledTimes(1);

        await act(() => retry.props.onClick());
        const retriedDocument = findDocument();
        expect(retriedDocument).toBeTruthy();
        expect(retriedDocument.key).not.toBe(firstDocument.key);
        expect(findButton(messages.pdfRetry)).toBeNull();
    } finally {
        await act(() => render(null, container));
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    }
});

test.each(['ja', 'en', 'zh-CN', 'zh-TW'])('localizes the page input and shows PDF shortcut hints in %s', async (locale) => {
    const container = {};
    const pdfData = new Uint8Array([1]);
    const messages = viewerMessages(locale);
    let buttons;
    let content;

    // Inspect the viewer's rendered toolbar with real hooks and no browser DOM.
    function ViewerControls() {
        const viewer = PdfViewer({ locale, pdfData });
        content = viewer.type(viewer.props);
        const toolbar = content.props.children[0];
        buttons = toolbar?.props?.children[1]?.props.children.filter(node => node.type === 'button');
        return null;
    }

    vi.stubGlobal('window', new EventTarget());
    vi.stubGlobal('document', {});
    try {
        await act(() => render(<ViewerControls />, container));
        const document = findNode(content, node => node.type === Document);
        await act(() => document.props.onLoadSuccess({
            numPages: 5,
            getPage: async () => ({ getViewport: () => ({ width: 600 }) }),
        }));
        const input = findNode(content, node => node.type === 'input' && node.props.type === 'number');
        expect(input.props['aria-label']).toBeTruthy();
        expect(input.props['aria-label']).toBe(messages.pdfGoToPage);
        expect(buttons.filter(button => button.props['aria-keyshortcuts']).map(button => [
            button.props.title,
            button.props['aria-keyshortcuts'],
        ])).toEqual([
            [messages.pdfZoomOut, 'Control+- Meta+-'],
            [messages.pdfZoomIn, 'Control+= Meta+= Control+plus Meta+plus'],
            [messages.pdfFitWidth, 'F'],
            [messages.pdfPreviousPage, 'PageUp'],
            [messages.pdfNextPage, 'PageDown'],
        ]);
    } finally {
        await act(() => render(null, container));
        vi.unstubAllGlobals();
    }
});
