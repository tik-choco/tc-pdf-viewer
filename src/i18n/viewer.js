export const VIEWER_MESSAGES = {
    en: {
        openPdf: 'Open a PDF from the sidebar file browser.',
        emptyPdf: 'This PDF is empty. Open another PDF from the sidebar file browser.',
        emptyMarkdown: 'No Markdown to display. Run OCR or open another PDF from the sidebar file browser.',
        generatingMarkdown: 'Generating OCR Markdown…',
        runOcr: 'Run OCR',
    },
    ja: {
        openPdf: 'サイドバーのファイルブラウザーからPDFを開いてください。',
        emptyPdf: 'このPDFは空です。サイドバーのファイルブラウザーから別のPDFを開いてください。',
        emptyMarkdown: '表示できるMarkdownがありません。OCRを実行するか、サイドバーのファイルブラウザーから別のPDFを開いてください。',
        generatingMarkdown: 'OCRでMarkdownを生成しています…',
        runOcr: 'OCRを実行',
    },
    'zh-CN': {
        openPdf: '请从侧边栏的文件浏览器打开 PDF。',
        emptyPdf: '此 PDF 为空。请从侧边栏的文件浏览器打开另一个 PDF。',
        emptyMarkdown: '没有可显示的 Markdown。请运行 OCR，或从侧边栏的文件浏览器打开另一个 PDF。',
        generatingMarkdown: '正在通过 OCR 生成 Markdown…',
        runOcr: '运行 OCR',
    },
    'zh-TW': {
        openPdf: '請從側邊欄的檔案瀏覽器開啟 PDF。',
        emptyPdf: '此 PDF 是空的。請從側邊欄的檔案瀏覽器開啟另一個 PDF。',
        emptyMarkdown: '沒有可顯示的 Markdown。請執行 OCR，或從側邊欄的檔案瀏覽器開啟另一個 PDF。',
        generatingMarkdown: '正在透過 OCR 產生 Markdown…',
        runOcr: '執行 OCR',
    },
};

export function viewerMessages(locale) {
    return VIEWER_MESSAGES[locale] ?? VIEWER_MESSAGES.ja;
}
