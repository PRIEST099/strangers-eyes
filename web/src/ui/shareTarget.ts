// web/src/ui/shareTarget.ts: "Share → Strangers' Eyes" from the phone's gallery (D-190, SPEC SCR-05, ARCH §16.1).
// The installed PWA is a Web Share Target. The share sheet POSTs the photo to /share-target; the service worker's
// imported script (web/public/share-target.js) keeps the first image file in Cache Storage and redirects to
// SHARE_REDIRECT. The Import step (components/ImportDropzone.tsx) then takes it from here, deletes it at once, and hands
// it to the same import as the file picker. Everything stays on this device (invariant 2): share sheet → service worker
// → page. Only the shared FILE is used: the share's url/text fields are never read and no URL is ever fetched (inv. 9).
//
// No DOM types here (only Blob): vite.config.ts imports SHARE_TARGET for the manifest, under the Node tsconfig.
// The names below must match web/public/share-target.js (a plain script; shareTarget.test.ts pins the two together).

/** The manifest member (vite.config.ts → manifest.webmanifest). Accepts what the import already supports. */
export interface ShareTargetManifest {
  action: string;
  method: 'POST';
  enctype: string;
  params: { files: { name: string; accept: string[] }[] };
}
export const SHARE_ACTION = '/share-target';
export const SHARE_FIELD = 'photo';
export const SHARE_IMAGE_TYPES: readonly string[] = ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'];
export const SHARE_TARGET: ShareTargetManifest = {
  action: SHARE_ACTION,
  method: 'POST',
  enctype: 'multipart/form-data',
  params: { files: [{ name: SHARE_FIELD, accept: [...SHARE_IMAGE_TYPES, '.jpg', '.jpeg', '.png', '.webp', '.heic', '.heif'] }] },
};

/** Cache Storage name and key the service worker writes (no file name is stored). */
export const SHARE_CACHE = 'se-share-v1';
export const SHARE_KEY = '/shared-photo';
/** When the service worker stored it (ms since epoch), as a response header. */
export const SHARED_AT_HEADER = 'x-se-shared-at';
/** A share older than this is never imported, and is dropped on app start. */
export const SHARE_MAX_AGE_MS = 5 * 60_000;
/** Same cap as the import (tier0/sniff MAX_IMPORT_BYTES); the import checks again. */
export const SHARE_MAX_BYTES = 30_000_000;
/** Where the service worker sends the share: the Check screen, Import step, with the flag. */
export const SHARE_FLAG = 'shared';
export const SHARE_REDIRECT = `/#/check?${SHARE_FLAG}=1`;
/** The worker's redirect when the shared image was over the cap (nothing stored): the Import step says "too large". */
export const SHARE_REDIRECT_TOO_LARGE = `/#/check?${SHARE_FLAG}=large`;
/**
 * firebase.json's Hosting redirect for a POST /share-target that no service worker answered (installed but never
 * opened, or the worker not active yet): a query, not a hash (Hosting documents a "static URL" destination only; a
 * fragment is not documented). main.tsx turns it into `#/check?shared=missing` before the first render.
 */
export const SHARE_HOSTING_FALLBACK = `/?${SHARE_FLAG}=missing`;
/** A pending share is dropped this long after a share launch if nobody took it (the page stays open, e.g. on Welcome). */
export const SHARE_DROP_AFTER_MS = SHARE_MAX_AGE_MS + 1000;

/** The hash's query part (after `?`), if any. */
function hashQuery(hash: string): { path: string; params: URLSearchParams } {
  const q = hash.indexOf('?');
  return q < 0 ? { path: hash, params: new URLSearchParams() } : { path: hash.slice(0, q), params: new URLSearchParams(hash.slice(q + 1)) };
}

/** How the share target opened the page: a photo to take (`shared=1`), one over the cap (`large`), or none arrived (`missing`). */
export type SharedLaunch = 'take' | 'tooLarge' | 'missing';
const LAUNCH: Readonly<Record<string, SharedLaunch>> = { '1': 'take', large: 'tooLarge', missing: 'missing' };

/** The share-target launch this hash carries (`#/check?shared=…`), else null. */
export function sharedLaunch(hash: string): SharedLaunch | null {
  const { path, params } = hashQuery(hash);
  const v = params.get(SHARE_FLAG);
  return /^#\/check\/?$/i.test(path) && v !== null && Object.hasOwn(LAUNCH, v) ? LAUNCH[v]! : null;
}

/**
 * Hosting's fallback (`/?shared=missing`, SHARE_HOSTING_FALLBACK) → `#/check?shared=missing` with the flag off the query
 * (other query parameters kept). Null for any other search. Applied once before the first render (main.tsx).
 */
export function shareBootRedirect(search: string): { search: string; hash: string } | null {
  const params = new URLSearchParams(search);
  if (params.get(SHARE_FLAG) !== 'missing') return null;
  params.delete(SHARE_FLAG);
  const rest = params.toString();
  return { search: rest ? `?${rest}` : '', hash: `#/check?${SHARE_FLAG}=missing` };
}

/** The same hash without the flag (other hash parameters are kept), so a reload or a step round-trip never re-takes it. */
export function hashWithoutShareFlag(hash: string): string {
  const { path, params } = hashQuery(hash);
  params.delete(SHARE_FLAG);
  const rest = params.toString();
  return rest ? `${path}?${rest}` : path;
}

// ---------------------------------------------------------------- Cache Storage, injected (window.caches in the app)

export interface CachedResponseLike {
  headers: { get(name: string): string | null };
  blob(): Promise<Blob>;
}
export interface CacheLike {
  match(key: string): Promise<CachedResponseLike | undefined>;
}
export interface CacheStorageLike {
  has(name: string): Promise<boolean>;
  open(name: string): Promise<CacheLike>;
  delete(name: string): Promise<boolean>;
}

const sharedAt = (r: CachedResponseLike): number => {
  const v = Number(r.headers.get(SHARED_AT_HEADER));
  return Number.isFinite(v) && v > 0 ? v : NaN;
};
const fresh = (r: CachedResponseLike, now: number): boolean => {
  const at = sharedAt(r);
  return now - at >= 0 && now - at <= SHARE_MAX_AGE_MS; // NaN (no header) and a clock in the future are stale
};

/**
 * Take the shared photo: read it, then DELETE the whole share cache (in `finally`, so it goes even if reading fails).
 * Returns the image, or null when nothing was shared, the share is stale, or it is not an image within the cap.
 * Never throws. The returned Blob goes to the import unchanged (orientation, metadata stripping, caps, pre-screen).
 */
export async function takeSharedPhoto(storage: CacheStorageLike, now: number): Promise<Blob | null> {
  try {
    if (!(await storage.has(SHARE_CACHE))) return null; // never create the cache just to look
    try {
      const res = await (await storage.open(SHARE_CACHE)).match(SHARE_KEY);
      if (!res || !fresh(res, now)) return null;
      const blob = await res.blob();
      const type = blob.type.toLowerCase();
      if (!SHARE_IMAGE_TYPES.includes(type) || blob.size === 0 || blob.size > SHARE_MAX_BYTES) return null;
      return blob;
    } finally {
      await storage.delete(SHARE_CACHE);
    }
  } catch {
    return null;
  }
}

/**
 * Deletes a share nobody will take. `keepFresh` (a share launch, or the page's later timer): only a share older than
 * SHARE_MAX_AGE_MS (or an empty share cache) goes. Without it (any other app start): the share goes whatever its age,
 * because only a share launch ever takes it (an unflagged start, a reload after the flag came off, an app reopened from
 * its icon after backing out). Never throws.
 */
export async function dropStaleShared(storage: CacheStorageLike, now: number, keepFresh = true): Promise<boolean> {
  try {
    if (!(await storage.has(SHARE_CACHE))) return false;
    if (keepFresh) {
      const res = await (await storage.open(SHARE_CACHE)).match(SHARE_KEY);
      if (res && fresh(res, now)) return false;
    }
    await storage.delete(SHARE_CACHE);
    return true;
  } catch {
    return false;
  }
}
