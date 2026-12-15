// Cross-platform replacement for `rm -rf <dir>/*` (which fails under native
// Windows PowerShell). Empties a whitelisted top-level directory.
// Usage: node scripts/clean.mjs <dist>
import fs from 'node:fs';
import path from 'node:path';

const ALLOWED = ['dist'];
const target = process.argv[2];

if (!ALLOWED.includes(target)) {
    console.error(`Usage: node scripts/clean.mjs <${ALLOWED.join('|')}>`);
    process.exit(1);
}

const dir = path.resolve(target);

// Safety: only ever operate on <cwd>/<target> itself.
if (path.dirname(dir) !== process.cwd() || path.basename(dir) !== target) {
    console.error(`Refusing to clean unexpected path: ${dir}`);
    process.exit(1);
}

fs.mkdirSync(dir, { recursive: true });
for (const entry of fs.readdirSync(dir)) {
    fs.rmSync(path.join(dir, entry), { recursive: true, force: true });
}
console.log(`Cleaned ${target}/`);
