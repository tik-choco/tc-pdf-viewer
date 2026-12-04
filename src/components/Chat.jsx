import { useState, useRef, useEffect } from 'preact/hooks';
import { Send, Trash2, Bot, Loader2, Copy, Square } from 'lucide-preact';
import { chatAi } from '../services/ai';
import { renderMarkdown } from '../utils/markdown';
import { loadChatMessages, saveChatMessages, clearChatMessages } from '../services/storage';
import { aiMessages } from '../i18n/ai.js';
import { viewerMessages } from '../i18n/viewer.js';
import { APPLIED_EVENT } from '../lib/vault/tracking.js';

/** How close to the bottom still counts as "following the stream". */
const STICK_THRESHOLD_PX = 32;
/** How long the "Chat cleared · Undo" bar stays available. */
const UNDO_CLEAR_MS = 6000;

export default function Chat({ requireAiModel, showAiSetupNotice, onOpenAiSettings, isOpen, locale, lastExplainedText, currentPdfName, hasPdf, onOpenPdf, onTrySamplePdf, isOpeningPdf, pdfContent, ocrMarkdown, onResizerMouseDown, isResizing }) {
    const { copy, sendMessage, chatStop, chatStopped, chatOpenPdfPrompt, openPdfFile, trySamplePdf, chatEmptyPrompt, chatStarterSummary, chatStarterKeyPoints, clearChatHistory, chatCleared, chatUndo } = viewerMessages(locale);
    const { chatSetup, settingsTitle } = aiMessages(locale);
    const [messages, setMessages] = useState([]);
    const [historyPdfName, setHistoryPdfName] = useState(null);
    const [input, setInput] = useState('');
    const [isLoading, setIsLoading] = useState(false);
    // Snapshot of the conversation that was just cleared, kept so it can be undone.
    const [cleared, setCleared] = useState(null);
    const scrollRef = useRef(null);
    const stickToBottomRef = useRef(true);
    const chatRevisionRef = useRef(0);
    const requestRef = useRef(null);

    useEffect(() => {
        if (!cleared) return;
        const timer = setTimeout(() => setCleared(null), UNDO_CLEAR_MS);
        return () => clearTimeout(timer);
    }, [cleared]);

    useEffect(() => {
        let cancelled = false;
        stickToBottomRef.current = true;
        setCleared(null);
        if (currentPdfName) {
            loadChatMessages(currentPdfName).then((saved) => {
                if (!cancelled) {
                    setMessages(saved);
                    setHistoryPdfName(currentPdfName);
                }
            });
        } else {
            setHistoryPdfName(null);
            setMessages([]);
        }
        return () => {
            cancelled = true;
        };
    }, [currentPdfName]);

    useEffect(() => {
        let active = true;
        const refresh = () => {
            const revision = chatRevisionRef.current;
            if (currentPdfName && !requestRef.current) loadChatMessages(currentPdfName).then(saved => {
                if (active && !requestRef.current && revision === chatRevisionRef.current) setMessages(saved);
            });
        };
        window.addEventListener(APPLIED_EVENT, refresh);
        return () => { active = false; window.removeEventListener(APPLIED_EVENT, refresh); };
    }, [currentPdfName]);

    // Auto-scroll follows the stream only while the view is parked at the
    // bottom. Scrolling up to re-read something detaches it until the user
    // comes back down (or sends the next message).
    const handleScroll = () => {
        const el = scrollRef.current;
        if (!el) return;
        stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= STICK_THRESHOLD_PX;
    };

    useEffect(() => {
        if (!stickToBottomRef.current) return;
        if (scrollRef.current) {
            scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
        }
    }, [messages, isLoading]);

    const handleSend = async (prompt) => {
        if (!prompt.trim() || requestRef.current || !requireAiModel('chat')) return;
        chatRevisionRef.current += 1;
        const controller = new AbortController();
        const { signal } = controller;
        requestRef.current = controller;
        // A new conversation replaces the cleared one; undoing would overwrite it.
        setCleared(null);

        // Sending is an explicit "show me what comes next" gesture.
        stickToBottomRef.current = true;

        const userMsg = { role: 'user', content: prompt };
        const newMessages = [...messages, userMsg];
        setMessages(newMessages);
        if (currentPdfName) saveChatMessages(currentPdfName, newMessages).catch((err) => console.warn('failed to save chat message', err));
        setInput('');
        setIsLoading(true);

        try {
            const contextMsg = lastExplainedText ?
                `Context: Current term being explained: "${lastExplainedText}"\n\n` : '';

            const documentContext = ocrMarkdown?.trim()
                ? `OCR Markdown (full document):\n${ocrMarkdown}\n\n`
                : (pdfContent ? `PDF Content Digest (first 10 pages):\n${pdfContent.substring(0, 6000)}\n\n` : '');

            const systemPrompt = {
                role: 'system',
                content: `You are a professional PDF analysis assistant. You are discussing a document named "${currentPdfName}".\n${documentContext}${contextMsg}Using the provided document context and term context, provide highly accurate, professional, and concise answers based on the actual document contents. If the user asks about something not in the provided text, state what you can see while offering general knowledge based on the topic.`
            };

            const assistantIndex = newMessages.length;
            setMessages([...newMessages, { role: 'assistant', content: '' }]);

            let partial = '';
            const stopped = new Promise(resolve => {
                signal.addEventListener('abort', () => resolve(partial), { once: true });
            });
            const requestMessages = newMessages
                .filter(message => !message.stopped || message.content)
                .map(({ role, content }) => ({ role, content }));
            const request = chatAi([systemPrompt, ...requestMessages], 'chat', {
                signal,
                stream: true,
                timeoutMs: 120000,
                onDelta: (_delta, content) => {
                    if (signal.aborted) return;
                    partial = content;
                    setMessages(current => {
                        const next = [...current];
                        next[assistantIndex] = { role: 'assistant', content };
                        return next;
                    });
                }
            });
            const response = await Promise.race([stopped, request]);
            const reply = signal.aborted
                ? { role: 'assistant', content: partial, stopped: true }
                : { role: 'assistant', content: response };
            const finalMessages = [...newMessages, reply];
            setMessages(finalMessages);
            if (currentPdfName) saveChatMessages(currentPdfName, finalMessages).catch((err) => console.warn('failed to save chat message', err));
        } catch (err) {
            const errMessages = [...newMessages, { role: 'assistant', content: 'エラー: ' + err.message }];
            setMessages(errMessages);
            if (currentPdfName) saveChatMessages(currentPdfName, errMessages).catch((err2) => console.warn('failed to save chat message', err2));
        } finally {
            requestRef.current = null;
            setIsLoading(false);
        }
    };

    const clearChat = () => {
        if (requestRef.current || messages.length === 0) return;
        chatRevisionRef.current += 1;
        setCleared({ pdfName: currentPdfName, messages });
        setMessages([]);
        if (currentPdfName) clearChatMessages(currentPdfName).catch((err) => console.warn('failed to clear chat history', err));
    };

    const undoClear = () => {
        if (!cleared) return;
        chatRevisionRef.current += 1;
        setMessages(cleared.messages);
        if (cleared.pdfName) saveChatMessages(cleared.pdfName, cleared.messages).catch((err) => console.warn('failed to restore chat history', err));
        setCleared(null);
    };

    return (
        <div className={`chat-panel ${isResizing ? 'is-resizing' : ''}`} inert={!isOpen}>
            <div
                className={`resizer-handle chat-resizer ${isResizing ? 'is-resizing' : ''}`}
                onMouseDown={onResizerMouseDown}
            />
            <div className="chat-header">
                <h3> </h3>
                {hasPdf && <button className="clear-chat-btn" onClick={clearChat} title={clearChatHistory} aria-label={clearChatHistory}>
                    <Trash2 size={16} />
                </button>}
            </div>

            <div className="chat-messages" tabIndex={0} ref={scrollRef} onScroll={handleScroll}>
                {(!hasPdf || messages.length === 0) && (
                    <div className="chat-welcome">
                        <Bot size={32} />
                        <p>{hasPdf ? chatEmptyPrompt : chatOpenPdfPrompt}</p>
                        {!hasPdf && (
                            <div className="pdf-start-actions">
                                <button type="button" className="primary" disabled={isOpeningPdf} onClick={onOpenPdf}>
                                    {openPdfFile}
                                </button>
                                <button type="button" className="secondary-action" disabled={isOpeningPdf} onClick={onTrySamplePdf}>
                                    {trySamplePdf}
                                </button>
                            </div>
                        )}
                        {hasPdf && historyPdfName === currentPdfName && [chatStarterSummary, chatStarterKeyPoints].map(prompt => (
                            <button key={prompt} type="button" className="secondary-action" onClick={() => handleSend(prompt)}>
                                {prompt}
                            </button>
                        ))}
                    </div>
                )}
                {hasPdf && messages.map((m, idx) => (
                    <div key={idx} className={`chat-message ${m.role}`}>
                        {m.role === 'assistant' && (
                            <div className="msg-icon">
                                <Bot size={14} />
                            </div>
                        )}
                        <div className="msg-bubble-wrapper">
                            {m.role === 'assistant' && (
                                <div className="msg-copy-container">
                                    <button
                                        className="msg-copy-btn"
                                        onClick={() => {
                                            navigator.clipboard.writeText(m.content);
                                        }}
                                        title={copy}
                                        aria-label={copy}
                                    >
                                        <Copy size={12} />
                                    </button>
                                </div>
                            )}
                            <div
                                className="msg-bubble markdown-body"
                                dangerouslySetInnerHTML={{ __html: renderMarkdown(m.content) }}
                            />
                            {m.stopped && <small role="status">{chatStopped}</small>}
                        </div>
                    </div>
                ))}
                {hasPdf && isLoading && (
                    <div className="chat-message assistant loading">
                        <div className="msg-icon"><Loader2 className="spinning" size={14} /></div>
                        <div className="msg-bubble-wrapper">
                            <div className="msg-bubble">思考中...</div>
                        </div>
                    </div>
                )}
            </div>

            {hasPdf && cleared && (
                <div className="chat-undo-bar" role="status">
                    <span>{chatCleared}</span>
                    <button type="button" onClick={undoClear}>{chatUndo}</button>
                </div>
            )}

            {hasPdf && showAiSetupNotice && (
                <div className="ai-setup-notice">
                    <span role="status">{chatSetup}</span>
                    <button type="button" className="secondary-action" onClick={onOpenAiSettings}>{settingsTitle}</button>
                </div>
            )}

            {hasPdf && <form className="chat-input-area" onSubmit={e => {
                e.preventDefault();
                handleSend(input);
            }}>
                <textarea
                    value={input}
                    onInput={e => setInput(e.target.value)}
                    onKeyDown={e => {
                        // Some browsers clear isComposing on the Enter that confirms a candidate.
                        if (e.isComposing || e.keyCode === 229) return;
                        if (e.key === 'Enter' && !e.shiftKey) {
                            e.preventDefault();
                            handleSend(input);
                        }
                    }}
                    placeholder="質問を入力..."
                    rows={1}
                    autoComplete="off"
                />
                {isLoading ? (
                    <button type="button" aria-label={chatStop} title={chatStop} onClick={() => requestRef.current?.abort()}>
                        <Square size={18} />
                    </button>
                ) : (
                    <button type="submit" aria-label={sendMessage} disabled={!input.trim()}>
                        <Send size={18} />
                    </button>
                )}
            </form>}
        </div>
    );
}
