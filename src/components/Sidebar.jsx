import { useEffect, useState } from 'preact/hooks';
import { consumeVaultLink } from '@tik-choco/mistvault';
import { List, RefreshCw, Settings, Sun, Moon } from 'lucide-preact';
import { FileBrowser } from './sidebar/FileBrowser';
import { SettingsPanel } from './sidebar/SettingsPanel';
import { viewerMessages } from '../i18n/viewer';
import { useTheme } from '../hooks/useTheme';

export default function Sidebar({
    aiSettingsRequest,
    locale,
    onOpenPdf,
    onTrySamplePdf,
    isOpeningPdf,
    onSelectPdf,
    onImportPdfs,
    currentPdfName,
    onOpenSync,
    isSyncActive,
    pdfs,
    setPdfs,
    customFolders,
    setCustomFolders,
    ocrMarkdownIndex,
}) {
    const [pendingVaultCode, setPendingVaultCode] = useState(() => {
        try { return consumeVaultLink(); } catch { return null; }
    });
    const [view, setView] = useState(() => pendingVaultCode ? 'settings' : 'files');
    useEffect(() => {
        if (aiSettingsRequest) setView('settings');
    }, [aiSettingsRequest]);
    const { theme, toggleTheme } = useTheme();
    const isDark = theme === 'dark';

    return (
        <div className="sidebar">
            <div className="sidebar-header">
                <h1>PDF Viewer</h1>
                <div className="nav-icons">
                    <button
                        className={view === 'files' ? 'active' : ''}
                        onClick={() => setView('files')}
                        title="ファイル一覧"
                    >
                        <List size={16} />
                    </button>
                    <button
                        className={isSyncActive ? 'active' : ''}
                        onClick={onOpenSync}
                        title={viewerMessages(locale).syncSettings}
                    >
                        <RefreshCw size={16} className={isSyncActive ? 'spinning' : ''} />
                    </button>
                    <button
                        className={view === 'settings' ? 'active' : ''}
                        onClick={() => setView('settings')}
                        title="AI設定"
                    >
                        <Settings size={16} />
                    </button>
                    <button
                        onClick={toggleTheme}
                        title={isDark ? 'ライトモードに切り替え' : 'ダークモードに切り替え'}
                        aria-label={isDark ? 'Switch to light mode' : 'Switch to dark mode'}
                    >
                        {isDark ? <Sun size={16} /> : <Moon size={16} />}
                    </button>
                </div>
            </div>

            <div className="sidebar-content">
                {view === 'files' ? (
                    <FileBrowser
                        locale={locale}
                        onOpenPdf={onOpenPdf}
                        onTrySamplePdf={onTrySamplePdf}
                        isOpeningPdf={isOpeningPdf}
                        currentPdfName={currentPdfName}
                        onSelectPdf={onSelectPdf}
                        onImportPdfs={onImportPdfs}
                        pdfs={pdfs}
                        setPdfs={setPdfs}
                        customFolders={customFolders}
                        setCustomFolders={setCustomFolders}
                        ocrMarkdownIndex={ocrMarkdownIndex}
                    />
                ) : (
                    <SettingsPanel
                        onClose={() => setView('files')}
                        pendingVaultCode={pendingVaultCode}
                        onResolveVaultLink={() => setPendingVaultCode(null)}
                    />
                )}
            </div>

            <div className="sidebar-footer">
                Powered by <a href="https://github.com/tik-choco-lab/mistlib" target="_blank" rel="noopener noreferrer">mistlib</a>
            </div>
        </div>
    );
}
