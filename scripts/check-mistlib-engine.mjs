// Verifies that the installed @tik-choco/mistlib engine satisfies the installed
// @tik-choco/mistlib-web wrapper from npm.
//
// The wrapper destructures the engine's namespace object, so a removed export
// silently becomes `undefined` and only fails when something calls it. This
// turns that into an up-front failure before deploying. The wrapper itself is
// the source of truth (its peerDependency, imports and event constants), so the
// check follows whichever wrapper version npm installed rather than the
// unreleased wrapper at mistlib-examples HEAD.
//
// It also starts the real engine with the app's own signaling config: an engine
// that does not know a config value (0.7.1 and `nostr_auto`) has every export
// yet refuses to initialise, which breaks storage and sync on the built site.
//
//   node scripts/check-mistlib-engine.mjs

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Read from node_modules directly: the wrapper's exports map hides package.json.
const root = fileURLToPath(new URL('..', import.meta.url));
const pkgDir = (name) => join(root, 'node_modules', name);
const readPkg = (name) => JSON.parse(readFileSync(join(pkgDir(name), 'package.json'), 'utf8'));

const wrapperPkg = readPkg('@tik-choco/mistlib-web');
const enginePkg = readPkg('@tik-choco/mistlib');
const peer = wrapperPkg.peerDependencies?.['@tik-choco/mistlib'];
const label = `@tik-choco/mistlib-web@${wrapperPkg.version} / @tik-choco/mistlib@${enginePkg.version}`;

if (peer !== enginePkg.version) {
    console.error(`${label}: wrapper requires engine ${peer}, installed ${enginePkg.version}`);
    process.exit(1);
}

const wrapperSource = readFileSync(join(pkgDir('@tik-choco/mistlib-web'), 'index.js'), 'utf8');
const required = ['default', ...[...wrapperSource.matchAll(/\b(\w+): mist_\w+/g)].map((m) => m[1])];
assert.ok(required.length > 1, 'could not find engine imports in the wrapper');

const engineEntry = join(pkgDir('@tik-choco/mistlib'), enginePkg.module ?? enginePkg.main ?? 'mistlib_wasm.js');
const engine = await import(pathToFileURL(engineEntry).href);

const missing = required.filter((name) => engine[name] === undefined);
if (missing.length > 0) {
    console.error(`${label}: engine is missing ${missing.length} export(s) the wrapper uses:\n  ${missing.join('\n  ')}`);
    process.exit(1);
}

// The wrapper re-declares the engine's event codes as EVENT_* / MEDIA_EVENT_*
// constants; they must agree with the engine's MistEvent / MistMediaEvent. An
// engine event the wrapper has no constant for yet is reported, not fatal: the
// app only compares against the wrapper's constants, so it ignores that event.
const wrapper = await import('@tik-choco/mistlib-web');
const constantName = (name, prefix) => prefix + name.replace(/([a-z])([A-Z])/g, '$1_$2').toUpperCase();
const known = new Set();
const unnamed = [];
for (const [tableName, prefix] of [['MistEvent', 'EVENT_'], ['MistMediaEvent', 'MEDIA_EVENT_']]) {
    const table = engine[tableName];
    if (!table) continue;
    for (const [name, code] of Object.entries(table)) {
        if (typeof code !== 'number') continue; // skip reverse mappings
        const constant = constantName(name, prefix);
        if (wrapper[constant] === undefined) {
            unnamed.push(`${tableName}.${name} = ${code}`);
            continue;
        }
        assert.equal(wrapper[constant], code, `${tableName}.${name} = ${code}, wrapper ${constant} = ${wrapper[constant]}`);
        known.add(constant);
    }
}
const orphans = Object.keys(wrapper).filter((key) => /^(MEDIA_)?EVENT_/.test(key) && !known.has(key));
assert.deepEqual(orphans, [], `wrapper event constants the engine does not have: ${orphans.join(', ')}`);
if (unnamed.length > 0) console.log(`${label}: engine events without a wrapper constant: ${unnamed.join(', ')}`);

const { mistSignalingConfig } = await import('@tik-choco/mistseed/signaling');
const { normalizeOptions } = await import(pathToFileURL(join(pkgDir('@tik-choco/mistlib-web'), 'options.js')).href);
const config = normalizeOptions(mistSignalingConfig());
engine.initSync({ module: readFileSync(join(pkgDir('@tik-choco/mistlib'), 'mistlib_wasm_bg.wasm')) });
if (!engine.init_with_config('engine-check', JSON.stringify(config))) {
    console.error(`${label}: engine ${engine.get_version()} rejected the app's MistNode options (signaling mode "${config.signaling.mode}")`);
    process.exit(1);
}

console.log(`${label}: MistNode options accepted, all ${required.length} required exports present, ${known.size} event codes agree`);
