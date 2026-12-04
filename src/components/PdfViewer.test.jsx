import { render } from 'preact';
import { act } from 'preact/test-utils';
import { expect, test, vi } from 'vitest';
import PdfViewer from './PdfViewer';
import { viewerMessages } from '../i18n/viewer.js';

vi.mock('react-pdf', () => ({
    Document: () => null,
    Page: () => null,
    pdfjs: { GlobalWorkerOptions: {} },
}));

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
