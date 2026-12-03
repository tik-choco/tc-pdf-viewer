import { expect, test } from 'vitest';
import { getAiJobKindLabel, getAiJobTitle, getAiJobStatusText } from './aiJobs.js';
import { viewerMessages } from './viewer.js';

test.each([
  ['en', ['Summary', 'Translate', 'OCR'], 'Translate to 日本語: 資料.pdf',
    ['Queued', 'Running…', 'Cancelling…', 'Done', 'Failed', 'Cancelled']],
  ['ja', ['要約', '翻訳', '文字認識'], '日本語への翻訳：資料.pdf',
    ['待機中', '処理中…', 'キャンセル中…', '完了', '失敗', 'キャンセル済み']],
  ['zh-CN', ['摘要', '翻译', '文字识别'], '翻译为日本語：資料.pdf',
    ['排队中', '处理中…', '正在取消…', '已完成', '失败', '已取消']],
  ['zh-TW', ['摘要', '翻譯', '文字辨識'], '翻譯為日本語：資料.pdf',
    ['排隊中', '處理中…', '正在取消…', '已完成', '失敗', '已取消']],
])('%s localizes job labels, titles and statuses', (locale, labels, title, statuses) => {
  const messages = viewerMessages(locale);
  const job = { type: 'translation', language: '日本語', pdfName: '資料.pdf' };
  expect(['summary', 'translation', 'ocr'].map(type => getAiJobKindLabel({ type }, messages))).toEqual(labels);
  expect(getAiJobTitle(job, messages)).toBe(title);
  expect(getAiJobTitle({ ...job, type: 'ocr', language: '' }, messages)).toContain(labels[2]);
  expect(['queued', 'running', 'cancelling', 'complete', 'failed', 'cancelled']
    .map(status => getAiJobStatusText({ status }, messages))).toEqual(statuses);
  expect(getAiJobStatusText({ status: 'failed', error: 'translationFailed' }, messages))
    .toBe(messages.translationFailed);

  const progress = getAiJobStatusText({
    ...job, status: 'running', progress: 'jobTranslationProgress', done: 1, total: 3,
  }, messages);
  expect(progress).toContain('日本語');
  expect(progress).toContain('1/3');
  if (locale !== 'en') expect(progress).not.toMatch(/[a-z]/i);
});
