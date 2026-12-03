import { useState } from 'preact/hooks';
import {
    Sparkles,
    FileText,
    Check,
    ArrowLeft,
    ArrowRight,
    X,
    Plus,
    Columns2,
    MessageCircle,
    Languages,
    RefreshCw,
    Sun,
} from 'lucide-preact';
import { SettingsPanel } from './sidebar/SettingsPanel';
import { aiMessages } from '../i18n/ai.js';
import { getAiSettings, saveAiSettings } from '../services/aiSettings.js';

const STEP_COUNT = 4;

const WELCOME = {
    ja: {
        language: '日本語',
        title: 'TC PDF Viewer へようこそ！',
        description: 'PDFを読み込んで、OCRでMarkdown化、翻訳、AIチャットでの質問までできるビューアです。',
        setup: 'まずはAIの接続設定だけ準備しましょう。あとから設定画面でいつでも変更できます。',
        start: 'はじめる',
        close: '閉じる',
    },
    en: {
        language: 'English',
        title: 'Welcome to TC PDF Viewer!',
        description: 'Open PDFs, convert them to Markdown with OCR, translate them, and ask questions about them in chat.',
        setup: 'Start by setting up your AI connection. You can change it anytime in Settings.',
        start: 'Get started',
        close: 'Close',
    },
    'zh-CN': {
        language: '简体中文',
        title: '欢迎使用 TC PDF Viewer！',
        description: '打开 PDF，使用 OCR 将其转换为 Markdown，翻译内容，还可以在聊天中提问。',
        setup: '请先设置 AI 连接。之后可以随时在设置中更改。',
        start: '开始',
        close: '关闭',
    },
    'zh-TW': {
        language: '繁體中文',
        title: '歡迎使用 TC PDF Viewer！',
        description: '開啟 PDF，使用 OCR 將其轉換成 Markdown、翻譯內容，還可以在聊天中提問。',
        setup: '請先設定 AI 連線。之後可隨時在設定中變更。',
        start: '開始',
        close: '關閉',
    },
};

const USAGE_FEATURES = [
    {
        icon: Plus,
        title: 'PDFを開く',
        description: 'サイドバーの「＋」ボタンからPDFをアップロード',
    },
    {
        icon: Columns2,
        title: '表示切替',
        description: '上部ボタンで PDF / Markdown / 分割表示を切り替え',
    },
    {
        icon: MessageCircle,
        title: 'AIチャット',
        description: '右上のチャットボタンで、開いているPDFについて質問',
    },
];

const READY_FEATURES = [
    {
        icon: FileText,
        title: 'OCR / Markdown',
        description: 'PDFをMarkdown化して読みやすく表示',
    },
    {
        icon: Languages,
        title: '翻訳',
        description: 'Markdownを他言語に翻訳して並べて読める',
    },
    {
        icon: RefreshCw,
        title: 'デバイス同期',
        description: 'サイドバーの同期ボタンで他のデバイスとライブラリを共有',
    },
    {
        icon: Sun,
        title: 'テーマ',
        description: 'サイドバーのボタンでライト/ダーク切替',
    },
];

function FeatureList({ features }) {
    return (
        <ul className="ob-feature-list">
            {features.map(({ icon: Icon, title, description }) => (
                <li key={title}>
                    <Icon size={18} />
                    <div>
                        <strong>{title}</strong>
                        <span>{description}</span>
                    </div>
                </li>
            ))}
        </ul>
    );
}

function OnboardingDots({ step }) {
    return (
        <div className="ob-dots">
            {Array.from({ length: STEP_COUNT }, (_, i) => (
                <span key={i} className={`ob-dot ${i === step ? 'is-active' : ''}`} />
            ))}
        </div>
    );
}

export function Onboarding({ onClose, locale }) {
    const [step, setStep] = useState(0);
    const welcome = WELCOME[locale];
    const goNext = () => setStep((s) => Math.min(s + 1, STEP_COUNT - 1));
    const goBack = () => setStep((s) => Math.max(s - 1, 0));

    return (
        <div className="ob-overlay">
            <div className="ob-card" role="dialog" aria-modal="true"
                aria-label={step === 0 ? welcome.title : 'はじめてのセットアップ'}>
                <button type="button" className="ob-close" aria-label={welcome.close} onClick={onClose}>
                    <X size={18} />
                </button>

                {step === 0 && (
                    <div className="ob-hero">
                        <Sparkles size={36} />
                        <h2 className="ob-title">{welcome.title}</h2>
                        <div className="ob-languages" role="group" aria-label={aiMessages(locale).language}>
                            {Object.entries(WELCOME).map(([language, messages]) => (
                                <button key={language} type="button" className="ob-btn"
                                    lang={language} aria-pressed={locale === language}
                                    onClick={() => saveAiSettings({ ...getAiSettings(), locale: language })}>
                                    {messages.language}
                                </button>
                            ))}
                        </div>
                        <p>{welcome.description}</p>
                        <p>{welcome.setup}</p>
                    </div>
                )}

                {step === 1 && <div className="ob-body"><SettingsPanel showGuide={false} /></div>}

                {step === 2 && (
                    <>
                        <div className="ob-step-head">
                            <FileText size={24} />
                            <h2 className="ob-title">基本の使い方</h2>
                        </div>
                        <div className="ob-body">
                            <FeatureList features={USAGE_FEATURES} />
                        </div>
                    </>
                )}

                {step === 3 && (
                    <>
                        <div className="ob-step-head">
                            <Check size={24} />
                            <h2 className="ob-title">準備完了です！</h2>
                        </div>
                        <div className="ob-body">
                            <FeatureList features={READY_FEATURES} />
                            <p>それでは、快適なPDFライフを！</p>
                        </div>
                    </>
                )}

                <div className="ob-footer">
                    <OnboardingDots step={step} />
                    <div className="ob-footer-actions">
                        {step > 0 && step < 3 && (
                            <button type="button" className="ob-btn" onClick={goBack}>
                                <ArrowLeft size={16} />
                                戻る
                            </button>
                        )}
                        {step === 0 && (
                            <button type="button" className="ob-btn ob-btn-accent" onClick={goNext}>
                                {welcome.start}
                                <ArrowRight size={16} />
                            </button>
                        )}
                        {step === 1 && (
                            <button type="button" className="ob-btn ob-btn-accent" onClick={goNext}>
                                保存して次へ
                                <ArrowRight size={16} />
                            </button>
                        )}
                        {step === 2 && (
                            <button type="button" className="ob-btn ob-btn-accent" onClick={goNext}>
                                次へ
                                <ArrowRight size={16} />
                            </button>
                        )}
                        {step === 3 && (
                            <button type="button" className="ob-btn ob-btn-accent" onClick={onClose}>
                                完了
                                <Check size={16} />
                            </button>
                        )}
                    </div>
                </div>
            </div>
        </div>
    );
}
