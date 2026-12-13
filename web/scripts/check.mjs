// Checks the built site in dist/: every link and asset that points into the site exists, every in-page anchor has its
// target, no page repeats an id, and the manifests, the sitemap, llms.txt and the service worker's list name only files
// that are there. Run it after `vite build`; it exits non-zero on a problem.
//
// usage: node scripts/check.mjs

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BASE, LANGS, SITE } from './site.mjs';

const dist = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist');
const problems = [];
const problem = (where, what) => problems.push(`${where}: ${what}`);

/** The file a URL of the site maps to, or null for a URL outside it. */
function fileOf(url, from) {
  let u;
  try {
    u = new URL(url, new URL(from, SITE));
  } catch {
    return undefined;
  }
  const site = new URL(SITE);
  if (u.origin !== site.origin || !u.pathname.startsWith(BASE)) return null;
  let rel = decodeURIComponent(u.pathname.slice(BASE.length));
  if (rel === '' || rel.endsWith('/')) rel += 'index.html';
  return path.join(dist, rel);
}

function checkUrl(url, from, where) {
  if (/^(data|blob|mailto|javascript):/.test(url) || url.startsWith('#')) return;
  const file = fileOf(url, from);
  if (file === undefined) problem(where, `${url} is not a URL`);
  else if (file && !fs.existsSync(file)) problem(where, `${url} is missing (${path.relative(dist, file)})`);
}

const pages = [...LANGS.map((l) => l.path + 'index.html'), '404.html'];
for (const page of pages) {
  const file = path.join(dist, page);
  if (!fs.existsSync(file)) {
    problem(page, 'is missing');
    continue;
  }
  const html = fs.readFileSync(file, 'utf8');
  const from = SITE + page.replace(/index\.html$/, '');
  const ids = new Map();
  for (const [, id] of html.matchAll(/\sid="([^"]+)"/g)) ids.set(id, (ids.get(id) ?? 0) + 1);
  for (const [id, n] of ids) if (n > 1) problem(page, `the id "${id}" is used ${n} times`);
  for (const [, attr, value] of html.matchAll(/\s(href|src|content|poster)="([^"]*)"/g)) {
    const url = value.replace(/&amp;/g, '&');
    if (attr === 'content' && !url.startsWith(SITE)) continue;
    if (url.startsWith('#')) {
      if (url.length > 1 && !ids.has(url.slice(1))) problem(page, `the anchor ${url} has no target`);
      continue;
    }
    checkUrl(url, from, page);
  }
  for (const [, json] of html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) {
    let data;
    try {
      data = JSON.parse(json);
    } catch (e) {
      problem(page, `its structured data is not JSON: ${e.message}`);
      continue;
    }
    for (const [, url] of JSON.stringify(data).matchAll(/"(https?:\/\/[^"]+)"/g)) if (url.startsWith(SITE)) checkUrl(url.split('#')[0], from, `${page} structured data`);
    // A step's address is its place in this page.
    for (const node of data['@graph'] ?? [data]) {
      if (node['@type'] !== 'HowTo') continue;
      for (const step of node.step ?? []) {
        const [address, anchor] = String(step.url ?? '').split('#');
        if (address !== from || !anchor || !ids.has(anchor)) problem(page, `the HowTo step ${step.url} has no target in this page`);
      }
    }
  }
}

for (const l of LANGS) {
  const name = `manifest-${l.code}.webmanifest`;
  const file = path.join(dist, name);
  if (!fs.existsSync(file)) {
    problem(name, 'is missing');
    continue;
  }
  const m = JSON.parse(fs.readFileSync(file, 'utf8'));
  const from = SITE + name;
  for (const key of ['start_url', 'scope', 'id']) if (m[key]) checkUrl(m[key], from, `${name} ${key}`);
  for (const image of [...(m.icons ?? []), ...(m.screenshots ?? [])]) checkUrl(image.src, from, name);
}

const sitemap = fs.readFileSync(path.join(dist, 'sitemap.xml'), 'utf8');
for (const [, url] of sitemap.matchAll(/(?:<loc>|href=")([^<"]+)/g)) checkUrl(url, SITE, 'sitemap.xml');
for (const name of ['llms.txt', 'llms-full.txt']) {
  const text = fs.readFileSync(path.join(dist, name), 'utf8');
  for (const [, url] of text.matchAll(/\]\(([^)]+)\)/g)) checkUrl(url, SITE, name);
}
const robots = fs.readFileSync(path.join(dist, 'robots.txt'), 'utf8');
for (const [, url] of robots.matchAll(/Sitemap:\s*(\S+)/g)) checkUrl(url, SITE, 'robots.txt');

const sw = fs.readFileSync(path.join(dist, 'sw.js'), 'utf8');
const precache = /const PRECACHE = (\[[^\]]*\])/.exec(sw);
if (!precache) problem('sw.js', 'has no PRECACHE list');
else for (const entry of JSON.parse(precache[1])) checkUrl(entry, SITE, 'sw.js');

if (problems.length) {
  console.error(problems.join('\n'));
  console.error(`check: ${problems.length} problem(s)`);
  process.exit(1);
}
console.log(`check: ${pages.length} pages, ${LANGS.length} manifests, the sitemap, llms.txt and the service worker are consistent`);
