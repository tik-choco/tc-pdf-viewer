import { useState, useEffect, useCallback, useRef, useMemo } from 'preact/hooks';
import { aiMessages } from './i18n/ai.js';
import { viewerMessages } from './i18n/viewer.js';
import { TRANSLATION_LANGUAGES, defaultTranslationLanguage } from './i18n/translationLanguages.js';
import { formatJobMessage, getAiJobTitle, getAiJobStatusText } from './i18n/aiJobs.js';
import Sidebar from './components/Sidebar';
import PdfViewer from './components/PdfViewer';
import MarkdownViewer from './components/MarkdownViewer';
import Tooltip from './components/Tooltip';
import Chat from './components/Chat';
import { loadPdf, savePdf, renamePdf, getPdfList as loadPdfList, prefetchPdf, saveOcrMarkdown, saveOcrMarkdownSummary, getOcrMarkdown, getOcrMarkdownIndexSnapshot, saveOcrMarkdownIndex, saveTranslatedMarkdown, getTranslatedMarkdown, getTranslatedMarkdownIndexSnapshot, saveTranslatedMarkdownIndex, migrateMarkdownIndexesToCid, getExplanationsIndex, ocrCheckpointKey, translationCheckpointKey, saveJobCheckpointUnit, loadJobCheckpointUnits, clearJobCheckpoint, computeTextSig, getPdfFileCid } from './services/storage';
import { scheduleDriveExport } from './services/driveExport';
import { extractText, renderPdfPagesToImages, getPdfPageCount } from './services/pdf';
import { explainText, translateText, translateMarkdown, getAiSettings, saveAiSettings, ocrImagesToMarkdown, summarizeOcrMarkdown, splitMarkdownForTranslation } from './services/ai';
import { resolveAiModel, subscribeAiSettings } from './services/aiSettings.js';
import { PanelLeftClose, PanelLeftOpen, MessageCircle, RefreshCw, FileText, X } from 'lucide-preact';
import { useSync } from './hooks/useSync';
import { useAiRooms } from './hooks/useAiRooms';
import { useTts } from './hooks/useTts';
import { SyncPanel } from './components/SyncPanel';
import { DiffConfirmPanel } from './components/DiffConfirmPanel';
import { QRPanel } from './components/QRPanel';
import { Onboarding } from './components/Onboarding';
import { shouldShowOnboarding, markOnboardingDone, subscribeOnboardingRequests } from './services/onboarding';
import { readShared, subscribeShared } from './services/sharedBus';
import { importFromHandoffInbox, inboxTopic as pdfHandoffInboxTopic } from './services/storageHandoffInbox';
import { APPLIED_EVENT, writeTracked } from './lib/vault/tracking.js';
import { isPdfFile } from './utils/pdfFile';

const PREFETCH_CONCURRENCY = 3;
const AI_JOB_RETENTION_MS = 8000;

function isPendingAiJob(job) {
  return job.status === 'queued' || job.status === 'running' || job.status === 'cancelling';
}

function isVisibleAiJob(job) {
  return ['queued', 'running', 'cancelling', 'complete', 'failed', 'cancelled'].includes(job.status);
}

function isSameAiJob(job, draft) {
  return job.type === draft.type
    && job.pdfName === draft.pdfName
    && (job.language || '') === (draft.language || '');
}

function isCancelError(err) {
  return err?.name === 'AbortError' || /cancelled|canceled|キャンセル/i.test(err?.message || '');
}

function throwIfCancelled(signal) {
  if (signal?.aborted) {
    const error = new Error('Request cancelled.');
    error.name = 'AbortError';
    throw error;
  }
}

function findLatestVisibleAiJob(jobs, { type, pdfName, language }) {
  if (!pdfName) return null;
  for (let i = jobs.length - 1; i >= 0; i -= 1) {
    const job = jobs[i];
    if (!isVisibleAiJob(job)) continue;
    if (job.type !== type || job.pdfName !== pdfName) continue;
    if (language !== undefined && (job.language || '') !== (language || '')) continue;
    return job;
  }
  return null;
}

async function prefetchPdfsWithLimit(files, onProgress) {
  let nextIndex = 0;
  let completed = 0;

  const workers = Array.from(
    { length: Math.min(PREFETCH_CONCURRENCY, files.length) },
    async () => {
      while (nextIndex < files.length) {
        const file = files[nextIndex];
        nextIndex += 1;
        await prefetchPdf(file.name);
        completed += 1;
        onProgress(completed);
      }
    }
  );

  await Promise.all(workers);
}

// How long a save may stay pending before the reader is told it is not saved.
const UNSAVED_NOTICE_DELAY_MS = 10000;

export function App() {
  const [currentPdfName, setCurrentPdfName] = useState(null);
  const [lastPdfName, setLastPdfName] = useState(() => localStorage.getItem('mist_last_pdf'));
  const [pdfData, setPdfData] = useState(null);
  const [resumeLastPage, setResumeLastPage] = useState(false);
  // Message key for the start screen: 'pdfLibraryError' when the library's
  // storage could not provide the PDF (the file itself is not suspect),
  // 'pdfLoadError' when the chosen file could not be read.
  const [pdfLoadErrorKey, setPdfLoadErrorKey] = useState('');
  const [sampleDownloadFailed, setSampleDownloadFailed] = useState(false);
  // Set when a PDF is shown from memory because the library could not store it.
  const [unsavedPdfName, setUnsavedPdfName] = useState('');
  // The PDF on screen that the library does not hold (yet), so library refreshes
  // must not close it or swap in another file with the same name.
  const inMemoryPdfNameRef = useRef(null);
  const [isOpeningPdf, setIsOpeningPdf] = useState(false);
  const [isDraggingPdf, setIsDraggingPdf] = useState(false);
  const [invalidPdfDrop, setInvalidPdfDrop] = useState(false);
  const emptyPdfInputRef = useRef(null);
  const [pdfContent, setPdfContent] = useState('');
  const [sidebarOpen, setSidebarOpen] = useState(() => !window.matchMedia?.('(max-width: 600px)')?.matches);
  const [chatOpen, setChatOpen] = useState(false);
  const [aiSettingsRequest, setAiSettingsRequest] = useState(0);
  const [aiSetupTask, setAiSetupTask] = useState(null);

  const requireAiModel = task => {
    const configured = Boolean(resolveAiModel(task));
    setAiSetupTask(configured ? null : task);
    return configured;
  };

  const openAiSettings = () => {
    setAiSetupTask(null);
    setSidebarOpen(true);
    setAiSettingsRequest(request => request + 1);
  };

  const [sidebarWidth, setSidebarWidth] = useState(320);
  const [chatWidth, setChatWidth] = useState(350);
  const [isResizingSidebar, setIsResizingSidebar] = useState(false);
  const [isResizingChat, setIsResizingChat] = useState(false);
  const [isPdfMasking, setIsPdfMasking] = useState(false);
  const [isRenaming, setIsRenaming] = useState(false);
  const [renameValue, setRenameValue] = useState('');
  const [documentViewMode, setDocumentViewMode] = useState('pdf');
  const [showSampleMarkdownPrompt, setShowSampleMarkdownPrompt] = useState(false);
  const [ocrMarkdown, setOcrMarkdown] = useState('');
  const [ocrStatus, setOcrStatus] = useState('');
  const [ocrError, setOcrError] = useState('');
  const [pdfTextStatus, setPdfTextStatus] = useState('');
  const [translatedMarkdown, setTranslatedMarkdown] = useState('');
  const [markdownTranslateStatus, setMarkdownTranslateStatus] = useState('');
  const [markdownTranslateError, setMarkdownTranslateError] = useState('');
  const [aiJobs, setAiJobs] = useState([]);
  const [markdownModeRequest, setMarkdownModeRequest] = useState(null);

  // 初回起動ウィザード: 新規ユーザーのみ表示 + 設定から再表示可
  const [showOnboarding, setShowOnboarding] = useState(() => shouldShowOnboarding());
  useEffect(() => subscribeOnboardingRequests(() => setShowOnboarding(true)), []);

  function closeOnboarding() {
    markOnboardingDone();
    setShowOnboarding(false);
  }

  const [tooltipText, setTooltipText] = useState(null);
  const [lastHoverText, setLastHoverText] = useState(null);
  const [tooltipPos, setTooltipPos] = useState({ x: 0, y: 0 });
  const [isTooltipVisible, setIsTooltipVisible] = useState(false);
  // True while an explanation/translation is still being streamed in, so the
  // tooltip can show the partial answer with a "生成中" hint instead of a spinner.
  const [isTooltipStreaming, setIsTooltipStreaming] = useState(false);
  const [lastLang, setLastLang] = useState(() => localStorage.getItem('mist_last_lang') || defaultTranslationLanguage(getAiSettings().locale));

  const [pdfs, setPdfs] = useState([]);
  const canContinueReading = pdfs.some(file => file.name === lastPdfName);
  const [customFolders, setCustomFolders] = useState(['Default']);
  const [ocrMarkdownIndex, setOcrMarkdownIndex] = useState({});
  const [translatedMarkdownIndex, setTranslatedMarkdownIndex] = useState({});
  const [prefetchProgress, setPrefetchProgress] = useState(null); // null | { done, total, complete }
  const lastPrefetchSignatureRef = useRef('');
  const pdfTextCacheRef = useRef(new Map());
  const pdfTextRequestRef = useRef(0);
  const resizeFrameRef = useRef(null);
  const pendingResizeRef = useRef(null);
  const aiJobsRef = useRef([]);
  const activeAiJobRef = useRef(null);
  const aiJobControllersRef = useRef(new Map());
  const nextAiJobIdRef = useRef(1);
  const currentPdfNameRef = useRef(currentPdfName);
  const lastLangRef = useRef(lastLang);
  const summaryGenerationRef = useRef(new Set());
  const ocrEditedRef = useRef(false);
  const ocrEditRevisionRef = useRef(0);

  useEffect(() => {
    currentPdfNameRef.current = currentPdfName;
  }, [currentPdfName]);

  useEffect(() => {
    lastLangRef.current = lastLang;
  }, [lastLang]);

  useEffect(() => {
    const loadData = async () => {
      const list = await loadPdfList();
      setPdfs(list);
      // One-time (idempotent) migration of legacy inline OCR/translated
      // Markdown bodies to mistlib CID storage - see storage.js.
      await migrateMarkdownIndexesToCid().catch((error) => {
        console.warn('failed to migrate markdown indexes to CID form', error);
      });
      setOcrMarkdownIndex(getOcrMarkdownIndexSnapshot());
      setTranslatedMarkdownIndex(getTranslatedMarkdownIndexSnapshot());
      const savedFolders = localStorage.getItem('mist_custom_folders');
      if (savedFolders) {
        try {
          const parsed = JSON.parse(savedFolders);
          if (Array.isArray(parsed)) setCustomFolders(parsed);
        } catch (e) {}
      }
      // Reconcile the tc-storage-facing drive mirror with whatever the
      // library looks like now (initial mount and after peer sync updates).
      scheduleDriveExport();
    };
    loadData();

    const handleSyncUpdate = () => {
      loadData();
    };
    window.addEventListener('sync-data-updated', handleSyncUpdate);
    return () => window.removeEventListener('sync-data-updated', handleSyncUpdate);
  }, []);

  useEffect(() => {
    let revision = 0;
    const refreshCurrent = async () => {
      const currentRevision = ++revision;
      const name = currentPdfNameRef.current;
      if (!name || inMemoryPdfNameRef.current === name) return;
      const files = await loadPdfList().catch(() => null);
      if (!files) return;
      if (currentRevision !== revision || currentPdfNameRef.current !== name) return;
      const hasPendingOcr = () => ocrEditedRef.current || aiJobsRef.current.some(job => (
        job.pdfName === name && job.type === 'ocr' && isPendingAiJob(job)
      ));
      if (!files.some(file => file.name === name)) {
        if (hasPendingOcr()) return;
        setCurrentPdfName(null);
        setPdfData(null);
        setPdfTextStatus('');
        setPdfLoadErrorKey('');
        setPdfContent('');
        setOcrMarkdown('');
        setTranslatedMarkdown('');
        return;
      }
      const requestId = pdfTextRequestRef.current;
      const current = () => currentRevision === revision
        && requestId === pdfTextRequestRef.current && currentPdfNameRef.current === name;
      const language = lastLangRef.current;
      loadPdf(name).catch(err => {
        console.error('PDF refresh failed:', err);
        return null;
      }).then(data => {
        if (!current()) return;
        pdfTextCacheRef.current.delete(name);
        setPdfData(data);
        setPdfLoadErrorKey(data ? '' : 'pdfLibraryError');
        setPdfContent('');
      });
      getOcrMarkdown(name).catch(() => null).then(ocr => {
        if (!current() || hasPendingOcr()) return;
        if (ocr) ocrEditRevisionRef.current += 1;
        setOcrMarkdown(ocr ?? '');
      });
      getTranslatedMarkdown(name, language).catch(() => null).then(translation => {
        const pending = aiJobsRef.current.some(job => job.pdfName === name && job.type === 'translation' && isPendingAiJob(job));
        if (!current() || pending || lastLangRef.current !== language) return;
        setTranslatedMarkdown(translation ?? '');
      });
    };
    window.addEventListener(APPLIED_EVENT, refreshCurrent);
    return () => { revision += 1; window.removeEventListener(APPLIED_EVENT, refreshCurrent); };
  }, []);

  const [currentAiSettings, setCurrentAiSettings] = useState(getAiSettings);
  useEffect(() => subscribeAiSettings(() => setCurrentAiSettings(getAiSettings())), []);
  useEffect(() => {
    document.documentElement.lang = currentAiSettings.locale;
  }, [currentAiSettings.locale]);
  const messages = viewerMessages(currentAiSettings.locale);
  const aiCopy = aiMessages(currentAiSettings.locale);

  const syncState = useMemo(() => ({
    files: pdfs,
    explanations: getExplanationsIndex(),
    ocrMarkdown: ocrMarkdownIndex,
    translatedMarkdown: translatedMarkdownIndex,
    aiSettings: currentAiSettings,
    lastLang: lastLang,
    lastPdf: currentPdfName,
    customFolders: customFolders
  }), [pdfs, ocrMarkdownIndex, translatedMarkdownIndex, lastLang, currentPdfName, customFolders, currentAiSettings]);

  useAiRooms();

  // Selection read-aloud (Tooltip の読み上げボタン). The engine — browser
  // voice / TTS API / AI Network — is derived from the shared llm config,
  // so nothing about it is passed in here; see services/tts.js.
  const tts = useTts();

  const [isSyncOpen, setIsSyncOpen] = useState(false);
  const [isQrOpen, setIsQrOpen] = useState(false);
  const [isDiffConfirmOpen, setIsDiffConfirmOpen] = useState(false);

  const {
    roomId,
    inviteUrl,
    status: syncStatus,
    error: syncError,
    acceptRemoteState,
    setAcceptRemoteState,
    peerCount,
    hasRemoteStateDiff,
    startSync,
    copyInviteLink,
    disconnect,
  } = useSync({
    state: syncState,
    onReplaceState: (nextState) => {
      try {
        writeTracked([['mist_files_index', JSON.stringify(nextState.files)]]);
      } catch (error) {
        console.warn('failed to persist mist_files_index from sync', error);
      }
      try {
        writeTracked([['mist_explanations_index', JSON.stringify(nextState.explanations)]]);
      } catch (error) {
        console.warn('failed to persist mist_explanations_index from sync', error);
      }
      // Async CID-aware writers (see services/storage.js) - not awaited here
      // since onReplaceState itself isn't awaited by useSync; failures are
      // logged internally by the writers and never drop the incoming state.
      saveOcrMarkdownIndex(nextState.ocrMarkdown || {});
      saveTranslatedMarkdownIndex(nextState.translatedMarkdown || {});
      saveAiSettings(nextState.aiSettings);
      try {
        localStorage.setItem('mist_last_lang', nextState.lastLang);
      } catch (error) {
        console.warn('failed to persist mist_last_lang from sync', error);
      }
      try {
        writeTracked([['mist_custom_folders', JSON.stringify(nextState.customFolders)]]);
      } catch (error) {
        console.warn('failed to persist mist_custom_folders from sync', error);
      }

      setLastLang(nextState.lastLang);
      setPdfs(nextState.files);
      setOcrMarkdownIndex(nextState.ocrMarkdown || {});
      setTranslatedMarkdownIndex(nextState.translatedMarkdown || {});
      setCustomFolders(nextState.customFolders);
      scheduleDriveExport();

      // バックグラウンドで全PDFをprefetch（non-blocking、重複スキップ）
      const filesToFetch = nextState.files ?? [];
      if (filesToFetch.length > 0) {
        const signature = filesToFetch.map(f => f.cid).join(',');
        if (signature !== lastPrefetchSignatureRef.current) {
          lastPrefetchSignatureRef.current = signature;
          const total = filesToFetch.length;
          setPrefetchProgress({ done: 0, total, complete: false });
          prefetchPdfsWithLimit(filesToFetch, (done) => {
              setPrefetchProgress(prev => {
                if (!prev) return null;
                if (done >= total) {
                  setTimeout(() => setPrefetchProgress(null), 2000);
                  // Synced PDF bytes are now in the local block store, so the
                  // drive mirror can pick up files it had to defer earlier.
                  scheduleDriveExport();
                  return { done, total, complete: true };
                }
                return { done, total, complete: false };
              });
          });
        }
      }

      if (nextState.lastPdf && nextState.lastPdf !== currentPdfName) {
        handleSelectPdf(nextState.lastPdf);
      } else if (currentPdfName) {
        const ocrContent = (nextState.ocrMarkdown || {})[currentPdfName]?.content ?? null;
        setOcrMarkdown(ocrContent ?? '');
        if (ocrContent) {
          setOcrStatus('保存済みMarkdown');
          ensureOcrSummaryInBackground(currentPdfName, ocrContent);
        }

        const translationContent = (nextState.translatedMarkdown || {})[currentPdfName]?.[lastLangRef.current]?.content ?? null;
        setTranslatedMarkdown(translationContent ?? '');
        if (translationContent) setMarkdownTranslateStatus(`Loaded ${lastLangRef.current} translation`);
      }

      window.dispatchEvent(new CustomEvent('sync-data-updated'));
    },
    isEditing: isRenaming
  });

  useEffect(() => {
    if (syncStatus === 'connected' && hasRemoteStateDiff && !acceptRemoteState) {
      setIsDiffConfirmOpen(true);
    } else if (!hasRemoteStateDiff) {
      setIsDiffConfirmOpen(false);
    }
  }, [syncStatus, hasRemoteStateDiff, acceptRemoteState]);

  const updateAiJobs = useCallback((updater) => {
    const nextJobs = typeof updater === 'function'
      ? updater(aiJobsRef.current)
      : updater;
    aiJobsRef.current = nextJobs;
    setAiJobs(nextJobs);
    return nextJobs;
  }, []);

  const markAiJob = useCallback((jobId, patch) => {
    updateAiJobs(jobs => jobs.map(job => (
      job.id === jobId
        ? { ...job, ...patch, updatedAt: Date.now() }
        : job
    )));
  }, [updateAiJobs]);

  const scheduleAiJobRemoval = useCallback((jobId) => {
    window.setTimeout(() => {
      updateAiJobs(jobs => jobs.filter(job => (
        job.id !== jobId || isPendingAiJob(job)
      )));
    }, AI_JOB_RETENTION_MS);
  }, [updateAiJobs]);

  const generateAndSaveOcrSummary = useCallback(async (pdfName, markdown, signal = null) => {
    if (!pdfName || !markdown?.trim()) return '';

    const summary = await summarizeOcrMarkdown(markdown, { fileName: pdfName, signal });
    if (!summary?.trim()) return '';

    await saveOcrMarkdownSummary(pdfName, summary.trim());
    setOcrMarkdownIndex(getOcrMarkdownIndexSnapshot());
    window.dispatchEvent(new CustomEvent('sync-data-updated'));
    return summary.trim();
  }, []);

  const ensureOcrSummaryInBackground = useCallback((pdfName, markdown) => {
    if (!pdfName || !markdown?.trim() || !resolveAiModel('chat')) return;

    const currentEntry = getOcrMarkdownIndexSnapshot()[pdfName];
    if (currentEntry?.summary || summaryGenerationRef.current.has(pdfName)) return;

    summaryGenerationRef.current.add(pdfName);
    const jobId = nextAiJobIdRef.current;
    nextAiJobIdRef.current += 1;
    updateAiJobs(jobs => [
      ...jobs,
      {
        id: jobId,
        type: 'summary',
        pdfName,
        status: 'running',
        progress: 'jobSummarizing',
        error: '',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    ]);
    generateAndSaveOcrSummary(pdfName, markdown)
      .then(() => {
        markAiJob(jobId, {
          status: 'complete',
          progress: 'jobSummarySaved',
        });
        scheduleAiJobRemoval(jobId);
      })
      .catch((err) => {
        if (isCancelError(err)) {
          markAiJob(jobId, {
            status: 'cancelled',
            error: '',
          });
        } else {
          console.warn('Failed to generate OCR summary in background:', err);
          markAiJob(jobId, {
            status: 'failed',
            error: 'summaryFailed',
          });
        }
        scheduleAiJobRemoval(jobId);
      })
      .finally(() => {
        summaryGenerationRef.current.delete(pdfName);
      });
  }, [generateAndSaveOcrSummary, markAiJob, scheduleAiJobRemoval, updateAiJobs]);

  const runOcrJob = useCallback(async (job, signal) => {
    markAiJob(job.id, {
      progress: 'jobLoading',
      done: 0,
      total: null,
    });

    const sourcePdfCid = getPdfFileCid(job.pdfName);
    const data = await loadPdf(job.pdfName);
    throwIfCancelled(signal);

    const pageCount = await getPdfPageCount(data, { signal });
    throwIfCancelled(signal);

    const sig = `${sourcePdfCid || 'na'}:${pageCount}`;
    const key = ocrCheckpointKey(job.pdfName);
    const restored = await loadJobCheckpointUnits(key, { sig, total: pageCount });

    const pageMarkdown = new Array(pageCount);
    const pendingPageNumbers = [];
    let done = 0;
    for (let pageIndex = 0; pageIndex < pageCount; pageIndex += 1) {
      const text = restored[pageIndex];
      if (typeof text === 'string' && text) {
        pageMarkdown[pageIndex] = text;
        done += 1;
      } else {
        pendingPageNumbers.push(pageIndex + 1);
      }
    }
    const restoredCount = done;
    const joinPageMarkdown = () => pageMarkdown.filter(text => typeof text === 'string' && text).join('\n\n');

    if (restoredCount > 0) {
      const progress = `Running LLM OCR... ${done}/${pageCount} (resumed ${restoredCount})`;
      markAiJob(job.id, {
        progress: 'jobResumed',
        resumed: restoredCount,
        done,
        total: pageCount,
      });
      if (currentPdfNameRef.current === job.pdfName) {
        setOcrMarkdown(joinPageMarkdown());
        setOcrStatus(progress);
      }
    }

    let images = [];
    if (pendingPageNumbers.length) {
      images = await renderPdfPagesToImages(data, {
        scale: 2,
        signal,
        pageNumbers: pendingPageNumbers,
        onProgress: ({ done: renderDone, total: renderTotal }) => {
          markAiJob(job.id, {
            progress: 'jobRendering',
            done: renderDone,
            total: renderTotal,
          });
          if (currentPdfNameRef.current === job.pdfName) {
            setOcrStatus(`Rendering PDF pages... ${renderDone}/${renderTotal}`);
          }
        },
      });
    }

    const failures = [];
    for (let idx = 0; idx < images.length; idx += 1) {
      throwIfCancelled(signal);
      const pageNumber = pendingPageNumbers[idx];
      const pageIndex = pageNumber - 1;
      const progress = `Running LLM OCR... ${done}/${pageCount}`;
      markAiJob(job.id, {
        progress: 'jobReading',
        done,
        total: pageCount,
      });
      if (currentPdfNameRef.current === job.pdfName) {
        setOcrStatus(progress);
      }

      let markdown;
      try {
        markdown = await ocrImagesToMarkdown([images[idx]], { fileName: job.pdfName, signal });
      } catch (err) {
        throwIfCancelled(signal);
        if (err?.name === 'AbortError') throw err;
        failures.push({ pageNumber, error: err });
        continue;
      }
      throwIfCancelled(signal);

      pageMarkdown[pageIndex] = markdown;
      done += 1;
      await saveJobCheckpointUnit(key, { pdfName: job.pdfName, sig, total: pageCount }, pageIndex, markdown);

      const progressAfter = `Running LLM OCR... ${done}/${pageCount}`;
      markAiJob(job.id, {
        progress: 'jobReading',
        done,
        total: pageCount,
      });
      if (currentPdfNameRef.current === job.pdfName) {
        setOcrMarkdown(joinPageMarkdown());
        setOcrStatus(progressAfter);
      }
    }

    if (failures.length) {
      const firstErrorMessage = failures[0].error?.message || String(failures[0].error);
      throw new Error(`${failures.length}/${pageCount} ページのOCRに失敗しました。OCRを再実行すると続きから再開できます。（${firstErrorMessage}）`);
    }

    const finalMarkdown = pageMarkdown.join('\n\n');
    await saveOcrMarkdown(job.pdfName, finalMarkdown, { sourcePdfCid });
    setOcrMarkdownIndex(getOcrMarkdownIndexSnapshot());
    window.dispatchEvent(new CustomEvent('sync-data-updated'));
    clearJobCheckpoint(key);

    markAiJob(job.id, {
      progress: 'jobSummarizing',
      done: pageCount,
      total: pageCount,
    });
    if (currentPdfNameRef.current === job.pdfName) {
      setOcrStatus('Generating summary...');
    }
    try {
      await generateAndSaveOcrSummary(job.pdfName, finalMarkdown, signal);
    } catch (err) {
      if (isCancelError(err)) throw err;
      console.warn('Failed to generate OCR summary:', err);
    }

    if (currentPdfNameRef.current === job.pdfName) {
      setOcrMarkdown(finalMarkdown);
      setOcrStatus('Saved');
    }

    markAiJob(job.id, {
      status: 'complete',
      progress: 'jobOcrSaved',
      done: pageCount,
      total: pageCount,
    });
  }, [generateAndSaveOcrSummary, markAiJob]);

  const runTranslationJob = useCallback(async (job, signal) => {
    const language = job.language || lastLangRef.current || '日本語';
    markAiJob(job.id, {
      progress: 'jobTranslating',
      language,
      done: 0,
      total: null,
    });

    const sig = await computeTextSig(job.markdown);
    const chunkTotal = splitMarkdownForTranslation(job.markdown).length;
    const key = translationCheckpointKey(job.pdfName, language);
    const initialChunks = await loadJobCheckpointUnits(key, { sig, total: chunkTotal });

    const translated = await translateMarkdown(job.markdown, language, ({ done, total, translatedMarkdown }) => {
      const progress = `Translating to ${language}... ${done}/${total}`;
      markAiJob(job.id, {
        progress: 'jobTranslationProgress',
        done,
        total,
      });
      if (currentPdfNameRef.current === job.pdfName && lastLangRef.current === language) {
        setTranslatedMarkdown(translatedMarkdown);
        setMarkdownTranslateStatus(progress);
      }
    }, {
      signal,
      initialChunks,
      onChunkComplete: async (index, text, chunkCount) => {
        await saveJobCheckpointUnit(key, { pdfName: job.pdfName, sig, total: chunkCount }, index, text);
      },
    });
    throwIfCancelled(signal);

    await saveTranslatedMarkdown(job.pdfName, language, translated, { sourcePdfCid: job.sourcePdfCid });
    setTranslatedMarkdownIndex(getTranslatedMarkdownIndexSnapshot());
    window.dispatchEvent(new CustomEvent('sync-data-updated'));
    clearJobCheckpoint(key);

    if (currentPdfNameRef.current === job.pdfName && lastLangRef.current === language) {
      setTranslatedMarkdown(translated);
      setMarkdownTranslateStatus(`Translated to ${language}`);
    }

    markAiJob(job.id, {
      status: 'complete',
      progress: 'jobTranslationSaved',
    });
  }, [markAiJob]);

  const processAiQueue = useCallback(() => {
    if (activeAiJobRef.current) return;

    const nextJob = aiJobsRef.current.find(job => job.status === 'queued');
    if (!nextJob) return;

    const controller = new AbortController();
    activeAiJobRef.current = nextJob.id;
    aiJobControllersRef.current.set(nextJob.id, controller);
    markAiJob(nextJob.id, {
      status: 'running',
      progress: 'jobStarting',
      startedAt: Date.now(),
      error: '',
    });

    const runner = nextJob.type === 'translation' ? runTranslationJob : runOcrJob;
    runner(nextJob, controller.signal)
      .catch((err) => {
        if (isCancelError(err)) {
          markAiJob(nextJob.id, {
            status: 'cancelled',
            error: '',
          });
          if (nextJob.type === 'ocr' && currentPdfNameRef.current === nextJob.pdfName) {
            setOcrStatus('Cancelled');
          }
          if (nextJob.type === 'translation'
            && currentPdfNameRef.current === nextJob.pdfName
            && lastLangRef.current === nextJob.language) {
            setMarkdownTranslateStatus('Translation cancelled');
          }
        } else {
          console.error('Document job failed:', err);
          const error = nextJob.type === 'ocr' ? 'ocrFailed' : 'translationFailed';
          markAiJob(nextJob.id, {
            status: 'failed',
            error,
          });

          if (nextJob.type === 'ocr' && currentPdfNameRef.current === nextJob.pdfName) {
            setOcrError(error);
            setOcrStatus('Failed');
          }
          if (nextJob.type === 'translation'
            && currentPdfNameRef.current === nextJob.pdfName
            && lastLangRef.current === nextJob.language) {
            setMarkdownTranslateError(error);
            setMarkdownTranslateStatus('Translation failed');
          }
        }
      })
      .finally(() => {
        activeAiJobRef.current = null;
        aiJobControllersRef.current.delete(nextJob.id);
        scheduleAiJobRemoval(nextJob.id);
        processAiQueue();
      });
  }, [markAiJob, runOcrJob, runTranslationJob, scheduleAiJobRemoval]);

  const enqueueAiJob = useCallback((draft) => {
    const existingJob = aiJobsRef.current.find(job => isPendingAiJob(job) && isSameAiJob(job, draft));
    if (existingJob) {
      processAiQueue();
      return existingJob;
    }

    const job = {
      ...draft,
      id: nextAiJobIdRef.current,
      status: 'queued',
      error: '',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    nextAiJobIdRef.current += 1;

    updateAiJobs(jobs => [
      ...jobs.filter(item => !(item.status === 'failed' && isSameAiJob(item, draft))),
      job,
    ]);
    window.setTimeout(processAiQueue, 0);
    return job;
  }, [processAiQueue, updateAiJobs]);

  const cancelAiJob = useCallback((jobId) => {
    const job = aiJobsRef.current.find(item => item.id === jobId);
    if (!job || !isPendingAiJob(job)) return;

    if (job.status === 'queued') {
      markAiJob(jobId, {
        status: 'cancelled',
        error: '',
      });
      scheduleAiJobRemoval(jobId);
      return;
    }

    markAiJob(jobId, {
      status: 'cancelling',
      error: '',
    });
    aiJobControllersRef.current.get(jobId)?.abort();
  }, [markAiJob, scheduleAiJobRemoval]);

  const currentOcrJob = useMemo(() => (
    findLatestVisibleAiJob(aiJobs, {
      type: 'ocr',
      pdfName: currentPdfName,
    })
  ), [aiJobs, currentPdfName]);

  const currentTranslationJob = useMemo(() => (
    findLatestVisibleAiJob(aiJobs, {
      type: 'translation',
      pdfName: currentPdfName,
      language: lastLang,
    })
  ), [aiJobs, currentPdfName, lastLang]);

  const isCurrentOcrBusy = currentOcrJob ? isPendingAiJob(currentOcrJob) : false;
  const isCurrentTranslationBusy = currentTranslationJob ? isPendingAiJob(currentTranslationJob) : false;
  const currentOcrStatus = currentOcrJob ? getAiJobStatusText(currentOcrJob, messages) : ocrStatus;
  const currentOcrError = currentOcrJob?.status === 'failed' ? currentOcrJob.error : ocrError;
  const currentTranslationStatus = currentTranslationJob ? getAiJobStatusText(currentTranslationJob, messages) : markdownTranslateStatus;
  const currentTranslationError = currentTranslationJob?.status === 'failed'
    ? currentTranslationJob.error
    : markdownTranslateError;
  const visibleAiJobs = useMemo(() => aiJobs.filter(isVisibleAiJob).slice(-4), [aiJobs]);
  const runningAiJob = useMemo(() => aiJobs.find(job => job.status === 'running'), [aiJobs]);
  const queuedAiJobCount = useMemo(() => aiJobs.filter(job => job.status === 'queued').length, [aiJobs]);

  const containerRef = useRef(null);

  useEffect(() => {
    const flushResize = () => {
      resizeFrameRef.current = null;
      const pending = pendingResizeRef.current;
      if (!pending) return;

      if (pending.sidebarWidth !== undefined) {
        setSidebarWidth(pending.sidebarWidth);
      }
      if (pending.chatWidth !== undefined) {
        setChatWidth(pending.chatWidth);
      }
      pendingResizeRef.current = null;
    };

    const scheduleResize = (nextSize) => {
      pendingResizeRef.current = {
        ...pendingResizeRef.current,
        ...nextSize,
      };
      if (resizeFrameRef.current !== null) return;
      resizeFrameRef.current = window.requestAnimationFrame(flushResize);
    };

    const handleMouseMove = (e) => {
      if (isResizingSidebar) {
        const newWidth = Math.max(200, Math.min(600, e.clientX));
        scheduleResize({ sidebarWidth: newWidth });
      } else if (isResizingChat) {
        const newWidth = Math.max(250, Math.min(800, window.innerWidth - e.clientX));
        scheduleResize({ chatWidth: newWidth });
      }
    };

    const handleMouseUp = () => {
      if (resizeFrameRef.current !== null) {
        window.cancelAnimationFrame(resizeFrameRef.current);
      }
      flushResize();
      setIsResizingSidebar(false);
      setIsResizingChat(false);
      document.body.style.cursor = 'default';
    };

    if (isResizingSidebar || isResizingChat) {
      window.addEventListener('mousemove', handleMouseMove);
      window.addEventListener('mouseup', handleMouseUp);
      document.body.style.cursor = 'col-resize';
    }

    return () => {
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
      if (resizeFrameRef.current !== null) {
        window.cancelAnimationFrame(resizeFrameRef.current);
        resizeFrameRef.current = null;
      }
    };
  }, [isResizingSidebar, isResizingChat]);

  const loadSavedMarkdown = async (name, language, requestId) => {
    const stale = () => requestId !== pdfTextRequestRef.current || ocrEditedRef.current;
    const savedMarkdown = await getOcrMarkdown(name);
    if (stale()) return;
    if (savedMarkdown) {
      setOcrMarkdown(savedMarkdown);
      setOcrStatus('菫晏ｭ俶ｸ医∩Markdown');
      ensureOcrSummaryInBackground(name, savedMarkdown);
    }

    const savedTranslation = await getTranslatedMarkdown(name, language);
    if (stale()) return;
    if (savedTranslation) {
      setTranslatedMarkdown(savedTranslation);
      setMarkdownTranslateStatus(`Loaded ${language} translation`);
    }
  };

  // `localBytes` shows a PDF from memory without touching the library, so
  // reading never depends on the storage/network engine.
  const handleSelectPdf = async (name, language = lastLang, resume = false, offerMarkdown = false, localBytes = null) => {
    const requestId = ++pdfTextRequestRef.current;
    inMemoryPdfNameRef.current = localBytes ? name : null;
    setUnsavedPdfName('');
    setShowSampleMarkdownPrompt(offerMarkdown);
    ocrEditedRef.current = false;
    ocrEditRevisionRef.current += 1;
    setIsPdfMasking(true);
    setCurrentPdfName(name);
    setResumeLastPage(resume);
    setPdfData(null);
    setPdfTextStatus('');
    setPdfLoadErrorKey('');
    setPdfContent('');
    setOcrMarkdown('');
    setOcrStatus('');
    setOcrError('');
    setTranslatedMarkdown('');
    setMarkdownTranslateStatus('');
    setMarkdownTranslateError('');
    let loadedPdf = false;
    try {
      const data = localBytes ?? await loadPdf(name);
      if (requestId !== pdfTextRequestRef.current) return;
      setPdfLoadErrorKey(data ? '' : 'pdfLibraryError');
      if (data) {
        loadedPdf = true;
        setPdfData(data);
        setIsTooltipVisible(false);
        if (!localBytes) {
          setLastPdfName(name);
          localStorage.setItem('mist_last_pdf', name);
          await loadSavedMarkdown(name, language, requestId);
        }
      }
    } catch (err) {
      console.error('Document load failed:', err);
      if (!loadedPdf && requestId === pdfTextRequestRef.current) setPdfLoadErrorKey('pdfLibraryError');
    } finally {
      setTimeout(() => {
        if (requestId === pdfTextRequestRef.current) setIsPdfMasking(false);
      }, 0);
    }
  };

  const importPdfs = async (files, folder) => {
    for (const file of files) {
      await savePdf(file.name, new Uint8Array(await file.arrayBuffer()), folder);
    }
    setPdfs(await loadPdfList());
    await handleSelectPdf(files[0].name);
  };

  const handleOpenPdf = () => emptyPdfInputRef.current.click();
  const handleTrySamplePdf = () => openFromEmptyState();

  const openFromEmptyState = async (file) => {
    const isSample = !file;
    setInvalidPdfDrop(false);
    setSampleDownloadFailed(false);
    setPdfLoadErrorKey('');
    setIsOpeningPdf(true);
    try {
      if (isSample) {
        let blob;
        try {
          const response = await fetch(`${import.meta.env.BASE_URL}sample.pdf`);
          if (!response.ok) throw new Error(`Could not load sample PDF (HTTP ${response.status})`);
          blob = await response.blob();
        } catch (error) {
          console.error('Sample PDF download failed:', error);
          setSampleDownloadFailed(true);
          return;
        }
        let library = [];
        try {
          library = await loadPdfList();
        } catch (error) {
          console.warn('Could not read the PDF library:', error);
        }
        let name = 'Sample.pdf';
        for (let copy = 2; library.some(pdf => pdf.name === name); copy += 1) {
          name = `Sample (${copy}).pdf`;
        }
        file = new File([blob], name, { type: 'application/pdf' });
      }
      setDocumentViewMode('pdf');
      // Show the file first and save it afterwards: the storage engine may be
      // slow, fail or never start, and none of that should block reading.
      // Separate copies, because pdf.js may take over the viewer's buffer.
      const viewerBytes = new Uint8Array(await file.arrayBuffer());
      const libraryBytes = new Uint8Array(await file.arrayBuffer());
      const opened = handleSelectPdf(file.name, lastLang, false, isSample, viewerBytes);
      const requestId = pdfTextRequestRef.current;
      await opened;
      void saveOpenedPdf(file.name, libraryBytes, requestId);
    } catch (error) {
      console.error('PDF import failed:', error);
      setPdfLoadErrorKey('pdfLoadError');
    } finally {
      setIsOpeningPdf(false);
    }
  };

  const saveOpenedPdf = async (name, bytes, requestId) => {
    const isCurrent = () => requestId === pdfTextRequestRef.current;
    const slowSave = setTimeout(() => {
      if (isCurrent()) setUnsavedPdfName(name);
    }, UNSAVED_NOTICE_DELAY_MS);
    try {
      await savePdf(name, bytes, undefined); // no folder
    } catch (error) {
      console.error('Could not save the open PDF to the library:', error);
      if (isCurrent()) setUnsavedPdfName(name);
      return;
    } finally {
      clearTimeout(slowSave);
    }
    try {
      setPdfs(await loadPdfList());
      if (!isCurrent()) return;
      inMemoryPdfNameRef.current = null;
      setUnsavedPdfName('');
      setLastPdfName(name);
      localStorage.setItem('mist_last_pdf', name);
      await loadSavedMarkdown(name, lastLangRef.current, requestId);
    } catch (error) {
      console.warn('Could not refresh the library after saving:', error);
    }
  };

  const handleEmptyViewerDrop = (event) => {
    event.preventDefault();
    setIsDraggingPdf(false);
    const file = event.dataTransfer.files[0];
    if (!file || isOpeningPdf) return;
    if (!isPdfFile(file)) {
      setInvalidPdfDrop(true);
      return;
    }
    return openFromEmptyState(file);
  };

  useEffect(() => {
    if (!chatOpen || !pdfData || !currentPdfName || pdfContent) return;

    const cachedText = pdfTextCacheRef.current.get(currentPdfName);
    if (cachedText !== undefined) {
      setPdfContent(cachedText);
      return;
    }

    let cancelled = false;
    const requestId = pdfTextRequestRef.current;

    const run = async () => {
      const text = await extractText(pdfData);
      if (cancelled || requestId !== pdfTextRequestRef.current) return;
      pdfTextCacheRef.current.set(currentPdfName, text);
      setPdfContent(text);
    };

    if ('requestIdleCallback' in window) {
      const idleId = window.requestIdleCallback(run, { timeout: 2000 });
      return () => {
        cancelled = true;
        window.cancelIdleCallback(idleId);
      };
    }

    const timeoutId = window.setTimeout(run, 250);
    return () => {
      cancelled = true;
      window.clearTimeout(timeoutId);
    };
  }, [chatOpen, currentPdfName, pdfData, pdfContent]);

  const handleHeaderRename = async () => {
    if (!renameValue.trim() || renameValue === currentPdfName) {
      setIsRenaming(false);
      return;
    }
    const success = await renamePdf(currentPdfName, renameValue);
    if (success) {
      setCurrentPdfName(renameValue);
      setLastPdfName(renameValue);
      localStorage.setItem('mist_last_pdf', renameValue);
    }
    setIsRenaming(false);
  };

  // Consumes files handed off from tc-storage (the sibling drive app on the
  // same origin) via the shared-bus `pdf-viewer-inbox` topic: user clicked
  // "open in tc-pdf-viewer" on a PDF preview there. Imported PDFs are added
  // through the normal savePdf() path (see services/storageHandoffInbox.js),
  // then the library list is refreshed and the newest import is opened —
  // best-effort, since the user likely just opened this tab for that PDF.
  useEffect(() => {
    const handleInboxRecord = (record) => {
      importFromHandoffInbox(record, {
        onImported: async (names) => {
          try {
            setPdfs(await loadPdfList());
          } catch (err) {
            console.warn('tc-pdf-viewer: failed to refresh pdf list after inbox import', err);
          }
          const newest = names[names.length - 1];
          if (newest) handleSelectPdf(newest);
        },
      });
    };

    try {
      const record = readShared(pdfHandoffInboxTopic);
      if (record) handleInboxRecord(record);
    } catch (err) {
      console.warn('tc-pdf-viewer: failed to read pdf-viewer-inbox on mount', err);
    }

    let unsubscribe = () => {};
    try {
      unsubscribe = subscribeShared(pdfHandoffInboxTopic, handleInboxRecord);
    } catch (err) {
      console.warn('tc-pdf-viewer: failed to subscribe to pdf-viewer-inbox', err);
    }
    return () => unsubscribe();
  }, []);

  // Tokens arrive far faster than the tooltip needs to repaint (every render
  // re-parses the partial markdown), so streamed text is flushed once per
  // animation frame rather than once per token.
  const streamFrameRef = useRef(0);
  const streamPendingRef = useRef(null);
  // Bumped whenever the tooltip target changes (new selection / close) so a
  // still-running stream can't paint into the tooltip the user moved on from.
  const streamGenerationRef = useRef(0);

  const cancelTooltipStream = useCallback(() => {
    streamGenerationRef.current += 1;
    if (streamFrameRef.current) {
      cancelAnimationFrame(streamFrameRef.current);
      streamFrameRef.current = 0;
    }
    streamPendingRef.current = null;
    setIsTooltipStreaming(false);
  }, []);

  const handleHoverText = useCallback((text, pos) => {
    // A new selection supersedes whatever was being read out — and whatever
    // was still streaming into the tooltip for the previous one.
    tts.stop();
    cancelTooltipStream();
    setTooltipPos(pos);
    setTooltipText(null);
    setLastHoverText(text);
    setIsTooltipVisible(true);
  }, [cancelTooltipStream, tts.stop]);

  const pushStreamedTooltipText = useCallback((full) => {
    // Stay on the "処理中..." panel until there is something to show, so a
    // leading empty/whitespace token doesn't flash an empty result box.
    streamPendingRef.current = full.trim() ? full : 'loading';
    if (streamFrameRef.current) return;
    streamFrameRef.current = requestAnimationFrame(() => {
      streamFrameRef.current = 0;
      if (streamPendingRef.current === null) return;
      setTooltipText(streamPendingRef.current);
      streamPendingRef.current = null;
    });
  }, []);

  const endTooltipStream = useCallback((finalText) => {
    if (streamFrameRef.current) {
      cancelAnimationFrame(streamFrameRef.current);
      streamFrameRef.current = 0;
    }
    streamPendingRef.current = null;
    setIsTooltipStreaming(false);
    setTooltipText(finalText);
  }, []);

  const handleRequestExplanation = async () => {
    if (!lastHoverText) return;
    cancelTooltipStream();
    const generation = streamGenerationRef.current;
    setTooltipText('loading');
    setIsTooltipStreaming(true);
    try {
      const contextMarkdown = ocrMarkdown || await getOcrMarkdown(currentPdfName) || '';
      const explanation = await explainText(lastHoverText, {
        contextMarkdown,
        pdfName: currentPdfName || '',
        onDelta: (_delta, full) => {
          if (generation === streamGenerationRef.current) pushStreamedTooltipText(full);
        },
      });
      if (generation === streamGenerationRef.current) endTooltipStream(explanation);
    } catch (err) {
      console.error('Could not process selected text:', err);
      if (generation === streamGenerationRef.current) endTooltipStream(messages.explanationFailed);
    }
  };

  const handleRequestTranslation = async (lang) => {
    if (!lastHoverText || !requireAiModel('translate')) return;
    cancelTooltipStream();
    const generation = streamGenerationRef.current;
    setTooltipText('loading');
    setIsTooltipStreaming(true);
    setLastLang(lang);
    localStorage.setItem('mist_last_lang', lang);
    try {
      const translation = await translateText(lastHoverText, lang, {
        onDelta: (_delta, full) => {
          if (generation === streamGenerationRef.current) pushStreamedTooltipText(full);
        },
      });
      if (generation === streamGenerationRef.current) endTooltipStream(translation);
    } catch (err) {
      console.error('Could not process selected text:', err);
      if (generation === streamGenerationRef.current) endTooltipStream(messages.translationFailed);
    }
  };

  const handleSwitchLanguage = (lang) => {
    setLastLang(lang);
    localStorage.setItem('mist_last_lang', lang);
  };

  const usePdfText = async () => {
    if (!pdfData || isPdfMasking || ocrMarkdown || isCurrentOcrBusy || pdfTextStatus === 'loading') return;

    const requestId = pdfTextRequestRef.current;
    const editRevision = ocrEditRevisionRef.current;
    setPdfTextStatus('loading');
    const text = await extractText(pdfData, Infinity, { plainText: true });
    if (requestId !== pdfTextRequestRef.current || currentPdfNameRef.current !== currentPdfName) return;
    setPdfTextStatus('');
    if (editRevision !== ocrEditRevisionRef.current) return;
    if (!text.trim()) {
      setPdfTextStatus('empty');
      return;
    }

    // Escape Markdown punctuation so PDF content stays literal in the preview.
    const markdown = text.replace(/[\\`*_{}\[\]()<>#+.!~|&$=:\-]/g, '\\$&');
    ocrEditedRef.current = true;
    ocrEditRevisionRef.current += 1;
    setOcrError('');
    setOcrMarkdown(markdown);
  };

  const createSampleMarkdown = () => {
    setShowSampleMarkdownPrompt(false);
    setMarkdownModeRequest(current => ({ mode: 'source', id: (current?.id ?? 0) + 1 }));
    setDocumentViewMode('markdown');
    return usePdfText();
  };

  const runOcrToMarkdown = async () => {
    if (!pdfData || !currentPdfName || !requireAiModel('ocr')) return;

    ocrEditedRef.current = false;
    ocrEditRevisionRef.current += 1;
    setDocumentViewMode(prev => prev === 'pdf' ? 'markdown' : prev);
    setOcrMarkdown('');
    setOcrError('');
    setOcrStatus('Queued');
    enqueueAiJob({
      type: 'ocr',
      pdfName: currentPdfName,
    });
  };

  const saveCurrentOcrMarkdown = async () => {
    if (!currentPdfName || !ocrMarkdown || isCurrentOcrBusy) return;
    const editRevision = ocrEditRevisionRef.current;
    setOcrError('');
    setOcrStatus('Saving...');
    try {
      await saveOcrMarkdown(currentPdfName, ocrMarkdown);
      if (editRevision === ocrEditRevisionRef.current) ocrEditedRef.current = false;
      setOcrMarkdownIndex(getOcrMarkdownIndexSnapshot());
      window.dispatchEvent(new CustomEvent('sync-data-updated'));
      if (resolveAiModel('chat')) {
        setOcrStatus('Generating summary...');
        try {
          await generateAndSaveOcrSummary(currentPdfName, ocrMarkdown);
        } catch (summaryErr) {
          console.warn('Failed to generate OCR summary:', summaryErr);
        }
      }
      setOcrStatus('Saved');
    } catch (err) {
      console.error('Could not save OCR text:', err);
      setOcrError('ocrSaveFailed');
      setOcrStatus('Save failed');
    }
  };

  const handleTranslateMarkdown = async (targetLanguage, { force = false } = {}) => {
    if (!currentPdfName || !ocrMarkdown) return;

    try {
      if (!force) {
        const savedTranslation = await getTranslatedMarkdown(currentPdfName, targetLanguage);
        if (savedTranslation) {
          handleSwitchLanguage(targetLanguage);
          setMarkdownTranslateError('');
          setTranslatedMarkdown(savedTranslation);
          setMarkdownTranslateStatus(`Loaded ${targetLanguage} translation`);
          return;
        }
      }

      if (!requireAiModel('translate')) return;
      handleSwitchLanguage(targetLanguage);
      setMarkdownTranslateError('');
      setMarkdownTranslateStatus(`Queued translation to ${targetLanguage}`);
      setTranslatedMarkdown('');
      enqueueAiJob({
        type: 'translation',
        pdfName: currentPdfName,
        language: targetLanguage,
        markdown: ocrMarkdown,
        sourcePdfCid: ocrMarkdownIndex[currentPdfName]?.sourcePdfCid || null,
      });
    } catch (err) {
      console.error('Could not prepare translation:', err);
      setMarkdownTranslateError('translationFailed');
      setMarkdownTranslateStatus('Translation failed');
    }
  };

  const copyOcrMarkdown = async () => {
    if (!ocrMarkdown) return;
    await navigator.clipboard.writeText(ocrMarkdown);
  };

  const downloadOcrMarkdown = () => {
    if (!ocrMarkdown) return;
    const baseName = (currentPdfName || 'document.pdf').replace(/\.pdf$/i, '');
    const blob = new Blob([ocrMarkdown], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${baseName}.md`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const closeTooltip = () => {
    tts.stop();
    cancelTooltipStream();
    setIsTooltipVisible(false);
  };

  const openAiJobTarget = (job) => {
    const mode = job.type === 'translation' ? 'translation' : 'preview';
    const language = job.language || lastLangRef.current;

    setDocumentViewMode('markdown');
    setMarkdownModeRequest(current => ({ mode, id: (current?.id ?? 0) + 1 }));

    if (job.type === 'translation' && language) {
      setLastLang(language);
      localStorage.setItem('mist_last_lang', language);
    }

    if (currentPdfNameRef.current !== job.pdfName) {
      handleSelectPdf(job.pdfName, language);
    }
  };

  return (
    <div
      ref={containerRef}
      className={`app-container ${sidebarOpen ? 'sidebar-pg-open' : 'sidebar-pg-closed'} ${chatOpen ? 'chat-pg-open' : 'chat-pg-closed'}`}
      style={{
        '--sidebar-width': `${sidebarWidth}px`,
        '--chat-width': `${chatWidth}px`
      }}
    >
      <input
        ref={emptyPdfInputRef}
        type="file"
        accept="application/pdf"
        hidden
        onChange={event => {
          const file = event.currentTarget.files[0];
          event.currentTarget.value = '';
          if (file) {
            if (showOnboarding) closeOnboarding();
            return openFromEmptyState(file);
          }
        }}
      />
      <Sidebar
        aiSettingsRequest={aiSettingsRequest}
        locale={currentAiSettings.locale}
        onOpenPdf={handleOpenPdf}
        onTrySamplePdf={handleTrySamplePdf}
        isOpeningPdf={isOpeningPdf}
        onSelectPdf={handleSelectPdf}
        onImportPdfs={importPdfs}
        currentPdfName={currentPdfName}
        onOpenSync={() => setIsSyncOpen(true)}
        isSyncActive={syncStatus === 'connected' || syncStatus === 'connecting'}
        pdfs={pdfs}
        setPdfs={setPdfs}
        customFolders={customFolders}
        setCustomFolders={setCustomFolders}
        ocrMarkdownIndex={ocrMarkdownIndex}
      />

      <div
        className={`resizer-handle sidebar-resizer ${isResizingSidebar ? 'is-resizing' : ''}`}
        onMouseDown={() => setIsResizingSidebar(true)}
      />

      <main className="main-content">
        <header className="main-header">
          <button
            className="sidebar-toggle"
            onClick={() => {
              setIsPdfMasking(true);
              setSidebarOpen(!sidebarOpen);
              setTimeout(() => {
                setIsPdfMasking(false);
              }, 600);
            }}
            title="サイドバーを切替"
          >
            {sidebarOpen ? <PanelLeftClose size={18} /> : <PanelLeftOpen size={18} />}
          </button>

          <div className="current-file-badge">
            {currentPdfName && (
              isRenaming ? (
                <input
                  className="rename-header-input"
                  value={renameValue}
                  onInput={e => setRenameValue(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Enter') handleHeaderRename();
                    if (e.key === 'Escape') setIsRenaming(false);
                  }}
                  onBlur={handleHeaderRename}
                  autoFocus
                />
              ) : (
                <div className="file-name-display" onClick={() => { setIsRenaming(true); setRenameValue(currentPdfName); }} title="クリックして名前を変更">
                  <span className="editable-name">{currentPdfName}</span>
                </div>
              )
            )}
          </div>

          <div className="document-view-switcher">
            <button
              className={documentViewMode === 'pdf' ? 'active' : ''}
              onClick={() => setDocumentViewMode('pdf')}
              disabled={!pdfData}
              title="PDF view"
            >
              PDF
            </button>
            <button
              className={documentViewMode === 'markdown' ? 'active' : ''}
              onClick={() => setDocumentViewMode('markdown')}
              disabled={!pdfData}
              title="Markdown view"
            >
              {isCurrentOcrBusy ? <RefreshCw size={16} className="spinning" /> : <FileText size={16} />}
              Markdown
            </button>
            <button
              className={documentViewMode === 'split' ? 'active' : ''}
              onClick={() => setDocumentViewMode('split')}
              disabled={!pdfData}
              title={messages.splitViewTitle}
            >
              {messages.splitView}
            </button>
          </div>

          <button
            className={`chat-toggle ${chatOpen ? 'active' : ''}`}
            onClick={() => {
              setIsPdfMasking(true);
              setChatOpen(!chatOpen);
              setTimeout(() => {
                setIsPdfMasking(false);
              }, 600);
            }}
            title={messages.aiChat}
          >
            <MessageCircle size={18} />
            <span className="chat-toggle-text">{messages.aiChat}</span>
          </button>
        </header>

        {aiSetupTask && aiSetupTask !== 'chat' && (
          <div className="ai-setup-notice">
            <span role="status">{aiCopy.noModel}</span>
            <button type="button" className="secondary-action" onClick={openAiSettings}>{aiCopy.settingsTitle}</button>
          </div>
        )}

        {unsavedPdfName && pdfData && unsavedPdfName === currentPdfName && (
          <div className="ai-setup-notice">
            <span role="status">{messages.pdfNotSaved}</span>
          </div>
        )}

        {showSampleMarkdownPrompt && !unsavedPdfName && pdfData && !ocrMarkdown && documentViewMode === 'pdf' && (
          <div className="sample-markdown-prompt">
            <span role="status">{messages.sampleMarkdownPrompt}</span>
            <button type="button" className="primary" disabled={isPdfMasking || isCurrentOcrBusy || pdfTextStatus === 'loading'} onClick={createSampleMarkdown}>
              {messages.usePdfText}
            </button>
            <button type="button" className="secondary-action" onClick={() => setShowSampleMarkdownPrompt(false)}>
              {messages.dismissSampleMarkdownPrompt}
            </button>
          </div>
        )}

        <div className="viewer-and-chat">
          <div className={`document-viewer-wrapper mode-${documentViewMode}`} style={{ flex: 1, position: 'relative', display: 'flex', minWidth: 0 }}>
            <div className={`pdf-mask ${isPdfMasking ? 'active' : ''}`}></div>
            {!pdfData && (
              <div
                className={`pdf-viewer-container empty-state pdf-start${isDraggingPdf ? ' drag-active' : ''}`}
                onDragOver={event => {
                  if (!event.dataTransfer.types.includes('Files')) return;
                  event.preventDefault();
                  if (!isOpeningPdf) setIsDraggingPdf(true);
                }}
                onDragLeave={event => {
                  if (!event.currentTarget.contains(event.relatedTarget)) setIsDraggingPdf(false);
                }}
                onDrop={handleEmptyViewerDrop}
              >
                {pdfLoadErrorKey && <p role="alert">{messages[pdfLoadErrorKey]}</p>}
                {sampleDownloadFailed && <p role="alert">{messages.sampleDownloadError}</p>}
                {invalidPdfDrop && <p role="alert">{messages.invalidPdfDrop}</p>}
                <div className="pdf-start-actions">
                  {canContinueReading && (
                    <button type="button" className="primary" disabled={isOpeningPdf || isPdfMasking} onClick={() => handleSelectPdf(lastPdfName, lastLang, true)}>
                      {messages.continueReadingPdf.replace('{name}', () => lastPdfName)}
                    </button>
                  )}
                  <button type="button" className="primary" disabled={isOpeningPdf} onClick={handleOpenPdf}>
                    {messages.openPdfFile}
                  </button>
                  <button type="button" className="secondary-action" disabled={isOpeningPdf} onClick={handleTrySamplePdf}>
                    {messages.trySamplePdf}
                  </button>
                </div>
                <p className="pdf-drop-hint">{messages.dropPdfHint}</p>
              </div>
            )}
            {pdfData && (documentViewMode === 'pdf' || documentViewMode === 'split') && (
              <div className="document-pane pdf-pane">
                <PdfViewer
                  locale={currentAiSettings.locale}
                  pdfData={pdfData}
                  resumeLastPage={resumeLastPage}
                  fileName={currentPdfName}
                  currentPdfCid={pdfs.find(file => file.name === currentPdfName)?.cid}
                  ocrSource={ocrMarkdownIndex[currentPdfName]}
                  translationSources={translatedMarkdownIndex[currentPdfName]}
                  onHoverText={handleHoverText}
                  onOpenPdf={handleOpenPdf}
                  currentHoverText={tooltipText}
                />
              </div>
            )}
            {pdfData && (documentViewMode === 'markdown' || documentViewMode === 'split') && (
              <div className="document-pane markdown-pane">
                <MarkdownViewer
                  locale={currentAiSettings.locale}
                  fileName={currentPdfName}
                  currentPdfCid={pdfs.find(file => file.name === currentPdfName)?.cid}
                  ocrSource={ocrMarkdownIndex[currentPdfName]}
                  translationSources={translatedMarkdownIndex[currentPdfName]}
                  markdown={ocrMarkdown}
                  onChange={value => {
                    ocrEditedRef.current = true;
                    ocrEditRevisionRef.current += 1;
                    setOcrMarkdown(value);
                  }}
                  status={currentOcrStatus}
                  error={messages[currentOcrError]}
                  isRunning={isCurrentOcrBusy}
                  hasPdf={Boolean(pdfData)}
                  onUsePdfText={usePdfText}
                  pdfTextStatus={pdfTextStatus}
                  isLoadingPdf={isPdfMasking}
                  onRunOcr={runOcrToMarkdown}
                  onSave={saveCurrentOcrMarkdown}
                  onCopy={copyOcrMarkdown}
                  onDownload={downloadOcrMarkdown}
                  translatedMarkdown={translatedMarkdown}
                  translationStatus={currentTranslationStatus}
                  translationError={messages[currentTranslationError]}
                  isTranslating={isCurrentTranslationBusy}
                  targetLanguage={lastLang}
                  targetLanguages={getAiSettings().targetLanguages || TRANSLATION_LANGUAGES}
                  onTranslate={handleTranslateMarkdown}
                  modeRequest={markdownModeRequest}
                />
              </div>
            )}
          </div>

          {chatOpen && (
            <div
              className={`resizer-handle chat-resizer-global ${isResizingChat ? 'is-resizing' : ''}`}
              onMouseDown={() => setIsResizingChat(true)}
            />
          )}

          <Chat
            requireAiModel={requireAiModel}
            showAiSetupNotice={aiSetupTask === 'chat'}
            onOpenAiSettings={openAiSettings}
            isOpen={chatOpen}
            locale={currentAiSettings.locale}
            lastExplainedText={lastHoverText}
            currentPdfName={currentPdfName}
            hasPdf={Boolean(pdfData)}
            onOpenPdf={handleOpenPdf}
            onTrySamplePdf={handleTrySamplePdf}
            isOpeningPdf={isOpeningPdf}
            pdfContent={pdfContent}
            ocrMarkdown={ocrMarkdown}
            onResizerMouseDown={() => setIsResizingChat(true)}
            isResizing={isResizingChat}
          />
        </div>

        <Tooltip
          text={tooltipText}
          currentTerm={lastHoverText}
          position={tooltipPos}
          isVisible={isTooltipVisible}
          isStreaming={isTooltipStreaming}
          onClose={closeTooltip}
          onRequestExplanation={handleRequestExplanation}
          onRequestTranslation={handleRequestTranslation}
          onSwitchLanguage={handleSwitchLanguage}
          lastLang={lastLang}
          onSpeak={tts.speak}
          ttsSupported={tts.supported}
          speakingId={tts.speakingId}
          ttsLoadingId={tts.loadingId}
          ttsError={tts.error}
        />
      </main>

      <SyncPanel
        locale={currentAiSettings.locale}
        open={isSyncOpen}
        onClose={() => setIsSyncOpen(false)}
        roomId={roomId}
        status={syncStatus}
        error={syncError}
        peerCount={peerCount}
        onCopyInvite={copyInviteLink}
        onStartSync={startSync}
        onShowQR={() => setIsQrOpen(true)}
        onDisconnect={disconnect}
      />

      <DiffConfirmPanel
        open={isDiffConfirmOpen}
        onAccept={() => {
          setAcceptRemoteState(true);
          setIsDiffConfirmOpen(false);
        }}
        onDisconnect={() => {
          disconnect();
          setIsDiffConfirmOpen(false);
        }}
      />

      <QRPanel
        open={isQrOpen}
        onClose={() => setIsQrOpen(false)}
        url={inviteUrl}
      />

      {visibleAiJobs.length > 0 && (
        <div className="ai-queue-toast">
          <div className="ai-queue-header">
            <RefreshCw size={13} className={runningAiJob ? 'spinning' : ''} />
            <span>{runningAiJob ? messages.jobProcessing : messages.jobQueue}</span>
            {queuedAiJobCount > 0 && <span className="ai-queue-count">{formatJobMessage(messages.jobCount, { count: queuedAiJobCount })}</span>}
          </div>
          <div className="ai-queue-list">
            {visibleAiJobs.map(job => (
              <div
                key={job.id}
                role="button"
                tabIndex={0}
                className={`ai-queue-item ${job.status}`}
                onClick={() => openAiJobTarget(job)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    openAiJobTarget(job);
                  }
                }}
                title={formatJobMessage(messages.jobOpen, { name: job.pdfName })}
              >
                <div className="ai-queue-item-main">
                  <div className="ai-queue-item-title">{getAiJobTitle(job, messages)}</div>
                  <div className="ai-queue-item-status">{getAiJobStatusText(job, messages)}</div>
                </div>
                {(job.status === 'queued' || job.status === 'running') && (
                  <button
                    type="button"
                    className="ai-queue-cancel"
                    onClick={(event) => {
                      event.stopPropagation();
                      cancelAiJob(job.id);
                    }}
                    title={messages.jobCancel}
                  >
                    <X size={13} />
                  </button>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {prefetchProgress && (
        <div className={`prefetch-toast ${prefetchProgress.complete ? 'complete' : ''}`}>
          <RefreshCw size={13} className={prefetchProgress.complete ? '' : 'spinning'} />
          {prefetchProgress.complete
            ? `PDF同期完了 (${prefetchProgress.total}件)`
            : `PDFを同期中 ${prefetchProgress.done}/${prefetchProgress.total}`}
        </div>
      )}

      {showOnboarding && (
        <Onboarding
          locale={currentAiSettings.locale}
          onClose={closeOnboarding}
          onOpenPdf={handleOpenPdf}
          onTrySamplePdf={handleTrySamplePdf}
        />
      )}
    </div>
  );
}

