// The interface's languages. Each page comes rendered in its language; switching loads another dictionary and redraws
// the marked elements in place, so that the open model stays loaded.
//
// Markers: data-t (text), data-th (HTML), data-ta ("attr=key,attr=key"), and data-tm, which say() writes: the text of
// several keys with their values.

export type Lang = 'ja' | 'en' | 'zh' | 'ko' | 'vi';

export interface LangInfo {
  code: Lang;
  html: string;
  name: string;
  path: string;
}

// The same as scripts/site.mjs.
export const LANGS: LangInfo[] = [
  { code: 'ja', html: 'ja', name: '日本語', path: 'ja/' },
  { code: 'en', html: 'en', name: 'English', path: '' },
  { code: 'zh', html: 'zh-CN', name: '简体中文', path: 'zh/' },
  { code: 'ko', html: 'ko', name: '한국어', path: 'ko/' },
  { code: 'vi', html: 'vi', name: 'Tiếng Việt', path: 'vi/' },
];

export const BASE = import.meta.env.BASE_URL;
/**
 * A value of a string's {placeholder}: as it is; another key's string; or a number with d decimals, a size in bytes, a
 * duration in seconds or a time, written in the reader's language when the string is drawn, so that a language switch
 * redraws them with it.
 */
export type Value =
  | string
  | number
  | { t: string; v?: Vars }
  | { n: number; d?: number }
  | { b: number }
  | { s: number }
  | { at: number };
export type Vars = { [name: string]: Value };
export type Part = [key: string, vars?: Vars];

const loaders = import.meta.glob<Record<string, string>>('./i18n/*.json', { import: 'default' });
let dict: Record<string, string> = {};
export let lang: Lang = 'en';

export const langInfo = (code: Lang) => LANGS.find((l) => l.code === code) ?? LANGS[1];

/** The language of a page's address. */
export function langOfPath(pathname: string): Lang {
  const rest = pathname.startsWith(BASE) ? pathname.slice(BASE.length) : pathname.replace(/^\//, '');
  const first = rest.split('/')[0];
  return (LANGS.find((l) => l.path && l.code === first)?.code ?? 'en') as Lang;
}

export async function loadLang(code: Lang): Promise<void> {
  const load = loaders[`./i18n/${code}.json`];
  if (!load) throw new Error(`no dictionary for ${code}`);
  dict = await load();
  lang = code;
}

export function t(key: string, vars?: Vars): string {
  const s = dict[key] ?? key;
  if (!vars) return s;
  return s.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? value(vars[k]) : m));
}

function value(v: Value): string {
  if (typeof v !== 'object') return String(v);
  if ('t' in v) return t(v.t, v.v);
  if ('n' in v) return num(v.n, v.d);
  if ('b' in v) return bytes(v.b);
  if ('s' in v) return seconds(v.s);
  return date(v.at);
}

const render = (parts: Part[]) => parts.map(([key, vars]) => t(key, vars)).join('');

/** Sets an element's text to the keys' strings, and keeps them, so that a language switch redraws it. */
export function say(el: HTMLElement, ...parts: Part[]) {
  delete el.dataset.t;
  if (parts.length === 0) {
    delete el.dataset.tm;
    el.textContent = '';
    return;
  }
  el.dataset.tm = JSON.stringify(parts);
  el.textContent = render(parts);
}

/** Sets an element's attributes to keys' strings, as data-ta. */
export function sayAttrs(el: HTMLElement, attrs: Record<string, string>) {
  el.dataset.ta = Object.entries(attrs)
    .map(([a, k]) => `${a}=${k}`)
    .join(',');
  for (const [a, k] of Object.entries(attrs)) el.setAttribute(a, t(k));
}

export function translate(root: ParentNode = document) {
  root.querySelectorAll<HTMLElement>('[data-t]').forEach((el) => {
    el.textContent = t(el.dataset.t!);
  });
  root.querySelectorAll<HTMLElement>('[data-tm]').forEach((el) => {
    el.textContent = render(JSON.parse(el.dataset.tm!) as Part[]);
  });
  root.querySelectorAll<HTMLElement>('[data-th]').forEach((el) => {
    el.innerHTML = t(el.dataset.th!, { base: BASE, repo: __REPOSITORY__ });
  });
  root.querySelectorAll<HTMLElement>('[data-ta]').forEach((el) => {
    for (const pair of el.dataset.ta!.split(',')) {
      const [name, key] = pair.split('=');
      el.setAttribute(name, t(key));
    }
  });
}

/**
 * A number with a fixed count of decimals and its thousands grouped, as Intl.NumberFormat writes it for these
 * languages, where only Vietnamese swaps the marks. Written out because a phone spends tens of milliseconds on the
 * first Intl.NumberFormat, while the page starts.
 */
export function num(n: number, digits = 0): string {
  const [whole, part] = Math.abs(n).toFixed(digits).split('.');
  const [group, point] = lang === 'vi' ? ['.', ','] : [',', '.'];
  const sign = n < 0 && /[1-9]/.test(whole + (part ?? '')) ? '-' : '';
  return sign + whole.replace(/\B(?=(\d{3})+(?!\d))/g, group) + (part ? point + part : '');
}

export function bytes(n: number): string {
  if (n >= 1e9) return t('units.gb', { n: num(n / 1e9, 2) });
  if (n >= 1e6) return t('units.mb', { n: num(n / 1e6, n >= 1e8 ? 0 : 1) });
  // Nothing is 0 KB; anything else at least 1 KB.
  return t('units.kb', { n: num(n > 0 ? Math.max(1, n / 1e3) : 0, 0) });
}

export function seconds(s: number): string {
  return t('output.seconds', { n: num(s, s < 10 ? 1 : 0) });
}

let dates: [string, Intl.DateTimeFormat] | null = null;
export function date(ms: number): string {
  if (dates?.[0] !== lang) dates = [lang, new Intl.DateTimeFormat(langInfo(lang).html, { dateStyle: 'medium', timeStyle: 'short' })];
  return dates[1].format(ms);
}
