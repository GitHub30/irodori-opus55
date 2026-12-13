// The site's address and languages, shared by the page generator, the Vite config and the image scripts.

/** The path the site is served under: GitHub Pages serves a project site at /<repository>/. */
export const BASE = normalizeBase(process.env.BASE ?? '/irodori-opus55/');
/** The origin the site is published at, for canonical links, the sitemap and social cards. */
export const ORIGIN = (process.env.ORIGIN ?? 'https://github30.github.io').replace(/\/+$/, '');
export const SITE = ORIGIN + BASE;
/** The source repository, linked from the page and its structured data. */
export const REPOSITORY = (process.env.REPOSITORY ?? 'https://github.com/GitHub30/irodori-opus55').replace(/\/+$/, '');

/**
 * The interface languages, in the menu's order. `path` is the page's folder under BASE: English is the site's root
 * and its x-default. `html` is the page's lang attribute, `hreflang` its alternate link's.
 */
export const LANGS = [
  { code: 'ja', html: 'ja', hreflang: 'ja', locale: 'ja_JP', name: '日本語', path: 'ja/' },
  { code: 'en', html: 'en', hreflang: 'en', locale: 'en_US', name: 'English', path: '' },
  { code: 'zh', html: 'zh-CN', hreflang: 'zh', locale: 'zh_CN', name: '简体中文', path: 'zh/' },
  { code: 'ko', html: 'ko', hreflang: 'ko', locale: 'ko_KR', name: '한국어', path: 'ko/' },
  { code: 'vi', html: 'vi', hreflang: 'vi', locale: 'vi_VN', name: 'Tiếng Việt', path: 'vi/' },
];
export const DEFAULT_LANG = 'en';

function normalizeBase(b) {
  let s = b.trim();
  if (!s.startsWith('/')) s = '/' + s;
  if (!s.endsWith('/')) s += '/';
  return s;
}
