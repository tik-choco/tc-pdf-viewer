import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('the installed mistlib engine accepts the MistNode options this app uses', () => {
    execFileSync(process.execPath, [fileURLToPath(new URL('./check-mistlib-engine.mjs', import.meta.url))], { timeout: 30000 });
});
