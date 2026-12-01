// Scripted PC zip build — Sahara Rate Scraper v3.9 (server.js v1.2.9).
// Builds FRESH from this source tree (never from any archive) into
// ~/workspace/your_files/Sahara-Rate-Scraper-PC-v3.9.zip and prints
// size + md5. Exactly 8 flat files — never node_modules, .env, or any
// key. HOLD DELIVERY: the owner gets the zip only after the whole site
// is complete (his sequencing, 1 Dec 07:53).
// Run from scraper/:  node scripts/build-zip.mjs
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const SCRAPER_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const ZIP_VERSION = 'v3.9';
const FILES = [
  'server.js',
  'package.json',
  'package-lock.json',
  'start.bat',
  '.env.example',
  'README.md',
  'SETUP-PC-URDU.md',
  'LiveRate.jsx',
];
const OUT_DIR = path.join(process.env.HOME || '', 'workspace', 'your_files');
const OUT = path.join(OUT_DIR, `Sahara-Rate-Scraper-PC-${ZIP_VERSION}.zip`);

function fail(msg) {
  console.error(`build-zip: ${msg}`);
  process.exit(1);
}

// 1. Every file must exist in the source tree.
for (const f of FILES) {
  if (!existsSync(path.join(SCRAPER_DIR, f))) fail(`missing source file: ${f}`);
}
// 2. Version handshake: server.js header + package.json must agree,
//    so the shipped bytes always match the audited tree.
const pkg = JSON.parse(readFileSync(path.join(SCRAPER_DIR, 'package.json'), 'utf8'));
const header = readFileSync(path.join(SCRAPER_DIR, 'server.js'), 'utf8').slice(0, 4000);
if (!header.includes(`v${pkg.version}`)) {
  fail(`version drift: package.json ${pkg.version} not in server.js header`);
}
// 3. No secrets in the zip inputs: the only SCRAPER_KEY value allowed
//    anywhere in the 8 files is the documented placeholder. Check
//    actual assigned values only (quoted literals + env-file style),
//    not code references like process.env.SCRAPER_KEY.
for (const f of FILES) {
  const text = readFileSync(path.join(SCRAPER_DIR, f), 'utf8');
  for (const m of text.matchAll(/SCRAPER_KEY\s*=\s*['"]([^'"]+)['"]/g)) {
    if (m[1] !== 'sahara-demo-scraper-key') fail(`${f}: non-placeholder SCRAPER_KEY value — refusing to zip`);
  }
  for (const m of text.matchAll(/^[^#\n]*SCRAPER_KEY=([^\s'"]+)/gm)) {
    if (m[1] !== 'sahara-demo-scraper-key') fail(`${f}: non-placeholder SCRAPER_KEY value — refusing to zip`);
  }
}

mkdirSync(OUT_DIR, { recursive: true });
try {
  // -j = flat (no directories), -X = no extra attributes, -q = quiet.
  // Overwrite any previous build of the same name.
  execFileSync('zip', ['-j', '-X', '-q', OUT, ...FILES], { cwd: SCRAPER_DIR, stdio: 'inherit' });
} catch (err) {
  fail(`'zip' failed (${err.message}) — install zip or build on a machine that has it`);
}

const buf = readFileSync(OUT);
const md5 = createHash('md5').update(buf).digest('hex');
const size = statSync(OUT).size;
// Verify the archive really holds exactly the 8 files, flat.
const listing = execFileSync('unzip', ['-l', OUT], { encoding: 'utf8' });
const names = listing.split('\n').filter((l) => FILES.some((f) => l.trim().endsWith(f))).map((l) => l.trim().split(/\s+/).pop());
if (names.length !== FILES.length || !FILES.every((f) => names.includes(f))) {
  fail(`zip contents wrong: ${names.join(', ')}`);
}
console.log(`built: ${OUT}`);
console.log(`files: ${FILES.length} flat (${FILES.join(', ')})`);
console.log(`size: ${size} bytes`);
console.log(`md5: ${md5}`);
console.log(`scraper version: ${pkg.version} (zip ${ZIP_VERSION})`);
