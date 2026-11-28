#!/usr/bin/env node
// scripts/check-boundaries.mjs: enforces the import and call-site rules of ARCH §4.2 over web/src and ios/.
// This is how CLAUDE.md invariant 4 ("every Firebase AI Logic call goes through the Egress Gate") is enforced in CI.
//
//   node scripts/check-boundaries.mjs              self-test on planted violations, then check the repo
//   node scripts/check-boundaries.mjs --no-self-test
//   node scripts/check-boundaries.mjs --root <dir> check another tree
//
// Exit code 1 on any violation, or if the self-test fails. Comments are ignored; string contents are NOT
// (so `m['generateContent']` is still caught). Hardened after the T-023 review (boundary-evasion-1..6, boundary-fp-1..3).
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const REPO = resolve(fileURLToPath(new URL('..', import.meta.url)));

const WEB_EXT = /\.(c|m)?(ts|js)x?$/; // .ts .tsx .js .jsx .mts .cts .mjs .cjs
const SKIP_DIRS = new Set(['node_modules', 'dist', 'dev-dist', '.git', 'build', 'build-device', 'DerivedData', '.spm', 'vendor']); // build-device: the git-ignored real-iPhone build (D-194)
export const DEV_MARKER = '__SE_DEV_ONLY__';

function walk(dir, ext, out = []) {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, ext, out);
    else if (ext.test(name)) out.push(p);
  }
  return out;
}

const REGEX_PREFIX_PUNCT = new Set([...'(,=:[!&|?{};+-*%<>~^']);
const REGEX_PREFIX_WORDS = new Set(['return', 'typeof', 'case', 'do', 'else', 'in', 'of', 'new', 'delete', 'void', 'throw', 'yield', 'await', 'instanceof']);
const isIdent = (c) => /[\w$]/.test(c);

/**
 * Remove // and /* *\/ comments while keeping line numbers, string literals and regex literals intact.
 * Regex literals are recognised by the previous significant token, so `/\/*$/` does not open a comment.
 * Errors are biased toward KEEPING text (more matches), never toward dropping code.
 */
export function stripComments(src) {
  let out = '';
  let i = 0;
  let mode = 'code'; // code | line | block | sq | dq | tpl
  let lastSig = ''; // last significant character emitted in code mode
  let word = ''; // identifier being read, or the last one if lastSig is an identifier char
  const emitCode = (c) => {
    out += c;
    if (/\s/.test(c)) return;
    if (isIdent(c)) word = isIdent(lastSig) ? word + c : c;
    lastSig = c;
  };
  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];
    if (mode === 'code') {
      if (c === '/' && n === '/') { mode = 'line'; i += 2; continue; }
      if (c === '/' && n === '*') { mode = 'block'; i += 2; continue; }
      if (c === '/') {
        const regexAllowed = lastSig === '' || REGEX_PREFIX_PUNCT.has(lastSig) || (isIdent(lastSig) && REGEX_PREFIX_WORDS.has(word));
        if (regexAllowed) {
          out += c; i++;
          let inClass = false;
          while (i < src.length) {
            const r = src[i];
            if (r === '\n') break; // not a regex after all; keep going as code
            out += r;
            if (r === '\\') { out += src[i + 1] ?? ''; i += 2; continue; }
            if (r === '[') inClass = true;
            else if (r === ']') inClass = false;
            else if (r === '/' && !inClass) { i++; break; }
            i++;
          }
          lastSig = 'a'; word = '';
          continue;
        }
        emitCode(c); i++; continue;
      }
      if (c === "'") mode = 'sq';
      else if (c === '"') mode = 'dq';
      else if (c === '`') mode = 'tpl';
      if (mode !== 'code') { out += c; lastSig = c; i++; continue; }
      emitCode(c); i++; continue;
    }
    if (mode === 'line') {
      if (c === '\n') { mode = 'code'; out += c; }
      i++; continue;
    }
    if (mode === 'block') {
      if (c === '*' && n === '/') { mode = 'code'; i += 2; continue; }
      if (c === '\n') out += c;
      i++; continue;
    }
    // inside a string literal: keep everything
    out += c;
    if (c === '\\') { out += n ?? ''; i += 2; continue; }
    if ((mode === 'sq' && c === "'") || (mode === 'dq' && c === '"') || (mode === 'tpl' && c === '`')) { mode = 'code'; lastSig = c; }
    else if ((mode === 'sq' || mode === 'dq') && c === '\n') mode = 'code'; // unterminated: recover
    i++;
  }
  return out;
}

/** code[k] === '\\' → [decoded text, escape length] for \xHH, \uHHHH and \u{H…}, or null. Shared by both decoders. */
function decodeEscapeAt(code, k) {
  const KEEP = new Set(["'", '"', '`', '\\', '\n', '\r', ' ', ' ']);
  let m;
  const t = code[k + 1];
  let d = null;
  if (t === 'x' && (m = /^[0-9a-fA-F]{2}/.exec(code.slice(k + 2, k + 4)))) d = [String.fromCodePoint(parseInt(m[0], 16)), 4];
  else if (t === 'u' && (m = /^\{([0-9a-fA-F]{1,6})\}/.exec(code.slice(k + 2, k + 10))) && parseInt(m[1], 16) <= 0x10ffff) d = [String.fromCodePoint(parseInt(m[1], 16)), 2 + m[0].length];
  else if (t === 'u' && (m = /^[0-9a-fA-F]{4}/.exec(code.slice(k + 2, k + 6)))) d = [String.fromCodePoint(parseInt(m[0], 16)), 6];
  if (!d) return null;
  return KEEP.has(d[0]) ? [code.slice(k, k + d[1]), d[1]] : d;
}
/** Length of a line continuation (backslash + line terminator) at code[k], or 0. */
const continuationAt = (code, k) => (code[k] !== '\\' ? 0 : code[k + 1] === '\r' && code[k + 2] === '\n' ? 3 : /[\n\r\u2028\u2029]/.test(code[k + 1] ?? '') ? 2 : 0);

/**
 * T-090 fix round (D-120): every \x / \u escape decoded EVERYWHERE, whatever the literal state (so a regex-vs-division
 * mistake after `}` cannot hide an escaped name), and every line continuation (`'generate\⏎Content'`) joined. The
 * joined line ends where the first one did and empty lines follow, so every later line keeps its number.
 */
export function decodeAllEscapes(code) {
  let out = '';
  let pending = 0;
  for (let i = 0; i < code.length;) {
    const ch = code[i];
    const cont = continuationAt(code, i);
    if (cont) { pending++; i += cont; continue; }
    if (ch === '\\') {
      const d = decodeEscapeAt(code, i);
      if (d) { out += d[0]; i += d[1]; continue; }
      out += ch + (code[i + 1] ?? ''); i += 2; continue;
    }
    out += ch;
    if (ch === '\n' && pending) { out += '\n'.repeat(pending); pending = 0; }
    i++;
  }
  return out + '\n'.repeat(pending);
}

/**
 * T-090: escapes defeat the name-based rules: `m.generateContent(r)` is valid JS, and so is
 * `m['generat\x65Content'](r)`. Takes comment-free code and returns it with every \xHH, \uHHHH and \u{H…} escape
 * decoded inside string and template literals AND in code (identifiers), plus the offsets of the escapes found in code
 * (outside string, template and regex literals: R24). Regex literals are kept as written. An escape that decodes to a
 * quote, a backslash or a line terminator is kept as written, so literal boundaries and line numbers never move. Line
 * continuations are joined by decodeAllEscapes (D-120), the third copy the line rules and R22 run on.
 */
export function decodeEscapes(code) {
  let out = '';
  const identEscapes = [];
  const decodeAt = (k) => decodeEscapeAt(code, k);
  let i = 0;
  let mode = 'code'; // code | sq | dq | tpl (comments are already gone)
  let lastSig = '';
  let word = '';
  const sig = (ch) => {
    if (/\s/.test(ch)) return;
    if (isIdent(ch)) word = isIdent(lastSig) ? word + ch : ch;
    lastSig = ch;
  };
  while (i < code.length) {
    const ch = code[i];
    if (mode === 'code') {
      if (ch === '\\' && (code[i + 1] === 'u' || code[i + 1] === 'x')) {
        identEscapes.push(i);
        const d = decodeAt(i);
        if (d) { out += d[0]; sig(d[0].length === 1 && isIdent(d[0]) ? d[0] : 'a'); i += d[1]; continue; }
        out += ch; i++; continue;
      }
      if (ch === '/') { // same regex-literal heuristic as stripComments
        const regexAllowed = lastSig === '' || REGEX_PREFIX_PUNCT.has(lastSig) || (isIdent(lastSig) && REGEX_PREFIX_WORDS.has(word));
        if (regexAllowed) {
          out += ch; i++;
          let inClass = false;
          while (i < code.length) {
            const r = code[i];
            if (r === '\n') break;
            out += r;
            if (r === '\\') { out += code[i + 1] ?? ''; i += 2; continue; }
            if (r === '[') inClass = true;
            else if (r === ']') inClass = false;
            else if (r === '/' && !inClass) { i++; break; }
            i++;
          }
          lastSig = 'a'; word = '';
          continue;
        }
        out += ch; sig(ch); i++; continue;
      }
      if (ch === "'" || ch === '"' || ch === '`') { mode = ch === "'" ? 'sq' : ch === '"' ? 'dq' : 'tpl'; out += ch; lastSig = ch; i++; continue; }
      out += ch; sig(ch); i++; continue;
    }
    if (ch === '\\') {
      const d = decodeAt(i);
      if (d) { out += d[0]; i += d[1]; continue; }
      out += ch + (code[i + 1] ?? ''); i += 2; continue;
    }
    out += ch;
    if ((mode === 'sq' && ch === "'") || (mode === 'dq' && ch === '"') || (mode === 'tpl' && ch === '`')) { mode = 'code'; lastSig = ch; }
    else if ((mode === 'sq' || mode === 'dq') && ch === '\n') mode = 'code';
    i++;
  }
  return { code: out, identEscapes };
}

const norm = (p) => p.split(sep).join('/');
const isTest = (rel) => /\.test\.(c|m)?(ts|js)x?$/.test(rel);
const isDev = (rel) => rel.startsWith('web/src/dev/');
// Only the Day-1 spikes may call the SDK directly (ARCH §4.2); dev/bench, dev/slice and dev/selftest go through the gate.
const isSpike = (rel) => rel.startsWith('web/src/dev/spikes/');
const inDir = (target, dir) => target === dir || target.startsWith(dir + '/');

/**
 * Line rules. `only`: files allowed to match (repo-relative). `exempt(rel)`: files the rule ignores.
 * `scope(rel)`: the only files the rule applies to. Tests may mock globals, so they are exempt from global-access rules.
 */
const WEB_RULES = [
  { id: 'R1-ai-call', re: /\b(generateContent|generateContentStream|startChat|sendMessage|sendMessageStream|countTokens)\b/,
    only: ['web/src/ai/egressGate.ts'], exempt: (r) => isSpike(r) || isTest(r),
    why: 'Every Firebase AI Logic call (generateContent*, chat, countTokens) goes through the Egress Gate (CLAUDE.md invariant 4).' },
  { id: 'R2-model-factory', re: /\bget(Generative|LiveGenerative|TemplateGenerative|TemplateImagen|Imagen)Model\b/,
    only: ['web/src/ai/models.ts'], exempt: (r) => isSpike(r) || isTest(r),
    why: 'Model factories live in ai/models.ts only.' },
  { id: 'R3-firebase-init', re: /\b(initializeApp|initializeAppCheck|getAuth|getAI)\s*\(/, only: ['web/src/firebase/init.ts'], exempt: (r) => isSpike(r) || isTest(r),
    why: 'Firebase init order is fixed in firebase/init.ts (ARCH §15.1).' },
  { id: 'R4-LanguageModel', re: /\bLanguageModel\b/, only: ['web/src/ai/capabilities.ts'], exempt: (r) => isSpike(r) || isTest(r),
    why: 'Only ai/capabilities.ts reads the Chrome LanguageModel global (fail-closed availability, D-03).' },
  { id: 'R5-fetch-override', re: /\b(globalThis|window|self)\.fetch\s*=(?!=)/, only: ['web/src/ai/tripwire.ts'], exempt: isTest,
    why: 'Only the tripwire may wrap fetch.' },
  { id: 'R6-firestore', re: /['"`]firebase\/firestore(\/[\w-]+)?['"`]/, only: ['web/src/firebase/atlas.ts'], exempt: isTest,
    why: "'firebase/firestore' is loaded only by firebase/atlas.ts." },
  { id: 'R7-localStorage', re: /\blocalStorage\b/, only: ['web/src/core/localPrefs.ts'], exempt: isTest,
    why: 'localStorage is used only through core/localPrefs.ts, never for vault data.' },
  { id: 'R8-url-input', re: /type\s*=\s*["']url["']|\bnew URL\s*\(/, only: [], scope: (r) => r === 'web/src/ui/components/ImportDropzone.tsx' || r === 'web/src/ui/shareTarget.ts', // D-190: + the share-target handoff
    why: 'Photos come from local files only; no URL input (CLAUDE.md invariant 9).' },
  // R9: NO `console` identifier at all where vault data, pin coordinates or the original photo's GPS flow. The bare
  // word (T-053 fix round 3; it was `console.<method>(` only) also catches console['log'](…), console?.log(…), a
  // `console` split from `.log(` across lines (the rules run line by line), an alias (`const c = console`),
  // destructuring (`const { log } = console`), globalThis.console, and every method (timeLog, assert, group… print
  // their arguments too). Comments are stripped, strings are not: the word in a string literal is flagged as well.
  { id: 'R9-console-in-sensitive', re: /\bconsole\b/, only: [],
    scope: (r) => !isTest(r) && (r.startsWith('web/src/vault/')
      // T-068 / T-077: the pre-screen state and editor (vault text) and the verdict line components (vault labels)
      || r.startsWith('web/src/ui/check/') || r.startsWith('web/src/ui/components/verdict/')
      // T-074 / T-066 / T-071: the on-device jobs fill prompts with vault terms and pins; pass B results join vault IDs
      || r.startsWith('web/src/ai/jobs/') || [
      'web/src/ai/vaultScan.ts', 'web/src/core/referee.ts', 'web/src/tier0/fuzzy.ts',
      // T-053: vault pins + the EXIF point (S0), and the original photo's GPS (readExifFacts, sniff.webpExifPayload)
      'web/src/tier0/gpsWarning.ts', 'web/src/tier0/importPhoto.ts', 'web/src/tier0/sniff.ts',
      // T-053 fix rounds 2-3: the active vault's pins (getPins / pinsWhenReady / importAndSettle) and the GPS warning
      'web/src/ui/components/ImportDropzone.tsx', 'web/src/ui/screens/Check.tsx', 'web/src/ui/importTransfer.ts',
      'web/src/ui/checkState.ts',
      // T-055: the vault UI holds labels, aliases and the user's own pin coordinates
      'web/src/ui/screens/Vault.tsx', 'web/src/ui/components/VaultItemForm.tsx', 'web/src/ui/components/PinButton.tsx',
      'web/src/ui/components/BurnVaultDialog.tsx',
      // T-090 fix round: the verdict joins vault item IDs and pin bands
      'web/src/core/verdict.ts',
      // T-068 / T-077: Tier-0 (OCR words matched against vault terms) and the components that show them or vault labels
      'web/src/tier0/tier0.ts', 'web/src/ui/components/ClueList.tsx', 'web/src/ui/components/PhotoStage.tsx',
      'web/src/ui/components/PrescreenPanel.tsx', 'web/src/ui/components/VerdictCard.tsx',
    ].includes(r)),
    why: "No console where vault data, pins or the original photo's GPS flow (SR-15): no console.x(…), console[…], console?.…, alias or destructuring." },
  { id: 'R10-AdversaryNotes', re: /\bAdversaryNotes\b/,
    only: ['web/src/ai/jobs.ts', 'web/src/ai/parse.ts', 'web/src/core/session.ts', 'web/src/ui/components/NotesView.tsx', 'web/src/core/types.ts'],
    exempt: isTest, why: 'Grounded pass-A notes are display-only; code never parses or stores them (CLAUDE.md invariant 8). The UI component is NotesView.' },
  // R21: idb-keyval's createStore, the 'idb' package's openDB (installed with firebase) and a bare indexedDB.open()
  // keep the connection open forever, so Burn vault's deleteDatabase('se-…') blocks until a reload (ARCH §16.4). Only
  // vault/idb.ts (closableStore, closes on versionchange) opens a database. Flagged anywhere else:
  //   - every `createStore` identifier (reserved, whatever package it comes from), IDBFactory, openDB, and any
  //     'idb' / 'idb/…' module specifier (so `import * as idb from 'idb'` too);
  //   - every `indexedDB` EXCEPT (a) a call of .deleteDatabase( / .databases( on the same line; (b) a typeof feature
  //     test: `typeof [globalThis|window|self][. or ?.]indexedDB[.deleteDatabase|.databases]` followed on the same line
  //     by == != === !== ; , ) ] } : && || ?? or a ternary ?, never by a call, another member or a line end;
  //     (c) the string in `'indexedDB' in X`.
  // So aliases (`const f = indexedDB`), destructuring, ?.open, ['open'], window['indexedDB'], `typeof indexedDB.open(…)`
  // and a typeof split from `.open(` across lines are all caught (T-053 fix round 3). Tests are exempt
  // (vaultStore.test.ts opens a deliberately blocking connection), and so is the one named test helper idb.testutil.ts
  // (dumpIdb opens each fake-indexeddb database and closes it in a finally). DEV-only files are NOT exempt.
  { id: 'R21-idb-open',
    re: new RegExp([
      // The 'idb' package by bare specifier or by a path into node_modules, in any case (macOS's file system ignores
      // case) and with a ?query or #hash suffix (round-5 verifier). (?i:…) = an inline case-insensitive group.
      /\bcreateStore\b|\bIDBFactory\b|\bopenDB\b|['"`](?i:idb)(?:[/?#][^'"`]*)?['"`]|['"`][^'"`\n]*\b(?i:node_modules\/(?:[^'"`\n]*\/)?idb)(?:[./?#][^'"`\n]*)?['"`]/,
      /\bindexedDB\b(?!\s*(?:\?\.|\.)\s*(?:deleteDatabase|databases)\s*\()/, // (a)
      /(?!(?<=\btypeof\s+(?:(?:globalThis|window|self)\s*(?:\?\.|\.)\s*)?indexedDB)(?:\s*(?:\?\.|\.)\s*(?:deleteDatabase|databases))?\s*(?:[!=]=|[;,)\]}:]|&&|\|\||\?\?|\?(?!\.)))/, // (b)
      /(?!(?<=['"`]indexedDB)['"`]\s+in\b)/, // (c)
    ].map((x, k) => (k === 0 ? `${x.source}|` : x.source)).join('')),
    only: ['web/src/vault/idb.ts', 'web/src/vault/idb.testutil.ts'], exempt: isTest,
    why: "Only vault/idb.ts opens IndexedDB (closableStore closes on versionchange, so Burn vault never blocks; ARCH §16.4): no createStore, openDB or 'idb' import, no indexedDB.open; elsewhere only indexedDB.deleteDatabase( / .databases(, a typeof feature test, or 'indexedDB' in X. Any string literal that is exactly 'idb' (any case) or starts with 'idb/', 'idb?' or 'idb#' is reserved too, specifier or not (fail closed)." },
  { id: 'R17-raw-egress', re: /\bsendBeacon\b|\bXMLHttpRequest\b|\bnew\s+WebSocket\b|\bEventSource\b|googleapis\.com/,
    only: ['web/src/ai/tripwire.ts'], exempt: isTest,
    why: 'No network channel around the tripwire: no sendBeacon/XHR/WebSocket/EventSource, no hard-coded googleapis.com URLs.' },
  // R23 (T-061 review, SPEC AC-007): the cached UI snapshot (uiCapabilities / peekUiCapabilities, up to 30 s old) is
  // for the header chip, the SCR-02 panel and the HUD Policy tab only. Outside web/src/ui/** and the module that
  // defines it, the identifiers may not appear at all (imports, re-exports, `ns.x`, `ns['x']`), so the Egress Gate
  // can only decide with availabilityNow / deviceReadyNow (fresh on every call). Tests are exempt.
  { id: 'R23-ui-snapshot', re: /\b(?:uiCapabilities|peekUiCapabilities)\b/, only: [],
    scope: (r) => !r.startsWith('web/src/ui/') && r !== 'web/src/ai/capabilities.ts', exempt: isTest,
    why: 'The cached capability snapshot (uiCapabilities, peekUiCapabilities) is UI-only (web/src/ui/**): the gate must check availabilityNow / deviceReadyNow fresh before every S0/S1 call (AC-007, D-03).' },
];

// Static imports (also multi-line, also `import type`), dynamic import() and re-exports, with ' " or ` specifiers.
const IMPORT_RE = /(?:^|[^.\w$])import\s*(type\s+)?(?:[\w$*{}\s,]+?\s+from\s+)?(['"`])([^'"`$]+)\2|(?:^|[^.\w$])import\s*\(\s*(['"`])([^'"`$]+)\4\s*\)|(?:^|[^.\w$])export\s+(type\s+)?[\w$*{}\s,]+?\s+from\s+(['"`])([^'"`$]+)\7/gm;
const DYNAMIC_ANY_RE = /(?:^|[^.\w$])import\s*\(/gm;

const lineOf = (code, idx) => code.slice(0, idx).split('\n').length;

// R19 (T-090, from the T-053/T-054 round-7 verifier): import.meta.glob is an ALLOWLIST. Every occurrence (whitespace
// and line breaks around the dots too, globEager, anything) goes through parseGlobCall, which accepts only what Vite
// itself accepts: literal patterns (a string or an array of strings) and one literal options object. Whatever the
// parser cannot consume fails closed (the old regex missed a `]` inside an array pattern, a call split across lines
// and nested generics).
const GLOB_ANY_RE = /\bimport\s*\.\s*meta\s*\.\s*glob/g;
// `exhaustive` lifts Vite's node_modules exclusion, `base` moves the root that relative patterns resolve against, and
// any other key is unknown: only these four may appear.
const GLOB_OPTION_KEYS = new Set(['eager', 'import', 'query', 'as']);
const GLOB_DYNAMIC = /[*?[\]{}()!+@|]/;
const DOTDOT_SEG = /(^|[/{,(|])\.\.($|[/},)|])/;
const QUOTES = ['"', "'", '`'];

/** code[i] is a quote. → { value, end } (end = index after the closing quote), or null for a template with ${…}. */
function readString(code, i) {
  const q = code[i];
  let value = '';
  for (let j = i + 1; j < code.length; j++) {
    const ch = code[j];
    if (ch === '\\') { value += ch + (code[j + 1] ?? ''); j++; continue; }
    if (ch === q) return { value, end: j + 1 };
    if (q === '`' && ch === '$' && code[j + 1] === '{') return null;
    if (q !== '`' && ch === '\n') return null;
    value += ch;
  }
  return null;
}

/** Parse the import.meta.glob call that starts at `start`. → { patterns, keys, end } or { error }. */
function parseGlobCall(code, start) {
  const head = /import\s*\.\s*meta\s*\.\s*glob(?![\w$])/y;
  head.lastIndex = start;
  if (!head.exec(code)) return { error: 'not a plain import.meta.glob(…) call' };
  let i = head.lastIndex;
  const ws = () => { while (i < code.length && /\s/.test(code[i])) i++; };
  const str = () => {
    if (!QUOTES.includes(code[i])) return null;
    const s = readString(code, i);
    if (!s) return null;
    i = s.end;
    return s.value;
  };
  ws();
  if (code[i] === '<') { // type arguments, nested generics included; the `>` of `=>` does not close them
    let depth = 0;
    while (i < code.length) {
      const ch = code[i];
      if (QUOTES.includes(ch)) { const s = readString(code, i); if (!s) return { error: 'unreadable type argument' }; i = s.end; continue; }
      if (ch === '=' && code[i + 1] === '>') { i += 2; continue; }
      i++;
      if (ch === '<') depth++;
      else if (ch === '>' && --depth === 0) break;
    }
    if (depth !== 0) return { error: 'unbalanced type arguments' };
    ws();
  }
  if (code[i] !== '(') return { error: 'no argument list' };
  i++; ws();
  const patterns = [];
  if (code[i] === '[') {
    i++; ws();
    while (code[i] !== ']') {
      const v = str();
      if (v === null) return { error: 'every pattern must be a plain string literal' };
      patterns.push(v); ws();
      if (code[i] === ',') { i++; ws(); } else if (code[i] !== ']') return { error: 'malformed pattern array' };
    }
    i++;
  } else {
    const v = str();
    if (v === null) return { error: 'the pattern must be a plain string literal or an array of them' };
    patterns.push(v);
  }
  if (!patterns.length) return { error: 'no pattern' };
  ws();
  const keys = [];
  const parseObject = (depth) => { // code[i] === '{'
    i++; ws();
    while (code[i] !== '}') {
      if (code[i] === '[') return { error: 'computed option key' };
      if (code.startsWith('...', i)) return { error: 'spread in the options object' };
      let key;
      if (QUOTES.includes(code[i])) {
        key = str();
        if (key === null) return { error: 'option keys must be plain literals' };
      } else {
        const id = /[A-Za-z_$][\w$]*/y;
        id.lastIndex = i;
        const m = id.exec(code);
        if (!m) return { error: 'malformed options object' };
        key = m[0]; i = id.lastIndex;
      }
      if (depth === 0) keys.push(key);
      ws();
      if (code[i] !== ':') return { error: `option ${key} needs a literal value (no shorthand or method)` };
      i++; ws();
      if (code[i] === '{') {
        if (depth > 0) return { error: 'options nested too deep' };
        const e = parseObject(depth + 1);
        if (e) return e;
      } else if (QUOTES.includes(code[i])) {
        if (str() === null) return { error: `option ${key} must be a literal` };
      } else {
        const lit = /(?:true|false|-?\d+(?:\.\d+)?)(?![\w$])/y;
        lit.lastIndex = i;
        if (!lit.exec(code)) return { error: `option ${key} must be a literal` };
        i = lit.lastIndex;
      }
      ws();
      if (code[i] === ',') { i++; ws(); } else if (code[i] !== '}') return { error: 'malformed options object' };
    }
    i++;
    return null;
  };
  if (code[i] === ',') {
    i++; ws();
    if (code[i] === '{') {
      const e = parseObject(0);
      if (e) return e;
      ws();
      if (code[i] === ',') { i++; ws(); }
    }
  }
  if (code[i] !== ')') return { error: 'unexpected argument (the options must be one object literal)' };
  return { patterns, keys, end: i + 1 };
}

/** Resolve a relative path against a file's directory; null if it climbs above the scanned root. */
function resolveWithin(fromRel, spec) {
  const parts = fromRel.split('/').slice(0, -1);
  for (const seg of spec.split('/')) {
    if (seg === '.' || seg === '') continue;
    if (seg === '..') { if (!parts.length) return null; parts.pop(); } else parts.push(seg);
  }
  return parts.join('/');
}

/** Why a glob pattern is not allowed, or null. `devVault`: the file is not DEV-only, so dev/ and vault/ are off-limits. */
function globPatternProblem(rel, raw, devVault) {
  const pat = raw.startsWith('!') ? raw.slice(1) : raw;
  if (/node_modules/i.test(pat)) return 'names node_modules'; // before the alias exemption
  if (/^@(prompts|strings|vectors)\//.test(pat)) return DOTDOT_SEG.test(pat) ? 'a shared-alias pattern may not contain a .. segment' : null;
  if (!/^\.\.?\//.test(pat)) return 'must start with ./ or ../ and stay inside web/src, or start with @prompts/, @strings/ or @vectors/ (no @root, root-absolute or bare pattern)';
  const firstDyn = pat.search(GLOB_DYNAMIC);
  const cut = firstDyn < 0 ? pat.lastIndexOf('/') : pat.lastIndexOf('/', firstDyn);
  const rest = pat.slice(cut + 1);
  const dir = resolveWithin(rel, pat.slice(0, cut + 1));
  if (dir === null || !inDir(dir, 'web/src')) return 'resolves outside web/src';
  if (DOTDOT_SEG.test(rest)) return 'a .. segment after a wildcard can climb out of web/src';
  if (devVault) {
    const low = dir.toLowerCase(); // macOS's file system ignores case
    if (inDir(low, 'web/src/dev') || inDir(low, 'web/src/vault')) return 'reaches dev/ or vault/';
    const first = rest.split('/')[0];
    if (low === 'web/src' && rest.includes('/') && (GLOB_DYNAMIC.test(first) || /^(dev|vault)$/i.test(first))) return 'a wildcard directory directly under web/src can reach dev/ or vault/';
    if (rest.includes('**')) return 'a broad ** pattern outside the shared aliases';
  }
  return null;
}

/** R19: [line, message] for every glob problem in a non-test file. */
function globIssues(rel, code, devVault) {
  const out = [];
  GLOB_ANY_RE.lastIndex = 0;
  let g;
  while ((g = GLOB_ANY_RE.exec(code))) {
    const line = lineOf(code, g.index);
    const call = parseGlobCall(code, g.index);
    if (call.error) { out.push([line, `import.meta.glob that the checker cannot parse (${call.error}): patterns and options must be literals, as Vite requires (fail closed).`]); continue; }
    if (code.slice(g.index, call.end).includes('\\')) out.push([line, 'import.meta.glob may not contain a backslash anywhere in the call (escapes hide patterns and option names).']);
    const bad = call.keys.filter((k) => !GLOB_OPTION_KEYS.has(k));
    if (bad.length) out.push([line, `import.meta.glob option ${bad.join(', ')} is not allowed: only eager, import, query and as (exhaustive lifts the node_modules exclusion; base moves the pattern root).`]);
    for (const p of call.patterns) {
      const why = globPatternProblem(rel, p, devVault);
      if (why) out.push([line, `import.meta.glob pattern ${JSON.stringify(p)}: ${why}.`]);
    }
  }
  return out;
}

function importsOf(code) {
  const out = [];
  IMPORT_RE.lastIndex = 0;
  let m;
  while ((m = IMPORT_RE.exec(code))) {
    const dynamic = m[5] !== undefined;
    const spec = m[3] ?? m[5] ?? m[8];
    if (!spec) continue;
    const kwIdx = code.indexOf(m[8] !== undefined ? 'export' : 'import', m.index);
    const q = m[2] ?? m[4] ?? m[7];
    const specPos = m.index + m[0].lastIndexOf(q + spec + q); // the specifier's opening quote
    out.push({ spec, line: lineOf(code, kwIdx), pos: kwIdx, specPos, dynamic, typeOnly: Boolean(m[1] || m[6]) });
  }
  return out;
}

/** Resolve a relative import to a repo-relative path stem (no extension). */
function resolveImport(fromRel, spec) {
  if (!spec.startsWith('.')) return spec;
  const parts = fromRel.split('/').slice(0, -1);
  for (const seg of spec.split('/')) {
    if (seg === '.' || seg === '') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  return parts.join('/').replace(/\.(c|m)?(ts|js)x?$/, '').replace(/\/index$/, '');
}

/** Positions of `import(` calls that sit inside an accepted DEV guard (never a negated one). */
function devGuardedImportPositions(code) {
  const ok = new Set();
  const forms = [
    /(?<![!\w.$])import\.meta\.env\.DEV\s*\?\s*(?:lazy\(\s*)?(?:\(\s*\)\s*=>\s*)?(import\s*\()/g,
    /(?<![!\w.$])import\.meta\.env\.DEV\s*&&\s*(?:lazy\(\s*)?(?:\(\s*\)\s*=>\s*)?(import\s*\()/g,
    /if\s*\(\s*import\.meta\.env\.DEV\s*\)\s*\{[^{}]*?(import\s*\()/g,
  ];
  for (const re of forms) {
    let m;
    while ((m = re.exec(code))) ok.add(m.index + m[0].length - m[1].length);
  }
  return ok;
}

// R22: idb-keyval's default-store calls (get/set/del/update/keys/values/entries/clear/getMany/setMany/delMany with no
// store argument) open idb-keyval's own 'keyval-store' database: tesseract.js's OCR cache (ARCH §16.3), which Burn
// vault never deletes and whose connection is never closed. R21 cannot see that (no createStore, no indexedDB.open),
// so VALUE imports of 'idb-keyval' are allowed only in the files below, each of which passes its own closable store to
// every call (reviewed): vault/idb.ts (closableStore), vault/crypto.ts (the key store) and vault/vaultStore.ts (the
// data store), and dev/selftest/vaultStorageCheck.ts (the DEV storage check, on its own closable stores).
// `import type` / `export type` from 'idb-keyval' is erased and allowed anywhere; `import { type X }` is not type-only
// here (write `import type`). Every OTHER 'idb-keyval' or 'idb-keyval/…' string is flagged too, so a value import, a
// re-export, import('idb-keyval'), require('idb-keyval') and a computed specifier are all caught. Tests are exempt.
const IDB_KEYVAL_VALUE_IMPORTERS = [
  'web/src/vault/idb.ts', 'web/src/vault/crypto.ts', 'web/src/vault/vaultStore.ts', 'web/src/dev/selftest/vaultStorageCheck.ts',
];
// idb-keyval as any path segment, so a relative path into node_modules or a Vite deps path is caught too (final review).
// Any case (macOS's file system ignores it) and a ?query or #hash suffix too (round-5 verifier).
const IDB_KEYVAL_SPEC_RE = /(?:^|\/)idb-keyval(?:[./?#]|$)/i;
const IDB_KEYVAL_STRING_RE = /(['"`])(?:[^'"`\n]*\/)?idb-keyval(?:[./?#][^'"`\n]*)?\1/gi;
const R22_WHY = "Value imports of 'idb-keyval' only in vault/idb.ts, vault/crypto.ts, vault/vaultStore.ts and dev/selftest/vaultStorageCheck.ts, which pass a closable store to every call: get/set/del… without a store use the default 'keyval-store' (the Tesseract cache; Burn vault never deletes it, its connection never closes). `import type` is fine anywhere.";

// R25 / R26 (T-062 security review, D-135): ai/models.ts builds the model handles and parts that only the Egress Gate may
// use, so its VALUE exports may be imported only by name, only by the files below; `import type` is fine anywhere and
// tests are exempt. The gate's test seam ai/egressGate.testing.ts may be imported (any form) only by the gate and tests.
const MODELS_VALUE_IMPORTS = {
  'web/src/ai/egressGate.ts': ['adversaryAModel', 'adversaryBModel', 'cloudParamsFor', 'deviceJsonModel', 'deviceTextModel',
    'explainModel', 'jpegPart', 'judgeJsonModel', 'NoDeviceModelError', 'textPart'],
  'web/src/firebase/rcParse.ts': ['ADVERSARY_THINKING_LEVELS', 'EXPLAIN_THINKING_LEVELS', 'isExactModelId', 'TIMEOUT_MS_MAX', 'TIMEOUT_MS_MIN'],
  'web/src/ui/components/AppShell.tsx': ['initializeDeviceModelFor'], // planned T-101 wiring
};
const GATE_SEAM_IMPORTERS = ['web/src/ai/egressGate.ts'];
/** A specifier as a repo path stem, lowercased (macOS ignores case): relative, @root/…, Vite root-relative /src/…. */
function importTarget(fromRel, spec) {
  const s = spec.replace(/[?#].*$/, '');
  const stem = (p) => p.replace(/\.(c|m)?(ts|js)x?$/, '').replace(/\/index$/, '');
  if (s.startsWith('.')) return resolveImport(fromRel, s).toLowerCase();
  if (s.startsWith('@root/')) return stem(resolveWithin('x', s.slice(6)) ?? '').toLowerCase();
  if (s.startsWith('/')) return stem(resolveWithin('web/x', s.slice(1)) ?? '').toLowerCase();
  return s.toLowerCase();
}
/** The value names an import or re-export takes ('*' for a namespace, default, side-effect or dynamic import). */
function valueNames(code, im) {
  if (im.typeOnly) return [];
  if (im.dynamic) return ['* (dynamic import())'];
  const clause = code.slice(im.pos, im.specPos).replace(/^(import|export)\b/, '').replace(/\bfrom\s*$/, '');
  const names = [];
  const brace = /\{([^}]*)\}/.exec(clause);
  if (brace) {
    for (const item of brace[1].split(',').map((x) => x.trim()).filter(Boolean)) {
      if (/^type\s/.test(item)) continue;
      names.push(item.split(/\s+as\s+/)[0].trim());
    }
  }
  const rest = clause.replace(/\{[^}]*\}/, '').replace(/[\s,]/g, '');
  if (rest || !brace) names.push(rest === '' ? '* (side-effect import)' : `* (${rest.replace(/^\*as/, '* as ')})`);
  return names;
}

export function check(root) {
  const violations = [];
  const add = (rule, rel, line, msg) => violations.push({ rule, file: rel, line, msg });

  const webFiles = walk(join(root, 'web', 'src'), WEB_EXT);
  for (const abs of webFiles) {
    const rel = norm(relative(root, abs));
    const raw = readFileSync(abs, 'utf8');
    const code = stripComments(raw);
    const lines = code.split('\n');
    // T-090 / D-120: the line rules and R22 also run on a copy with every \x / \u escape decoded (same line numbers),
    // whatever the literal state, and line continuations joined, so an escaped or continued name is still seen.
    // decodeEscapes tracks the literal state only to find escapes in code (R24).
    const dec = decodeEscapes(code);
    const allDec = decodeAllEscapes(code);
    const allLines = allDec.split('\n');

    for (const rule of WEB_RULES) {
      if (rule.exempt && rule.exempt(rel)) continue;
      if (rule.scope && !rule.scope(rel)) continue;
      if (rule.only.includes(rel)) continue;
      lines.forEach((l, i) => {
        if (rule.re.test(l) || (allLines[i] !== l && rule.re.test(allLines[i]))) add(rule.id, rel, i + 1, rule.why);
      });
    }

    // R24 (T-090): no \u or \x escape in code, i.e. outside string, template and regex literals (an identifier written
    // as `generateContent` is the real name at run time). Tests are exempt, like the name rules.
    if (!isTest(rel)) {
      for (const at of dec.identEscapes) add('R24-ident-escape', rel, lineOf(code, at), 'No \\u / \\x escape outside string, template and regex literals: an escaped identifier hides its name from every name-based rule.');
    }

    const imps = importsOf(code);

    // R25 / R26 (D-135): value imports of ai/models by name and file; the gate's test seam only from the gate
    if (!isTest(rel)) {
      for (const im of imps) {
        const target = importTarget(rel, im.spec);
        if (target === 'web/src/ai/models' && rel !== 'web/src/ai/models.ts') {
          const ok = MODELS_VALUE_IMPORTS[rel] ?? [];
          for (const name of valueNames(code, im)) {
            if (!ok.includes(name)) add('R25-models-import', rel, im.line, `ai/models value import ${name} is not allowed here: model handles and parts are used only by ai/egressGate.ts (named whitelist in check-boundaries; \`import type\` is fine anywhere, tests are exempt).`);
          }
        }
        if (target === 'web/src/ai/egressgate.testing' && !GATE_SEAM_IMPORTERS.includes(rel)) {
          add('R26-gate-test-seam', rel, im.line, 'ai/egressGate.testing.ts (the test seam that builds a gate on injected dependencies) may be imported only by ai/egressGate.ts and *.test.ts files.');
        }
      }
    }

    // R11: firestore must be a dynamic import inside atlas.ts (type-only imports are erased and allowed)
    if (rel === 'web/src/firebase/atlas.ts') {
      for (const im of imps) {
        if (/^firebase\/firestore(\/|$)/.test(im.spec) && !im.dynamic && !im.typeOnly) {
          add('R11-firestore-dynamic', rel, im.line, "'firebase/firestore' must be loaded with a dynamic import() (import type is fine).");
        }
        const target = resolveImport(rel, im.spec);
        if (inDir(target, 'web/src/vault')) add('R12-atlas-imports', rel, im.line, 'firebase/atlas.ts must never import vault/* (AC-282).');
        else if (inDir(target, 'web/src/core') && !['web/src/core/types', 'web/src/core/atlasClues'].includes(target)) {
          add('R12-atlas-imports', rel, im.line, 'firebase/atlas.ts may import only core/types and core/atlasClues (AC-282).');
        } else if (inDir(target, 'web/src') && !inDir(target, 'web/src/core') && target !== 'web/src/firebase/init') {
          add('R12-atlas-imports', rel, im.line, 'firebase/atlas.ts may import only core/types, core/atlasClues and firebase/init.');
        }
      }
    }

    // R13: vault/* is never imported by firebase/* or tier0/* (directory barrels included)
    if (rel.startsWith('web/src/firebase/') || rel.startsWith('web/src/tier0/')) {
      for (const im of imps) {
        if (inDir(resolveImport(rel, im.spec), 'web/src/vault')) {
          add('R13-vault-imports', rel, im.line, 'firebase/* and tier0/* must not import vault/* (Tier-0 receives terms as plain arguments).');
        }
      }
    }

    // R22: 'idb-keyval' appears outside an `import type` / `export type` only in the four closable-store files
    if (!isTest(rel) && !IDB_KEYVAL_VALUE_IMPORTERS.includes(rel)) {
      const typeOnlyAt = new Set(imps.filter((im) => im.typeOnly && IDB_KEYVAL_SPEC_RE.test(im.spec)).map((im) => im.specPos));
      IDB_KEYVAL_STRING_RE.lastIndex = 0;
      let k;
      while ((k = IDB_KEYVAL_STRING_RE.exec(code))) {
        if (!typeOnlyAt.has(k.index)) add('R22-idb-keyval-default', rel, lineOf(code, k.index), R22_WHY);
      }
      // T-090: and in the decoded copy, on the lines an escape or a line continuation changed ('idb-keyv\x61l')
      IDB_KEYVAL_STRING_RE.lastIndex = 0;
      while (allDec !== code && (k = IDB_KEYVAL_STRING_RE.exec(allDec))) {
        const ln = lineOf(allDec, k.index);
        if (allLines[ln - 1] !== lines[ln - 1]) add('R22-idb-keyval-default', rel, ln, R22_WHY);
      }
    }

    if (!isDev(rel) && !isTest(rel)) {
      // R14: src/dev/** is reachable only from App.tsx, through a DEV-guarded dynamic import
      const guarded = devGuardedImportPositions(code);
      for (const im of imps) {
        if (!inDir(resolveImport(rel, im.spec), 'web/src/dev')) continue;
        if (rel !== 'web/src/App.tsx') add('R14-dev-only', rel, im.line, 'src/dev/** may be imported only from App.tsx (ARCH §4.2).');
        else if (!im.dynamic || !guarded.has(im.pos)) {
          add('R14-dev-only', rel, im.line, 'src/dev/** may only be imported as `import.meta.env.DEV ? lazy(() => import(...))` or inside `if (import.meta.env.DEV) {…}` (AC-065).');
        }
      }
      // R18: every dynamic import() must use a literal specifier the checker can see
      const literalPos = new Set(imps.filter((x) => x.dynamic).map((x) => x.pos));
      DYNAMIC_ANY_RE.lastIndex = 0;
      let d;
      while ((d = DYNAMIC_ANY_RE.exec(code))) {
        const pos = code.indexOf('import', d.index);
        if (!literalPos.has(pos)) add('R18-dynamic-literal', rel, lineOf(code, pos), 'Dynamic import() needs a plain string literal so the boundary rules can see it.');
      }
    }

    if (!isTest(rel)) {
      // R19 (T-090 allowlist; round-6/7 verifiers), in EVERY non-test file, DEV-only ones included: each pattern starts
      // with ./ or ../ and resolves wholly inside web/src (no .. after a wildcard), or is @prompts/ @strings/ @vectors/
      // with no .. segment; node_modules (any case) is checked before the alias exemption; no backslash in the call;
      // options only eager/import/query/as as literals (no computed key, spread or variable). Outside web/src/dev the
      // pattern may also not reach dev/ or vault/ (directly, by case, or by a wildcard directory under web/src) nor use
      // a broad ** outside the shared aliases. Every import.meta.glob the parser cannot consume fails.
      for (const [line, msg] of globIssues(rel, code, !isDev(rel))) add('R19-glob', rel, line, msg);
      // R18 (round-6 verifier): a module specifier with a backslash escape ('idb-keyv\x61l') resolves to the real
      // package but hides it from every name-based rule.
      for (const im of imps) {
        if (im.spec.includes('\\')) add('R18-dynamic-literal', rel, im.line, 'A module specifier may not contain a backslash escape: the boundary rules match specifiers by name.');
      }
    }

    // R20: every DEV-only module carries the marker, so a production build can be scanned for leaks (scripts/check-dist.mjs)
    if (isDev(rel) && !isTest(rel) && !raw.includes(DEV_MARKER)) {
      add('R20-dev-marker', rel, 1, `DEV-only files must contain the string '${DEV_MARKER}' (checked in web/dist after every build).`);
    }
  }

  // R15: the first import of main.tsx must be the tripwire installer
  const mainAbs = join(root, 'web', 'src', 'main.tsx');
  if (existsSync(mainAbs)) {
    const first = importsOf(stripComments(readFileSync(mainAbs, 'utf8')))[0];
    if (!first || first.spec !== './ai/tripwire-install') {
      add('R15-tripwire-first', 'web/src/main.tsx', first ? first.line : 1, "The first import of main.tsx must be './ai/tripwire-install' (ARCH §8.5).");
    }
  }

  // R16: iOS, the only AI call site is EgressGate.swift. Dev/ spikes are allowed if wrapped in #if DEBUG.
  const iosOnly = 'ios/StrangersEyes/AI/EgressGate.swift';
  for (const abs of walk(join(root, 'ios'), /\.swift$/)) {
    const rel = norm(relative(root, abs));
    if (rel === iosOnly || /(^|\/)[\w-]*Tests?\//.test(rel)) continue;
    const code = stripComments(readFileSync(abs, 'utf8'));
    if (rel.startsWith('ios/StrangersEyes/Dev/')) {
      const firstLine = code.split('\n').map((l) => l.trim()).find((l) => l.length > 0);
      if (firstLine !== '#if DEBUG') add('R16-ios-gate', rel, 1, 'iOS Dev/ spikes must start with `#if DEBUG` so they never ship.');
      continue;
    }
    // Join lines so a call split across lines (`.respond(\n to:`) is still seen; report the first line of the match.
    const re = /\.\s*(respond|streamResponse|startChat|sendMessage|sendMessageStream|countTokens)\s*\(|\bgenerateContent(Stream)?\b|\bHybridModel\s*\(/g;
    let m;
    while ((m = re.exec(code))) add('R16-ios-gate', rel, lineOf(code, m.index), 'iOS AI calls go through AI/EgressGate.swift only.');
  }

  return violations;
}

/** Planted-violation fixture: every rule must fire on its bad file and stay silent on the clean tree. */
function selfTest() {
  const dir = mkdtempSync(join(tmpdir(), 'se-boundaries-'));
  const w = (rel, body) => { const p = join(dir, rel); mkdirSync(resolve(p, '..'), { recursive: true }); writeFileSync(p, body); };
  try {
    // A clean tree that uses every guarded symbol only where allowed, plus known false-positive traps.
    w('web/src/main.tsx', "import './ai/tripwire-install';\nimport App from './App';\n");
    w('web/src/ai/tripwire-install.ts', "import { installTripwire } from './tripwire';\ninstallTripwire();\n");
    w('web/src/ai/tripwire.ts', "export const AI_HOST = 'firebasevertexai.googleapis.com';\nexport function installTripwire() { const o = globalThis.fetch; globalThis.fetch = o; }\n");
    w('web/src/ai/egressGate.ts', "import {\n  adversaryAModel, jpegPart as jp, type ModelSpec,\n} from './models';\nimport { registerGateFactory } from './egressGate.testing';\nexport async function invoke(m: any) { return m.generateContent([]); }\n");
    w('web/src/ai/egressGate.testing.ts', 'export const registerGateFactory = (f: unknown) => f;\n');
    w('web/src/firebase/rcParse.ts', "import { isExactModelId, TIMEOUT_MS_MAX, type TimeoutsMs } from '../ai/models';\nexport const ok = isExactModelId;\n");
    w('web/src/ui/components/AppShell.tsx', "import { initializeDeviceModelFor } from '../../ai/models';\nimport type { ModelSpec } from '../../ai/models';\nexport const A = () => null;\n");
    w('web/src/core/modelTypes.ts', "import type { ModelSpec } from '../ai/models';\nimport { type TimeoutsMs } from '../ai/models';\nexport type { ModelSpec as M } from '../ai/models';\nexport type T = ModelSpec | TimeoutsMs;\n");
    w('web/src/ai/models.test.ts', "import * as m from './models';\nimport { createTestGate } from './egressGate.testing';\nexport const t = [m, createTestGate];\n");
    w('web/src/ai/models.ts', "import { getGenerativeModel } from 'firebase/ai';\nexport const f = (ai: any) => getGenerativeModel(ai, {} as any);\n");
    w('web/src/ai/capabilities.ts', 'export const lm = (globalThis as any).LanguageModel;\nexport const uiCapabilities = async () => lm;\nexport const peekUiCapabilities = () => null;\n');
    // R23: the cached UI snapshot is fine anywhere under web/src/ui, and in tests.
    w('web/src/ui/hooks/useCaps.ts', "import { peekUiCapabilities, uiCapabilities } from '../../ai/capabilities';\nexport const u = () => uiCapabilities(peekUiCapabilities() === null);\n");
    w('web/src/ai/gate.test.ts', "import { uiCapabilities } from './capabilities';\nexport const t = uiCapabilities;\n");
    w('web/src/ai/prompts.ts', "export const all = import.meta.glob('@prompts/*', { query: '?raw' });\n");
    w('web/src/firebase/init.ts', "import { initializeApp } from 'firebase/app';\nexport const app = initializeApp({});\n");
    w('web/src/firebase/atlas.ts', "import type { Firestore } from 'firebase/firestore';\nimport type { ClueType } from '../core/types';\nlet db: Firestore | null = null;\nexport const load = () => import('firebase/firestore');\n");
    w('web/src/core/localPrefs.ts', 'export const get = (k: string) => localStorage.getItem(k);\n');
    w('web/src/core/text.ts', "export const trim = (s: string) => s.replace(/\\/*$/, '');\nexport const half = (a: number, b: number) => a / b / 2;\n");
    w('web/src/ui/screens/Check.tsx', "import NotesView from '../components/NotesView';\nexport const C = () => <NotesView />;\n");
    w('web/src/ui/components/NotesView.tsx', "import type { AdversaryNotes } from '../../core/types';\nexport default function NotesView(p: { n?: AdversaryNotes }) { return null; }\n");
    w('web/src/App.tsx', "// generateContent( in a comment is fine\nconst s = 'x';\nexport const Dev = import.meta.env.DEV\n  ? lazy(() => import('./dev/spikes/x'))\n  : null;\nif (import.meta.env.DEV) {\n  void import('./dev/y');\n}\n");
    w('web/src/dev/spikes/x.ts', `// ${DEV_MARKER}\nexport const direct = (m: any) => m.generateContent([]);\n`);
    w('web/src/dev/y.ts', `export const marker = '${DEV_MARKER}';\n`);
    w('web/src/vault/store.ts', "// console.log(n) in a comment is fine\nexport const n = 1;\n");
    // R9 applies only to the sensitive files: console is fine elsewhere.
    w('web/src/core/log.ts', "export const log = (m: string) => console['log'](m);\n");
    // R21: only vault/idb.ts opens IndexedDB; deletes, listing and typeof are fine anywhere; tests and idb.testutil.ts are exempt.
    w('web/src/vault/idb.ts', "import type { UseStore } from 'idb-keyval';\nexport const open = (n: string) => indexedDB.open(n);\n");
    w('web/src/vault/idb.testutil.ts', "export const raw = (n: string) => indexedDB.open(n);\n");
    // R21 feature tests that open nothing (fix round 3): typeof on a global's member, on .databases, and `in`.
    w('web/src/core/caps.ts', [
      "export const a = typeof globalThis.indexedDB !== 'undefined';",
      "export const b = typeof window.indexedDB === 'object' && typeof self.indexedDB === 'object';",
      "export const c = typeof self?.indexedDB !== 'undefined' ? 1 : 0;",
      "export const d = 'indexedDB' in globalThis;",
      "export const e = typeof indexedDB.databases !== 'function';",
      "export const f = (typeof indexedDB);",
      '',
    ].join('\n'));
    w('web/src/vault/burn.test.ts', "const r = indexedDB.open('se-ledger');\nimport { createStore } from 'idb-keyval';\nimport { set } from 'idb-keyval';\nawait set('k', 1);\n");
    // R22: idb-keyval values only in the closable-store files; `import type` / `export type` anywhere.
    w('web/src/vault/vaultStore.ts', "import { get, set, type UseStore } from 'idb-keyval';\nexport const put = (s: UseStore) => set('k', 1, s);\n");
    w('web/src/vault/crypto.ts', "import { del, get, promisifyRequest, type UseStore } from 'idb-keyval';\nexport const drop = (n: string) => indexedDB.deleteDatabase(n);\nexport const all = () => window.indexedDB.databases();\nexport const has = typeof indexedDB !== 'undefined';\n");
    w('web/src/dev/selftest/vaultStorageCheck.ts', `// ${DEV_MARKER}\nimport { get, set } from 'idb-keyval';\nexport const f = (s: any) => get('k', s);\n`);
    // round-6 verifier: globs inside web/src or a shared alias stay allowed, in DEV-only files too
    w('web/src/core/globOk.ts', "export const icons = import.meta.glob('./icons/*.svg', { eager: true });\nexport const p = import.meta.glob('@prompts/*', { query: '?raw', import: 'default', eager: true });\n");
    w('web/src/dev/selftest/globOkDev.ts', `// ${DEV_MARKER}\nexport const f = import.meta.glob('../fixtures/*.ts');\n`);
    // T-090: the glob parser consumes nested generics, a ']' inside an array pattern, a negated pattern, a nested
    // query object, a trailing comma, a call split across lines, and a prefix that climbs out and back into web/src.
    w('web/src/core/globParse.ts', [
      'export const a = import.meta.glob<Record<string, () => Promise<unknown>>>(',
      "  ['./icons/*.svg', '!./icons/[ab]*.svg'],",
      "  { eager: false, query: { raw: true }, 'import': 'default', },",
      ');',
      "export const b = import.meta.glob<string>('@vectors/**/*.json', { eager: true });",
      'export const c = import.meta',
      "  .glob('../ui/*.tsx');",
      "export const d = import.meta.glob('../../src/core/data/*.json');",
      '',
    ].join('\n'));
    // T-090: escapes inside string, template and regex literals are fine (R24), and decode to harmless names; a test
    // file is exempt from R24 and the name rules.
    w('web/src/core/escClean.ts', [
      "export const fold = (s: string) => s.normalize('NFD').replace(/[\\u0300-\\u036f]/g, '');",
      'export const key = (a: string, b: string) => `${a}\\u0000${b}`;',
      "export const cafe = 'caf\\u00e9 \\x41 \\\\x61 \\u{1F600}';",
      "export const quote = '\\x27 and \\u0022';",
      '',
    ].join('\n'));
    w('web/src/tier0/fuzzy.ts', "export const soft = 'Lu\\u00ADcas';\n");
    w('web/src/ui/esc.test.ts', 'export const x = (m: any) => m.generat\\u0065Content(r);\n');
    // round-5 verifier: a type-only import by a path into node_modules stays allowed (erased at build)
    w('web/src/core/kvTypesPath.ts', "import type { UseStore } from '../../node_modules/idb-keyval/dist/index.js';\nexport type S = UseStore;\n");
    w('web/src/core/kvTypes.ts', "import type { UseStore } from 'idb-keyval';\nimport type {\n  UseStore as U2,\n} from \"idb-keyval\";\nexport type { UseStore as U3 } from 'idb-keyval';\nexport type S = UseStore | U2;\n");
    w('web/src/ui/components/ImportDropzone.tsx', 'export const I = (p: { status: unknown }) => <button>{String(p.status)}</button>;\n');
    w('ios/StrangersEyes/AI/EgressGate.swift', 'let r = try await session.respond(to: "x")\n');
    w('ios/StrangersEyes/Dev/Spike.swift', '// spike\n#if DEBUG\nlet r = try await session.respond(to: "x")\nlet h = HybridModel(primary: a, secondary: b)\n#endif\n');
    w('ios/StrangersEyesTests/GateTests.swift', 'let r = try await session.respond(to: "x")\n');
    const clean = check(dir);
    if (clean.length) throw new Error(`clean fixture produced violations: ${JSON.stringify(clean, null, 1)}`);

    // Planted violations: [rule, file, body]. Includes every evasion the T-023 review found.
    const planted = [
      ['R1-ai-call', 'web/src/ui/bad1.ts', 'export const x = (m: any) => m.generateContentStream([]);\n'],
      ['R1-ai-call', 'web/src/ui/bad1b.ts', "export const x = (m: any) => m['generateContent'](r);\n"],
      ['R1-ai-call', 'web/src/ui/bad1c.ts', 'export const x = (m: any) => m.generateContent?.(r);\n'],
      ['R1-ai-call', 'web/src/ai/errors.ts', 'export const x = (m: any) => withRetry(m.generateContent.bind(m, r));\n'],
      ['R1-ai-call', 'web/src/core/pipeline.ts', 'export const x = (m: any) => m.startChat().sendMessage(p);\n'],
      ['R1-ai-call', 'web/src/ui/Consent.tsx', 'export const x = (m: any) => m.countTokens([p]);\n'],
      ['R1-ai-call', 'web/src/ai/jobs.mts', 'export const x = (m: any) => m.generateContent(r);\n'],
      ['R1-ai-call', 'web/src/core/after-regex.ts', "export const t = (s: string) => s.replace(/\\/*$/, '');\nexport const x = (m: any) => m.generateContent(r);\n"],
      ['R2-model-factory', 'web/src/ui/bad2.ts', "import { getGenerativeModel } from 'firebase/ai';\ngetGenerativeModel({} as any, {} as any);\n"],
      ['R2-model-factory', 'web/src/ai/jobs.ts', "import { getLiveGenerativeModel } from 'firebase/ai';\n"],
      ['R3-firebase-init', 'web/src/ui/bad3.ts', "import { getAI } from 'firebase/ai';\ngetAI();\n"],
      ['R4-LanguageModel', 'web/src/ui/bad4.ts', 'const a = (globalThis as any).LanguageModel;\n'],
      ['R5-fetch-override', 'web/src/ui/bad5.ts', 'window.fetch = async () => new Response();\n'],
      ['R6-firestore', 'web/src/core/bad6.ts', "export const f = () => import('firebase/firestore');\n"],
      ['R6-firestore', 'web/src/core/offlineQueue.ts', 'export const f = () => import(`firebase/firestore`);\n'],
      ['R7-localStorage', 'web/src/ui/bad7.ts', "localStorage.setItem('a', 'b');\n"],
      ['R8-url-input', 'web/src/ui/components/ImportDropzone.tsx', 'export const I = () => <input type="url" />;\n'],
      ['R9-console-in-sensitive', 'web/src/vault/bad9.ts', "console.log('vault');\n"],
      ['R9-console-in-sensitive', 'web/src/ai/jobs/newJob.ts', "export const f = (t: string) => console.info(t);\n"],
      ['R9-console-in-sensitive', 'web/src/ui/components/VaultItemForm.tsx', "export const f = (label: string) => console.log(label);\n"],
      ['R9-console-in-sensitive', 'web/src/ui/components/PinButton.tsx', "export const f = (lat: number) => console.debug(lat);\n"],
      ['R9-console-in-sensitive', 'web/src/vault/bad9b.ts', "console.error('vault');\n"],
      ['R9-console-in-sensitive', 'web/src/tier0/gpsWarning.ts', 'export const f = (point: unknown, pins: unknown) => console.log(point, pins);\n'],
      ['R9-console-in-sensitive', 'web/src/tier0/importPhoto.ts', 'export const f = (exif: unknown) => console.debug(exif);\n'],
      ['R9-console-in-sensitive', 'web/src/ui/components/ImportDropzone.tsx', 'export const f = async (getPins: () => Promise<unknown>) => console.log(await getPins());\n'],
      ['R9-console-in-sensitive', 'web/src/ui/screens/Check.tsx', "export const f = (pins: unknown) => console.info('pins', pins);\n"],
      // fix round 3: bracket, optional chaining, a line split, an alias, destructuring, a global, other methods, new scope
      ['R9-console-in-sensitive', 'web/src/ui/screens/Check.tsx', "export const f = (pins: unknown) => console['log'](pins);\n"],
      ['R9-console-in-sensitive', 'web/src/ui/components/ImportDropzone.tsx', 'export const f = (pins: unknown) => console?.log(pins);\n'],
      ['R9-console-in-sensitive', 'web/src/tier0/gpsWarning.ts', 'export const f = (pins: unknown) => console\n  .log(pins);\n'],
      ['R9-console-in-sensitive', 'web/src/vault/bad9c.ts', 'const c = console;\nexport const f = (v: unknown) => c.log(v);\n'],
      ['R9-console-in-sensitive', 'web/src/vault/bad9d.ts', 'const { log } = console;\nexport const f = (v: unknown) => log(v);\n'],
      ['R9-console-in-sensitive', 'web/src/ui/importTransfer.ts', 'export const f = (pins: unknown) => globalThis.console.warn(pins);\n'],
      ['R9-console-in-sensitive', 'web/src/tier0/importPhoto.ts', "export const f = (gps: unknown) => console.timeLog('exif', gps);\n"],
      ['R9-console-in-sensitive', 'web/src/ui/checkState.ts', 'export const f = (s: unknown) => console.assert(false, s);\n'],
      ['R9-console-in-sensitive', 'web/src/tier0/sniff.ts', 'export const f = (tiff: unknown) => console.dir(tiff);\n'],
      ['R10-AdversaryNotes', 'web/src/core/bad10.ts', "import type { AdversaryNotes } from './types';\n"],
      ['R11-firestore-dynamic', 'web/src/firebase/atlas.ts', "import { getFirestore } from 'firebase/firestore';\n"],
      ['R12-atlas-imports', 'web/src/firebase/atlas.ts', "import { pinBand } from '../core/geo';\nexport const load = () => import('firebase/firestore');\n"],
      ['R12-atlas-imports', 'web/src/firebase/atlas.ts', 'export const v = () => import(`../vault/vaultStore`);\n'],
      ['R13-vault-imports', 'web/src/tier0/bad13.ts', "import { loadVault } from '../vault/vaultStore';\n"],
      ['R13-vault-imports', 'web/src/firebase/bad13b.ts', "import {\n  loadVault,\n  addItem,\n} from '../vault/vaultStore';\n"],
      ['R13-vault-imports', 'web/src/tier0/bad13c.ts', "import { loadVault } from '../vault';\n"],
      ['R13-vault-imports', 'web/src/tier0/bad13d.ts', 'export const v = () => import(`../vault/vaultStore`);\n'],
      ['R14-dev-only', 'web/src/ui/bad14.ts', "import { direct } from '../dev/x';\n"],
      ['R14-dev-only', 'web/src/ui/bad14b.ts', "export const f = () => import('../dev/x');\n"],
      ['R14-dev-only', 'web/src/App.tsx', "const A = import.meta.env.DEV ? lazy(() => import('./dev/x')) : null;\nconst B = lazy(() => import('./dev/y'));\n"],
      ['R14-dev-only', 'web/src/App.tsx', "const A = !import.meta.env.DEV ? lazy(() => import('./dev/x')) : null;\n"],
      ['R14-dev-only', 'web/src/App.tsx', "import { direct } from './dev';\n"],
      ['R15-tripwire-first', 'web/src/main.tsx', "import App from './App';\nimport './ai/tripwire-install';\n"],
      ['R16-ios-gate', 'ios/StrangersEyes/UI/Bad.swift', 'let r = try await session.respond(to: "x")\n'],
      ['R16-ios-gate', 'ios/StrangersEyes/AI/CloudAdversary.swift', 'let r = try await session\n  .respond(\n to: "x")\n'],
      ['R16-ios-gate', 'ios/StrangersEyes/AI/Chat.swift', 'let c = model.startChat()\nlet r = try await c.sendMessage("x")\n'],
      ['R16-ios-gate', 'ios/StrangersEyes/Dev/Spike2.swift', 'let r = try await session.respond(to: "x")\n'],
      ['R17-raw-egress', 'web/src/ui/bad17.ts', "navigator.sendBeacon('https://example.com', 'x');\n"],
      ['R17-raw-egress', 'web/src/core/bad17b.ts', "fetch('https://firebasevertexai.googleapis.com/v1beta/x', { method: 'POST' });\n"],
      ['R18-dynamic-literal', 'web/src/core/bad18.ts', 'const m = "../vault/vaultStore";\nexport const f = () => import(m);\n'],
      ['R19-glob', 'web/src/core/bad19.ts', "export const all = import.meta.glob('../vault/*.ts');\n"],
      ['R19-glob', 'web/src/App.tsx', "export const all = import.meta.glob('./dev/**/*.tsx');\n"],
      ['R20-dev-marker', 'web/src/dev/z.ts', 'export const nothing = 1;\n'],
      ['R21-idb-open', 'web/src/vault/vaultStore.ts', "import { createStore } from 'idb-keyval';\nconst s = createStore('se-vault-data', 'items');\n"],
      ['R21-idb-open', 'web/src/core/ledger.ts', "export const r = indexedDB.open('se-ledger');\n"],
      ['R21-idb-open', 'web/src/core/sessions.ts', "export const r = window.indexedDB\n  .open('se-sessions', 2);\n"],
      ['R21-idb-open', 'web/src/core/idbOpt.ts', "export const r = globalThis.indexedDB?.open('se-ledger');\n"],
      ['R21-idb-open', 'web/src/core/idbBracket.ts', "export const r = indexedDB['open']('se-ledger');\n"],
      ['R21-idb-open', 'web/src/core/idbAlias.ts', "const f = indexedDB;\nexport const r = f.open('se-ledger');\n"],
      ['R21-idb-open', 'web/src/core/idbDestructure.ts', "const { open } = indexedDB;\n"],
      ['R21-idb-open', 'web/src/core/idbProto.ts', "export const r = IDBFactory.prototype.open.call(x, 'se-ledger');\n"],
      ['R21-idb-open', 'web/src/core/kvAlias.ts', "import { createStore as cs } from 'idb-keyval';\nexport const s = cs('se-ledger', 'entries');\n"],
      ['R21-idb-open', 'web/src/core/kvNs.ts', "import * as kv from 'idb-keyval';\nexport const s = kv.createStore('se-ledger', 'entries');\n"],
      ['R21-idb-open', 'web/src/dev/selftest/badIdb.ts', `// ${DEV_MARKER}\nexport const r = indexedDB.open('se-selftest-x');\n`],
      ['R21-idb-open', 'web/src/vault/other.testutil.ts', "export const r = indexedDB.open('se-vault-data');\n"],
      // fix round 3: the 'idb' package, typeof hiding a call, and indexedDB after an allowed `in` test
      ['R21-idb-open', 'web/src/core/idbOpenDB.ts', "export const db = (lib: any) => lib.openDB('se-ledger', 1);\n"],
      ['R21-idb-open', 'web/src/core/idbPkg.ts', "import * as idb from 'idb';\n"],
      ['R21-idb-open', 'web/src/core/idbPkgSub.ts', "export const w = () => import('idb/with-async-ittr');\n"],
      ['R21-idb-open', 'web/src/core/idbTypeofCall.ts', "export const t = typeof indexedDB.open('se-ledger');\n"],
      ['R21-idb-open', 'web/src/core/idbTypeofOpt.ts', "export const t = typeof globalThis.indexedDB?.open('se-ledger');\n"],
      ['R21-idb-open', 'web/src/core/idbTypeofBracket.ts', "export const t = typeof window.indexedDB['open']('se-ledger');\n"],
      ['R21-idb-open', 'web/src/core/idbTypeofSplit.ts', "export const t = typeof indexedDB\n  .open('se-ledger');\n"],
      ['R21-idb-open', 'web/src/core/idbTypeofMember.ts', "export const t = typeof indexedDB.databases\n  ('x');\n"],
      ['R21-idb-open', 'web/src/core/idbInThenOpen.ts', "export const r = 'indexedDB' in globalThis && globalThis['indexedDB'].open('se-ledger');\n"],
      ['R21-idb-open', 'web/src/core/zustand.ts', "import { createStore } from 'zustand/vanilla';\n"],
      // R22 (fix round 4): idb-keyval's default store, reached from anywhere but the four closable-store files
      ['R22-idb-keyval-default', 'web/src/core/kvDefault.ts', "import { get, set } from 'idb-keyval';\nexport const s = () => set('k', 1);\n"],
      ['R22-idb-keyval-default', 'web/src/ui/kvNs.ts', "import * as kv from 'idb-keyval';\nexport const g = () => kv.get('k');\n"],
      ['R22-idb-keyval-default', 'web/src/core/kvMixed.ts', "import { type UseStore, keys } from 'idb-keyval';\nexport const k = (s?: UseStore) => keys(s);\n"],
      ['R22-idb-keyval-default', 'web/src/core/kvMultiline.ts', "import {\n  get,\n  type UseStore,\n} from \"idb-keyval\";\n"],
      ['R22-idb-keyval-default', 'web/src/core/kvDynamic.ts', "export const g = async () => (await import('idb-keyval')).get('k');\n"],
      ['R22-idb-keyval-default', 'web/src/core/kvReexport.ts', "export { get as kvGet } from 'idb-keyval';\n"],
      ['R22-idb-keyval-default', 'web/src/core/kvStar.ts', 'export * from `idb-keyval`;\n'],
      ['R22-idb-keyval-default', 'web/src/core/kvSubpath.ts', "import { set } from 'idb-keyval/dist/index.js';\n"],
      ['R22-idb-keyval-default', 'web/src/core/kvRequire.cjs', "const { del } = require('idb-keyval');\n"],
      ['R22-idb-keyval-default', 'web/src/dev/selftest/kvDev.ts', `// ${DEV_MARKER}\nconst m = 'idb-keyval';\nexport const g = async () => (await import(m)).get('k');\n`],
      ['R22-idb-keyval-default', 'web/src/vault/burn.ts', "import type { UseStore } from 'idb-keyval';\nimport { clear } from 'idb-keyval';\nexport const c = (s?: UseStore) => clear(s);\n"],
      ['R22-idb-keyval-default', 'web/src/vault/idb.testutil.ts', "import { entries } from 'idb-keyval';\n"],
      // final review: a relative path into node_modules, or a Vite deps path, reaches the same default store
      ['R22-idb-keyval-default', 'web/src/core/kvPath.ts', "import { get } from '../../node_modules/idb-keyval/dist/index.js';\nexport const g = () => get('k');\n"],
      ['R22-idb-keyval-default', 'web/src/core/kvViteDeps.ts', "import { get } from '/node_modules/.vite/deps/idb-keyval.js';\n"],
      // round-5 verifier: a Vite deps path to 'idb', any case, a ?query, and a glob into node_modules
      ['R21-idb-open', 'web/src/core/idbVite.ts', "import * as raw from '/node_modules/.vite/deps/idb.js';\nexport const r = raw;\n"],
      ['R21-idb-open', 'web/src/core/idbCase.ts', "import * as raw from '../../NODE_MODULES/IDB/build/index.js';\nexport const r = raw;\n"],
      ['R21-idb-open', 'web/src/core/idbQuery.ts', "import * as raw from 'idb?v=1';\nexport const r = raw;\n"],
      ['R22-idb-keyval-default', 'web/src/core/kvCase.ts', "import { get } from '../../node_modules/IDB-KEYVAL/dist/index.js';\n"],
      ['R22-idb-keyval-default', 'web/src/core/kvQuery.ts', "import { get } from 'idb-keyval?v=1';\n"],
      ['R19-glob', 'web/src/core/kvGlob.ts', "export const m = import.meta.glob('../../node_modules/idb-key*/dist/index.js');\n"],
      // round-6 verifier: a DEV-only file, a pattern climbing out of web/src, `exhaustive`, a root-absolute pattern,
      // and an escaped specifier
      ['R19-glob', 'web/src/dev/selftest/globDev.ts', `// ${DEV_MARKER}\nexport const m = import.meta.glob('../../../node_modules/id?/build/index.js');\n`],
      ['R19-glob', 'web/src/core/globClimb.ts', "export const m = import.meta.glob('../../*/idb-key*/dist/index.js');\n"],
      ['R19-glob', 'web/src/core/globExhaustive.ts', "export const m = import.meta.glob('./*.ts', { exhaustive: true });\n"],
      ['R19-glob', 'web/src/core/globRoot.ts', "export const m = import.meta.glob('/*.json');\n"],
      ['R18-dynamic-literal', 'web/src/core/escSpec.ts', "import { get } from 'idb-keyv\\x61l';\nexport const g = () => get('k');\n"],
      ['R21-idb-open', 'web/src/core/idbPath.ts', "import * as raw from '../../node_modules/idb/build/index.js';\nexport const r = raw;\n"],
      // T-090 (round-7 verifier): R19 as an allowlist. node_modules before the alias exemption, '..' in an alias (also
      // inside braces), @root, a bare pattern, backslashes, computed/spread/shorthand/variable options, `base`, calls the
      // old regex could not see (split across lines, nested generics, ']' in an array), unparsable calls (a variable,
      // globEager, a template with ${}), '..' after a wildcard, climbing above the root, and dev/ reached by a wildcard
      // directory, braces or case.
      ['R19-glob', 'web/src/core/globAliasNm.ts', "export const m = import.meta.glob('@prompts/../../web/node_modules/idb-keyval/dist/*.js');\n"],
      ['R19-glob', 'web/src/core/globAliasNm2.ts', "export const m = import.meta.glob('@vectors/**/node_modules/*.json');\n"],
      ['R19-glob', 'web/src/core/globAliasUp.ts',"export const m = import.meta.glob('@strings/../../web/src/vault/*.ts');\n"],
      ['R19-glob', 'web/src/core/globAliasBrace.ts', "export const m = import.meta.glob('@vectors/{..,x}/*.json');\n"],
      ['R19-glob', 'web/src/core/globRootAlias.ts', "export const m = import.meta.glob('@root/*.md');\n"],
      ['R19-glob', 'web/src/core/globBare.ts', "export const m = import.meta.glob('core/*.ts');\n"],
      ['R19-glob', 'web/src/core/globBackslash.ts', "export const m = import.meta.glob('./*.ts', { query: '\\x3fraw' });\n"],
      ['R19-glob', 'web/src/core/globBackslash2.ts', "export const m = import.meta.glob('./sub\\\\*.ts');\n"],
      ['R19-glob', 'web/src/core/globComputed.ts', "export const m = import.meta.glob('./*.ts', { ['exhaus' + 'tive']: true });\n"],
      ['R19-glob', 'web/src/core/globBase.ts', "export const m = import.meta.glob('./*.js', { base: '../../..' });\n"],
      ['R19-glob', 'web/src/core/globOptVar.ts', "const o = { exhaustive: true };\nexport const m = import.meta.glob('./*.ts', o);\n"],
      ['R19-glob', 'web/src/core/globSpread.ts', "const o = { exhaustive: true };\nexport const m = import.meta.glob('./*.ts', { ...o });\n"],
      ['R19-glob', 'web/src/core/globShorthand.ts', "const eager = true;\nexport const m = import.meta.glob('./*.ts', { eager });\n"],
      ['R19-glob', 'web/src/core/globVar.ts', "const P = ['../../node_modules/idb/build/*.js'];\nexport const m = import.meta.glob(P);\n"],
      ['R19-glob', 'web/src/core/globSplit.ts', "export const m = import.meta\n  .glob('../../node_modules/idb/build/*.js');\n"],
      ['R19-glob', 'web/src/core/globGeneric.ts', "export const m = import.meta.glob<Record<string, () => Promise<unknown>>>('../../node_modules/idb/build/*.js');\n"],
      ['R19-glob', 'web/src/core/globBracket.ts', "export const m = import.meta.glob(['./[ab].ts', '../../node_modules/idb/build/*.js']);\n"],
      ['R19-glob', 'web/src/core/globEager.ts', "export const m = import.meta.globEager('./*.ts');\n"],
      ['R19-glob', 'web/src/core/globTemplate.ts', "const d = 'x';\nexport const m = import.meta.glob(`./${d}/*.ts`);\n"],
      ['R19-glob', 'web/src/core/globDotdotAfter.ts', "export const m = import.meta.glob('./*/../../../../PLAN.md');\n"],
      ['R19-glob', 'web/src/core/globUnderflow.ts', "export const m = import.meta.glob('../../../../../../web/src/*.ts');\n"],
      ['R19-glob', 'web/src/App.tsx', "export const m = import.meta.glob('./*/x.ts');\n"],
      ['R19-glob', 'web/src/core/globBraceDev.ts', "export const m = import.meta.glob('../{dev,ui}/x.ts');\n"],
      ['R19-glob', 'web/src/App.tsx', "export const m = import.meta.glob('./DEV/x.ts');\n"],
      // T-090 (round-7 verifier): escapes. An escaped identifier (R24 and the name rule it hides), \x outside a string,
      // and string/template escapes decoded before R1, R6, R9, R17, R21 and R22.
      ['R24-ident-escape', 'web/src/ui/escId.ts', 'export const x = (m: any) => m.generat\\u0065Content(r);\n'],
      ['R1-ai-call', 'web/src/ui/escId.ts', 'export const x = (m: any) => m.generat\\u0065Content(r);\n'],
      ['R1-ai-call', 'web/src/ui/escIdBrace.ts', 'export const x = (m: any) => m.\\u{67}enerateContent(r);\n'],
      ['R24-ident-escape', 'web/src/ui/escIdX.ts', 'export const x = (m: any) => m.generat\\x65Content(r);\n'],
      ['R1-ai-call', 'web/src/ui/escStr.ts', "export const x = (m: any) => m['generat\\x65Content'](r);\n"],
      ['R1-ai-call', 'web/src/ui/escTpl.ts', 'export const x = (m: any) => m[`count\\u0054okens`]([]);\n'],
      ['R6-firestore', 'web/src/core/escFs.ts', "export const f = () => import('firebase\\u002ffirestore');\n"],
      ['R9-console-in-sensitive', 'web/src/ui/screens/Check.tsx', "export const f = (pins: unknown) => (globalThis as any)['c\\u006fnsole'].log(pins);\n"],
      ['R9-console-in-sensitive', 'web/src/vault/escConsole.ts', "export const f = (v: unknown) => (globalThis as any)['\\x63onsole']['log'](v);\n"],
      ['R17-raw-egress', 'web/src/ui/escBeacon.ts', "export const s = (n: any) => n['send\\x42eacon']('https://x', 'y');\n"],
      ['R21-idb-open', 'web/src/core/escIdb.ts', "export const r = (globalThis as any)['indexed\\u{44}B'].open('se-ledger');\n"],
      ['R22-idb-keyval-default', 'web/src/core/escKv.ts', "const m = ['idb-keyv\\x61l'];\nexport const g = (f: any) => f(m[0]);\n"],
      ['R1-ai-call', 'web/src/dev/selftest/bad.ts', `// ${DEV_MARKER}\nexport const x = (m: any) => m.generateContent(r);\n`],
      ['R7-localStorage', 'web/src/dev/bench/bad.ts', `// ${DEV_MARKER}\nlocalStorage.setItem('a', 'b');\n`],
      // R23: the cached UI snapshot outside web/src/ui (T-061 review): a gate import, a namespace member, a bracket
      // string, a re-export under another name, and a DEV page.
      ['R23-ui-snapshot', 'web/src/ai/egressGate.ts', "import { uiCapabilities } from './capabilities';\nexport const ready = async () => (await uiCapabilities()).text === 'available';\n"],
      ['R23-ui-snapshot', 'web/src/core/routing.ts', "import * as caps from '../ai/capabilities';\nexport const s = () => caps.peekUiCapabilities();\n"],
      ['R23-ui-snapshot', 'web/src/ai/jobs.ts', "export const s = (c: any) => c['uiCapabilities'](true);\n"],
      ['R23-ui-snapshot', 'web/src/ai/index.ts', "export { uiCapabilities as snapshot } from './capabilities';\n"],
      ['R23-ui-snapshot', 'web/src/dev/selftest/caps.ts', `// ${DEV_MARKER}\nimport { peekUiCapabilities } from '../../ai/capabilities';\n`],
      // T-090 fix round (D-120): a line continuation, an escape hidden by a regex-vs-division mistake after `{}`, an
      // escape that decodes to a line break (kept as written so lines stay aligned), a broad ** pattern, options nested
      // two deep, and R9 in core/verdict.ts.
      ['R1-ai-call', 'web/src/ui/escCont.ts', "export const x = (m: any) => m['generate\\\nContent'](r);\n"],
      ['R1-ai-call', 'web/src/ui/escCont2.ts', "export const x = (m: any) => m[`count\\\r\nTokens`]([]);\n"],
      ['R22-idb-keyval-default', 'web/src/core/kvCont.ts', "const m = ['idb-\\\nkeyval'];\nexport const g = (f: any) => f(m[0]);\n"],
      ['R1-ai-call', 'web/src/ui/escDiv.ts', 'export const x = (m: any) => ({} / m.generat\\u0065Content(r) / 1);\n'],
      ['R1-ai-call', 'web/src/ui/escKeep.ts', "const s = '\\x0a';\nexport const x = (m: any) => m['generat\\x65Content'](r);\n", 2],
      ['R1-ai-call', 'web/src/ui/escContLine.ts', "const s = 'a\\\nb';\nexport const x = (m: any) => m['generat\\x65Content'](r);\n", 3],
      ['R19-glob', 'web/src/core/globStar.ts', "export const m = import.meta.glob('./**/*.ts');\n"],
      ['R19-glob', 'web/src/core/globNested.ts', "export const m = import.meta.glob('./*.ts', { query: { a: { b: 1 } } });\n"],
      ['R9-console-in-sensitive', 'web/src/core/verdict.ts', 'export const f = (ids: string[]) => console.log(ids);\n'],
      // R25 / R26 (T-062 security review, D-135): ai/models value imports by name and file; the gate's test seam
      ['R25-models-import', 'web/src/ui/screens/Check.tsx', "import { adversaryAModel } from '../../ai/models';\n"],
      ['R25-models-import', 'web/src/firebase/rcParse.ts', "import { isExactModelId, adversaryBModel } from '../ai/models';\n"],
      ['R25-models-import', 'web/src/ai/egressGate.ts', "import * as models from './models';\nexport const x = models;\n"],
      ['R25-models-import', 'web/src/ai/egressGate.ts', "import models from './models.ts';\nexport const x = models;\n"],
      ['R25-models-import', 'web/src/ai/jobs.ts', "import './models';\n"],
      ['R25-models-import', 'web/src/core/lazyModel.ts', "export const m = () => import('../ai/models');\n"],
      ['R25-models-import', 'web/src/ai/index.ts', "export * from './models';\n"],
      ['R25-models-import', 'web/src/ai/parse.ts', "export { jpegPart as part } from './models';\n"],
      ['R25-models-import', 'web/src/ui/rootAlias.ts', "import { textPart } from '@root/web/src/ai/models.ts';\n"],
      ['R25-models-import', 'web/src/ui/viteRoot.ts', "import { textPart } from '/src/ai/models';\n"],
      ['R25-models-import', 'web/src/ui/caseAlias.ts', "import { textPart } from '../ai/Models?x=1';\n"],
      ['R25-models-import', 'web/src/ui/mixed.ts', "import {\n  type ModelSpec,\n  explainModel,\n} from '../ai/models';\n"],
      ['R25-models-import', 'web/src/ui/components/AppShell.tsx', "import { initializeDeviceModelFor, deviceTextModel } from '../../ai/models';\n"],
      ['R26-gate-test-seam', 'web/src/ui/seam.ts', "import { createTestGate } from '../ai/egressGate.testing';\n"],
      ['R26-gate-test-seam', 'web/src/ai/jobs.ts', "import type { TestGate } from './egressGate.testing';\n"],
      ['R26-gate-test-seam', 'web/src/ai/seamDyn.ts', "export const s = () => import('./egressGate.testing.ts');\n"],
      ['R26-gate-test-seam', 'web/src/ai/index.ts', "export * from './egressGate.testing';\n"],
      ['R26-gate-test-seam', 'web/src/vault/seamUtil.testutil.ts', "import { createTestGate } from '../ai/egressGate.testing';\n"],
      ['R9-console-in-sensitive', 'web/src/ui/check/anyNewFile.ts', 'export const f = (terms: string[]) => console.log(terms);\n'],
      ['R9-console-in-sensitive', 'web/src/ui/components/verdict/AnyLine.tsx', 'export const f = (label: string) => console.log(label);\n'],
      ['R9-console-in-sensitive', 'web/src/tier0/tier0.ts', 'export const f = (words: string[]) => console.log(words);\n'],
      ['R9-console-in-sensitive', 'web/src/ui/components/ClueList.tsx', 'export const f = (c: unknown) => console.log(c);\n'],
      ['R9-console-in-sensitive', 'web/src/ui/components/PhotoStage.tsx', 'export const f = (m: unknown) => console.log(m);\n'],
      ['R9-console-in-sensitive', 'web/src/ui/components/PrescreenPanel.tsx', 'export const f = (p: unknown) => console.log(p);\n'],
      ['R9-console-in-sensitive', 'web/src/ui/components/VerdictCard.tsx', 'export const f = (v: unknown) => console.log(v);\n'],
    ];
    const failures = [];
    // An optional 4th element is the line the finding must report (decoded copies must keep line numbers aligned).
    for (const [rule, rel, body, line] of planted) {
      const p = join(dir, rel);
      const had = existsSync(p) ? readFileSync(p, 'utf8') : null;
      w(rel, body);
      const v = check(dir);
      if (!v.some((x) => x.rule === rule && (line === undefined || (x.file === rel && x.line === line)))) failures.push(`${rule} did not fire on ${rel}${line ? `:${line}` : ''}: ${JSON.stringify(body)}`);
      if (had === null) rmSync(p); else writeFileSync(p, had);
    }
    if (failures.length) throw new Error(failures.join('\n'));
    return planted.length;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  const rootIdx = args.indexOf('--root');
  const root = rootIdx >= 0 ? resolve(args[rootIdx + 1]) : REPO;
  try {
    if (!args.includes('--no-self-test')) {
      const n = selfTest();
      console.log(`check-boundaries: self-test ok (${n} planted violations caught, clean fixture passes)`);
    }
  } catch (e) {
    console.error(`check-boundaries: SELF-TEST FAILED\n${e.message}`);
    process.exit(1);
  }
  const v = check(root);
  if (v.length) {
    for (const x of v) console.error(`${x.file}:${x.line}  [${x.rule}]  ${x.msg}`);
    console.error(`check-boundaries: ${v.length} violation(s)`);
    process.exit(1);
  }
  console.log('check-boundaries: ok');
}
