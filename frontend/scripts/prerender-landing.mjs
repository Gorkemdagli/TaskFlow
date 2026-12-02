import { readFile, rm, writeFile } from 'node:fs/promises';

globalThis.localStorage = {
  getItem: () => null,
  setItem: () => {},
};
globalThis.document = { documentElement: { lang: 'tr' } };

const { renderLanding } = await import(
  new URL('../.seo-render/seoRender.js', import.meta.url)
);
const landing = await renderLanding();
const indexPath = new URL('../dist/index.html', import.meta.url);
const indexHtml = (await readFile(indexPath, 'utf8')).replace(
  /<title>[^<]*<\/title>/,
  '<title>TaskFlow – Ekipler için görev yönetimi ve iş takibi</title>',
);
const rootMarker = '<div id="root"></div>';

if (
  !indexHtml.includes(rootMarker) ||
  !landing.includes('<h1') ||
  !landing.includes('href="/register"')
) {
  throw new Error('Landing prerender did not produce the expected root and heading.');
}

const publicHtml = indexHtml.replace(rootMarker, `<div id="root">${landing}</div>`);
const appHtml = indexHtml
  .replace(/<link rel="canonical"[^>]*\/>/, '')
  .replace(/<meta property="og:[^"]+"[^>]*\/>/g, '')
  .replace(rootMarker, '<div id="root"></div>');

if (
  (publicHtml.match(/rel="canonical"/g) ?? []).length !== 1 ||
  !publicHtml.includes('property="og:image"') ||
  appHtml.includes('noindex') ||
  appHtml.includes('rel="canonical"') ||
  appHtml.includes('<h1')
) {
  throw new Error('Landing or application shell SEO metadata is incomplete.');
}

await writeFile(indexPath, publicHtml);
await writeFile(new URL('../dist/app.html', import.meta.url), appHtml);
await rm(new URL('../.seo-render/', import.meta.url), { recursive: true, force: true });
