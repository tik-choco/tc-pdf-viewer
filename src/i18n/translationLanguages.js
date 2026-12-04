/** Translation targets offered by default, one per supported UI locale. */
export const TRANSLATION_LANGUAGES = ['日本語', 'English', '简体中文', '繁體中文'];

/** @type {Record<string, string>} */
const LOCALE_TARGETS = {
    ja: '日本語',
    en: 'English',
    'zh-CN': '简体中文',
    'zh-TW': '繁體中文',
};

/**
 * The translation target that matches a UI locale (e.g. 'en' → 'English').
 * A bare 'zh' maps to Simplified Chinese; unknown locales fall back to Japanese.
 * @param {string | undefined} locale
 */
export function defaultTranslationLanguage(locale) {
    if (locale && LOCALE_TARGETS[locale]) return LOCALE_TARGETS[locale];
    const [base, variant] = String(locale ?? '').toLowerCase().split('-');
    if (base === 'zh') return ['hant', 'tw', 'hk', 'mo'].includes(variant) ? '繁體中文' : '简体中文';
    return LOCALE_TARGETS[base] ?? '日本語';
}
