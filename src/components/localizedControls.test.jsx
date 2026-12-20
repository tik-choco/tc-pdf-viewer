import { Fragment } from 'preact';
import { expect, test, vi } from 'vitest';
import { useRef, useState } from 'preact/hooks';
import { viewerMessages } from '../i18n/viewer';
import { chatAi } from '../services/ai';
import { clearChatMessages, saveChatMessages } from '../services/storage';
import Chat from './Chat';
import MarkdownViewer from './MarkdownViewer';
import Sidebar from './Sidebar';
import { SyncPanel } from './SyncPanel';
import { FileBrowser } from './sidebar/FileBrowser';

vi.mock('../services/ai', () => ({ chatAi: vi.fn() }));
vi.mock('@tik-choco/mistvault', () => ({ consumeVaultLink: () => null }));
vi.mock('./sidebar/SettingsPanel', () => ({ SettingsPanel: () => null }));
vi.mock('../hooks/useTheme', () => ({ useTheme: () => ({ theme: 'light', toggleTheme: () => {} }) }));
vi.mock('../services/storage', () => ({
    loadChatMessages: vi.fn(),
    saveChatMessages: vi.fn(),
    clearChatMessages: vi.fn(),
}));
vi.mock('preact/hooks', () => ({
    useState: vi.fn(initial => [Array.isArray(initial) ? [
        { role: 'assistant', content: 'Fixture reply' },
    ] : typeof initial === 'function' ? initial() : initial, vi.fn()]),
    useEffect: vi.fn(),
    useMemo: calculate => calculate(),
    useRef: vi.fn(current => ({ current })),
}));

function* elements(node) {
    if (Array.isArray(node)) {
        for (const child of node) yield* elements(child);
    } else if (node?.props) {
        if (node.type?.name === 'SourceBadge' || node.type?.name === 'FolderGroup') {
            yield* elements(node.type(node.props));
        } else if (node.type === Fragment || typeof node.type === 'string') {
            yield node;
            yield* elements(node.props.children);
        }
    }
}

test.each([
    ['ja', '新規フォルダ', 'ドキュメントについて質問できます！'],
    ['en', 'New folder', 'You can ask questions about this document!'],
    ['zh-CN', '新建文件夹', '你可以就这份文档提问！'],
    ['zh-TW', '新增資料夾', '你可以針對這份文件提問！'],
])('%s localizes the new-folder button and empty-chat prompt', (locale, newFolder, chatPrompt) => {
    const button = [...elements(FileBrowser({ locale, pdfs: [], customFolders: [] }))]
        .find(node => node.props.className === 'new-folder-top-btn');
    expect([...elements(button)].find(node => node.type === 'span')?.props.children).toBe(newFolder);

    vi.mocked(useState).mockReturnValueOnce([[], vi.fn()]);
    const welcome = [...elements(Chat({ locale, isOpen: true, hasPdf: true }))]
        .find(node => node.props.className === 'chat-welcome');
    expect([...elements(welcome)].find(node => node.type === 'p')?.props.children).toBe(chatPrompt);
});

test.each([
    ['ja', 'コピー', 'PDF更新あり', '比較情報なし'],
    ['en', 'Copy', 'PDF updated', 'No comparison data'],
    ['zh-CN', '复制', 'PDF 已更新', '无对比信息'],
    ['zh-TW', '複製', 'PDF 已更新', '無比對資訊'],
])('%s localizes chat copy and Markdown source badges', (locale, copy, stale, unknown) => {
    const button = [...elements(Chat({ locale, hasPdf: true }))]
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

test.each([
    ['ja', 'このドキュメントを要約して', '重要なポイントを挙げて'],
    ['en', 'Summarize this document', 'List the key points'],
    ['zh-CN', '总结这份文档', '列出要点'],
    ['zh-TW', '摘要這份文件', '列出重點'],
])('%s sends a localized starter question from an empty chat', async (locale, summary, keyPoints) => {
    const currentPdfName = 'fixture.pdf';
    const props = { requireAiModel: () => true, isOpen: true, locale, currentPdfName, pdfContent: 'Fixture document text' };
    const starterButtons = hasPdf => [...elements(Chat({ ...props, hasPdf }))]
        .filter(node => node.type === 'button' && [summary, keyPoints].includes(node.props.children));

    expect(starterButtons(true)).toHaveLength(0); // Restored history exists.

    vi.mocked(useState).mockReturnValueOnce([[], vi.fn()]);
    expect(starterButtons(true)).toHaveLength(0); // History is still loading.

    vi.mocked(useState)
        .mockReturnValueOnce([[], vi.fn()])
        .mockReturnValueOnce([currentPdfName, vi.fn()]);
    expect(starterButtons(false)).toHaveLength(0);

    vi.mocked(useState)
        .mockReturnValueOnce([[], vi.fn()])
        .mockReturnValueOnce([currentPdfName, vi.fn()]);
    const buttons = starterButtons(true);
    expect(buttons.map(button => button.props.children)).toEqual([summary, keyPoints]);

    vi.mocked(chatAi).mockClear().mockResolvedValue('Fixture reply');
    vi.mocked(saveChatMessages).mockResolvedValue(undefined);
    await buttons[0].props.onClick();
    expect(chatAi).toHaveBeenCalledExactlyOnceWith(
        [expect.objectContaining({ role: 'system', content: expect.stringContaining(props.pdfContent) }),
            { role: 'user', content: summary }],
        'chat',
        expect.objectContaining({ stream: true }),
    );
});

test.each([
    ['ja', 'kono'],
    ['zh-CN', 'zongjie'],
])('%s confirms composed chat text before sending it', (locale, draft) => {
    const confirmed = viewerMessages(locale).chatStarterSummary;
    let input = draft;
    const renderTextarea = () => {
        vi.mocked(useState)
            .mockReturnValueOnce([[], vi.fn()])
            .mockReturnValueOnce([null, vi.fn()])
            .mockReturnValueOnce([input, value => { input = value; }]);
        return [...elements(Chat({ requireAiModel: () => true, isOpen: true, hasPdf: true, locale }))]
            .find(node => node.type === 'textarea').props;
    };
    vi.mocked(chatAi).mockClear().mockResolvedValue('Fixture reply');

    for (const modifiers of [{ isComposing: true }, { isComposing: false, keyCode: 229 }]) {
        const enter = { key: 'Enter', ...modifiers, preventDefault: vi.fn() };
        renderTextarea().onKeyDown(enter);
        expect(enter.preventDefault).not.toHaveBeenCalled();
        expect(renderTextarea().value).toBe(draft);
        expect(chatAi).not.toHaveBeenCalled();
    }

    renderTextarea().onInput({ target: { value: confirmed } });
    const shiftEnter = { key: 'Enter', shiftKey: true, preventDefault: vi.fn() };
    renderTextarea().onKeyDown(shiftEnter);
    expect(shiftEnter.preventDefault).not.toHaveBeenCalled();
    expect(chatAi).not.toHaveBeenCalled();

    renderTextarea().onInput({ target: { value: `${confirmed}\n` } });
    const enter = { key: 'Enter', preventDefault: vi.fn() };
    renderTextarea().onKeyDown(enter);
    expect(enter.preventDefault).toHaveBeenCalledOnce();
    expect(chatAi).toHaveBeenCalledOnce();
    expect(chatAi.mock.lastCall[0].at(-1)).toEqual({ role: 'user', content: `${confirmed}\n` });
    expect(renderTextarea().value).toBe('');
});

test('stops a pending chat stream and can send another question', async () => {
    const state = [[], 'fixture.pdf', 'First question', false];
    const refs = [{ current: null }, { current: true }, { current: 0 }, { current: null }];
    const render = () => {
        state.forEach((value, index) => {
            vi.mocked(useState).mockReturnValueOnce([value, update => {
                state[index] = typeof update === 'function' ? update(state[index]) : update;
            }]);
        });
        refs.forEach(ref => vi.mocked(useRef).mockReturnValueOnce(ref));
        return [...elements(Chat({
            requireAiModel: () => true, isOpen: true, hasPdf: true, locale: 'en', currentPdfName: 'fixture.pdf',
        }))];
    };
    let stream;
    vi.mocked(chatAi).mockReset()
        .mockImplementationOnce((_messages, _task, options) => {
            stream = options;
            return new Promise(() => {});
        })
        .mockResolvedValueOnce('Second reply');
    vi.mocked(saveChatMessages).mockReset().mockResolvedValue(undefined);

    const enter = { key: 'Enter', preventDefault: vi.fn() };
    render().find(node => node.type === 'textarea').props.onKeyDown(enter);
    stream.onDelta('Partial reply', 'Partial reply');
    const stop = render().find(node => node.props['aria-label'] === 'Stop');
    expect(stop.props.type).toBe('button');
    stop.props.onClick();
    stream.onDelta('Late text', 'Partial reply Late text');
    await vi.waitFor(() => expect(render().some(node => node.props['aria-label'] === 'Stop')).toBe(false));

    const stoppedChat = render();
    expect(stream.signal.aborted).toBe(true);
    expect(stoppedChat.some(node => node.props.className === 'chat-message assistant loading')).toBe(false);
    expect(stoppedChat.some(node => node.props.children === 'Response stopped')).toBe(true);
    expect(saveChatMessages).toHaveBeenLastCalledWith('fixture.pdf', [
        { role: 'user', content: 'First question' },
        { role: 'assistant', content: 'Partial reply', stopped: true },
    ]);

    stoppedChat.find(node => node.type === 'textarea').props.onInput({ target: { value: 'Rephrased question' } });
    const ready = render();
    expect(ready.find(node => node.props['aria-label'] === 'Send message').props.disabled).toBe(false);
    ready.find(node => node.type === 'textarea').props.onKeyDown(enter);
    await vi.waitFor(() => expect(render().some(node => node.props['aria-label'] === 'Send message')).toBe(true));
    expect(chatAi).toHaveBeenCalledTimes(2);
    expect(chatAi.mock.lastCall[0].slice(-2)).toEqual([
        { role: 'assistant', content: 'Partial reply' },
        { role: 'user', content: 'Rephrased question' },
    ]);
});

test.each([
    ['en', 'Clear chat history', 'Chat cleared', 'Undo'],
    ['ja', '履歴を削除', 'チャットを消去しました', '元に戻す'],
])('%s undoes clearing the chat and restores the saved history', (locale, clearLabel, clearedLabel, undoLabel) => {
    const saved = [
        { role: 'user', content: 'What is this?' },
        { role: 'assistant', content: 'A fixture.' },
    ];
    const state = [saved, 'fixture.pdf', '', false, null];
    const render = () => {
        state.forEach((value, index) => {
            vi.mocked(useState).mockReturnValueOnce([value, update => {
                state[index] = typeof update === 'function' ? update(state[index]) : update;
            }]);
        });
        return [...elements(Chat({ isOpen: true, hasPdf: true, locale, currentPdfName: 'fixture.pdf' }))];
    };
    vi.mocked(clearChatMessages).mockReset().mockResolvedValue(undefined);
    vi.mocked(saveChatMessages).mockReset().mockResolvedValue(undefined);

    const clear = render().find(node => node.props.className === 'clear-chat-btn');
    expect(clear.props['aria-label']).toBe(clearLabel);
    clear.props.onClick();
    expect(state[0]).toEqual([]);
    expect(clearChatMessages).toHaveBeenCalledExactlyOnceWith('fixture.pdf');

    const bar = render().find(node => node.props.className === 'chat-undo-bar');
    expect(bar.props.role).toBe('status');
    const barNodes = [...elements(bar)];
    expect(barNodes.find(node => node.type === 'span').props.children).toBe(clearedLabel);
    const undo = barNodes.find(node => node.type === 'button');
    expect(undo.props.children).toBe(undoLabel);
    undo.props.onClick();

    expect(state[0]).toEqual(saved);
    expect(saveChatMessages).toHaveBeenCalledExactlyOnceWith('fixture.pdf', saved);
    expect(render().some(node => node.props.className === 'chat-undo-bar')).toBe(false);
});

test.each(['ja', 'zh-CN', 'zh-TW'])('%s localizes the view-mode labels and default folder', (locale) => {
    const { splitView, splitViewTitle, aiChat, defaultFolder } = viewerMessages(locale);
    for (const label of [splitView, splitViewTitle, aiChat]) {
        expect(label).not.toMatch(/Split|AI Chat/i);
    }

    const sidebar = [...elements(FileBrowser({ locale, pdfs: [], customFolders: ['Default', 'Custom'] }))];
    const folderNames = sidebar.filter(node => node.props.className === 'folder-info')
        .map(folder => [...elements(folder)].find(node => node.type === 'span')?.props.children);
    expect(folderNames).toEqual([defaultFolder, 'Custom']);
    expect(folderNames).not.toContain('Default');
});

test.each([
    ['ja', '同期設定', '同期を開始', '同期を終了'],
    ['en', 'Sync settings', 'Start sync', 'Stop sync'],
    ['zh-CN', '同步设置', '开始同步', '停止同步'],
    ['zh-TW', '同步設定', '開始同步', '停止同步'],
])('%s localizes the sync entry and panel', (locale, entry, start, stop) => {
    const onOpenSync = vi.fn();
    const entryButton = [...elements(Sidebar({ locale, onOpenSync }))]
        .find(node => node.props.onClick === onOpenSync);
    expect(entryButton.props.title).toBe(entry);

    const messages = viewerMessages(locale);
    const onStartSync = vi.fn();
    const onDisconnect = vi.fn();
    const render = props => [...elements(SyncPanel({ open: true, locale, peerCount: 2, onStartSync, onDisconnect, ...props }))];
    const text = nodes => JSON.stringify(nodes.map(node => [node.props.children, node.props.title, node.props['aria-label'], node.props.placeholder, node.props.value]));

    const idle = render({ status: 'idle' });
    expect([idle.find(node => node.props.onClick === onStartSync).props.children].flat()).toContain(start);
    expect([idle.find(node => node.props.className === 'hint').props.children].flat().join(''))
        .toBe(`${messages.syncHintStart} ${messages.syncHintShare}`);

    const connected = render({ status: 'connected', roomId: 'fixture-room' });
    expect([connected.find(node => node.props.onClick === onDisconnect).props.children].flat()).toContain(stop);
    expect(text(connected)).toContain(messages.syncPeerCount.replace('{count}', '2'));

    if (locale === 'en') {
        for (const nodes of [idle, connected, render({ status: 'connecting' }), render({ status: 'error' })]) {
            expect(text(nodes)).not.toMatch(/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u);
        }
    }
});
