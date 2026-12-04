import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { Check, Columns2, Copy, Download, Edit3, Eye, FileText, Languages, RefreshCw, Save, Type, ZoomIn, ZoomOut } from 'lucide-preact';
import { renderMarkdown } from '../utils/markdown';
import { getSourceFreshness } from '../utils/sourceFreshness';
import { viewerMessages } from '../i18n/viewer.js';
import { TRANSLATION_LANGUAGES, defaultTranslationLanguage } from '../i18n/translationLanguages.js';

const MODE_KEY = 'tc-pdf-markdown-mode';
const FONT_SCALE_KEY = 'tc-pdf-markdown-font-scale';
const MODES = ['preview', 'translation', 'source', 'compare'];

const clampFontScale = scale => Math.min(180, Math.max(70, scale));

function readPreference(key) {
    try {
        return localStorage.getItem(key);
    } catch {
        return null;
    }
}

function savePreference(key, value) {
    try {
        localStorage.setItem(key, String(value));
    } catch {
        /* The viewer still works when storage is unavailable. */
    }
}

function SourceBadge({ entry, currentPdfCid, messages, onRegenerate, disabled }) {
    const freshness = getSourceFreshness(entry, currentPdfCid);
    if (!freshness) return null;
    const stale = freshness === 'stale';
    const label = stale ? messages.sourceStale : messages.sourceUnknown;
    const detail = stale ? messages.sourceStaleDetail : messages.sourceUnknownDetail;
    return <>
        <span className={`source-freshness ${freshness}`} title={detail}>{label}</span>
        {stale && onRegenerate && (
            <button type="button" className="toolbar-text-btn" onClick={onRegenerate} disabled={disabled} title={detail}>
                {messages.regenerateSource}
            </button>
        )}
    </>;
}

export default function MarkdownViewer({
    fileName,
    locale,
    currentPdfCid,
    ocrSource,
    translationSources,
    markdown,
    onChange,
    status,
    error,
    isRunning,
    hasPdf,
    onRunOcr,
    onUsePdfText,
    pdfTextStatus,
    isLoadingPdf,
    onSave,
    onCopy,
    onDownload,
    translatedMarkdown = '',
    translationStatus = '',
    translationError = '',
    isTranslating = false,
    targetLanguage = defaultTranslationLanguage(locale),
    targetLanguages = TRANSLATION_LANGUAGES,
    onTranslate,
    modeRequest = null,
}) {
    const [mode, setMode] = useState(() => {
        if (MODES.includes(modeRequest?.mode)) return modeRequest.mode;
        const preferredMode = readPreference(MODE_KEY);
        return MODES.includes(preferredMode) ? preferredMode : 'preview';
    });
    const [fontScale, setFontScale] = useState(() => {
        const stored = readPreference(FONT_SCALE_KEY);
        const scale = stored?.trim() ? Number(stored) : NaN;
        return Number.isFinite(scale) ? clampFontScale(scale) : 100;
    });
    const [selectedLanguage, setSelectedLanguage] = useState(targetLanguage);
    const bodyRef = useRef(null);
    const html = useMemo(() => renderMarkdown(markdown), [markdown]);
    const translatedHtml = useMemo(() => renderMarkdown(translatedMarkdown), [translatedMarkdown]);
    const messages = viewerMessages(locale);
    const hasMarkdown = Boolean(html.trim());
    const isReadingPdfText = pdfTextStatus === 'loading';
    const needsOcr = pdfTextStatus === 'empty';
    const emptyMessage = isRunning || isReadingPdfText ? messages.generatingMarkdown
        : needsOcr ? messages.pdfTextNeedsOcr : hasPdf ? messages.emptyMarkdown : messages.openPdf;
    const busy = isRunning || isTranslating || isReadingPdfText;
    // Keep the active target selectable even when a saved language list omits it.
    const languageOptions = targetLanguages.includes(selectedLanguage)
        ? targetLanguages : [selectedLanguage, ...targetLanguages];
    const emptyState = (
        <div className="markdown-empty-state" style={mode === 'source' ? { height: 'auto', minHeight: 0 } : undefined}>
            <FileText size={36} />
            <p>{emptyMessage}</p>
            {hasPdf && !markdown && !needsOcr && !isRunning && (
                <button className="primary" onClick={onUsePdfText} disabled={busy || isLoadingPdf}>
                    <FileText size={16} />
                    {messages.usePdfText}
                </button>
            )}
            {hasPdf && (needsOcr || isRunning) && (
                <button className="primary" onClick={onRunOcr} disabled={busy}>
                    <RefreshCw size={16} className={isRunning ? 'spinning' : ''} />
                    {messages.runOcr}
                </button>
            )}
        </div>
    );
    const viewerStyle = {
        '--markdown-document-font-size': `${0.95 * (fontScale / 100)}rem`,
        '--markdown-editor-font-size': `${0.88 * (fontScale / 100)}rem`,
        '--markdown-table-font-size': `${0.75 * (fontScale / 100)}rem`,
    };
    const documentStyle = { fontSize: `${0.95 * (fontScale / 100)}rem` };
    const editorStyle = { fontSize: `${0.88 * (fontScale / 100)}rem` };

    const changeFontScale = (delta) => {
        setFontScale(current => clampFontScale(current + delta));
    };

    useEffect(() => {
        setSelectedLanguage(targetLanguage);
    }, [targetLanguage]);

    useEffect(() => {
        if (!MODES.includes(modeRequest?.mode)) return;
        setMode(modeRequest.mode);
    }, [modeRequest?.id, modeRequest?.mode]);

    useEffect(() => savePreference(MODE_KEY, mode), [mode]);
    useEffect(() => savePreference(FONT_SCALE_KEY, fontScale), [fontScale]);

    useEffect(() => {
        const body = bodyRef.current;
        if (!body) return;

        const handleWheel = (event) => {
            if (!event.ctrlKey || !body.contains(document.activeElement)) return;
            event.preventDefault();
            changeFontScale(event.deltaY < 0 ? 10 : -10);
        };

        body.addEventListener('wheel', handleWheel, { passive: false });
        return () => body.removeEventListener('wheel', handleWheel);
    }, []);

    const handleBodyMouseDown = (event) => {
        if (event.target.closest('a, button, input, select, textarea')) return;
        bodyRef.current?.focus({ preventScroll: true });
    };

    const handleTranslate = () => {
        setMode('translation');
        onTranslate?.(selectedLanguage);
    };

    const handleRegenerateTranslation = () => {
        setMode('translation');
        onTranslate?.(selectedLanguage, { force: true });
    };

    return (
        <div className="markdown-viewer-container" style={viewerStyle}>
            <div className="viewer-toolbar markdown-toolbar">
                <div className="toolbar-left markdown-title">
                    <FileText size={16} />
                    <span>{fileName ? fileName.replace(/\.pdf$/i, '.md') : 'Markdown'}</span>
                </div>

                <div className="markdown-toolbar-actions">
                    <div className="segmented-control">
                        <button
                            className={mode === 'preview' ? 'active' : ''}
                            onClick={() => setMode('preview')}
                            title="Preview"
                        >
                            <Eye size={15} />
                        </button>
                        <button
                            className={mode === 'translation' ? 'active' : ''}
                            onClick={() => setMode('translation')}
                            title="Translation"
                            disabled={!markdown}
                        >
                            <Languages size={15} />
                        </button>
                        <button
                            className={mode === 'source' ? 'active' : ''}
                            onClick={() => setMode('source')}
                            title="Source"
                        >
                            <Edit3 size={15} />
                        </button>
                        <button
                            className={mode === 'compare' ? 'active' : ''}
                            onClick={() => setMode('compare')}
                            title="Original and translation"
                        >
                            <Columns2 size={15} />
                        </button>
                    </div>

                    <div className="markdown-zoom-controls" title="Markdown text size">
                        <Type size={14} />
                        <button
                            className="toolbar-btn"
                            onClick={() => changeFontScale(-10)}
                            disabled={fontScale <= 70}
                            title="Smaller text"
                        >
                            <ZoomOut size={14} />
                        </button>
                        <button
                            className="markdown-zoom-value"
                            onClick={() => setFontScale(100)}
                            title="Reset text size"
                        >
                            {fontScale}%
                        </button>
                        <button
                            className="toolbar-btn"
                            onClick={() => changeFontScale(10)}
                            disabled={fontScale >= 180}
                            title="Larger text"
                        >
                            <ZoomIn size={14} />
                        </button>
                    </div>

                    <select
                        className="markdown-language-select"
                        value={selectedLanguage}
                        onChange={e => setSelectedLanguage(e.target.value)}
                        disabled={!markdown || busy}
                        title="Translation language"
                    >
                        {languageOptions.map(lang => (
                            <option key={lang} value={lang}>{lang}</option>
                        ))}
                    </select>
                    <button className="toolbar-text-btn" onClick={handleTranslate} disabled={!markdown || busy} title="Translate Markdown">
                        {isTranslating ? <RefreshCw size={15} className="spinning" /> : <Languages size={15} />}
                        Translate
                    </button>
                    <SourceBadge
                        entry={translationSources?.[selectedLanguage]}
                        currentPdfCid={currentPdfCid}
                        messages={messages}
                        onRegenerate={onTranslate && handleRegenerateTranslation}
                        disabled={!markdown || busy || getSourceFreshness(ocrSource, currentPdfCid) === 'stale'}
                    />
                    <button
                        className="toolbar-btn"
                        onClick={handleRegenerateTranslation}
                        disabled={!markdown || !translatedMarkdown || busy}
                        title="Regenerate translation"
                    >
                        <RefreshCw size={15} />
                    </button>

                    <button className="toolbar-text-btn" onClick={onRunOcr} disabled={!hasPdf || busy} title="Re-run OCR">
                        <RefreshCw size={15} className={isRunning ? 'spinning' : ''} />
                        OCR
                    </button>
                    <SourceBadge
                        entry={ocrSource}
                        currentPdfCid={currentPdfCid}
                        messages={messages}
                        onRegenerate={onRunOcr}
                        disabled={!hasPdf || busy || isLoadingPdf}
                    />
                    <button className="toolbar-btn" onClick={onSave} disabled={!markdown || busy} title="Save">
                        <Save size={15} />
                    </button>
                    <button className="toolbar-btn" onClick={onCopy} disabled={!markdown || busy} title="Copy">
                        <Copy size={15} />
                    </button>
                    <button className="toolbar-btn" onClick={onDownload} disabled={!markdown || busy} title="Download">
                        <Download size={15} />
                    </button>
                </div>
            </div>

            <div className="markdown-status-bar">
                <span className={error || translationError ? 'error' : ''}>
                    {error || translationError || translationStatus || status || (hasMarkdown ? 'Ready' : mode === 'source' && markdown && emptyMessage)}
                </span>
                {hasMarkdown && !error && !translationError && <Check size={14} />}
            </div>

            <div
                ref={bodyRef}
                className="markdown-viewer-body"
                tabIndex={0}
                onMouseDown={handleBodyMouseDown}
            >
                {mode === 'source' ? (
                    <>
                        {hasPdf && !markdown && emptyState}
                        <textarea
                            className="markdown-source-editor"
                            style={editorStyle}
                            value={markdown}
                            onInput={e => onChange(e.target.value)}
                            placeholder={emptyMessage}
                            readOnly={busy}
                        />
                    </>
                ) : mode === 'translation' && hasMarkdown ? (
                    translatedMarkdown ? (
                        <div
                            className="markdown-document markdown-body"
                            style={documentStyle}
                            dangerouslySetInnerHTML={{ __html: translatedHtml }}
                        />
                    ) : (
                        <div className="markdown-empty-state">
                            <Languages size={36} />
                            <p>{isTranslating ? 'Translating Markdown...' : 'Translate to show the translated Markdown here.'}</p>
                            <button className="primary" onClick={handleTranslate} disabled={!markdown || busy}>
                                {isTranslating ? <RefreshCw size={16} className="spinning" /> : <Languages size={16} />}
                                Translate
                            </button>
                        </div>
                    )
                ) : mode === 'compare' && hasMarkdown ? (
                    <div className="markdown-compare">
                        <section className="markdown-compare-pane">
                            <div className="markdown-compare-heading">Original</div>
                            <div
                                className="markdown-document markdown-body"
                                style={documentStyle}
                                dangerouslySetInnerHTML={{ __html: html }}
                            />
                        </section>
                        <section className="markdown-compare-pane">
                            <div className="markdown-compare-heading">Translation</div>
                            {translatedMarkdown ? (
                                <div
                                    className="markdown-document markdown-body"
                                    style={documentStyle}
                                    dangerouslySetInnerHTML={{ __html: translatedHtml }}
                                />
                            ) : (
                                <div className="markdown-empty-state compact">
                                    <Languages size={30} />
                                    <p>{isTranslating ? 'Translating Markdown...' : 'Translate to show the translated Markdown here.'}</p>
                                    <button className="primary" onClick={handleTranslate} disabled={!markdown || busy}>
                                        {isTranslating ? <RefreshCw size={16} className="spinning" /> : <Languages size={16} />}
                                        Translate
                                    </button>
                                </div>
                            )}
                        </section>
                    </div>
                ) : hasMarkdown ? (
                    <div
                        className="markdown-document markdown-body"
                        style={documentStyle}
                        dangerouslySetInnerHTML={{ __html: html }}
                    />
                ) : (
                    emptyState
                )}
            </div>
        </div>
    );
}
