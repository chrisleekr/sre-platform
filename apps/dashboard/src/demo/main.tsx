import type { DataRouteObject } from 'react-router-dom';
import { FakeWebSocket, respond, type Recording } from './fake';

declare global {
  interface Window {
    /** Read by the replay smoke to check that every route is in the demo. */
    __SRE_DEMO__?: { routes: string[]; matched: () => string };
  }
}

const BASE = import.meta.env.BASE_URL;
const API = `${BASE}api`;

function join(parent: string, path: string): string {
  return path.startsWith('/') ? path : `${parent.replace(/\/$/, '')}/${path}`;
}

/** Flattens the real route table into absolute patterns such as `/w/incidents/:id`. */
function routePatterns(routes: DataRouteObject[], parent = ''): string[] {
  return routes.flatMap((route) => {
    if (route.path === undefined) return routePatterns(route.children ?? [], parent);
    const path = join(parent, route.path);
    return [path, ...routePatterns(route.children ?? [], path)];
  });
}

function showBanner(): void {
  const banner = document.createElement('div');
  banner.textContent =
    'The demo is read-only. It shows sample data recorded at one moment, and saves are not kept.';
  banner.setAttribute('role', 'status');
  banner.style.cssText =
    'position:fixed;inset:0 0 auto 0;z-index:70;padding:8px 12px;text-align:center;font:500 13px/16px "Inter Variable",Inter,system-ui,sans-serif;background:var(--sre-ink);color:var(--sre-canvas)';
  document.body.prepend(banner);
  // The app shell is `fixed inset-0`. A transform makes #root the containing block for fixed
  // descendants, so the whole app sits below the banner without changing product code.
  const root = document.getElementById('root');
  if (!root) return;
  root.style.cssText = 'position:fixed;inset:0;transform:translateZ(0)';
  // The text wraps on narrow screens, so the offset follows the banner's rendered height.
  const fit = () => (root.style.top = `${banner.offsetHeight}px`);
  fit();
  new ResizeObserver(fit).observe(banner);
}

async function install(): Promise<void> {
  const realFetch = window.fetch.bind(window);
  const response = await realFetch(`${BASE}recording.json`);
  if (!response.ok) throw new Error(`demo recording failed to load: ${response.status}`);
  const recording = (await response.json()) as Recording;
  window.fetch = (input, init) => {
    // The URL is read without building a Request, which would consume a Request input's body.
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
    if (url.origin !== window.location.origin || !url.pathname.startsWith(`${API}/`))
      return realFetch(input, init);
    const method = (
      init?.method ?? (input instanceof Request ? input.method : 'GET')
    ).toUpperCase();
    return Promise.resolve(respond(recording, method, url.pathname.slice(API.length), url.search));
  };
  window.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
  // Read by config.ts when it first loads, the same hook the container's runtime-config.js uses.
  window.__SRE_PLATFORM_CONFIG__ = { apiBaseUrl: API };
  // useSession treats a fresh local session as signed in, so the demo opens on the dashboard.
  sessionStorage.setItem(
    'sre.localSession',
    JSON.stringify({
      token: 'demo',
      email: 'demo@example.test',
      expiresAt: Date.now() + 86_400_000,
    }),
  );
  // The Pages 404 page forwards deep links as ?p=; restore it before the router reads the URL.
  const deepLink = new URLSearchParams(window.location.search).get('p');
  if (deepLink) window.history.replaceState(null, '', `${BASE}${deepLink.replace(/^\/+/, '')}`);
  showBanner();
}

// The real entry is imported only after the fake is in place, so its first request already hits it.
void install()
  .then(() => import('../main'))
  .then(() => import('../router'))
  .then(({ router }) => {
    window.__SRE_DEMO__ = {
      routes: routePatterns(router.routes),
      // The pattern React Router actually rendered, so `/:slug` never counts as covered by `/w`.
      matched: () =>
        router.state.matches.reduce(
          (path, match) => (match.route.path === undefined ? path : join(path, match.route.path)),
          '',
        ),
    };
  })
  .catch((error: unknown) => {
    // The product UI cannot mount without the fake, so a static message replaces the blank page.
    console.error(error);
    const root = document.getElementById('root');
    if (root) root.textContent = 'The demo could not load. Reload the page to try again.';
  });
