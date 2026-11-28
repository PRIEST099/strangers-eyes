// D-190: the Web Share Target. The service worker script (web/public/share-target.js) is run in a sandbox, so the
// shipped file itself is tested; the page-side handoff (ui/shareTarget.ts) gets an injected Cache Storage.
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import {
  SHARE_ACTION, SHARE_CACHE, SHARE_DROP_AFTER_MS, SHARE_FIELD, SHARE_HOSTING_FALLBACK, SHARE_IMAGE_TYPES, SHARE_KEY, SHARE_MAX_AGE_MS,
  SHARE_MAX_BYTES, SHARE_REDIRECT, SHARE_REDIRECT_TOO_LARGE, SHARE_TARGET, SHARED_AT_HEADER, dropStaleShared, hashWithoutShareFlag,
  shareBootRedirect, sharedLaunch, takeSharedPhoto,
  type CacheStorageLike,
} from './shareTarget';

const ORIGIN = 'https://strangers.test';
const SW_SOURCE = readFileSync(new URL('../../public/share-target.js', import.meta.url), 'utf8');

/** Cache Storage in memory: enough of the API for the worker (open/put/match/delete key) and the page (has/delete name). */
function fakeCaches() {
  const store = new Map<string, Map<string, Response>>();
  const api = {
    store,
    has: vi.fn(async (name: string) => store.has(name)),
    delete: vi.fn(async (name: string) => store.delete(name)),
    open: vi.fn(async (name: string) => {
      if (!store.has(name)) store.set(name, new Map());
      const c = store.get(name)!;
      return {
        put: async (key: string, res: Response) => { c.set(key, res); },
        match: async (key: string) => c.get(key)?.clone(),
        delete: async (key: string) => c.delete(key),
      };
    }),
  };
  return api;
}

interface SwApi {
  ACTION: string; FIELD: string; CACHE: string; KEY: string; SHARED_AT: string; MAX_BYTES: number; TYPES: string[]; REDIRECT: string;
  REDIRECT_TOO_LARGE: string;
  pickSharedFile(entries: unknown[]): File | null;
  hadOversized(entries: unknown[]): boolean;
  isShareRequest(req: { method: string; mode: string; url: string }, origin: string): boolean;
}
type FetchEvent = { request: unknown; respondWith: (p: Promise<Response>) => void };

/** Run share-target.js as the worker would: its fetch listener and its test hook. `fetch` is a spy that must stay unused. */
function loadSw(caches = fakeCaches()) {
  const listeners: ((e: FetchEvent) => void)[] = [];
  const fetchSpy = vi.fn();
  const self: Record<string, unknown> = {
    location: { origin: ORIGIN },
    caches,
    addEventListener: (type: string, fn: (e: FetchEvent) => void) => { if (type === 'fetch') listeners.push(fn); },
  };
  runInNewContext(SW_SOURCE, { self, Response, Object, Date, String, fetch: fetchSpy, importScripts: fetchSpy });
  const dispatch = (request: unknown): Promise<Response> | null => {
    let answer: Promise<Response> | null = null;
    for (const fn of listeners) fn({ request, respondWith: (p) => { answer = p; } });
    return answer;
  };
  return { api: self.seShareTarget as SwApi, dispatch, caches, fetchSpy, listeners };
}

const jpeg = (bytes = 64, type = 'image/jpeg', name = 'IMG_0001.jpg') => new File([new Uint8Array(bytes).fill(7)], name, { type });
const shareRequest = (form: FormData | Promise<never>, over: Partial<{ method: string; mode: string; url: string }> = {}) => ({
  method: 'POST', mode: 'navigate', url: `${ORIGIN}/share-target`, ...over,
  formData: () => (form instanceof FormData ? Promise.resolve(form) : form),
});

describe('share-target.js (the service worker handler)', () => {
  it('uses the same names as ui/shareTarget.ts and the manifest', () => {
    const { api } = loadSw();
    expect([api.ACTION, api.FIELD, api.CACHE, api.KEY, api.SHARED_AT, api.MAX_BYTES, api.REDIRECT, api.REDIRECT_TOO_LARGE])
      .toEqual([SHARE_ACTION, SHARE_FIELD, SHARE_CACHE, SHARE_KEY, SHARED_AT_HEADER, SHARE_MAX_BYTES, SHARE_REDIRECT, SHARE_REDIRECT_TOO_LARGE]);
    expect([...api.TYPES]).toEqual([...SHARE_IMAGE_TYPES]);
    expect(SHARE_REDIRECT).not.toContain('/__/');
  });

  it('picks the first image file: strings, non-images, empty and oversize files are skipped', () => {
    const { api } = loadSw();
    const a = jpeg(10, 'image/png', 'a.png');
    const b = jpeg(10, 'image/webp', 'b.webp');
    const big = { type: 'image/jpeg', size: SHARE_MAX_BYTES + 1 };
    expect(api.pickSharedFile(['https://example.com/x.jpg', jpeg(10, 'text/plain'), jpeg(0), big, a, b])).toBe(a);
    expect(api.pickSharedFile([jpeg(10, 'IMAGE/JPEG')])).not.toBeNull();
    expect(api.pickSharedFile([{ type: 'image/jpeg', size: SHARE_MAX_BYTES }])).not.toBeNull();
    expect(api.pickSharedFile([jpeg(10, 'application/pdf'), jpeg(10, 'video/mp4'), jpeg(10, 'image/gif')])).toBeNull();
    expect(api.pickSharedFile([])).toBeNull();
  });

  it('answers only a POST navigation to exactly /share-target', () => {
    const { api } = loadSw();
    const ok = { method: 'POST', mode: 'navigate', url: `${ORIGIN}/share-target` };
    expect(api.isShareRequest(ok, ORIGIN)).toBe(true);
    expect(api.isShareRequest({ ...ok, method: 'GET' }, ORIGIN)).toBe(false);
    expect(api.isShareRequest({ ...ok, mode: 'cors' }, ORIGIN)).toBe(false);
    expect(api.isShareRequest({ ...ok, mode: 'same-origin' }, ORIGIN)).toBe(false);
    expect(api.isShareRequest({ ...ok, url: `${ORIGIN}/share-target?x=1` }, ORIGIN)).toBe(false);
    expect(api.isShareRequest({ ...ok, url: `${ORIGIN}/share-target/` }, ORIGIN)).toBe(false);
    expect(api.isShareRequest({ ...ok, url: `${ORIGIN}/` }, ORIGIN)).toBe(false);
    expect(api.isShareRequest({ ...ok, url: `${ORIGIN}/__/auth/handler` }, ORIGIN)).toBe(false);
    expect(api.isShareRequest({ ...ok, url: 'https://evil.test/share-target' }, ORIGIN)).toBe(false);
  });

  it('leaves every other request to Workbox (no respondWith)', () => {
    const { dispatch } = loadSw();
    expect(dispatch({ method: 'GET', mode: 'navigate', url: `${ORIGIN}/share-target` })).toBeNull();
    expect(dispatch({ method: 'GET', mode: 'navigate', url: `${ORIGIN}/` })).toBeNull();
    expect(dispatch({ method: 'POST', mode: 'cors', url: `${ORIGIN}/share-target` })).toBeNull();
  });

  it('stores the first image (type and time, no name), ignores url/text, fetches nothing, and 303s to the Import step', async () => {
    const { dispatch, caches, fetchSpy } = loadSw();
    const form = new FormData();
    form.append('url', 'https://example.com/elsewhere.jpg');
    form.append('text', 'look at this');
    form.append(SHARE_FIELD, jpeg(10, 'text/plain', 'notes.txt'));
    form.append(SHARE_FIELD, jpeg(128));
    form.append(SHARE_FIELD, jpeg(32, 'image/png', 'second.png'));
    const before = Date.now();
    const res = await dispatch(shareRequest(form))!;
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(`${ORIGIN}/#/check?shared=1`);
    const stored = caches.store.get(SHARE_CACHE)?.get(SHARE_KEY);
    expect(stored).toBeDefined();
    expect(stored!.headers.get('content-type')).toBe('image/jpeg');
    expect(Number(stored!.headers.get(SHARED_AT_HEADER))).toBeGreaterThanOrEqual(before);
    expect([...stored!.headers.keys()].sort()).toEqual(['content-type', SHARED_AT_HEADER]); // no file name anywhere
    expect((await stored!.clone().blob()).size).toBe(128);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('a share with no usable image (or a broken form) clears an older one and still redirects', async () => {
    const { dispatch, caches } = loadSw();
    const first = new FormData();
    first.append(SHARE_FIELD, jpeg(16));
    await dispatch(shareRequest(first));
    const none = new FormData();
    none.append(SHARE_FIELD, jpeg(16, 'application/pdf', 'doc.pdf'));
    none.append('url', 'https://example.com/a.jpg');
    const res = await dispatch(shareRequest(none))!;
    expect(res.status).toBe(303);
    expect(caches.store.get(SHARE_CACHE)?.has(SHARE_KEY)).toBe(false);
    const broken = await dispatch(shareRequest(Promise.reject(new TypeError('bad multipart'))))!;
    expect(broken.status).toBe(303);
    expect(caches.store.get(SHARE_CACHE)?.has(SHARE_KEY)).toBe(false);
  });

  it('an image over the cap: nothing stored, and the redirect says "too large" (not "didn\'t arrive")', async () => {
    const { api, dispatch, caches } = loadSw();
    const big = { type: 'image/jpeg', size: SHARE_MAX_BYTES + 1 };
    expect(api.hadOversized(['x', jpeg(10, 'application/pdf'), big])).toBe(true);
    expect(api.hadOversized([{ type: 'application/pdf', size: SHARE_MAX_BYTES + 1 }, jpeg(10)])).toBe(false);
    const form = { getAll: () => [big] };
    const res = await dispatch({ method: 'POST', mode: 'navigate', url: `${ORIGIN}/share-target`, formData: () => Promise.resolve(form) })!;
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(`${ORIGIN}/#/check?shared=large`);
    expect(caches.store.get(SHARE_CACHE)?.has(SHARE_KEY)).toBe(false);
    // a usable image next to an oversized one is taken (normal redirect)
    const both = { getAll: () => [big, jpeg(20)] };
    const ok = await dispatch({ method: 'POST', mode: 'navigate', url: `${ORIGIN}/share-target`, formData: () => Promise.resolve(both) })!;
    expect(ok.headers.get('location')).toBe(`${ORIGIN}${SHARE_REDIRECT}`);
  });
});

describe('ui/shareTarget.ts (the page side)', () => {
  const seed = async (caches: ReturnType<typeof fakeCaches>, at: number | null, blob: Blob = new Blob([new Uint8Array(40)], { type: 'image/jpeg' })) => {
    const headers: Record<string, string> = { 'content-type': blob.type };
    if (at !== null) headers[SHARED_AT_HEADER] = String(at);
    await (await caches.open(SHARE_CACHE)).put(SHARE_KEY, new Response(blob, { headers }));
  };
  const asStorage = (c: ReturnType<typeof fakeCaches>) => c as unknown as CacheStorageLike;

  it('the launch flag: #/check?shared=1 (take), =large (too large), =missing; comes off the hash with other parameters kept', () => {
    expect(sharedLaunch('#/check?shared=1')).toBe('take');
    expect(sharedLaunch(SHARE_REDIRECT.slice(1))).toBe('take');
    expect(sharedLaunch(SHARE_REDIRECT_TOO_LARGE.slice(1))).toBe('tooLarge');
    expect(sharedLaunch('#/check?shared=missing')).toBe('missing');
    expect(sharedLaunch('#/check')).toBeNull();
    expect(sharedLaunch('#/check?shared=0')).toBeNull();
    expect(sharedLaunch('#/check?shared=toString')).toBeNull();
    expect(sharedLaunch('#/judge?shared=1')).toBeNull();
    expect(sharedLaunch('#/check/abc?shared=1')).toBeNull();
    expect(hashWithoutShareFlag('#/check?shared=1')).toBe('#/check');
    expect(hashWithoutShareFlag('#/check?debug=1&shared=1')).toBe('#/check?debug=1');
    expect(hashWithoutShareFlag('#/check?shared=large')).toBe('#/check');
  });

  it('Hosting\'s fallback /?shared=missing routes to the Import step\'s "didn\'t arrive" (other query kept)', () => {
    expect(SHARE_HOSTING_FALLBACK).toBe('/?shared=missing');
    expect(shareBootRedirect('?shared=missing')).toEqual({ search: '', hash: '#/check?shared=missing' });
    expect(shareBootRedirect('?debug=1&shared=missing')).toEqual({ search: '?debug=1', hash: '#/check?shared=missing' });
    expect(sharedLaunch(shareBootRedirect('?shared=missing')!.hash)).toBe('missing');
    for (const q of ['', '?shared=1', '?shared=large', '?judge=1']) expect(shareBootRedirect(q)).toBeNull();
  });

  it('takes a fresh share and deletes it at once (a second take finds nothing)', async () => {
    const caches = fakeCaches();
    const now = 1_000_000;
    await seed(caches, now - 1000);
    const photo = await takeSharedPhoto(asStorage(caches), now);
    expect(photo?.size).toBe(40);
    expect(photo?.type).toBe('image/jpeg');
    expect(caches.store.has(SHARE_CACHE)).toBe(false);
    expect(await takeSharedPhoto(asStorage(caches), now)).toBeNull();
  });

  it('refuses (and deletes) a stale, future-dated, undated, non-image or oversize share', async () => {
    const now = 10_000_000;
    const cases: [number | null, Blob][] = [
      [now - SHARE_MAX_AGE_MS - 1, new Blob([new Uint8Array(4)], { type: 'image/jpeg' })],
      [now + 60_000, new Blob([new Uint8Array(4)], { type: 'image/jpeg' })],
      [null, new Blob([new Uint8Array(4)], { type: 'image/jpeg' })],
      [now, new Blob([new Uint8Array(4)], { type: 'text/html' })],
      [now, new Blob([], { type: 'image/png' })],
    ];
    for (const [at, blob] of cases) {
      const caches = fakeCaches();
      await seed(caches, at, blob);
      expect(await takeSharedPhoto(asStorage(caches), now)).toBeNull();
      expect(caches.store.has(SHARE_CACHE)).toBe(false);
    }
    const big = { has: async () => true, delete: vi.fn(async () => true), open: async () => ({ match: async () => ({
      headers: { get: (n: string) => (n === SHARED_AT_HEADER ? String(now) : null) },
      blob: async () => ({ type: 'image/jpeg', size: SHARE_MAX_BYTES + 1 }) as Blob,
    }) }) };
    expect(await takeSharedPhoto(big, now)).toBeNull();
    expect(big.delete).toHaveBeenCalledWith(SHARE_CACHE);
  });

  it('never creates the cache just to look, deletes it even if reading fails, and never throws', async () => {
    const caches = fakeCaches();
    expect(await takeSharedPhoto(asStorage(caches), 1)).toBeNull();
    expect(caches.open).not.toHaveBeenCalled();
    const failing = { has: async () => true, delete: vi.fn(async () => true), open: async () => ({ match: async () => ({
      headers: { get: () => String(5) }, blob: () => Promise.reject(new Error('gone')),
    }) }) };
    expect(await takeSharedPhoto(failing, 5)).toBeNull();
    expect(failing.delete).toHaveBeenCalledWith(SHARE_CACHE);
    const throwing = { has: () => Promise.reject(new Error('blocked')), delete: vi.fn(), open: vi.fn() };
    expect(await takeSharedPhoto(throwing as unknown as CacheStorageLike, 5)).toBeNull();
  });

  it('any start that is not a share launch drops the share whatever its age (only a share launch ever takes it)', async () => {
    const now = 60_000_000;
    const fresh = fakeCaches();
    await seed(fresh, now - 10);
    expect(await dropStaleShared(asStorage(fresh), now, false)).toBe(true);
    expect(fresh.store.has(SHARE_CACHE)).toBe(false);
    const none = fakeCaches();
    expect(await dropStaleShared(asStorage(none), now, false)).toBe(false);
    expect(none.open).not.toHaveBeenCalled();
    expect(SHARE_DROP_AFTER_MS).toBeGreaterThan(SHARE_MAX_AGE_MS); // the share launch's later timer finds it stale
  });

  it('on a share launch only a stale or empty share cache is dropped', async () => {
    const now = 50_000_000;
    const fresh = fakeCaches();
    await seed(fresh, now - 10);
    expect(await dropStaleShared(asStorage(fresh), now)).toBe(false);
    expect(fresh.store.get(SHARE_CACHE)?.has(SHARE_KEY)).toBe(true);
    const stale = fakeCaches();
    await seed(stale, now - SHARE_MAX_AGE_MS - 1);
    expect(await dropStaleShared(asStorage(stale), now)).toBe(true);
    expect(stale.store.has(SHARE_CACHE)).toBe(false);
    const empty = fakeCaches();
    await empty.open(SHARE_CACHE);
    expect(await dropStaleShared(asStorage(empty), now)).toBe(true);
    const none = fakeCaches();
    expect(await dropStaleShared(asStorage(none), now)).toBe(false);
    expect(none.open).not.toHaveBeenCalled();
  });

  it('round trip: what the worker stores is what the Import step takes, then it is gone', async () => {
    const { dispatch, caches } = loadSw();
    const form = new FormData();
    form.append(SHARE_FIELD, jpeg(77, 'image/webp', 'from-gallery.webp'));
    await dispatch(shareRequest(form));
    const photo = await takeSharedPhoto(asStorage(caches), Date.now());
    expect(photo?.size).toBe(77);
    expect(photo?.type).toBe('image/webp');
    expect(caches.store.has(SHARE_CACHE)).toBe(false);
  });
});

describe('wiring', () => {
  const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');

  it('the manifest member: POST multipart to /share-target, one files field with the import types, no url/text', () => {
    expect(SHARE_TARGET).toEqual({
      action: '/share-target', method: 'POST', enctype: 'multipart/form-data',
      params: { files: [{ name: 'photo', accept: expect.arrayContaining([...SHARE_IMAGE_TYPES]) }] },
    });
    expect(Object.keys(SHARE_TARGET.params)).toEqual(['files']);
    // The import's file picker accepts exactly these MIME types too.
    expect(read('./components/ImportDropzone.tsx')).toContain(`accept="${SHARE_IMAGE_TYPES.join(',')}"`);
  });

  it('vite.config.ts puts it in the manifest and imports share-target.js (and only it) into the generated worker', () => {
    const cfg = read('../../vite.config.ts');
    expect(cfg).toContain("import { SHARE_TARGET } from './src/ui/shareTarget.ts';");
    expect(cfg).toMatch(/\n\s+share_target: SHARE_TARGET,\n/);
    expect(cfg).toContain("export const SW_IMPORT_SCRIPTS = ['share-target.js'] as const;");
    expect(cfg).toMatch(/\n\s+importScripts: \[\.\.\.SW_IMPORT_SCRIPTS\],\n/);
    expect(cfg).toContain("strategies: 'generateSW'");
  });

  it('main.tsx registers the worker only in a PROD standalone window (updates bypass the HTTP cache), and drops shares on start', () => {
    const main = read('../main.tsx');
    expect(main).toMatch(/import\.meta\.env\.PROD && [^\n]*'serviceWorker' in navigator\n\s+&& [^\n]*matchMedia\('\(display-mode: standalone\)'\)\.matches\) \{\n\s+void navigator\.serviceWorker\.register\('\/sw\.js', \{ scope: '\/', updateViaCache: 'none' \}\)/);
    expect(main.match(/serviceWorker\.register\(/g)).toHaveLength(1);
    expect(main).toContain("const shareBoot = sharedLaunch(window.location.hash) === 'take';");
    expect(main).toContain('void dropStaleShared(caches, Date.now(), shareBoot);');
    expect(main).toMatch(/if \(shareBoot\) setTimeout\(\(\) => \{ void dropStaleShared\(caches, Date\.now\(\)\); \}, SHARE_DROP_AFTER_MS\);/);
    expect(main).toContain('shareBootRedirect(window.location.search)');
  });

  it('vite.config.ts: no skipWaiting (an update never deletes chunks an open page still loads)', () => {
    const cfg = read('../../vite.config.ts');
    expect(cfg).toMatch(/\n\s+skipWaiting: false,\n/);
    expect(cfg).not.toMatch(/skipWaiting: true/);
  });

  it('firebase.json: a POST no worker answered is redirected (302) to the fallback; share-target.js is served no-cache', () => {
    const fb = JSON.parse(read('../../../firebase.json')) as { hosting: { redirects?: { source: string; destination: string; type: number }[]; headers: { source: string; headers: { key: string; value: string }[] }[] } };
    expect(fb.hosting.redirects).toEqual([{ source: SHARE_ACTION, destination: SHARE_HOSTING_FALLBACK, type: 302 }]);
    const h = fb.hosting.headers.find((x) => x.source === '/share-target.js');
    expect(h?.headers).toEqual([{ key: 'Cache-Control', value: 'no-cache' }]);
  });

  it('the Import step shows the shared photo and imports it only on the user\'s click, through the file picker\'s pick path', () => {
    const src = read('./components/ImportDropzone.tsx');
    expect(src).toContain("handle({ kind: 'file', file: shared.photo })");
    expect(src).not.toContain("handle({ kind: 'file', file: photo })"); // never straight from the cache
    expect(src).toContain('data-action="use-shared"');
    expect(src).toContain("const missing = () => shareError('copy.import.shareMissing');");
    expect(src).toContain("if (launch === 'tooLarge') { shareError('copy.import.tooLarge'); return; }");
    expect(src).toMatch(/replaceState\([^)]*hashWithoutShareFlag/);
  });
});
