import './ai/tripwire-install'; // MUST stay the first import (ARCH §8.5, R-28): wraps fetch before any Firebase module loads.
import { boot, isJudgeBoot } from './boot'; // second (ARCH §15.1): evaluating it runs firebase/init in the AC-291 order.
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import App from './App.tsx';
import { applyBootRedirect } from './ui/router';
import { SHARE_DROP_AFTER_MS, dropStaleShared, shareBootRedirect, sharedLaunch } from './ui/shareTarget';

const judge = isJudgeBoot(window.location); // read before the redirect below rewrites ?judge=1
// `?judge=1` → `#/judge` (SPEC §8.1), before the first render. T-091 puts SCR-01 in front of it on a fresh profile.
applyBootRedirect(window.location, window.history);
// D-190: a share that reached Firebase Hosting (no worker answered it yet) lands on `/?shared=missing` (firebase.json);
// the Import step says the photo didn't arrive (copy.import.shareMissing).
{
  const next = shareBootRedirect(window.location.search);
  if (next) window.history.replaceState(null, '', `${window.location.pathname}${next.search}${next.hash}`);
}
// D-190: only a share launch (`#/check?shared=1`) ever takes the shared photo. Any other start deletes it whatever its
// age; a share launch keeps a fresh one for the Import step and drops it later if nobody took it (ui/shareTarget.ts).
if (typeof caches !== 'undefined') {
  const shareBoot = sharedLaunch(window.location.hash) === 'take';
  void dropStaleShared(caches, Date.now(), shareBoot);
  if (shareBoot) setTimeout(() => { void dropStaleShared(caches, Date.now()); }, SHARE_DROP_AFTER_MS);
}
// D-190: nothing registered the generated service worker before (injectRegister: false and no useRegisterSW call), so
// the share target's POST /share-target had no handler. It is registered ONLY from the installed PWA (standalone
// window), where the share target exists. A worker is per origin, so once registered it also controls browser tabs of
// this origin on that device. No skipWaiting (vite.config.ts): an update waits until every window has closed, so an
// open page never loses the precached chunks it was built with. updateViaCache 'none': the imported share-target.js
// is never taken from the HTTP cache on an update check (firebase.json also serves it no-cache).
if (import.meta.env.PROD && typeof navigator !== 'undefined' && 'serviceWorker' in navigator
  && typeof matchMedia === 'function' && matchMedia('(display-mode: standalone)').matches) {
  void navigator.serviceWorker.register('/sw.js', { scope: '/', updateViaCache: 'none' }).catch(() => undefined);
}

const root = document.getElementById('root');
if (!root) throw new Error('#root missing');
// Steps 3–5 of ARCH §15.1: Remote Config → vault scanner → render (each wait bounded; see boot.ts).
void boot({
  judge,
  render: () => {
    createRoot(root).render(
      <StrictMode>
        <App />
      </StrictMode>,
    );
  },
});
