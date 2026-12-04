import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, test } from 'vitest';

const publicDir = resolve('apps/dashboard/public');
const manifest = JSON.parse(readFileSync(resolve(publicDir, 'manifest.webmanifest'), 'utf8'));
const html = readFileSync(resolve('apps/dashboard/index.html'), 'utf8');

const pngSize = (path: string) => {
  const bytes = readFileSync(path);
  return `${bytes.readUInt32BE(16)}x${bytes.readUInt32BE(20)}`;
};

describe('installable web app', () => {
  test('declares a standalone manifest with the three icons', () => {
    expect(manifest).toMatchObject({
      name: expect.any(String),
      short_name: expect.any(String),
      start_url: expect.any(String),
      display: 'standalone',
    });
    expect(manifest.icons).toEqual([
      { src: 'icons/icon-192.png', sizes: '192x192', type: 'image/png' },
      { src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png' },
      {
        src: 'icons/icon-maskable-512.png',
        sizes: '512x512',
        type: 'image/png',
        purpose: 'maskable',
      },
    ]);
  });

  test('keeps manifest URLs relative because the demo is served under a sub-path', () => {
    const urls = [
      manifest.start_url,
      manifest.scope,
      ...manifest.icons.map((i: { src: string }) => i.src),
    ];
    for (const url of urls) {
      expect(url.startsWith('/')).toBe(false);
      expect(url).not.toContain('://');
    }
  });

  test('ships every referenced icon at its declared size', () => {
    for (const icon of manifest.icons) {
      const path = resolve(publicDir, icon.src);
      expect(existsSync(path)).toBe(true);
      expect(pngSize(path)).toBe(icon.sizes);
    }
    expect(pngSize(resolve(publicDir, 'icons/apple-touch-icon.png'))).toBe('180x180');
  });

  test('links icons and manifest from index.html and ships a boot splash', () => {
    const links = [
      '<link rel="icon" href="/favicon.ico" sizes="32x32" />',
      '<link rel="icon" href="/favicon.svg" type="image/svg+xml" />',
      '<link rel="icon" href="/icons/icon-192.png" type="image/png" sizes="192x192" />',
      '<link rel="icon" href="/icons/icon-512.png" type="image/png" sizes="512x512" />',
      '<link rel="apple-touch-icon" href="/icons/apple-touch-icon.png" sizes="180x180" />',
      '<link rel="manifest" href="/manifest.webmanifest" />',
    ];
    for (const link of links) {
      expect(html).toContain(link);
      expect(existsSync(resolve(publicDir, link.match(/href="\/([^"]+)"/)![1]!))).toBe(true);
    }
    for (const name of ['mobile-web-app-capable', 'apple-mobile-web-app-capable'])
      expect(html).toContain(`<meta name="${name}" content="yes" />`);
    expect(html).toContain(
      `<meta name="apple-mobile-web-app-title" content="${manifest.short_name}" />`,
    );
    expect(html).toMatch(/<div id="root">\s*<div class="boot-splash"/);
  });

  test('gives the SVG favicon an intrinsic size so platforms that rasterise it get a non-zero image', () => {
    const svg = readFileSync(resolve(publicDir, 'favicon.svg'), 'utf8');
    expect(svg).toMatch(/^<svg [^>]*width="64" height="64" viewBox="0 0 64 64"/);
  });
});
