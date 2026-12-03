import { toChildArray } from 'preact';
import { expect, test, vi } from 'vitest';
import { FileBrowser } from './FileBrowser';

vi.mock('../../services/storage', () => ({}));
vi.mock('preact/hooks', () => ({
    useState: initial => [initial, vi.fn()],
    useEffect: vi.fn(),
    useMemo: calculate => calculate(),
    useRef: current => ({ current }),
}));

function findElement(node, type, label) {
    if (node?.type === type && node.props.children === label) return node;
    for (const child of toChildArray(node?.props?.children)) {
        const match = findElement(child, type, label);
        if (match) return match;
    }
}

test.each([
    ['en', 'PDFs you open will appear here.', 'Open a PDF', 'Try a sample PDF'],
    ['ja', '開いたPDFはここに表示されます。', 'PDFを開く', 'サンプルPDFを試す'],
])('shows localized empty file browser actions in %s', (locale, message, open, sample) => {
    const onOpenPdf = vi.fn();
    const onTrySamplePdf = vi.fn();
    const props = { locale, customFolders: [], onOpenPdf, onTrySamplePdf };
    const empty = FileBrowser({ ...props, pdfs: [] });

    expect(findElement(empty, 'p', message)).toBeDefined();
    findElement(empty, 'button', open).props.onClick();
    expect(onOpenPdf).toHaveBeenCalledTimes(1);
    expect(onTrySamplePdf).not.toHaveBeenCalled();

    findElement(empty, 'button', sample).props.onClick();
    expect(onTrySamplePdf).toHaveBeenCalledTimes(1);
    expect(onOpenPdf).toHaveBeenCalledTimes(1);

    const populated = FileBrowser({ ...props, pdfs: [{ name: 'fixture.pdf' }] });
    expect(findElement(populated, 'p', message)).toBeUndefined();
    expect(findElement(populated, 'button', open)).toBeUndefined();
    expect(findElement(populated, 'button', sample)).toBeUndefined();
});
