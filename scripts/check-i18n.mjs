import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import ts from 'typescript';
import { AI_MESSAGES } from '../src/i18n/ai.js';
import { VIEWER_MESSAGES } from '../src/i18n/viewer.js';
import { LLM_SETTINGS_MESSAGES } from '@tik-choco/mistai/preact';

let count = 0;
for (const catalogs of [AI_MESSAGES, VIEWER_MESSAGES, LLM_SETTINGS_MESSAGES]) {
    const reference = catalogs.en;
    const keys = Object.keys(reference).sort();
    const placeholders = text => [...text.matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort();
    for (const locale of ['en', 'ja', 'zh-CN', 'zh-TW']) {
        assert.deepEqual(Object.keys(catalogs[locale]).sort(), keys, `${locale}: missing or orphan keys`);
        for (const key of keys) {
            assert.equal(typeof catalogs[locale][key], 'string', `${locale}.${key}`);
            assert.ok(catalogs[locale][key].trim(), `${locale}.${key}: empty`);
            assert.deepEqual(placeholders(catalogs[locale][key]), placeholders(reference[key]), `${locale}.${key}: placeholders`);
            count++;
        }
    }
}
console.log(`i18n: ${count} entries validated across en/ja/zh-CN/zh-TW`);

const languageNames = new Set(['日本語', '简体中文', '繁體中文']);
const existingLiterals = JSON.parse(readFileSync(new URL('./i18n-allowlist.json', import.meta.url), 'utf8'));
const cjk = /[\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\p{Script=Han}]/u;

function checkJsx(directory, path = 'src') {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const filename = `${path}/${entry.name}`;
        if (entry.isDirectory()) {
            if (filename !== 'src/i18n') checkJsx(new URL(`${entry.name}/`, directory), filename);
            continue;
        }
        if (!entry.isFile() || !entry.name.endsWith('.jsx')) continue;

        const source = ts.createSourceFile(filename, readFileSync(new URL(entry.name, directory), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.JSX);
        const allowed = [...(existingLiterals[filename] ?? [])];

        function visit(node) {
            if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node) || ts.isJsxText(node)) {
                const value = node.text.trim();
                if (cjk.test(value) && !languageNames.has(value)) {
                    const index = allowed.indexOf(value);
                    if (index >= 0) {
                        allowed.splice(index, 1);
                    } else {
                        const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source));
                        console.error(`${filename}:${line + 1}:${character + 1}: hard-coded CJK text ${JSON.stringify(value)}`);
                        process.exitCode = 1;
                    }
                }
            }
            ts.forEachChild(node, visit);
        }

        visit(source);
    }
}

checkJsx(new URL('../src/', import.meta.url));
