// Takes the screenshots that the web app manifests list for the install dialog: per language, a wide one (1280x800,
// light theme) and a narrow one (540x1170, dark theme), of the built site with the model loaded and speech made. They
// are committed; run this again after changing the page.
//
// usage: node scripts/screenshots.mjs <site URL> [model.gguf]
//   The site is the build, served (npm run preview gives http://localhost:4173/irodori-opus55/). The model is opened
//   from the file; without one, set PROFILE to a Chromium profile folder whose browser has the model saved already.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { LANGS } from './site.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const out = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public', 'screenshots');
const [url, model] = process.argv.slice(2);
if (!url) {
  console.error('usage: node scripts/screenshots.mjs <site URL> [model.gguf]');
  process.exit(2);
}

const options = { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, colorScheme: 'light', locale: 'en-US' };
const context = process.env.PROFILE
  ? await chromium.launchPersistentContext(process.env.PROFILE, options)
  : await (await chromium.launch()).newContext(options);
try {
  const page = context.pages()[0] ?? (await context.newPage());
  page.on('pageerror', (e) => console.error('page error:', e.message));
  await page.goto(url, { waitUntil: 'load' });
  await page.evaluate(() => localStorage.setItem('irodori.theme', 'light'));
  if (model) await page.setInputFiles('#model-file', model);
  await page.waitForFunction(() => !document.getElementById('generate')?.disabled, null, { timeout: 120000 });
  await page.click('#generate');
  await page.waitForFunction(() => !document.getElementById('result')?.hidden && document.getElementById('cancel')?.hidden, null, { timeout: 300000 });
  fs.mkdirSync(out, { recursive: true });
  for (const l of LANGS) {
    if ((await page.getAttribute('html', 'lang')) !== l.html) {
      await page.click('#lang-button');
      await page.click(`#lang-menu a[data-lang="${l.code}"]`);
      await page.waitForFunction((lang) => document.documentElement.lang === lang, l.html);
    }
    const shoot = async (name, size, theme) => {
      await page.setViewportSize(size);
      // The app itself, without the introduction above it or a passing notice.
      await page.evaluate((theme) => {
        document.documentElement.dataset.theme = theme;
        document.getElementById('theme-button').dataset.mode = theme;
        document.querySelector('.hero').style.display = 'none';
        document.getElementById('toasts').style.display = 'none';
        // At once: the page scrolls smoothly otherwise, and the measures below would be taken on the way.
        window.scrollTo({ top: 0, behavior: 'instant' });
        // Without the introduction, the sticky output card would sit lower than the column beside it.
        const layout = document.querySelector('.layout');
        const card = document.getElementById('output-card');
        layout.style.marginTop = '';
        if (getComputedStyle(card).position === 'sticky') {
          const gap = card.getBoundingClientRect().top - document.getElementById('model-card').getBoundingClientRect().top;
          if (gap > 0) layout.style.marginTop = `${parseFloat(getComputedStyle(layout).marginTop) + gap}px`;
        }
      }, theme);
      await page.waitForTimeout(300);
      await page.screenshot({ path: path.join(out, `${name}-${l.code}.jpg`), type: 'jpeg', quality: 85 });
    };
    await shoot('wide', { width: 1280, height: 800 }, 'light');
    await shoot('narrow', { width: 540, height: 1170 }, 'dark');
  }
} finally {
  await context.close();
}
console.log(`screenshots: ${LANGS.map((l) => l.code).join(', ')} in ${out}`);
