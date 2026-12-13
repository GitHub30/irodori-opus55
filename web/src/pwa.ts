// The service worker: offline use, and the cross-origin isolation that WebAssembly threads need, which GitHub Pages
// cannot send as headers. The worker adds them to the pages it serves, so a page it did not serve (the first visit's)
// is isolated only after a reload; the app reloads once, when the reader first loads a model.

import { canThread } from './engine';

const BASE = import.meta.env.BASE_URL;
const ISOLATING = 'irodori.isolating';

let updateRequested = false;

export function registerServiceWorker(handlers: { update(apply: () => void): void; offline(): void }) {
  if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return;
  const hadController = navigator.serviceWorker.controller !== null;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (hadController && updateRequested) location.reload();
  });
  const register = async () => {
    try {
      const reg = await navigator.serviceWorker.register(`${BASE}sw.js`, { scope: BASE, updateViaCache: 'none' });
      const offer = (worker: ServiceWorker) =>
        handlers.update(() => {
          updateRequested = true;
          worker.postMessage({ type: 'skip-waiting' });
        });
      if (reg.waiting && hadController) offer(reg.waiting);
      reg.addEventListener('updatefound', () => {
        const worker = reg.installing;
        worker?.addEventListener('statechange', () => {
          if (worker.state !== 'installed') return;
          if (navigator.serviceWorker.controller && hadController) offer(worker);
          else handlers.offline();
        });
      });
    } catch {
      // The app works without it, online and single-threaded.
    }
  };
  // After the page's own work, so that caching the app does not compete with it.
  if (document.readyState === 'complete') setTimeout(register, 1000);
  else addEventListener('load', () => setTimeout(register, 1000), { once: true });
}

/**
 * Whether the page reloads to become cross-origin isolated, which it does once a session: true means a reload is
 * under way.
 */
export async function isolate(threads: number): Promise<boolean> {
  if (canThread() || threads <= 1 || !import.meta.env.PROD || !('serviceWorker' in navigator)) return false;
  try {
    if (sessionStorage.getItem(ISOLATING)) return false;
    const ready = await Promise.race([navigator.serviceWorker.ready, new Promise<null>((r) => setTimeout(() => r(null), 8000))]);
    if (!ready?.active) return false;
    sessionStorage.setItem(ISOLATING, '1');
  } catch {
    return false;
  }
  location.reload();
  return true;
}

/** Whether this page load is the reload that isolate() asked for. */
export const triedIsolation = () => {
  try {
    return sessionStorage.getItem(ISOLATING) !== null;
  } catch {
    return false;
  }
};
