import { useState, useMemo, useCallback, useEffect, useLayoutEffect, useRef } from 'preact/hooks';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { Document, Page, pdfjs } from 'react-pdf';
import { Download, ZoomIn as ZoomInIcon, ZoomOut as ZoomOutIcon, MoveHorizontal, ChevronUp, ChevronDown } from 'lucide-preact';
import { pdfJsAssetUrls } from '../services/pdfAssets';
import { viewerMessages } from '../i18n/viewer.js';
import { MIN_ZOOM, MAX_ZOOM, nextZoom, prevZoom, handlePdfViewerKeyDown } from './pdfViewerControls.js';

import 'react-pdf/dist/Page/TextLayer.css';
import 'react-pdf/dist/Page/AnnotationLayer.css';

pdfjs.GlobalWorkerOptions.workerSrc = new URL(
    'pdfjs-dist/build/pdf.worker.min.mjs',
    import.meta.url
).toString();

const documentOptions = {
    cMapUrl: pdfJsAssetUrls.cMapUrl,
    cMapPacked: true,
    // 非埋め込みフォントの代替システムフォント情報(fontSubstitution)をtextContent.stylesに含める
    fontExtraProperties: true,
};

// テキストレイヤーの各スパンに、キャンバス描画用に読み込まれた埋め込みフォントを適用し、
// 幅補正(scaleX)を実フォントのメトリクスで再計算する。
// pdf.js標準はフォールバックフォント(sans-serif等)で幅を合わせるため行の中間で文字位置がずれるが、
// 実際の埋め込みフォントで文字を組めば選択ハイライトが文字単位でほぼ一致する。
function refineTextLayerFonts(layerEl, textContent, scale) {
    if (!layerEl || !textContent || !scale) return;
    const children = layerEl.querySelectorAll('[role="presentation"]');
    let index = 0;
    for (const item of textContent.items) {
        if (!('str' in item)) continue;
        const child = children[index];
        index += item.str && item.hasEOL ? 2 : 1;
        if (!child || child.tagName !== 'SPAN') continue;
        if (!item.str.trim() || !item.fontName || !item.width) continue;
        const orig = child.dataset.origTransform ?? child.style.transform ?? '';
        if (orig.includes('rotate')) continue; // 回転テキストは対象外

        if (!child.dataset.origFontFamily) {
            child.dataset.origFontFamily = child.style.fontFamily || getComputedStyle(child).fontFamily;
            child.dataset.origTransform = orig;
        }

        // フォント候補: 埋め込みフォント → 代替システムフォント → pdf.jsのフォールバック
        // (未読込のフォントはブラウザが自動的に後方へフォールバックする)
        const style = textContent.styles?.[item.fontName];
        const stack = [`"${item.fontName}"`];
        if (style?.fontSubstitution) stack.push(style.fontSubstitution);
        stack.push(child.dataset.origFontFamily);
        child.style.fontFamily = stack.join(', ');

        // 目標幅はPDFデータ由来(item.width × 表示スケール)なのでDOM計測タイミングに依存しない。
        // 現在の実効フォントでの自然幅を測り、目標幅に一致するscaleXを再計算する。
        const targetWidth = item.width * scale;
        const rest = orig.replace(/scaleX\([^)]+\)\s*/, '').trim(); // scale(1/minFontSize)等は保持
        child.style.transform = rest;
        const naturalWidth = child.getBoundingClientRect().width;
        child.style.transform = naturalWidth > 0
            ? `scaleX(${targetWidth / naturalWidth}) ${rest}`.trim()
            : orig;
    }
}

function LazyPage({ pageNumber, width, scale, errorMessage, onPageRendered }) {
    const [renderFailed, setRenderFailed] = useState(false);
    const handleRenderError = (err) => {
        console.error('PDF page render failed:', err);
        setRenderFailed(true);
    };
    const containerRef = useRef(null);
    const [isVisible, setIsVisible] = useState(false);
    const textContentRef = useRef(null);

    useEffect(() => {
        const node = containerRef.current;
        if (!node) return;
        const observer = new IntersectionObserver(
            (entries) => {
                if (entries.some((entry) => entry.isIntersecting)) {
                    setIsVisible(true);
                }
            },
            { root: node.closest('.pdf-pages-scroll'), rootMargin: '200px 0px' }
        );
        observer.observe(node);
        return () => observer.disconnect();
    }, []);

    const handleGetTextSuccess = useCallback((textContent) => {
        textContentRef.current = textContent;
    }, []);

    const refine = useCallback(() => {
        const layerEl = containerRef.current?.querySelector('.react-pdf__Page__textContent');
        // width未確定時はPageがスケール1で描画されるため、1PDF単位=1pxとなる
        refineTextLayerFonts(layerEl, textContentRef.current, width ? scale : 1);
    }, [scale, width]);

    const handleRenderTextLayerSuccess = useCallback(() => {
        refine();
        document.fonts.ready.then(refine);
    }, [refine]);

    // 埋め込みフォントはキャンバス描画と並行して遅延読込されるため、
    // 読込完了のたびに補正をかけ直す(補正は冪等)
    useEffect(() => {
        document.fonts.addEventListener('loadingdone', refine);
        return () => document.fonts.removeEventListener('loadingdone', refine);
    }, [refine]);

    const placeholder = (
        <div className="pdf-page-placeholder" style={{ width: width ? width * scale : '100%', height: (width ? width * scale : 600) * 1.4 }} />
    );

    return (
        <div ref={containerRef} className="pdf-page-wrapper" data-page-number={pageNumber}>
            {isVisible ? (
                <Page
                    pageNumber={pageNumber}
                    error={<p role="alert">{errorMessage}</p>}
                    onRenderError={handleRenderError}
                    loading={placeholder}
                    onRenderSuccess={() => {
                        setRenderFailed(false);
                        onPageRendered(pageNumber, containerRef.current);
                    }}
                    width={width ? width * scale : undefined}
                    renderTextLayer
                    renderAnnotationLayer
                    onGetTextSuccess={handleGetTextSuccess}
                    onRenderTextLayerSuccess={handleRenderTextLayerSuccess}
                />
            ) : (
                placeholder
            )}
            {isVisible && renderFailed && <p role="alert">{errorMessage}</p>}
        </div>
    );
}

export default function PdfViewer(props) {
    const storageKey = useMemo(() => {
        if (!props.pdfData) return null;
        const bytes = props.pdfData instanceof Uint8Array ? props.pdfData : new Uint8Array(props.pdfData);
        return `mist_pdf_page:${bytesToHex(sha256(bytes))}`;
    }, [props.pdfData]);

    return <PdfDocumentViewer key={storageKey} storageKey={storageKey} {...props} />;
}

function PdfDocumentViewer({ pdfData, fileName, onHoverText, onOpenPdf, locale, storageKey, resumeLastPage }) {
    const [fileUrl, setFileUrl] = useState(null);
    const [loadFailed, setLoadFailed] = useState(false);
    const [loadAttempt, setLoadAttempt] = useState(0);
    const [pageCount, setPageCount] = useState(0);
    const [pageWidth, setPageWidth] = useState(null);
    const [scale, setScale] = useState(1);
    const [fitWidth, setFitWidth] = useState(true);
    const scrollContainerRef = useRef(null);
    const [resumePage, setResumePage] = useState(null);
    const viewedPage = useRef(1);
    const pendingResume = useRef(null);
    const keyboardScrollTop = useRef(null);
    const messages = viewerMessages(locale);

    const file = useMemo(() => (fileUrl ? { url: fileUrl } : null), [fileUrl]);

    useEffect(() => {
        if (!pdfData) {
            setFileUrl(null);
            return;
        }
        const blob = new Blob([pdfData], { type: 'application/pdf' });
        const url = URL.createObjectURL(blob);
        setFileUrl(url);
        return () => URL.revokeObjectURL(url);
    }, [pdfData]);

    const handleDocumentLoadSuccess = useCallback((pdf) => {
        setPageCount(pdf.numPages);
        try {
            const savedPage = Number(localStorage.getItem(storageKey));
            setResumePage(Number.isInteger(savedPage) && savedPage > 1 && savedPage <= pdf.numPages
                ? savedPage : null);
        } catch {
            setResumePage(null);
        }
        if (pdf.numPages === 0) return;
        // ページの内在幅(拡大率1.0時)を読込時に1回だけ取得する
        pdf.getPage(1).then((page) => {
            const viewport = page.getViewport({ scale: 1 });
            setPageWidth(viewport.width);
        }).catch(err => console.warn('Could not measure PDF page:', err));
    }, [storageKey]);

    const handleDocumentLoadError = useCallback((err) => {
        console.error('PDF load failed:', err);
        setPageCount(0);
        setLoadFailed(true);
    }, []);

    // Remount the Document under a new key so react-pdf loads the file again.
    const handleRetryLoad = useCallback(() => {
        setLoadFailed(false);
        setLoadAttempt(attempt => attempt + 1);
    }, []);

    const saveViewedPage = useCallback((pageNumber) => {
        if (pageNumber === viewedPage.current) return;
        viewedPage.current = pageNumber;
        setResumePage(null);
        try {
            localStorage.setItem(storageKey, String(pageNumber));
        } catch {
            // Reading still works when browser storage is unavailable.
        }
    }, [storageKey]);

    const handleScroll = (event) => {
        const container = event.currentTarget;
        // Keep the keyboard-selected page when several pages fit in the viewport.
        if (container.scrollTop === keyboardScrollTop.current) return;
        keyboardScrollTop.current = null;
        const pages = container.firstElementChild?.children;
        if (!pages?.length || !container.clientHeight) return;

        // Find the page at the viewport midpoint without measuring every page.
        const midpoint = container.getBoundingClientRect().top + container.clientHeight / 2;
        let first = 0;
        let last = pages.length - 1;
        while (first < last) {
            const middle = Math.floor((first + last) / 2);
            if (pages[middle].getBoundingClientRect().bottom < midpoint) first = middle + 1;
            else last = middle;
        }
        const pageNumber = Number(pages[first].dataset.pageNumber);
        if (Number.isInteger(pageNumber)) {
            if (pendingResume.current !== pageNumber) pendingResume.current = null;
            saveViewedPage(pageNumber);
        }
    };

    const scrollToPage = useCallback((page) => {
        const container = scrollContainerRef.current;
        container.scrollTop += page.getBoundingClientRect().top - container.getBoundingClientRect().top
            - container.clientTop;
    }, []);

    const goToPage = useCallback((pageNumber) => {
        const container = scrollContainerRef.current;
        const page = container?.querySelector(`[data-page-number="${pageNumber}"]`);
        if (!page) return false;
        const canvas = page.querySelector('canvas');
        pendingResume.current = !canvas || canvas.style.visibility === 'hidden' ? pageNumber : null;
        scrollToPage(page);
        keyboardScrollTop.current = container.scrollTop;
        saveViewedPage(pageNumber);
        return true;
    }, [scrollToPage, saveViewedPage]);

    const handleResume = useCallback(() => {
        if (!goToPage(resumePage)) return;
        setResumePage(null);
    }, [goToPage, resumePage]);

    useLayoutEffect(() => {
        if (resumeLastPage && resumePage) handleResume();
    }, [resumeLastPage, resumePage, handleResume]);

    const handlePageRendered = (pageNumber, page) => {
        if (pendingResume.current !== pageNumber) return;
        pendingResume.current = null;
        scrollToPage(page);
        keyboardScrollTop.current = scrollContainerRef.current.scrollTop;
    };

    // 幅フィットモード中はコンテナ幅に合わせてスケールを算出し、リサイズにも追従する
    useEffect(() => {
        if (!fitWidth || !pageWidth) return;
        const container = scrollContainerRef.current;
        if (!container) return;
        const fit = () => {
            const containerWidth = container.clientWidth;
            if (containerWidth > 0) {
                setScale(Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, containerWidth / pageWidth)));
            }
        };
        fit();
        const observer = new ResizeObserver(fit);
        observer.observe(container);
        return () => observer.disconnect();
    }, [fitWidth, pageWidth]);

    const handleZoomIn = useCallback(() => {
        setFitWidth(false);
        setScale(nextZoom);
    }, []);

    const handleZoomOut = useCallback(() => {
        setFitWidth(false);
        setScale(prevZoom);
    }, []);

    const handleFitWidth = useCallback(() => {
        setFitWidth(true);
    }, []);

    const movePage = useCallback((offset) => {
        const container = scrollContainerRef.current;
        if (!container?.querySelector('[data-page-number]')) return false;
        goToPage(viewedPage.current + offset);
        return true;
    }, [goToPage]);

    const handlePageInputKeyDown = (event) => {
        if (event.key !== 'Enter' || event.isComposing) return;
        event.preventDefault();
        const input = event.currentTarget;
        if (!Number.isInteger(input.valueAsNumber)) return;
        const pageNumber = Math.max(1, Math.min(pageCount, input.valueAsNumber));
        if (goToPage(pageNumber)) input.value = String(pageNumber);
    };

    useEffect(() => {
        if (!fileUrl) return;

        const handleKeyDown = (event) => handlePdfViewerKeyDown(event, {
            zoomIn: handleZoomIn,
            zoomOut: handleZoomOut,
            resetZoom: () => {
                setFitWidth(false);
                setScale(1);
            },
            fitWidth: handleFitWidth,
            movePage,
        });

        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [fileUrl, handleZoomIn, handleZoomOut, handleFitWidth, movePage]);

    const handleMouseUp = useCallback(() => {
        setTimeout(() => {
            const selection = window.getSelection();
            if (selection && selection.rangeCount > 0 && selection.toString().trim().length > 1) {
                const text = selection.toString().trim();
                const range = selection.getRangeAt(0);
                const rect = range.getBoundingClientRect();
                if (rect.top > 0 && rect.left > 0) {
                    onHoverText(text, rect);
                }
            }
        }, 50);
    }, [onHoverText]);

    const handleDownload = useCallback(() => {
        if (!fileUrl) return;
        const a = document.createElement('a');
        a.href = fileUrl;
        a.download = fileName || 'document.pdf';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
    }, [fileUrl, fileName]);

    if (!pdfData || !fileUrl) {
        return (
            <div className="pdf-viewer-container empty-state">
                <p>{messages.openPdf}</p>
            </div>
        );
    }

    return (
        <div className="pdf-viewer-container" onMouseUp={handleMouseUp}>
            <div className="viewer-toolbar">
                <div className="toolbar-left">
                    {resumePage && (
                        <button type="button" className="pdf-resume-button" onClick={handleResume}>
                            {messages.resumePdfPage.replace('{page}', String(resumePage))}
                        </button>
                    )}
                </div>
                <div className="zoom-controls">
                    <button className="toolbar-btn" onClick={handleZoomOut} title={messages.pdfZoomOut} aria-keyshortcuts="Control+- Meta+-">
                        <ZoomOutIcon size={16} />
                    </button>
                    <span className="zoom-display">{Math.round(scale * 100)}%</span>
                    <button className="toolbar-btn" onClick={handleZoomIn} title={messages.pdfZoomIn} aria-keyshortcuts="Control+= Meta+= Control+plus Meta+plus">
                        <ZoomInIcon size={16} />
                    </button>
                    <button className="toolbar-btn" onClick={handleFitWidth} title={messages.pdfFitWidth} aria-keyshortcuts="F">
                        <MoveHorizontal size={16} />
                    </button>
                    <div style={{ width: '1px', height: '16px', background: 'var(--border)', margin: '0 4px' }} />
                    <button className="toolbar-btn" onClick={() => movePage(-1)} title={messages.pdfPreviousPage} aria-keyshortcuts="PageUp">
                        <ChevronUp size={16} />
                    </button>
                    <button className="toolbar-btn" onClick={() => movePage(1)} title={messages.pdfNextPage} aria-keyshortcuts="PageDown">
                        <ChevronDown size={16} />
                    </button>
                    {pageCount > 0 && (
                        <input
                            className="pdf-page-input"
                            type="number"
                            min={1}
                            max={pageCount}
                            placeholder={messages.pdfGoToPage}
                            aria-label={messages.pdfGoToPage}
                            onKeyDown={handlePageInputKeyDown}
                        />
                    )}
                    <button className="toolbar-btn" onClick={handleDownload} title="ダウンロード">
                        <Download size={16} />
                    </button>
                </div>
                <div className="toolbar-right"></div>
            </div>
            <div style={{ height: 'calc(100% - 40px)', width: '100%' }} className="pdf-container-inner">
                <div className="pdf-pages-scroll" ref={scrollContainerRef} onScroll={handleScroll} style={{ height: '100%', width: '100%', overflow: 'auto' }}>
                    {loadFailed ? (
                        <div className="pdf-load-error" role="alert">
                            <p>{messages.pdfLoadError}</p>
                            <div className="pdf-load-error-actions">
                                <button type="button" className="pdf-retry-button" onClick={handleRetryLoad}>
                                    {messages.pdfRetry}
                                </button>
                                {onOpenPdf && (
                                    <button type="button" className="pdf-open-another-button" onClick={onOpenPdf}>
                                        {messages.openAnotherPdf}
                                    </button>
                                )}
                            </div>
                        </div>
                    ) : <Document
                        key={`${fileUrl}#${loadAttempt}`}
                        file={file}
                        error={<p role="alert">{messages.pdfLoadError}</p>}
                        options={documentOptions}
                        onLoadSuccess={handleDocumentLoadSuccess}
                        onLoadError={handleDocumentLoadError}
                        loading={<div className="pdf-loading">読み込み中...</div>}
                    >
                        {({ pdf }) => pdf.numPages === 0 ? <p>{messages.emptyPdf}</p> : Array.from({ length: pdf.numPages }, (_, index) => {
                            const pageNumber = index + 1;
                            return (
                                <LazyPage
                                    key={pageNumber}
                                    pageNumber={pageNumber}
                                    width={pageWidth}
                                    scale={scale}
                                    errorMessage={messages.pdfRenderError}
                                    onPageRendered={handlePageRendered}
                                />
                            );
                        })}
                    </Document>}
                </div>
            </div>
        </div>
    );
}
