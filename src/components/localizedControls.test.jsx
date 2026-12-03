import { expect, test, vi } from 'vitest';
import Chat from './Chat';
import MarkdownViewer from './MarkdownViewer';

vi.mock('../services/ai', () => ({ chatAi: vi.fn() }));
vi.mock('../services/storage', () => ({
    loadChatMessages: vi.fn(),
    saveChatMessages: vi.fn(),
    clearChatMessages: vi.fn(),
}));
vi.mock('preact/hooks', () => ({
    useState: initial => [Array.isArray(initial) ? [
        { role: 'assistant', content: 'Fixture reply' },
    ] : typeof initial === 'function' ? initial() : initial, vi.fn()],
    useEffect: vi.fn(),
    useMemo: calculate => calculate(),
    useRef: current => ({ current }),
}));

function* elements(node) {
    if (Array.isArray(node)) {
        for (const child of node) yield* elements(child);
    } else if (node?.props) {
        if (node.type?.name === 'SourceBadge') {
            yield* elements(node.type(node.props));
        } else if (typeof node.type === 'string') {
            yield node;
            yield* elements(node.props.children);
        }
    }
}

test.each([
    ['ja', 'コピー', 'PDF更新あり', '比較情報なし'],
    ['en', 'Copy', 'PDF updated', 'No comparison data'],
    ['zh-CN', '复制', 'PDF 已更新', '无对比信息'],
    ['zh-TW', '複製', 'PDF 已更新', '無比對資訊'],
])('%s localizes chat copy and Markdown source badges', (locale, copy, stale, unknown) => {
    const button = [...elements(Chat({ locale }))]
        .find(node => node.props.className === 'msg-copy-btn');
    expect(button.props['aria-label']).toBe(copy);
    expect(button.props.title).toBe(copy);

    const staleSource = { cid: 'markdown', sourcePdfCid: 'previous-pdf' };
    const unknownSource = { cid: 'markdown' };

    for (const [ocrSource, translationSource] of [
        [staleSource, unknownSource],
        [unknownSource, staleSource],
    ]) {
        const viewer = MarkdownViewer({
            locale,
            markdown: 'Fixture OCR',
            translatedMarkdown: 'Fixture translation',
            targetLanguage: 'en',
            targetLanguages: ['en'],
            currentPdfCid: 'current-pdf',
            ocrSource,
            translationSources: { en: translationSource },
        });
        const labels = [...elements(viewer)]
            .filter(node => node.props.className?.startsWith('source-freshness '))
            .map(node => node.props.children);
        expect(labels).toEqual(ocrSource === staleSource ? [unknown, stale] : [stale, unknown]);
    }
});
