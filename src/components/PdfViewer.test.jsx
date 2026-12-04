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

test.each(['ja', 'en', 'zh-CN', 'zh-TW'])('shows PDF shortcut hints in %s', async (locale) => {
    const container = {};
    const pdfData = new Uint8Array([1]);
    const messages = viewerMessages(locale);
    let buttons;

    // Inspect the viewer's rendered toolbar with real hooks and no browser DOM.
    function ViewerControls() {
        const viewer = PdfViewer({ locale, pdfData });
        const content = viewer.type(viewer.props);
        const toolbar = content.props.children[0];
        buttons = toolbar?.props?.children[1]?.props.children.filter(node => node.type === 'button');
        return null;
    }

    vi.stubGlobal('window', new EventTarget());
    vi.stubGlobal('document', {});
    try {
        await act(() => render(<ViewerControls />, container));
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
