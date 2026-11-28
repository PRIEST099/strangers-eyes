#!/usr/bin/env node
// scripts/check-dist.mjs: runs after `vite build` (web "postbuild"). Fails if any DEV-only code reached the
// production bundle (AC-065). Every file under web/src/dev carries the marker string (check-boundaries R20).
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const MARKER = '__SE_DEV_ONLY__';
const dist = resolve(process.argv[2] ?? fileURLToPath(new URL('../web/dist', import.meta.url)));
if (!existsSync(dist)) {
  console.error(`check-dist: ${dist} does not exist; run the build first`);
  process.exit(1);
}
const hits = [];
const walk = (d) => {
  for (const name of readdirSync(d)) {
    const p = join(d, name);
    if (statSync(p).isDirectory()) walk(p);
    else if (/\.(js|mjs|css|html|json|map|webmanifest)$/.test(name) && readFileSync(p, 'utf8').includes(MARKER)) hits.push(relative(dist, p));
  }
};
walk(dist);
if (hits.length) {
  console.error(`check-dist: DEV-only code found in the production build:\n  ${hits.join('\n  ')}`);
  process.exit(1);
}

// The service worker's navigation fallback must not swallow real files the app links to: About's licence notices
// (*.md) would otherwise open the app shell once the worker controls the page (T-092 review; vite.config.ts
// NAVIGATE_FALLBACK_DENYLIST). Workbox writes the denylist as regex literals inside `denylist:[…]`.
const swPath = join(dist, 'sw.js');
if (!existsSync(swPath)) {
  console.error('check-dist: sw.js is missing from the build');
  process.exit(1);
}
const deny = /denylist:\[([^\]]*)\]/.exec(readFileSync(swPath, 'utf8'));
const required = ['/\\.md$/', '/^\\/__\\//'];
const missing = deny ? required.filter((re) => !deny[1].split(',').includes(re)) : required;
if (missing.length) {
  console.error(`check-dist: sw.js navigateFallback denylist lacks ${missing.join(' ')} (found: ${deny ? deny[1] : 'no denylist'})`);
  process.exit(1);
}
// D-190 Web Share Target: the generated worker imports exactly one script, share-target.js, and it ships. That script is
// the only code that answers a POST (/share-target) and must never fetch anything or import more code (the photo stays
// on the device; invariants 2 and 9). The manifest declares the matching share_target (POST multipart, files only).
const swText = readFileSync(swPath, 'utf8');
// Literal arguments only: Workbox's own AMD loader calls importScripts(<variable>) for its define() dependencies,
// which must be nothing but the workbox runtime chunk.
const imports = [...swText.matchAll(/importScripts\(([^)]*)\)/g)].flatMap((m) => m[1].split(',').map((s) => s.trim()))
  .filter((a) => /^["'`]/.test(a));
const amdDeps = [...swText.matchAll(/\bdefine\(\[([^\]]*)\]/g)].flatMap((m) => m[1].split(',').map((s) => s.trim()));
if (imports.length !== 1 || !/^["'`]share-target\.js["'`]$/.test(imports[0]) || !amdDeps.every((d) => /^["']\.\/workbox-[\w-]+["']$/.test(d))) {
  console.error(`check-dist: sw.js must importScripts exactly "share-target.js" and load only workbox chunks (found: ${imports.join(' ') || 'none'}; define deps: ${amdDeps.join(' ') || 'none'})`);
  process.exit(1);
}
// D-190 review: no skipWaiting at install (vite.config.ts skipWaiting: false). Workbox then adds only a SKIP_WAITING
// message listener, which nothing posts; a bare self.skipWaiting() would let an update delete chunks an open page loads.
if (/skipWaiting\(\)/.test(swText.replace(/["']SKIP_WAITING["']\s*===\s*[\w$]+\.data\.type\s*&&\s*self\.skipWaiting\(\)/g, ''))) {
  console.error('check-dist: sw.js calls skipWaiting() outside the SKIP_WAITING message listener (vite.config.ts must keep skipWaiting: false)');
  process.exit(1);
}
const shareJs = join(dist, 'share-target.js');
const shareText = existsSync(shareJs) ? readFileSync(shareJs, 'utf8') : null;
if (shareText === null || /\bfetch\s*\(|\bimportScripts\b|\bXMLHttpRequest\b|\/__\//.test(shareText) || !/request\.method === 'POST'/.test(shareText)) {
  console.error('check-dist: share-target.js is missing, or fetches, imports code, touches /__/, or lost its POST-only check');
  process.exit(1);
}
const manifestPath = join(dist, 'manifest.webmanifest');
const st = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, 'utf8')).share_target : undefined;
const stFiles = st?.params?.files;
if (!st || st.action !== '/share-target' || st.method !== 'POST' || st.enctype !== 'multipart/form-data'
  || !Array.isArray(stFiles) || stFiles.length !== 1 || stFiles[0].name !== 'photo' || st.params.url !== undefined || st.params.text !== undefined) {
  console.error(`check-dist: manifest.webmanifest share_target is missing or changed shape (found: ${JSON.stringify(st)})`);
  process.exit(1);
}
// The App Check debug flag is set only inside `if (import.meta.env.DEV)` (web/src/firebase/init.ts, T-101). The SDK
// itself only READS the global, so any assignment to it in the build means a debug token path shipped (D-118).
const DEBUG_FLAG_WRITE = /FIREBASE_APPCHECK_DEBUG_TOKEN['"`]?\]?\s*(?:=(?!=)|\?\?=|\|\|=|&&=)/;
const flagWrites = [];
const walkJs = (d) => {
  for (const name of readdirSync(d)) {
    const p = join(d, name);
    if (statSync(p).isDirectory()) walkJs(p);
    else if (/\.(js|mjs|html)$/.test(name) && DEBUG_FLAG_WRITE.test(readFileSync(p, 'utf8'))) flagWrites.push(relative(dist, p));
  }
};
walkJs(dist);
if (flagWrites.length) {
  console.error(`check-dist: the build assigns FIREBASE_APPCHECK_DEBUG_TOKEN (DEV-only):\n  ${flagWrites.join('\n  ')}`);
  process.exit(1);
}
console.log('check-dist: ok (no DEV-only code in the build; no App Check debug flag write; sw.js never answers *.md or /__/ with index.html; sw.js imports only share-target.js, which never fetches; no install-time skipWaiting; manifest share_target is POST files-only)');
