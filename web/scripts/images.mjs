// Draws the site's images with Chromium (Playwright): the favicon, the app icons and a social card per language.
// They are committed; run this again after changing the logo or the cards' text.
//
// usage: node scripts/images.mjs

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { LANGS, SITE } from './site.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pub = path.join(root, 'public');

const GRADIENT = '<linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#ff5d8f"/><stop offset=".5" stop-color="#8b5cf6"/><stop offset="1" stop-color="#22b8cf"/></linearGradient>';
const BARS = 'M12 27v-6M18 31V17M24 35V13M30 31V17M36 27v-6';

/** The logo: a rounded square (radius r of 48), or the whole square with the bars scaled into the maskable safe zone. */
function logo({ r = 14, scale = 1 } = {}) {
  const t = 24 - 24 * scale;
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><defs>${GRADIENT}</defs>` +
    `<rect width="48" height="48" rx="${r}" fill="url(#g)"/>` +
    `<path transform="translate(${t} ${t}) scale(${scale})" d="${BARS}" fill="none" stroke="#fff" stroke-width="3.4" stroke-linecap="round"/></svg>`
  );
}

const FONTS = {
  ja: '"Inter", "IPAGothic", sans-serif',
  en: '"Inter", sans-serif',
  zh: '"Inter", "WenQuanYi Zen Hei", sans-serif',
  ko: '"Inter", "WenQuanYi Zen Hei", sans-serif',
  vi: '"Inter", sans-serif',
};

function card(code, dict) {
  const host = SITE.replace(/^https?:\/\//, '').replace(/\/$/, '');
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  return `<!doctype html><html lang="${code}"><head><meta charset="utf-8"><style>
  html,body{margin:0;width:1200px;height:630px;overflow:hidden}
  body{font-family:${FONTS[code]};color:#fff;background:#0f1017;position:relative}
  .glow{position:absolute;inset:0;background:radial-gradient(700px 420px at 12% 0%,rgba(139,92,246,.55),transparent 70%),radial-gradient(620px 380px at 100% 100%,rgba(34,184,207,.38),transparent 70%),radial-gradient(500px 300px at 85% 10%,rgba(255,93,143,.28),transparent 70%)}
  .wrap{position:absolute;inset:0;padding:72px 80px;display:flex;flex-direction:column}
  .brand{display:flex;align-items:center;gap:22px;font-size:34px;font-weight:700;letter-spacing:-.01em}
  .brand svg{width:84px;height:84px;border-radius:22px;box-shadow:0 12px 40px rgba(139,92,246,.45)}
  .tag{margin-left:4px;padding:4px 14px;border-radius:999px;border:1px solid rgba(255,255,255,.3);font-size:22px;font-weight:600;color:#d9d4ff}
  h1{margin:auto 0 0;font-size:${code === 'en' || code === 'vi' ? 66 : 64}px;line-height:1.18;letter-spacing:-.02em;font-weight:800;max-width:1000px;word-break:auto-phrase;text-wrap:balance}
  p{margin:22px 0 0;font-size:32px;color:#c9c5dd;font-weight:500}
  .foot{display:flex;align-items:center;justify-content:space-between;margin-top:44px;font-size:24px;color:#a9a7ba}
  .wave{display:flex;gap:7px;align-items:center;height:60px}
  .wave i{display:block;width:8px;border-radius:4px;background:linear-gradient(#ff5d8f,#8b5cf6 55%,#22b8cf)}
  </style></head><body><div class="glow"></div><div class="wrap">
  <div class="brand">${logo()}<span>Irodori TTS</span><span class="tag">Web</span></div>
  <h1>${esc(dict['hero.title'])}</h1>
  <p>${esc(dict['meta.ogTagline'])}</p>
  <div class="foot"><span>${esc(host)}</span><span class="wave">${[14, 26, 40, 54, 36, 22, 44, 58, 30, 18, 34, 48, 24, 12].map((h) => `<i style="height:${h}px"></i>`).join('')}</span></div>
  </div></body></html>`;
}

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ deviceScaleFactor: 1 });
  const shoot = async (html, size, file, transparent = false, quality = 0) => {
    await page.setViewportSize({ width: size[0], height: size[1] });
    await page.setContent(html, { waitUntil: 'load' });
    await page.evaluate(() => document.fonts.ready);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    await page.screenshot(quality ? { path: file, type: 'jpeg', quality } : { path: file, omitBackground: transparent, type: 'png' });
  };
  const icon = (svg, px) => `<!doctype html><html><head><style>html,body{margin:0;background:transparent}svg{display:block;width:${px}px;height:${px}px}</style></head><body>${svg}</body></html>`;
  fs.writeFileSync(path.join(pub, 'favicon.svg'), logo({ r: 12 }) + '\n');
  await shoot(icon(logo({ r: 11 }), 192), [192, 192], path.join(pub, 'icons/icon-192.png'), true);
  await shoot(icon(logo({ r: 11 }), 512), [512, 512], path.join(pub, 'icons/icon-512.png'), true);
  await shoot(icon(logo({ r: 0, scale: 0.72 }), 512), [512, 512], path.join(pub, 'icons/maskable-512.png'));
  await shoot(icon(logo({ r: 0, scale: 0.86 }), 180), [180, 180], path.join(pub, 'icons/apple-touch-icon.png'));
  for (const l of LANGS) {
    const dict = JSON.parse(fs.readFileSync(path.join(root, `src/i18n/${l.code}.json`), 'utf8'));
    await shoot(card(l.code, dict), [1200, 630], path.join(pub, `og/og-${l.code}.jpg`), false, 90);
  }
} finally {
  await browser.close();
}
console.log('images: favicon.svg, icons/, og/');
