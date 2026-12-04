#!/usr/bin/env bun
/**
 * Records every API response the real dashboard makes while crawling its own links, against the
 * real API at this commit, seeded with the documentation demo tenant.
 * Usage: bun scripts/docs/demo/record.ts <out-file>
 */
import { chromium, type Browser } from 'playwright';
import { Redis } from 'ioredis';
import { writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { makeDb, makeSecretStore, tenants, users } from '../../../packages/db/src/index';
import { Queue, makeSnapshotCache } from '../../../packages/queue/src/index';
import { seedDemoData } from '../screenshots/demo-data';
import { seedPendingDomain } from '../screenshots/demo-admin';
import {
  freePort,
  log,
  spawnChild,
  startInfrastructure,
  waitForHttp,
  type Child,
} from '../screenshots/harness';
import { requestKey } from '../../../apps/dashboard/src/demo/keys';
import { REFUSAL, type Recording } from '../../../apps/dashboard/src/demo/fake';
import { exerciseControls } from './controls';
import { findLeaks } from './leaks';
import { ALSO_VISIT } from './routes';

const OUT = process.argv[2];
if (!OUT) throw new Error('Usage: bun scripts/docs/demo/record.ts <out-file>');
const LOGIN_EMAIL = 'dev@example.test';
const LOGIN_PASSWORD = 'documentation-demo-password';
const MAX_PAGES = 400;
// The replay waits the same time, so it never triggers a poll the recording missed.
const SETTLE_MS = 2_000;
const CRAWLERS = 4;

async function main(): Promise<void> {
  const started = Date.now();
  const stack = await startInfrastructure();
  const children: Child[] = [];
  let browser: Browser | undefined;
  let redis: Redis | undefined;
  let appDb: ReturnType<typeof makeDb> | undefined;
  let adminDb: ReturnType<typeof makeDb> | undefined;
  try {
    const apiPort = await freePort();
    const dashboardPort = await freePort();
    const apiBase = `http://127.0.0.1:${apiPort}`;
    const dashboardBase = `http://127.0.0.1:${dashboardPort}`;
    const masterKey = randomBytes(32).toString('base64');

    log('building the dashboard');
    const build = Bun.spawn(['bun', 'run', '--filter', '@sre/dashboard', 'build'], {
      stdout: 'pipe',
      stderr: 'pipe',
    });
    if ((await build.exited) !== 0) throw new Error(await new Response(build.stderr).text());

    const api = spawnChild(
      ['bun', 'run', 'apps/api/src/index.ts'],
      {
        NODE_ENV: 'development',
        PORT: String(apiPort),
        DATABASE_URL: stack.adminUrl,
        APP_DATABASE_URL: stack.appDbUrl,
        APP_DB_PASSWORD: 'app',
        VALKEY_URL: stack.valkeyUrl,
        SECRETS_MASTER_KEY: masterKey,
        AUTH0_ISSUER: 'https://screenshots.invalid/',
        AUTH0_AUDIENCE: 'https://api.sre-platform/',
        AUTH0_JWKS_URI: 'https://screenshots.invalid/.well-known/jwks.json',
        ALLOW_LOCAL_PASSWORD_LOGIN: 'true',
        LOCAL_LOGIN_EMAIL: LOGIN_EMAIL,
        LOCAL_LOGIN_PASSWORD: LOGIN_PASSWORD,
        CORS_ORIGINS: dashboardBase,
        DASHBOARD_BASE_URL: dashboardBase,
      },
      'api',
    );
    children.push(api);
    const dashboard = spawnChild(
      ['bun', 'run', 'apps/dashboard/src/server.ts'],
      {
        PORT: String(dashboardPort),
        DASHBOARD_DIST_DIR: 'apps/dashboard/dist',
        DASHBOARD_API_BASE_URL: apiBase,
      },
      'dashboard',
    );
    children.push(dashboard);
    await waitForHttp(`${apiBase}/healthz`, 'api', api);
    await waitForHttp(`${dashboardBase}/healthz`, 'dashboard', dashboard);

    const signIn = await fetch(`${apiBase}/auth/local/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: LOGIN_EMAIL, password: LOGIN_PASSWORD }),
    });
    if (!signIn.ok) throw new Error(`local sign-in failed: ${signIn.status}`);
    const session = (await signIn.json()) as { token: string };

    adminDb = makeDb(stack.adminUrl);
    const [tenant] = await adminDb.db.select({ id: tenants.id }).from(tenants).limit(1);
    const [user] = await adminDb.db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, LOGIN_EMAIL))
      .limit(1);
    if (!tenant || !user) throw new Error('sign-in did not provision a tenant and user');
    await seedPendingDomain(adminDb.db, tenant.id, new Date());

    log('seeding the demo tenant');
    appDb = makeDb(stack.appDbUrl);
    redis = new Redis(stack.valkeyUrl, { maxRetriesPerRequest: null });
    await seedDemoData({
      appDb: appDb.db,
      adminDb: adminDb.db,
      queue: new Queue(appDb.db, redis),
      cache: makeSnapshotCache(redis),
      redis,
      secrets: makeSecretStore(appDb.db, masterKey),
      tenantId: tenant.id,
      userId: user.id,
      now: new Date(),
    });
    const dismissed = await fetch(`${apiBase}/me/welcome/dismiss`, {
      method: 'POST',
      headers: { authorization: `Bearer ${session.token}` },
    });
    if (!dismissed.ok) throw new Error(`welcome dismissal failed with ${dismissed.status}`);

    log('crawling');
    browser = await chromium.launch();
    const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
    await context.addInitScript(
      ([key, value]: string[]) => {
        (
          globalThis as unknown as { sessionStorage: { setItem(k: string, v: string): void } }
        ).sessionStorage.setItem(key!, value!);
      },
      ['sre.localSession', JSON.stringify(session)],
    );
    const responses: Recording['responses'] = {};
    const failures: string[] = [];
    // Replay shifts timestamps by the time since this moment, which is when the seed's data is fresh.
    const recordedAt = new Date().toISOString();
    const queue = ['/w', ...Object.keys(ALSO_VISIT)];
    const seen = new Set(queue);
    let busy = 0;

    /** One browser page that takes paths from the shared queue until the crawl runs dry. */
    async function crawler(): Promise<void> {
      const page = await context.newPage();
      const cors = {
        'access-control-allow-origin': dashboardBase,
        'access-control-allow-credentials': 'true',
      };
      // While controls are clicked, writes are refused the way the demo refuses them, so the stack
      // never changes state and later pages record the same data the visitor sees.
      let refuseWrites = false;
      // Bodies are captured here, not read back from the page later: Chromium may already have
      // discarded a body by then, and a lost body ships a page whose reads answer 501.
      await page.route(`${apiBase}/**`, async (route) => {
        const request = route.request();
        const method = request.method();
        const url = new URL(request.url());
        if (method === 'OPTIONS') return route.continue();
        if (refuseWrites && method !== 'GET' && method !== 'HEAD')
          return route.fulfill({ status: 403, headers: cors, json: { error: REFUSAL } });
        const key = requestKey(method, url.pathname, url.search, Date.now());
        // Synthetic Slack credentials cannot resolve a real provider-owned permalink.
        if (url.pathname.endsWith('/slack-permalink')) {
          responses[key] = {
            status: 200,
            contentType: 'application/json',
            body: '{"permalink":null}',
          };
          return route.fulfill({ status: 200, headers: cors, json: { permalink: null } });
        }
        const response = await route.fetch();
        // A recorded 401 would sign the demo visitor out on replay.
        if (response.status() >= 500 || response.status() === 401)
          failures.push(`${response.status()} for ${method} ${url.href}`);
        const contentType = response.headers()['content-type'] ?? 'application/octet-stream';
        const text = /json|text/.test(contentType);
        const body = await response.body();
        responses[key] = {
          status: response.status(),
          contentType,
          body: body.toString(text ? 'utf8' : 'base64'),
          ...(text ? {} : { base64: true }),
        };
        return route.fulfill({ response, body });
      });
      page.on('pageerror', (error) =>
        failures.push(`pageerror on ${page.url()}: ${error.message}`),
      );
      page.on('console', (message) => {
        // Chrome logs every 4xx as a console error; a 4xx is a valid API answer the recording keeps.
        if (
          message.type() === 'error' &&
          !/^Failed to load resource: .*status of 4\d\d/.test(message.text())
        )
          failures.push(`console on ${page.url()}: ${message.text()}`);
      });

      for (;;) {
        const path = queue.shift();
        if (path === undefined) {
          // Another crawler may still add links, so wait until every crawler is idle.
          if (!busy) break;
          await page.waitForTimeout(200);
          continue;
        }
        busy++;
        const open = async (): Promise<void> => {
          refuseWrites = false;
          await page.goto(`${dashboardBase}${path}`, { waitUntil: 'load' });
          await page
            .waitForSelector('main', { state: 'visible', timeout: 20_000 })
            .catch(() => failures.push(`no <main> on ${path}`));
          await page.waitForTimeout(SETTLE_MS);
          refuseWrites = true;
        };
        const follow = async (): Promise<void> => {
          const hrefs = await page.$$eval('a[href^="/w"], a[href^="/admin"]', (links) =>
            links.map((link) => link.getAttribute('href') ?? ''),
          );
          for (const href of hrefs) {
            if (seen.has(href)) continue;
            if (seen.size >= MAX_PAGES) throw new Error(`demo crawl passed ${MAX_PAGES} pages`);
            seen.add(href);
            queue.push(href);
          }
        };
        // A page load's own posts, such as the stream ticket, are recorded as on any other load.
        await open();
        await follow();
        // A tab such as Closed incidents, or the account menu, reveals links the page load does not.
        for (const label of await exerciseControls(page, open, follow))
          failures.push(`could not click "${label}" on ${path}, even on a fresh page`);
        busy--;
      }
      await page.close();
    }
    await Promise.all(Array.from({ length: CRAWLERS }, crawler));

    const recording: Recording = {
      recordedAt,
      pages: [...seen],
      responses,
    };
    const text = JSON.stringify(recording);
    const leaks = findLeaks(text, { 'session token': session.token, 'master key': masterKey });
    if (leaks.length) throw new Error(`recording would publish: ${leaks.join(', ')}`);
    // Checked before the write so a failed crawl keeps the previous good recording.
    if (failures.length)
      throw new Error(`the real dashboard logged errors:\n${[...new Set(failures)].join('\n')}`);
    writeFileSync(OUT!, text);
    log(
      `recorded ${Object.keys(responses).length} responses over ${seen.size} pages, ${(text.length / 1024).toFixed(0)} KiB, in ${((Date.now() - started) / 1000).toFixed(0)}s`,
    );
  } finally {
    // Every step runs and none throws, so containers always stop and the original error survives.
    // Async wrappers turn a synchronous throw from stop() or disconnect() into a rejection.
    const results = [
      ...(await Promise.allSettled([browser?.close()])),
      ...(await Promise.allSettled(children.map(async (child) => child.stop()))),
      ...(await Promise.allSettled([
        appDb?.close(),
        adminDb?.close(),
        (async () => redis?.disconnect())(),
      ])),
      ...(await Promise.allSettled([stack.postgres.stop(), stack.valkey.stop()])),
    ];
    // Reported, not thrown: a throwaway container that failed to stop does not void a good recording.
    for (const result of results)
      if (result.status === 'rejected') console.error('demo cleanup step failed:', result.reason);
  }
}

await main();
// Testcontainers keeps its reaper socket open after resources are released.
process.exit(0);
