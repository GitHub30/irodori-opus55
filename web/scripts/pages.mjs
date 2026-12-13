// Writes the site's pages, one per language, from src/template.html and src/i18n/*.json, so that each language has
// its own pre-rendered, indexable page; then the web app manifests, robots.txt, the sitemap, llms.txt and the 404 page.
//
// The pages keep their data-t (text), data-th (HTML) and data-ta (attributes) markers, which the app uses to switch
// languages in place.
//
// usage: node scripts/pages.mjs

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FLAGS } from './flags.mjs';
import { BASE, DEFAULT_LANG, LANGS, REPOSITORY, SITE } from './site.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const write = (p, s) => {
  const file = path.join(root, p);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, s);
};

const template = read('src/template.html');
const css = minifyCss(read('src/styles.css'));
const pkg = JSON.parse(read('package.json'));
const dicts = Object.fromEntries(LANGS.map((l) => [l.code, JSON.parse(read(`src/i18n/${l.code}.json`))]));
const lastmod = process.env.BUILD_DATE ?? new Date().toISOString().slice(0, 10);
const FAQ = Array.from({ length: 9 }, (_, i) => i + 1);

// Every dictionary must have the English one's keys, with the same {placeholders}.
for (const l of LANGS) {
  for (const key of Object.keys(dicts.en)) {
    const v = dicts[l.code][key];
    if (typeof v !== 'string') throw new Error(`${l.code}.json has no ${key}`);
    const names = (s) => (s.match(/\{\w+\}/g) ?? []).sort().join();
    if (names(v) !== names(dicts.en[key])) throw new Error(`${l.code}.json's ${key} has other placeholders than en.json's`);
  }
}

const escText = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escAttr = (s) => escText(s).replace(/"/g, '&quot;');
const pageUrl = (l) => SITE + l.path;
const stripTags = (s) => s.replace(/<[^>]+>/g, '');

function translator(code) {
  const dict = dicts[code];
  return (key, vars = {}) => {
    const s = dict[key];
    if (s === undefined) throw new Error(`no string ${key}`);
    return s.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m));
  };
}

/** The script that runs before the first paint: the saved theme, and on the root page the reader's language. */
function headScript(isRoot) {
  const theme = 'try{var t=localStorage.getItem("irodori.theme");if(t==="light"||t==="dark")d.dataset.theme=t}catch(e){}';
  // Before the first paint, so that the header does not shift when the app starts.
  const fullscreen =
    'try{if(!document.fullscreenEnabled||matchMedia("(display-mode: fullscreen), (display-mode: standalone)").matches)d.classList.add("no-fullscreen")}catch(e){}';
  const codes = JSON.stringify(LANGS.map((l) => l.code));
  // Only the root page moves: a reader who opened a language's own address chose it. Crawlers and other automation
  // stay, so that the x-default page is indexed as itself rather than as the language their locale names.
  const bots = '/bot|crawl|spider|slurp|yeti|baidu|yandex|bytespider|petal|headless|lighthouse/i';
  const lang = isRoot
    ? `try{if(!navigator.webdriver&&!${bots}.test(navigator.userAgent)){` +
      `var L=${codes},p=localStorage.getItem("irodori.lang"),n,i,c;if(L.indexOf(p)<0){p=null;n=navigator.languages||[navigator.language];` +
      `for(i=0;i<n.length&&!p;i++){c=String(n[i]||"").toLowerCase().split("-")[0];if(L.indexOf(c)>=0)p=c}}` +
      `if(p&&p!==${JSON.stringify(DEFAULT_LANG)})location.replace(${JSON.stringify(BASE)}+p+"/"+location.search+location.hash)}}catch(e){}`
    : '';
  return `(function(d){${theme}${fullscreen}${lang}})(document.documentElement)`;
}

function jsonLd(l, t) {
  const url = pageUrl(l);
  const graph = [
    {
      '@type': 'WebSite',
      '@id': `${SITE}#website`,
      url: SITE,
      name: 'Irodori TTS Web',
      inLanguage: LANGS.map((x) => x.html),
    },
    {
      '@type': 'WebPage',
      '@id': `${url}#page`,
      url,
      name: t('meta.title'),
      description: t('meta.description'),
      inLanguage: l.html,
      isPartOf: { '@id': `${SITE}#website` },
      about: { '@id': `${SITE}#app` },
      primaryImageOfPage: `${SITE}og/og-${l.code}.jpg`,
      dateModified: lastmod,
      speakable: { '@type': 'SpeakableSpecification', cssSelector: ['#hero-title', '.lead'] },
    },
    {
      // One app, whichever language's page describes it.
      '@type': 'WebApplication',
      '@id': `${SITE}#app`,
      name: 'Irodori TTS Web',
      alternateName: 'Irodori TTS',
      url: SITE,
      description: t('meta.description'),
      inLanguage: LANGS.map((x) => x.html),
      applicationCategory: 'MultimediaApplication',
      applicationSubCategory: 'Text-to-speech',
      operatingSystem: 'Windows, macOS, Linux, ChromeOS, Android, iOS',
      browserRequirements: 'A recent browser with WebAssembly SIMD and the Origin Private File System, and about 2 GB of free memory',
      softwareVersion: pkg.version,
      isAccessibleForFree: true,
      offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
      license: 'https://www.apache.org/licenses/LICENSE-2.0',
      image: `${SITE}og/og-${l.code}.jpg`,
      screenshot: `${SITE}screenshots/wide-${l.code}.jpg`,
      featureList: [t('hero.badgePrivate'), t('hero.badgeFree'), t('hero.badgeOffline'), t('how.s1'), t('how.s2'), t('how.s3')],
      sameAs: [REPOSITORY],
      isBasedOn: [
        { '@type': 'SoftwareSourceCode', name: 'irodori-cpu', codeRepository: 'https://github.com/nyosegawa/irodori-cpu', license: 'https://www.apache.org/licenses/LICENSE-2.0' },
        { '@type': 'CreativeWork', name: 'Irodori-TTS v5-Small-MF', url: 'https://huggingface.co/Aratako/Irodori-TTS-v5-Small-MF', license: 'https://opensource.org/license/mit' },
        { '@type': 'CreativeWork', name: 'Irodori-TTS v5-Small', url: 'https://huggingface.co/Aratako/Irodori-TTS-v5-Small', license: 'https://opensource.org/license/mit' },
      ],
    },
    {
      '@type': 'FAQPage',
      '@id': `${url}#faq`,
      inLanguage: l.html,
      mainEntity: FAQ.map((i) => ({
        '@type': 'Question',
        name: t(`faq.q${i}`),
        acceptedAnswer: { '@type': 'Answer', text: t(`faq.a${i}`) },
      })),
    },
    {
      '@type': 'HowTo',
      '@id': `${url}#howto`,
      name: t('how.name'),
      inLanguage: l.html,
      tool: { '@type': 'HowToTool', name: 'Irodori TTS Web' },
      step: [1, 2, 3].map((i) => ({ '@type': 'HowToStep', position: i, name: t(`how.s${i}t`), text: t(`how.s${i}`), url: `${url}#how-${i}` })),
    },
  ];
  return JSON.stringify({ '@context': 'https://schema.org', '@graph': graph }).replace(/</g, '\\u003c');
}

function page(l) {
  const t = translator(l.code);
  const isRoot = l.code === DEFAULT_LANG;
  const check = '<svg class="tick" viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 5 5 9-10"/></svg>';
  const menu = LANGS.map(
    (o) =>
      `<li><a href="${BASE}${o.path}" hreflang="${o.hreflang}" lang="${o.html}" data-lang="${o.code}"${o.code === l.code ? ' aria-current="true"' : ''}>` +
      `<span class="flag">${FLAGS[o.code]}</span><span>${escText(o.name)}</span>${check}</a></li>`,
  ).join('');
  const faq =
    '<div class="faq-list">' +
    FAQ.map(
      (i) =>
        `<details class="qa"><summary><span data-t="faq.q${i}"></span><svg class="chev" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg></summary>` +
        `<p data-t="faq.a${i}"></p></details>`,
    ).join('') +
    '</div>';
  const values = {
    lang: l.html,
    code: l.code,
    url: pageUrl(l),
    alternates:
      LANGS.map((o) => `<link rel="alternate" hreflang="${o.hreflang}" href="${pageUrl(o)}">`).join('\n') +
      `\n<link rel="alternate" hreflang="x-default" href="${SITE}">`,
    base: BASE,
    repo: REPOSITORY,
    site: SITE,
    locale: l.locale,
    ogAlternates: LANGS.filter((o) => o !== l)
      .map((o) => `<meta property="og:locale:alternate" content="${o.locale}">`)
      .join('\n'),
    headScript: headScript(isRoot),
    css,
    jsonld: jsonLd(l, t),
    home: BASE + l.path,
    flag: FLAGS[l.code],
    langName: escText(l.name),
    langMenu: menu,
    faq,
    footerLangs: LANGS.map((o) => `<a href="${BASE}${o.path}" hreflang="${o.hreflang}" lang="${o.html}" data-lang="${o.code}">${escText(o.name)}</a>`).join(''),
  };
  let html = template.replace(/\{\{t:([\w.]+)\}\}/g, (_, key) => escAttr(t(key)));
  html = html.replace(/\{\{(\w+)\}\}/g, (m, key) => {
    if (!(key in values)) throw new Error(`the template's ${m} has no value`);
    return values[key];
  });
  // The markers: an element's text, its HTML, and its attributes.
  html = html.replace(/<([a-z][a-z0-9-]*)\b([^>]*?)\sdata-t="([\w.]+)"([^>]*)><\/\1>/g, (_, tag, a, key, b) => `<${tag}${a} data-t="${key}"${b}>${escText(t(key))}</${tag}>`);
  html = html.replace(/<([a-z][a-z0-9-]*)\b([^>]*?)\sdata-th="([\w.]+)"([^>]*)><\/\1>/g, (_, tag, a, key, b) => `<${tag}${a} data-th="${key}"${b}>${t(key, { base: BASE, repo: REPOSITORY })}</${tag}>`);
  html = html.replace(/\sdata-ta="([^"]+)"/g, (m, list) => {
    const attrs = list.split(',').map((pair) => {
      const [name, key] = pair.split('=');
      return ` ${name}="${escAttr(t(key))}"`;
    });
    return m + attrs.join('');
  });
  // An element the patterns missed (one with children, say) would stay empty.
  const empty = html.match(/\sdata-th?="[\w.]+"[^>]*><\//);
  if (empty) throw new Error(`${l.code}: ${empty[0]} is left empty`);
  if (/\{\{[\w:.]+\}\}/.test(html)) throw new Error(`${l.code}: a placeholder is left`);
  return html;
}

function manifest(l) {
  const t = translator(l.code);
  return JSON.stringify(
    {
      id: BASE,
      name: 'Irodori TTS Web',
      short_name: 'Irodori TTS',
      description: t('meta.appDescription'),
      lang: l.html,
      dir: 'ltr',
      start_url: BASE + l.path,
      scope: BASE,
      display: 'fullscreen',
      display_override: ['fullscreen', 'standalone', 'minimal-ui'],
      orientation: 'any',
      background_color: '#f6f5fb',
      theme_color: '#f6f5fb',
      categories: ['utilities', 'productivity', 'education'],
      icons: [
        { src: 'icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
        { src: 'icons/maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        { src: 'favicon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
      ],
      screenshots: [
        { src: `screenshots/wide-${l.code}.jpg`, sizes: '1280x800', type: 'image/jpeg', form_factor: 'wide', label: t('meta.ogTitle') },
        { src: `screenshots/narrow-${l.code}.jpg`, sizes: '540x1170', type: 'image/jpeg', form_factor: 'narrow', label: t('meta.ogTitle') },
      ],
      launch_handler: { client_mode: ['focus-existing', 'auto'] },
      prefer_related_applications: false,
    },
    null,
    2,
  );
}

function sitemap() {
  const urls = LANGS.map(
    (l) =>
      `  <url>\n    <loc>${pageUrl(l)}</loc>\n    <lastmod>${lastmod}</lastmod>\n` +
      LANGS.map((o) => `    <xhtml:link rel="alternate" hreflang="${o.hreflang}" href="${pageUrl(o)}"/>\n`).join('') +
      `    <xhtml:link rel="alternate" hreflang="x-default" href="${SITE}"/>\n  </url>\n`,
  ).join('');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">\n${urls}</urlset>\n`;
}

function robots() {
  // Search engines and AI assistants alike may read every page.
  const agents = ['*', 'GPTBot', 'OAI-SearchBot', 'ChatGPT-User', 'ClaudeBot', 'Claude-SearchBot', 'Claude-User', 'PerplexityBot', 'Google-Extended', 'Applebot-Extended', 'CCBot'];
  return agents.map((a) => `User-agent: ${a}\nAllow: /\n`).join('\n') + `\nSitemap: ${SITE}sitemap.xml\n`;
}

/**
 * llms.txt in the form llmstxt.org gives it: a title, a summary, details without headings, then sections that list
 * links. llms-full.txt adds every language's text after it.
 */
function llms(full) {
  const t = translator('en');
  const lines = [
    '# Irodori TTS Web',
    '',
    `> ${t('meta.description')}`,
    '',
    `Irodori TTS Web is a free, open-source web app for Japanese text-to-speech. It runs the open Irodori-TTS v5 models by Aratako (MIT License) entirely in the browser, with irodori-cpu (a C++ runtime by nyosegawa, Apache License 2.0) compiled to WebAssembly. Nothing the user types or records is uploaded.`,
    '',
    'Facts:',
    '',
    '- Speaks Japanese. The interface is available in Japanese, English, Simplified Chinese, Korean and Vietnamese.',
    '- Models: Irodori-TTS v5-Small-MF (MeanFlow, 4 sampling steps, recommended; 1.65 GB download) and Irodori-TTS v5-Small (40 steps with guidance, supports voice descriptions; 1.66 GB), as Q8_0 GGUF files from Hugging Face.',
    '- Runs on the CPU with WebAssembly SIMD, multithreaded when the browser allows (cross-origin isolation); int8 (faster, about 1.3 GB of memory) or f32 (closest to the reference, about 2 GB).',
    '- Voice cloning from a 5 to 30 second recording, encoded on the device; voices export as .voice.gguf files that irodori-cpu and speech.cpp read.',
    '- Style instructions in Japanese or English; delivery and event tags such as [calm, measured narration], [cheerful and animated], [pause], [soft breathy giggle]; scoped tags such as <whisper>…</whisper> and <emphasis>…</emphasis>.',
    '- Output: 48 kHz mono speech, played as it is generated and saved as WAV.',
    '- Works offline after the first visit and model download (service worker and Origin Private File System); installable as a full-screen progressive web app.',
    "- Ethical use: do not imitate a real person's voice without consent or create deceptive audio.",
    '',
    `${t('how.name')}:`,
    '',
    ...[1, 2, 3].map((i) => `${i}. ${t(`how.s${i}t`)}: ${t(`how.s${i}`)}`),
    '',
    'Questions and answers:',
    '',
    ...FAQ.map((i) => `- **${t(`faq.q${i}`)}** ${t(`faq.a${i}`)}`),
    '',
    '## Pages',
    '',
    ...LANGS.map((l) => `- [${l.name}](${pageUrl(l)}): ${stripTags(translator(l.code)('meta.ogDescription'))}`),
    '',
    '## Source and models',
    '',
    `- [Irodori TTS Web](${REPOSITORY}): the source code of this app, Apache License 2.0`,
    '- [irodori-cpu](https://github.com/nyosegawa/irodori-cpu): the C++ runtime that the app compiles to WebAssembly, Apache License 2.0',
    '- [Irodori-TTS v5-Small-MF](https://huggingface.co/Aratako/Irodori-TTS-v5-Small-MF): the recommended model, MIT License',
    '- [Irodori-TTS v5-Small](https://huggingface.co/Aratako/Irodori-TTS-v5-Small): the model that takes voice descriptions, MIT License',
    '',
  ];
  if (!full) {
    lines.push('## Optional', '', `- [llms-full.txt](${SITE}llms-full.txt): this file with the descriptions, steps and questions in every language of the site`, '');
    return lines.join('\n');
  }
  for (const l of LANGS.filter((x) => x.code !== 'en')) {
    const tl = translator(l.code);
    // Japanese and Chinese take a full-width colon, with no space after it.
    const colon = l.code === 'ja' || l.code === 'zh' ? '：' : ': ';
    lines.push(`## ${l.name} (${pageUrl(l)})`, '', tl('meta.description'), '');
    lines.push(`${tl('how.name')}${colon.trim()}`, '', ...[1, 2, 3].map((i) => `${i}. ${tl(`how.s${i}t`)}${colon}${tl(`how.s${i}`)}`), '');
    lines.push(...FAQ.flatMap((i) => [`### ${tl(`faq.q${i}`)}`, '', tl(`faq.a${i}`), '']));
  }
  return lines.join('\n');
}

function notFound() {
  const links = LANGS.map((l) => `<a href="${BASE}${l.path}" hreflang="${l.hreflang}" lang="${l.html}">${escText(l.name)}</a>`).join(' · ');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<meta name="color-scheme" content="light dark">
<title>Page not found · Irodori TTS Web</title>
<link rel="icon" href="${BASE}favicon.svg" type="image/svg+xml">
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;font:16px/1.6 system-ui,sans-serif;background:#f6f5fb;color:#17151f;text-align:center;padding:24px}a{color:#4b2ee0}@media (prefers-color-scheme:dark){body{background:#101118;color:#ecebf5}a{color:#b5a8ff}}h1{font-size:1.5rem}</style>
</head>
<body>
<main>
<h1>Page not found</h1>
<p><a href="${BASE}">Irodori TTS Web</a></p>
<p>${links}</p>
</main>
</body>
</html>
`;
}

function minifyCss(s) {
  return s
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\s+/g, ' ')
    .replace(/\s*([{};,>])\s*/g, '$1')
    .replace(/:\s+/g, ':')
    .replace(/;}/g, '}')
    .trim();
}

for (const l of LANGS) {
  write(l.path ? `${l.path}index.html` : 'index.html', page(l));
  write(`public/manifest-${l.code}.webmanifest`, manifest(l) + '\n');
}
write('public/sitemap.xml', sitemap());
write('public/robots.txt', robots());
write('public/llms.txt', llms(false));
write('public/llms-full.txt', llms(true));
write('public/404.html', notFound());
console.log(`pages: ${LANGS.map((l) => l.code).join(', ')} under ${SITE}`);
