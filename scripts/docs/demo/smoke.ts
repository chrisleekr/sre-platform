#!/usr/bin/env bun
/**
 * Replays the recorded crawl against the built demo, the way GitHub Pages serves it, and checks
 * that every route is in the demo or deliberately excluded.
 * Usage: bun scripts/docs/demo/smoke.ts <demo-dir> <base-path>
 */
import { chromium, type Page } from 'playwright';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Recording } from '../../../apps/dashboard/src/demo/fake';
import { exerciseControls } from './controls';
import { ALSO_VISIT, EMPTY_ALLOWED, EXCLUDED } from './routes';

const [dirArg, base] = process.argv.slice(2);
if (!dirArg || !base?.endsWith('/'))
  throw new Error('Usage: smoke.ts <demo-dir> <base-path ending in />');
const dir = resolve(dirArg);
// Must not exceed the recorder's wait, or polling fires requests that were never recorded.
const SETTLE_MS = 2_000;
const REPLAYERS = 4;

interface DemoHandle {
  routes: string[];
  matched: () => string;
}

const server = Bun.serve({
  port: 0,
  fetch(request) {
    const { pathname } = new URL(request.url);
    // Pages answers unknown paths with 404; the docs 404 page forwards demo deep links as ?p=.
    if (!pathname.startsWith(base)) return new Response('not found', { status: 404 });
    const file = join(dir, pathname.slice(base.length) || 'index.html');
    if (!file.startsWith(dir) || !existsSync(file) || !statSync(file).isFile())
      return new Response('not found', { status: 404 });
    return new Response(Bun.file(file));
  },
});
const origin = `http://127.0.0.1:${server.port}`;

/** Opens one page through the 404 deep-link path and returns the route it rendered. */
async function open(
  page: Page,
  path: string,
  failures: string[],
): Promise<{ routes: string[]; matched: string; states: string[] }> {
  await page.goto(`${origin}${base}?p=${encodeURIComponent(path)}`, { waitUntil: 'load' });
  await page.waitForFunction(() =>
    Boolean((window as unknown as { __SRE_DEMO__?: unknown }).__SRE_DEMO__),
  );
  await page.waitForTimeout(SETTLE_MS);
  return page
    .evaluate(() => {
      const demo = (window as unknown as { __SRE_DEMO__: DemoHandle }).__SRE_DEMO__;
      return { routes: demo.routes, matched: demo.matched() };
    })
    .then(async (route) => ({ ...route, states: await pageStates(page) }))
    .catch((error: unknown) => {
      failures.push(`could not read the route on ${path}: ${String(error)}`);
      return { routes: [], matched: '', states: [] };
    });
}

/** StatePanel and LoadingSkeleton mark every empty, error, access and loading state this way. */
function pageStates(page: Page): Promise<string[]> {
  return page.$$eval('[data-page-state]', (nodes) =>
    nodes.map(
      (node) =>
        `${node.getAttribute('data-page-state')}: ${(node.textContent ?? '').trim().slice(0, 80)}`,
    ),
  );
}

const recording = JSON.parse(readFileSync(join(dir, 'recording.json'), 'utf8')) as Recording;
const browser = await chromium.launch();
const failures: string[] = [];
try {
  let routes: string[] = [];
  const covered = new Set<string>();
  /** Replays a share of the pages in its own browser page, with its own failure list. */
  async function replay(paths: string[]): Promise<void> {
    const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
    const local: string[] = [];
    page.on('pageerror', (error) => local.push(`pageerror on ${page.url()}: ${error.message}`));
    page.on('console', (message) => {
      if (message.type() === 'error') local.push(`console on ${page.url()}: ${message.text()}`);
    });
    page.on('response', (response) => {
      if (response.status() >= 500) local.push(`${response.status()} for ${response.url()}`);
    });
    for (const path of paths) {
      const result = await open(page, path, local);
      routes = result.routes.length ? result.routes : routes;
      covered.add(result.matched);
      if (!(result.matched in EMPTY_ALLOWED)) {
        for (const state of result.states)
          local.push(
            `${path} shows "${state}": seed data for it in scripts/docs/screenshots/demo-*.ts, or add ${result.matched} to EMPTY_ALLOWED with a reason`,
          );
      }
      // A product redirect may change the path; landing on the demo root means the deep link was lost.
      if (new URL(page.url()).pathname === base) local.push(`deep link ${path} was lost`);
      // An unrecorded read after a click fails through the fake's console error; name the control.
      let seen = local.length;
      const unclicked = await exerciseControls(
        page,
        async () => void (await open(page, path, local)),
        async (control) => {
          for (let index = seen; index < local.length; index++)
            local[index] += ` (after clicking ${control} on ${path})`;
          seen = local.length;
        },
      );
      for (const label of unclicked)
        local.push(`could not click "${label}" on ${path}, even on a fresh page`);
    }
    failures.push(...local);
    await page.close();
  }
  await Promise.all(
    Array.from({ length: REPLAYERS }, (_, share) =>
      replay(recording.pages.filter((_, index) => index % REPLAYERS === share)),
    ),
  );
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  if (!routes.length) failures.push('the demo did not expose its route table');

  // A static route that renders a redirect is covered once its target is.
  for (const route of routes.filter(
    (r) => !covered.has(r) && !(r in EXCLUDED) && !/[:*]/.test(r),
  )) {
    const result = await open(page, route, failures);
    if (result.matched !== route && covered.has(result.matched)) covered.add(route);
  }

  for (const route of routes) {
    if (!covered.has(route) && !(route in EXCLUDED))
      failures.push(
        `route ${route} is not in the demo: link it from a crawled page, add it to ALSO_VISIT, or add it to EXCLUDED with a reason (scripts/docs/demo/routes.ts)`,
      );
  }
  for (const route of [
    ...Object.keys(EXCLUDED),
    ...Object.keys(ALSO_VISIT),
    ...Object.keys(EMPTY_ALLOWED),
  ]) {
    if (!routes.includes(route))
      failures.push(`scripts/docs/demo/routes.ts lists ${route}, which is no longer a route`);
  }
  console.log(
    `replayed ${recording.pages.length} pages; ${routes.length} routes, ${covered.size} rendered, ${Object.keys(EXCLUDED).length} excluded`,
  );
} finally {
  await browser.close();
  await server.stop(true);
}
if (failures.length) {
  console.error([...new Set(failures)].join('\n'));
  process.exit(1);
}
