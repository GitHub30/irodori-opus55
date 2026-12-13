// The service worker: offline use, and the cross-origin isolation that WebAssembly threads need, which GitHub Pages
// cannot send as headers. The worker adds them to the pages it serves, so a page it did not serve (the first visit's)
// is isolated only after a reload; the app reloads once, when the reader first loads a model.

import { canThread } from './engine';

const BASE = import.meta.env.BASE_URL;
const ISOLATING = 'irodori.isolating';

let updateRequested = false;

interface Handlers {
  update(apply: () => void): void;
  updated(): void;
  offline(): void;
}

let handlers: Handlers | null = null;
let registration: Promise<ServiceWorkerRegistration | null> | null = null;

/** Registers the worker, once: null where it cannot be (service workers blocked, or a failed registration). */
function register(): Promise<ServiceWorkerRegistration | null> {
  registration ??= (async () => {
    try {
      const reg = await navigator.serviceWorker.register(`${BASE}sw.js`, { scope: BASE, updateViaCache: 'none' });
      const offer = (worker: ServiceWorker) =>
        handlers?.update(() => {
          // Another tab may have taken this version already, and then no controllerchange will come to reload this one.
          if (worker.state !== 'installed') return location.reload();
          updateRequested = true;
          worker.postMessage({ type: 'skip-waiting' });
        });
      if (reg.waiting && navigator.serviceWorker.controller) offer(reg.waiting);
      reg.addEventListener('updatefound', () => {
        const worker = reg.installing;
        worker?.addEventListener('statechange', () => {
          if (worker.state !== 'installed') return;
          // A worker installed while one controls the page is a new version; the first one makes the app work offline.
          if (navigator.serviceWorker.controller) offer(worker);
          else handlers?.offline();
        });
      });
      return reg;
    } catch {
      // The app works without it, online and single-threaded.
      return null;
    }
  })();
  return registration;
}

export function registerServiceWorker(h: Handlers) {
  if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return;
  handlers = h;
  let controlled = navigator.serviceWorker.controller !== null;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (updateRequested) location.reload();
    // Another tab took a new version: this one runs the old until it reloads.
    else if (controlled) h.updated();
    controlled = true;
  });
  // After the page's own work, so that caching the app does not compete with it, unless isolate() needs it first.
  const later = () => setTimeout(() => void register(), 1000);
  if (document.readyState === 'complete') later();
  else addEventListener('load', later, { once: true });
}

/**
 * Whether the page reloads to become cross-origin isolated, which it does once a session: true means a reload is
 * under way.
 */
export async function isolate(threads: number): Promise<boolean> {
  if (!mayIsolate() || threads <= 1) return false;
  try {
    // Without a registration there is nothing to wait for: each press waited 8 s for a worker that could not come.
    const reg = await register();
    const active =
      reg?.active ?? (reg ? await Promise.race([navigator.serviceWorker.ready.then((r) => r.active), new Promise<null>((r) => setTimeout(() => r(null), 8000))]) : null);
    // Tried once a session, whether or not a worker came, so that the next press does not wait again.
    sessionStorage.setItem(ISOLATING, '1');
    if (!active) return false;
  } catch {
    return false;
  }
  location.reload();
  return true;
}

/** Whether a load of this page could be cross-origin isolated by the service worker, as this one is not. */
export const mayIsolate = () => !canThread() && import.meta.env.PROD && 'serviceWorker' in navigator && !triedIsolation();

/** Whether this page load is the reload that isolate() asked for. */
export const triedIsolation = () => {
  try {
    return sessionStorage.getItem(ISOLATING) !== null;
  } catch {
    return false;
  }
};
