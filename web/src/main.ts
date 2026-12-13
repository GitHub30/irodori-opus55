// Irodori TTS Web: the page. It drives the speech worker through Engine, keeps the settings in localStorage, and
// the voices and the generated speech in IndexedDB.

import { Recorder, RecordingEnded, StreamPlayer, decodeAudio, encodeWav, type Mono } from './audio';
import { historyStore, voicesStore, type HistoryRecord, type VoiceRecord } from './db';
import { Engine, EngineError, canThread } from './engine';
import {
  BASE,
  bytes,
  lang,
  langInfo,
  langOfPath,
  loadLang,
  num,
  say,
  sayAttrs,
  t,
  translate,
  type Lang,
  type Part,
} from './i18n';
import { MODELS, modelById, type ModelEntry } from './models';
import { isolate, mayIsolate, registerServiceWorker, triedIsolation } from './pwa';
import { estimate, hasOpfs, persist, removeModel, storedModels, type StoredModel } from './storage';
import { SAMPLES, insertTag, replaceText, splitAgain, splitText, wrapTag, type Chunk } from './text';
import { VoiceFileError, readVoiceFile, writeVoiceFile } from './voicefile';
import { SHORT_OF_MEMORY, type ModelInfo, type ModelSource, type Precision, type SynthesisResult, type VoiceInput } from './worker/protocol';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

const el = {
  langButton: $<HTMLButtonElement>('lang-button'),
  langFlag: $('lang-flag'),
  langName: $('lang-name'),
  langMenu: $<HTMLUListElement>('lang-menu'),
  theme: $<HTMLButtonElement>('theme-button'),
  fullscreen: $<HTMLButtonElement>('fullscreen-button'),
  text: $<HTMLTextAreaElement>('text'),
  textCount: $('text-count'),
  tags: $('tag-buttons'),
  voice: $<HTMLSelectElement>('voice'),
  voiceUpload: $<HTMLButtonElement>('voice-upload'),
  voiceRecord: $<HTMLButtonElement>('voice-record'),
  voiceImport: $<HTMLButtonElement>('voice-import'),
  voiceExport: $<HTMLButtonElement>('voice-export'),
  voiceDelete: $<HTMLButtonElement>('voice-delete'),
  voiceFile: $<HTMLInputElement>('voice-file'),
  voiceGguf: $<HTMLInputElement>('voice-gguf'),
  instructions: $<HTMLInputElement>('instructions'),
  captionField: $('caption-field'),
  caption: $<HTMLInputElement>('caption'),
  seed: $<HTMLInputElement>('seed'),
  seedDice: $<HTMLButtonElement>('seed-dice'),
  seedRandom: $<HTMLInputElement>('seed-random'),
  speed: $<HTMLInputElement>('speed'),
  speedOut: $<HTMLOutputElement>('speed-out'),
  steps: $<HTMLInputElement>('steps'),
  precision: $<HTMLSelectElement>('precision'),
  threads: $<HTMLInputElement>('threads'),
  threadsOut: $<HTMLOutputElement>('threads-out'),
  pause: $<HTMLSelectElement>('pause'),
  split: $<HTMLInputElement>('split'),
  stream: $<HTMLInputElement>('stream'),
  model: $<HTMLSelectElement>('model'),
  modelDot: $('model-dot'),
  modelStatus: $('model-status'),
  modelProgress: $<HTMLProgressElement>('model-progress'),
  modelLoad: $<HTMLButtonElement>('model-load'),
  modelLocal: $<HTMLButtonElement>('model-local'),
  modelFile: $<HTMLInputElement>('model-file'),
  storageList: $<HTMLUListElement>('storage-list'),
  storageUsage: $('storage-usage'),
  notices: $('env-notices'),
  generate: $<HTMLButtonElement>('generate'),
  cancel: $<HTMLButtonElement>('cancel'),
  genStatus: $('gen-status'),
  genProgress: $<HTMLProgressElement>('gen-progress'),
  result: $('result'),
  player: $<HTMLAudioElement>('player'),
  download: $<HTMLAnchorElement>('download'),
  share: $<HTMLButtonElement>('share'),
  resultStats: $('result-stats'),
  historyClear: $<HTMLButtonElement>('history-clear'),
  history: $<HTMLOListElement>('history'),
  historyEmpty: $('history-empty'),
  recordDialog: $<HTMLDialogElement>('record-dialog'),
  recordTime: $('record-time'),
  recordLevel: $<HTMLCanvasElement>('record-level'),
  recordToggle: $<HTMLButtonElement>('record-toggle'),
  voiceDialog: $<HTMLDialogElement>('voice-dialog'),
  voicePreview: $<HTMLAudioElement>('voice-preview'),
  voiceName: $<HTMLInputElement>('voice-name'),
  voiceNormalize: $<HTMLInputElement>('voice-normalize'),
  voiceConsent: $<HTMLInputElement>('voice-consent'),
  voiceDialogStatus: $('voice-dialog-status'),
  voiceSave: $<HTMLButtonElement>('voice-save'),
  toasts: $('toasts'),
};

// Settings, kept in localStorage.

interface Settings {
  model: string;
  precision: Precision;
  threads: number;
  seedRandom: boolean;
  seed: number;
  speed: number;
  steps: string;
  pause: number;
  split: boolean;
  stream: boolean;
  voice: string;
  instructions: string;
  caption: string;
  /** Opens the stored model when the page opens, once the reader has loaded it. */
  autoload: boolean;
}

const cores = Math.max(1, Math.min(16, navigator.hardwareConcurrency || 4));
const DEFAULTS: Settings = {
  model: MODELS[0].id,
  precision: 'int8',
  threads: Math.max(1, Math.min(8, cores - 1)),
  seedRandom: true,
  seed: 0,
  speed: 1,
  steps: '',
  pause: 0.3,
  split: true,
  stream: true,
  voice: 'none',
  instructions: '',
  caption: '',
  autoload: false,
};

const local = {
  get(key: string): string | null {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  set(key: string, value: string) {
    try {
      localStorage.setItem(key, value);
    } catch {
      // Storage is full or blocked: the setting lasts for this visit.
    }
  },
  remove(key: string) {
    try {
      localStorage.removeItem(key);
    } catch {
      // As above.
    }
  },
};

function loadSettings(): Settings {
  try {
    const saved = JSON.parse(local.get('irodori.settings') ?? '{}') as Partial<Settings>;
    const s = { ...DEFAULTS, ...saved };
    if (!MODELS.some((m) => m.id === s.model)) s.model = DEFAULTS.model;
    if (s.precision !== 'int8' && s.precision !== 'f32') s.precision = 'int8';
    s.threads = Math.max(1, Math.min(cores, Math.round(Number(s.threads)) || DEFAULTS.threads));
    s.speed = Math.max(0.5, Math.min(2, Number(s.speed) || 1));
    s.pause = [0.15, 0.3, 0.6].includes(Number(s.pause)) ? Number(s.pause) : 0.3;
    return s;
  } catch {
    return { ...DEFAULTS };
  }
}

const settings = loadSettings();
const saveSettings = () => local.set('irodori.settings', JSON.stringify(settings));

// State.

const engine = new Engine();
let stored = new Map<string, StoredModel>();
/** What is open: a catalogue model's id, or "file:" and a file's name; and the file, when the reader opened one. */
let opened: { id: string; name: string; precision: Precision; threads: number; file: File | null } | null = null;
/** Whether the last attempt to load a model failed. */
let modelFailed = false;
/** Set when Stop had to end the worker, which takes the model with it: it is opened again. */
let reopen = false;
let task: 'download' | 'open' | null = null;
let downloadJob: { abort(): void } | null = null;
let generating = false;
let stopping: { flag: Int32Array | null; stopped: boolean; player: StreamPlayer | null } | null = null;
/** The last generation's player, whose speech may still be playing. */
let lastPlayer: StreamPlayer | null = null;
let voices: VoiceRecord[] = [];
let history: HistoryRecord[] = [];
let unsupported = false;
let resultUrl: string | null = null;
let lastWav: { blob: Blob; name: string } | null = null;
const notices = new Map<string, Part[]>();

const random = () => Math.floor(Math.random() * 2 ** 32);
const errorOf = (e: unknown) => (e instanceof EngineError ? e : new EngineError('internal', e instanceof Error ? e.message : String(e)));
const threadsValue = (n: number) => (n === 1 ? { t: 'model.thread' } : { t: 'model.threads', v: { n } });
const stamp = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');

// Statuses.

/** Messages whose numbers change several times a second: read out when one starts, then shown but not read. */
const PROGRESS = new Set(['model.downloading', 'model.verifying', 'output.step']);
const told = new WeakMap<HTMLElement, string>();

/** Sets a status, which is a live region; a message that only moves a count on is not read out again. */
function tell(el: HTMLElement, ...parts: Part[]) {
  const what = parts.map(([key]) => key).join(' ');
  const again = told.get(el) === what && parts.some(([key]) => PROGRESS.has(key));
  el.setAttribute('aria-live', again ? 'off' : 'polite');
  told.set(el, what);
  say(el, ...parts);
}

// Toasts.

function toast(parts: Part[], action?: { key: string; run(): void }, ms = 5000): HTMLElement {
  const box = document.createElement('div');
  box.className = 'toast';
  const text = document.createElement('span');
  say(text, ...parts);
  box.append(text);
  if (action) {
    const b = document.createElement('button');
    b.type = 'button';
    say(b, [action.key]);
    b.addEventListener('click', () => {
      box.remove();
      action.run();
    });
    box.append(b);
  }
  el.toasts.append(box);
  if (!action) setTimeout(() => box.remove(), ms);
  return box;
}

// Theme.

type Mode = 'system' | 'light' | 'dark';
const COLORS = { light: '#f6f5fb', dark: '#0f1017' };

function applyTheme(mode: Mode) {
  const root = document.documentElement;
  if (mode === 'system') delete root.dataset.theme;
  else root.dataset.theme = mode;
  document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]').forEach((m) => {
    const dark = (m.media || '').includes('dark');
    m.content = mode === 'system' ? (dark ? COLORS.dark : COLORS.light) : COLORS[mode];
  });
  el.theme.dataset.mode = mode;
  const key = `nav.theme${mode[0].toUpperCase()}${mode.slice(1)}`;
  sayAttrs(el.theme, { 'aria-label': key, title: key });
}

function setupTheme() {
  const saved = local.get('irodori.theme');
  let mode: Mode = saved === 'light' || saved === 'dark' ? saved : 'system';
  applyTheme(mode);
  el.theme.addEventListener('click', () => {
    mode = mode === 'system' ? 'light' : mode === 'light' ? 'dark' : 'system';
    local.set('irodori.theme', mode);
    applyTheme(mode);
  });
}

// Full screen.

function setupFullscreen() {
  const standalone = matchMedia('(display-mode: fullscreen), (display-mode: standalone)').matches;
  if (!document.fullscreenEnabled || standalone) {
    el.fullscreen.hidden = true;
    return;
  }
  const update = () => {
    const key = document.fullscreenElement ? 'nav.exitFullscreen' : 'nav.fullscreen';
    sayAttrs(el.fullscreen, { 'aria-label': key, title: key });
  };
  el.fullscreen.addEventListener('click', () => {
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
    else void document.documentElement.requestFullscreen({ navigationUI: 'hide' }).catch(() => undefined);
  });
  document.addEventListener('fullscreenchange', update);
  update();
}

// Languages.

function closeLangMenu(focus = false) {
  if (el.langMenu.hidden) return;
  el.langMenu.hidden = true;
  el.langButton.setAttribute('aria-expanded', 'false');
  if (focus) el.langButton.focus();
}

async function switchLang(code: Lang, push: boolean) {
  if (code !== lang) {
    const info = langInfo(code);
    try {
      await loadLang(code);
    } catch {
      // This tab's version of the app is gone from the server (a newer one was published): the page itself, then.
      location.assign(BASE + info.path + location.search + location.hash);
      return;
    }
    document.documentElement.lang = info.html;
    document.title = t('meta.title');
    document.querySelector<HTMLMetaElement>('meta[name="description"]')?.setAttribute('content', t('meta.description'));
    document.querySelector<HTMLLinkElement>('link[rel="manifest"]')?.setAttribute('href', `${BASE}manifest-${code}.webmanifest`);
    document.querySelector<HTMLLinkElement>('link[rel="canonical"]')?.setAttribute('href', new URL(BASE + info.path, location.origin).href);
    document.querySelector<HTMLAnchorElement>('.brand')?.setAttribute('href', BASE + info.path);
    translate(document);
    el.langName.textContent = info.name;
    for (const a of el.langMenu.querySelectorAll<HTMLAnchorElement>('a[data-lang]')) {
      if (a.dataset.lang === code) {
        a.setAttribute('aria-current', 'true');
        el.langFlag.innerHTML = a.querySelector('.flag')?.innerHTML ?? '';
      } else a.removeAttribute('aria-current');
    }
    renderHistory();
    void renderStorage();
    updateCount();
    showSpeed();
  }
  if (push) pushPath(BASE + langInfo(code).path);
}

function pushPath(path: string) {
  const url = path + location.search + location.hash;
  if (url !== location.pathname + location.search + location.hash) window.history.pushState({ lang }, '', url);
}

function setupLangMenu() {
  el.langButton.addEventListener('click', () => {
    const open = el.langMenu.hidden;
    el.langMenu.hidden = !open;
    el.langButton.setAttribute('aria-expanded', String(open));
    if (open) el.langMenu.querySelector<HTMLAnchorElement>('a[aria-current]')?.focus();
  });
  document.addEventListener('click', (e) => {
    if (!(e.target as Element).closest('.lang')) closeLangMenu();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeLangMenu(true);
  });
  el.langMenu.addEventListener('keydown', (e) => {
    const links = [...el.langMenu.querySelectorAll<HTMLAnchorElement>('a')];
    const at = links.indexOf(document.activeElement as HTMLAnchorElement);
    const to = { ArrowDown: at + 1, ArrowUp: at - 1 + links.length, Home: 0, End: links.length - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    links[to % links.length]?.focus();
  });
  // Focus leaving the button and the menu closes it, Shift+Tab from the button too.
  const group = el.langMenu.parentElement!;
  group.addEventListener('focusout', (e) => {
    if (!(e.relatedTarget instanceof Node) || !group.contains(e.relatedTarget)) closeLangMenu();
  });
  // A language link switches in place, which keeps the open model; a new tab or window gets the page itself. Only a
  // reader's own choice is kept for the next visit, not a page the browser's Back button returns to.
  document.addEventListener('click', (e) => {
    const a = (e.target as Element).closest<HTMLAnchorElement>('a[data-lang]');
    if (!a || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    const fromMenu = el.langMenu.contains(a);
    closeLangMenu();
    local.set('irodori.lang', a.dataset.lang as Lang);
    void switchLang(a.dataset.lang as Lang, true).then(() => {
      if (fromMenu) el.langButton.focus();
    });
  });
  addEventListener('popstate', () => void switchLang(langOfPath(location.pathname), false));
}

// Notices about this browser.

function setNotice(key: string, parts: Part[] | null) {
  if (parts) notices.set(key, parts);
  else notices.delete(key);
  el.notices.replaceChildren(
    ...[...notices.values()].map((p) => {
      const n = document.createElement('p');
      n.className = 'notice';
      say(n, ...p);
      return n;
    }),
  );
}

function wasmSimd(): boolean {
  try {
    return WebAssembly.validate(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11]));
  } catch {
    return false;
  }
}

function checkSupport() {
  unsupported = typeof WebAssembly !== 'object' || !wasmSimd() || !hasOpfs() || typeof Worker !== 'function';
  setNotice('unsupported', unsupported ? [['model.unsupported']] : null);
  const memory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
  if (memory !== undefined && memory < 4) setNotice('memory', [['model.memoryLow', { memory: { t: 'units.gb', v: { n: { n: memory, d: memory < 1 ? 2 : 0 } } } }]]);
  if (!canThread() && cores > 1 && (triedIsolation() || !('serviceWorker' in navigator))) setNotice('thread', [['model.singleThread']]);
}

// The model.

const selected = (): ModelEntry => modelById(el.model.value);
const wantThreads = () => (canThread() ? settings.threads : 1);

function restingStatus() {
  el.modelStatus.dataset.kind = '';
  const entry = selected();
  if (opened && engine.info) {
    const parts: Part[] = [['model.ready', { name: opened.name, precision: opened.precision, threads: threadsValue(opened.threads) }]];
    if (opened.id !== entry.id && !opened.file) parts.push([' '], ['model.switch', { name: entry.name }]);
    else if (opened.precision !== settings.precision || opened.threads !== wantThreads()) parts.push([' '], ['model.changed']);
    el.modelStatus.dataset.kind = 'ok';
    tell(el.modelStatus, ...parts);
    return;
  }
  const s = stored.get(entry.file);
  if (s?.verified) tell(el.modelStatus, ['model.cached']);
  else if (s) tell(el.modelStatus, ['model.partialItem', { name: entry.name, size: { b: s.size } }]);
  else tell(el.modelStatus, ['model.idle']);
}

function updateModel() {
  const entry = selected();
  const label = el.modelLoad.querySelector('span')!;
  el.modelDot.dataset.state = task ? 'busy' : engine.info ? 'ready' : modelFailed ? 'error' : 'idle';
  el.modelLocal.disabled = task !== null || unsupported || generating;
  el.model.disabled = task !== null;
  if (task === 'download') {
    say(label, ['output.cancel']);
    el.modelLoad.disabled = false;
    return;
  }
  if (task === 'open') {
    say(label, ['model.loadCached']);
    el.modelLoad.disabled = true;
    return;
  }
  const same = opened && opened.id === entry.id && opened.precision === settings.precision && opened.threads === wantThreads();
  if (opened && same) {
    say(label, ['model.loaded']);
    el.modelLoad.disabled = true;
  } else {
    say(label, [opened && opened.id === entry.id ? 'model.reload' : stored.get(entry.file)?.verified ? 'model.loadCached' : 'model.load']);
    el.modelLoad.disabled = unsupported || generating;
  }
  el.captionField.hidden = !((engine.info ? engine.info.caption : entry.id === 'small-q8') && el.voice.value === 'none');
  el.steps.placeholder = String(engine.info?.steps ?? (entry.id === 'small-q8' ? 40 : 4));
}

function showProgress(bar: HTMLProgressElement, value: number | null) {
  bar.hidden = false;
  if (value === null) bar.removeAttribute('value');
  else bar.value = value;
}

async function downloadModel(entry: ModelEntry) {
  const have = stored.get(entry.file)?.size ?? 0;
  const space = await estimate();
  if (space && space.quota - space.usage < entry.size - have) {
    setNotice('quota', [['model.quotaLow', { need: { b: entry.size - have }, free: { b: Math.max(0, space.quota - space.usage) } }]]);
  }
  if (!(await persist())) setNotice('persist', [['model.persistDenied']]);
  if (have > 0) tell(el.modelStatus, ['model.resuming']);
  showProgress(el.modelProgress, have / entry.size);
  const marks: [number, number][] = [];
  const job = engine.download({ name: entry.file, url: entry.url, size: entry.size, sha256: entry.sha256 }, settings.threads, (phase, done, total) => {
    showProgress(el.modelProgress, done / total);
    const percent = { n: Math.floor((done / total) * 100) };
    if (phase === 'hash') {
      tell(el.modelStatus, ['model.verifying', { percent }]);
      return;
    }
    const now = performance.now();
    marks.push([now, done]);
    while (marks.length > 2 && now - marks[0][0] > 5000) marks.shift();
    const [t0, d0] = marks[0];
    const rate = now > t0 ? ((done - d0) / (now - t0)) * 1000 : 0;
    tell(el.modelStatus, ['model.downloading', { percent, loaded: { b: done }, total: { b: total }, rate: { b: rate } }]);
  });
  downloadJob = job;
  const guard = (e: BeforeUnloadEvent) => e.preventDefault();
  addEventListener('beforeunload', guard);
  try {
    await job.done;
  } finally {
    removeEventListener('beforeunload', guard);
    downloadJob = null;
    stored = await storedModels();
  }
}

/** Held by a tab while it opens a model. */
const OPENING_LOCK = 'irodori.opening';

/** Whether a model failed to open last time, ending its tab: its mark is left, and no tab is opening one now. */
async function openingCrashed(): Promise<boolean> {
  if (local.get('irodori.opening') === null) return false;
  try {
    const { held = [] } = (await navigator.locks?.query()) ?? {};
    // Another tab is opening the model as this one starts.
    if (held.some((l) => l.name === OPENING_LOCK)) return false;
  } catch {
    // Without the locks, the mark is taken as it is.
  }
  local.remove('irodori.opening');
  return true;
}

/** Whether memory ran short: the runtime said so, or the worker crashed for it. */
const shortOfMemory = (e: EngineError) => e.code === 'memory' || (e.code === 'crashed' && SHORT_OF_MEMORY.test(e.message));

function modelError(e: EngineError) {
  if (e.code === 'aborted') {
    restingStatus();
    return;
  }
  modelFailed = true;
  if (e.code === 'checksum') tell(el.modelStatus, ['model.verifyFailed']);
  else if (e.code === 'locked') tell(el.modelStatus, ['model.inUse']);
  else if (e.code === 'network' || e.code === 'storage') tell(el.modelStatus, ['model.downloadError', { message: e.message }]);
  else if (shortOfMemory(e)) tell(el.modelStatus, ['output.memory']);
  else tell(el.modelStatus, ['model.error', { message: e.message }]);
  el.modelStatus.dataset.kind = 'error';
}

function applyInfo(info: ModelInfo, file: boolean) {
  el.steps.placeholder = String(info.steps);
  if (info.multithreaded || cores <= 1 || settings.threads <= 1) setNotice('thread', null);
  // A file opened before the page took its isolation, which the service worker gives from the next load on.
  else if (file && mayIsolate()) setNotice('thread', [['model.reloadForThreads']]);
  else setNotice('thread', [['model.singleThread']]);
}

async function loadModel(file?: File, entry = selected()) {
  if (task === 'download') {
    downloadJob?.abort();
    return;
  }
  if (task || generating || unsupported) return;
  // Said before the wait for the service worker, which can take seconds on a first visit.
  if (!file && settings.threads > 1 && mayIsolate()) tell(el.modelStatus, ['model.isolating']);
  if (!file && (await isolate(settings.threads))) {
    try {
      sessionStorage.setItem('irodori.resume', entry.id);
    } catch {
      // The reader presses the button again after the reload.
    }
    tell(el.modelStatus, ['model.isolating']);
    return;
  }
  task = file || stored.get(entry.file)?.verified ? 'open' : 'download';
  const previous = opened;
  opened = null;
  modelFailed = false;
  el.modelStatus.dataset.kind = '';
  updateModel();
  updateGenerate();
  try {
    let source: ModelSource;
    if (file) source = { kind: 'file', file };
    else {
      if (!stored.get(entry.file)?.verified) await downloadModel(entry);
      if (!stored.get(entry.file)?.verified) throw new EngineError('checksum', 'the download is not complete');
      source = { kind: 'opfs', name: entry.file };
    }
    task = 'open';
    updateModel();
    tell(el.modelStatus, ['model.opening']);
    showProgress(el.modelProgress, null);
    // Kept until the model is open: if loading it ends the tab (out of memory on a phone, say), the next visit does
    // not load it by itself again.
    local.set('irodori.opening', '1');
    const opening = engine.open(source, settings.precision, settings.threads);
    // Held while it opens, which tells a tab that starts meanwhile that the mark is this one's, not a crash's.
    void navigator.locks?.request(OPENING_LOCK, () => opening.catch(() => undefined)).catch(() => undefined);
    const info = await opening;
    opened = { id: file ? `file:${file.name}` : entry.id, name: file ? file.name : entry.name, precision: info.precision, threads: info.threads, file: file ?? null };
    settings.autoload = !file;
    saveSettings();
    applyInfo(info, !!file);
    restingStatus();
    if (file) tell(el.modelStatus, ['model.localLoaded', { name: file.name }]);
    tell(el.genStatus, ['output.ready']);
    el.genStatus.dataset.kind = '';
  } catch (e) {
    // A download that failed before the new model was opened leaves the last one open, and it still speaks.
    if (engine.info && previous) opened = previous;
    modelError(errorOf(e));
  } finally {
    local.remove('irodori.opening');
    task = null;
    el.modelProgress.hidden = true;
    updateModel();
    updateGenerate();
    void renderStorage();
  }
}

async function renderStorage() {
  const items: HTMLLIElement[] = [];
  for (const entry of MODELS) {
    const s = stored.get(entry.file);
    if (!s) continue;
    const li = document.createElement('li');
    const label = document.createElement('span');
    say(label, [s.verified ? 'model.savedItem' : 'model.partialItem', { name: entry.name, size: { b: s.size } }]);
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'link';
    say(del, ['model.delete']);
    del.addEventListener('click', async () => {
      if (!confirm(t('model.deleteConfirm', { name: entry.name, size: bytes(s.size) }))) return;
      // The worker holds the file it opened.
      if (opened?.id === entry.id) {
        engine.stop();
        opened = null;
      }
      try {
        await removeModel(entry.file);
      } catch (e) {
        const inUse = e instanceof DOMException && e.name === 'NoModificationAllowedError';
        toast([inUse ? ['model.inUse'] : ['error.generic', { message: errorOf(e).message }]]);
      }
      stored = await storedModels();
      restingStatus();
      updateModel();
      updateGenerate();
      void renderStorage();
    });
    li.append(label, del);
    items.push(li);
  }
  if (items.length === 0) {
    const li = document.createElement('li');
    say(li, ['model.noneSaved']);
    items.push(li);
  }
  el.storageList.replaceChildren(...items);
  const space = await estimate();
  if (space) say(el.storageUsage, ['model.usage', { used: { b: space.usage }, quota: { b: space.quota } }]);
  else say(el.storageUsage);
}

// Text.

function updateCount() {
  say(el.textCount, ['text.count', { n: { n: [...el.text.value].length } }]);
}

let textTimer = 0;
function setupText() {
  const saved = local.get('irodori.text');
  el.text.value = saved ?? SAMPLES.greeting;
  updateCount();
  el.text.addEventListener('input', () => {
    updateCount();
    clearTimeout(textTimer);
    textTimer = window.setTimeout(() => local.set('irodori.text', el.text.value), 300);
  });
  el.text.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      if (!el.generate.disabled) void generate();
    }
  });
  // A sample takes the place of the text as an edit, so that undo brings the reader's own text back.
  document.querySelectorAll<HTMLButtonElement>('[data-sample]').forEach((b) =>
    b.addEventListener('click', () => replaceText(el.text, SAMPLES[b.dataset.sample!] ?? '', 0, el.text.value.length)),
  );
  el.tags.addEventListener('click', (e) => {
    const b = (e.target as Element).closest<HTMLButtonElement>('button');
    if (!b) return;
    if (b.dataset.wrap) wrapTag(el.text, b.dataset.wrap);
    else if (b.dataset.tag) insertTag(el.text, b.dataset.tag, b.dataset.kind === 'delivery');
  });
}

// Voices.

function renderVoices() {
  while (el.voice.options.length > 1) el.voice.remove(1);
  for (const v of voices) el.voice.add(new Option(v.name, String(v.id)));
  el.voice.value = voices.some((v) => String(v.id) === settings.voice) ? settings.voice : 'none';
  updateVoiceButtons();
}

function currentVoice(): VoiceRecord | undefined {
  return voices.find((v) => String(v.id) === el.voice.value);
}

function updateVoiceButtons() {
  const v = currentVoice();
  el.voiceExport.disabled = !v;
  el.voiceDelete.disabled = !v;
  updateModel();
}

async function loadVoices() {
  try {
    voices = await voicesStore.all();
  } catch {
    voices = [];
  }
  renderVoices();
}

async function saveVoice(v: VoiceRecord): Promise<VoiceRecord> {
  try {
    v.id = await voicesStore.put(v);
  } catch {
    v.id ??= -Date.now();
  }
  voices = [...voices.filter((x) => x.id !== v.id), v];
  return v;
}

/** The voice to speak with: a recording is encoded first, once a model is open. */
async function voiceInput(): Promise<VoiceInput | undefined> {
  const v = currentVoice();
  if (!v) return undefined;
  const info = engine.info;
  if (v.kind === 'audio') {
    if (!info) throw new EngineError('internal', t('voice.needModel'));
    const r = await engine.encode(v.data, v.rate ?? 48000, v.normalized !== false);
    Object.assign(v, { kind: 'latent', data: r.latent, length: r.frames, codec: info.codec_sha256, lufs: v.normalized !== false ? info.reference_lufs : undefined });
    delete v.rate;
    await saveVoice(v);
  }
  if (v.kind === 'latent' && info && v.codec && v.codec !== info.codec_sha256) {
    throw new EngineError('voice_model', 'the voice was made with another codec than the model’s');
  }
  return { key: `voice-${v.id}`, kind: v.kind as 'latent' | 'speaker', data: v.data, length: v.length };
}

let pending: { audio: Mono; url: string } | null = null;

function openVoiceDialog(audio: Mono, name: string) {
  const max = engine.info?.reference_max_seconds ?? 120;
  const length = audio.samples.length / audio.rate;
  if (length > max) audio = { samples: audio.samples.slice(0, Math.floor(max * audio.rate)), rate: audio.rate };
  if (pending) URL.revokeObjectURL(pending.url);
  pending = { audio, url: URL.createObjectURL(encodeWav([audio.samples], audio.rate)) };
  el.voicePreview.src = pending.url;
  el.voiceName.value = name.slice(0, 60);
  el.voiceConsent.checked = false;
  el.voiceSave.disabled = true;
  el.voiceDialogStatus.dataset.kind = '';
  if (length > max) say(el.voiceDialogStatus, ['voiceDialog.tooLong', { n: { n: length, d: 1 }, max: { n: max } }]);
  else say(el.voiceDialogStatus);
  el.voiceDialog.showModal();
}

async function saveDialogVoice() {
  if (!pending || !el.voiceConsent.checked) return;
  const { audio } = pending;
  const normalize = el.voiceNormalize.checked;
  const name = el.voiceName.value.trim() || t('voiceDialog.defaultName', { n: voices.length + 1 });
  const seconds = [audio.samples.length / audio.rate];
  el.voiceSave.disabled = true;
  try {
    let v: VoiceRecord;
    const info = engine.info;
    if (info) {
      say(el.voiceDialogStatus, ['voiceDialog.encoding']);
      const r = await engine.encode(audio.samples, audio.rate, normalize);
      v = { name, created: Date.now(), kind: 'latent', data: r.latent, length: r.frames, codec: info.codec_sha256, normalized: normalize, lufs: normalize ? info.reference_lufs : undefined, seconds, rates: [audio.rate] };
    } else {
      v = { name, created: Date.now(), kind: 'audio', data: audio.samples, length: audio.samples.length, rate: audio.rate, normalized: normalize, seconds, rates: [audio.rate] };
    }
    const saved = await saveVoice(v);
    settings.voice = String(saved.id);
    saveSettings();
    renderVoices();
    el.voiceDialog.close();
    toast([['voice.saved', { name }]]);
  } catch (e) {
    el.voiceDialogStatus.dataset.kind = 'error';
    say(el.voiceDialogStatus, ['error.generic', { message: errorOf(e).message }]);
    el.voiceSave.disabled = false;
  }
}

function setupVoices() {
  el.voice.addEventListener('change', () => {
    settings.voice = el.voice.value;
    saveSettings();
    updateVoiceButtons();
  });
  el.voiceUpload.addEventListener('click', () => el.voiceFile.click());
  el.voiceFile.addEventListener('change', async () => {
    const file = el.voiceFile.files?.[0];
    el.voiceFile.value = '';
    if (!file) return;
    try {
      openVoiceDialog(await decodeAudio(file), file.name.replace(/\.[^.]+$/, ''));
    } catch (e) {
      toast([['voiceDialog.decodeFailed', { message: errorOf(e).message }]]);
    }
  });
  el.voiceImport.addEventListener('click', () => el.voiceGguf.click());
  el.voiceGguf.addEventListener('change', async () => {
    const file = el.voiceGguf.files?.[0];
    el.voiceGguf.value = '';
    if (!file) return;
    try {
      const f = readVoiceFile(await file.arrayBuffer());
      const info = engine.info;
      const width = f.kind === 'latent' ? (info?.latent_dim ?? 32) : (info?.speaker_dim ?? 768);
      if (f.width !== width || (info && f.codec && f.codec !== info.codec_sha256)) throw new EngineError('voice_model', 'the voice was made for another model');
      const name = file.name.replace(/(\.voice)?\.gguf$/i, '') || t('voiceDialog.defaultName', { n: voices.length + 1 });
      const v = await saveVoice({ name, created: Date.now(), kind: f.kind, data: f.data, length: f.length, codec: f.codec, normalized: f.normalized, lufs: f.lufs, seconds: f.seconds, rates: f.rates });
      settings.voice = String(v.id);
      saveSettings();
      renderVoices();
      toast([['voice.imported', { name }]]);
    } catch (e) {
      const reason = e instanceof VoiceFileError ? `voice.reason.${e.reason}` : errorOf(e).code === 'voice_model' ? 'voice.otherModel' : 'voice.reason.damaged';
      toast([['voice.importFailed', { reason: { t: reason } }]], undefined, 8000);
    }
  });
  el.voiceExport.addEventListener('click', async () => {
    const v = currentVoice();
    if (!v) return;
    try {
      if (v.kind === 'audio') await voiceInput();
      if (v.kind === 'audio') return;
      const blob = writeVoiceFile({
        kind: v.kind as 'latent' | 'speaker',
        data: v.data,
        length: v.length,
        width: v.kind === 'latent' ? (engine.info?.latent_dim ?? 32) : (engine.info?.speaker_dim ?? 768),
        codec: v.codec ?? engine.info?.codec_sha256 ?? '',
        seconds: v.seconds,
        rates: v.rates,
        normalized: v.normalized,
        lufs: v.lufs,
      });
      saveBlob(blob, `${v.name.replace(/[\\/:*?"<>|]+/g, '_')}.voice.gguf`);
    } catch (e) {
      toast([['error.generic', { message: errorOf(e).message }]]);
    }
  });
  el.voiceDelete.addEventListener('click', async () => {
    const v = currentVoice();
    if (!v || !confirm(t('voice.deleteConfirm', { name: v.name }))) return;
    try {
      if (v.id !== undefined && v.id > 0) await voicesStore.remove(v.id);
    } catch {
      // Gone from the list all the same.
    }
    voices = voices.filter((x) => x !== v);
    void engine.forget(`voice-${v.id}`).catch(() => undefined);
    settings.voice = 'none';
    saveSettings();
    renderVoices();
  });
  el.voiceConsent.addEventListener('change', () => {
    el.voiceSave.disabled = !el.voiceConsent.checked;
  });
  el.voiceSave.addEventListener('click', () => void saveDialogVoice());
  el.voiceDialog.addEventListener('close', () => {
    el.voicePreview.pause();
    if (pending) URL.revokeObjectURL(pending.url);
    pending = null;
    el.voicePreview.removeAttribute('src');
  });
  setupRecorder();
}

function setupRecorder() {
  const recorder = new Recorder();
  let recording = false;
  // While the microphone starts: a second press then started a second capture, and its microphone stayed on.
  let starting = false;
  let timer = 0;
  const MAX = 30;
  const context = el.recordLevel.getContext('2d');
  const levels: number[] = [];
  const label = el.recordToggle.querySelector('span')!;
  const draw = () => {
    if (!context) return;
    const { width, height } = el.recordLevel;
    context.clearRect(0, 0, width, height);
    context.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--primary') || '#5b3df5';
    const bars = Math.floor(width / 4);
    const shown = levels.slice(-bars);
    shown.forEach((v, i) => {
      const h = Math.max(2, Math.min(1, v * 4) * height);
      context.fillRect(i * 4, (height - h) / 2, 3, h);
    });
  };
  const time = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
  const finish = (keep: boolean) => {
    if (!recording) return;
    recording = false;
    clearInterval(timer);
    const audio = recorder.stop();
    say(label, ['record.start']);
    if (!keep) return;
    el.recordDialog.close();
    if (audio.samples.length > audio.rate * 0.5) openVoiceDialog(audio, t('voiceDialog.defaultName', { n: voices.length + 1 }));
  };
  recorder.onLevel = (rms, s) => {
    levels.push(rms);
    if (s >= MAX) finish(true);
  };
  el.voiceRecord.addEventListener('click', () => {
    levels.length = 0;
    draw();
    el.recordTime.textContent = time(0);
    say(el.recordDialog.querySelector<HTMLElement>('.hint')!, ['record.hint']);
    el.recordDialog.showModal();
  });
  el.recordToggle.addEventListener('click', async () => {
    if (starting) return;
    if (recording) {
      finish(true);
      return;
    }
    starting = true;
    try {
      await recorder.start();
    } catch (e) {
      if (!(e instanceof RecordingEnded)) say(el.recordDialog.querySelector<HTMLElement>('.hint')!, ['record.denied', { message: errorOf(e).message }]);
      return;
    } finally {
      starting = false;
    }
    recording = true;
    say(label, ['record.stop']);
    timer = window.setInterval(() => {
      el.recordTime.textContent = time(recorder.seconds);
      draw();
    }, 100);
  });
  el.recordDialog.addEventListener('close', () => {
    // A start still waiting for the microphone ends without it.
    if (starting) recorder.stop();
    finish(false);
  });
}

// Generation.

function updateGenerate() {
  const ready = engine.info !== null && task === null;
  el.generate.disabled = !ready || generating;
  el.cancel.hidden = !generating;
  if (!ready && !generating && !reopen && !el.genStatus.dataset.kind) tell(el.genStatus, ['output.needModel']);
  // A model still open after another failed to load: the prompt to load one no longer holds.
  else if (ready && told.get(el.genStatus) === 'output.needModel') tell(el.genStatus, ['output.ready']);
}

function progressOf(i: number, n: number, within: number) {
  showProgress(el.genProgress, Math.min(1, (i + Math.min(1, within)) / n));
}

async function generate() {
  if (!engine.info || generating || task) return;
  const text = el.text.value.trim();
  if (!text) {
    el.genStatus.dataset.kind = 'error';
    tell(el.genStatus, ['output.empty']);
    return;
  }
  const info = engine.info;
  generating = true;
  // The button pressed goes away while it works: focus goes to Stop, and back when it is done.
  const focused = document.activeElement === el.generate;
  const flag = canThread() ? new Int32Array(new SharedArrayBuffer(4)) : null;
  // Made in the click, which lets it play; where it cannot be made, the speech plays when it is done. The last one
  // stops: the two played over each other, and each kept its audio context.
  lastPlayer?.close();
  let created: StreamPlayer | null = null;
  if (settings.stream) {
    try {
      created = new StreamPlayer(info.sample_rate);
    } catch {
      created = null;
    }
  }
  const player = created;
  lastPlayer = player;
  const run = { flag, stopped: false, player };
  stopping = run;
  el.genStatus.dataset.kind = '';
  updateGenerate();
  updateModel();
  if (focused) el.cancel.focus();
  const seed = settings.seedRandom ? random() : Math.max(0, Math.floor(Number(el.seed.value) || 0));
  el.seed.value = String(seed);
  settings.seed = seed;
  saveSettings();
  const chunks: Chunk[] = settings.split ? splitText(text, settings.pause) : [{ text, pause: 0 }];
  const steps = el.steps.value.trim() ? Math.max(1, Math.min(100, Math.round(Number(el.steps.value)))) : undefined;
  const pieces: Float32Array[] = [];
  const started = performance.now();
  let made = 0;
  let spent = 0;
  let own: string | null = null;
  try {
    tell(el.genStatus, ['output.preparing']);
    showProgress(el.genProgress, 0);
    let voice = await voiceInput();
    for (let i = 0; i < chunks.length; i++) {
      if (run.stopped) throw new EngineError('cancelled', 'stopped');
      const chunk = chunks[i];
      const prefix: Part[] = chunks.length > 1 ? [['output.part', { i: i + 1, n: chunks.length }]] : [];
      // Speech starts at once on a machine that keeps ahead of it; else each chunk plays when it is done.
      const live = player !== null && made > 0 && spent / made < 0.7;
      const part: Float32Array[] = [];
      let decoded = 0;
      let result: SynthesisResult;
      const t0 = performance.now();
      try {
        result = await engine.synthesize(
          {
            text: chunk.text,
            seed: (seed + i) % 2 ** 32,
            voice,
            steps,
            speed: settings.speed,
            instructions: el.instructions.value.trim() || undefined,
            voice_caption: !voice && info.caption ? el.caption.value.trim() || undefined : undefined,
          },
          {
            step: (s, n) => {
              if (run.stopped) return;
              if (s < n) tell(el.genStatus, ...prefix, ['output.step', { step: s + 1, steps: n }]);
              else tell(el.genStatus, ...prefix, ['output.decoding']);
              progressOf(i, chunks.length, (s / n) * 0.6);
            },
            audio: (samples) => {
              if (run.stopped) return;
              part.push(samples);
              decoded += samples.length;
              if (live) player.push(samples, info.sample_rate);
              progressOf(i, chunks.length, 0.6 + 0.4 * (1 - 1 / (1 + decoded / info.sample_rate / 4)));
            },
          },
          flag,
        );
      } catch (e) {
        const err = errorOf(e);
        const long = (err.code === 'out_of_range' && err.option === 'text') || /tokens long/.test(err.message);
        if (long && !run.stopped) {
          const parts = splitAgain(chunk, settings.pause);
          if (parts.length > 1) {
            chunks.splice(i, 1, ...parts);
            toast([['output.tooLong']]);
            i--;
            continue;
          }
        }
        throw err;
      }
      if (run.stopped) throw new EngineError('cancelled', 'stopped');
      // Without a reference the model picks a voice for each chunk: the latent of the first chunk with a second of
      // speech becomes the reference for the rest, so that one voice reads the whole text.
      if (!voice && i < chunks.length - 1 && decoded >= info.sample_rate && result.latent_frames > 0) {
        own = `own-${started}`;
        voice = { key: own, kind: 'latent', data: result.latent, length: result.latent_frames };
      }
      spent += (performance.now() - t0) / 1000;
      made += decoded / info.sample_rate;
      pieces.push(...part);
      if (player && !live) for (const p of part) player.push(p, info.sample_rate);
      if (chunk.pause > 0 && i < chunks.length - 1) {
        const silence = new Float32Array(Math.round(chunk.pause * info.sample_rate));
        pieces.push(silence);
        player?.push(silence, info.sample_rate);
      }
    }
    const wav = encodeWav(pieces, info.sample_rate);
    const total = pieces.reduce((a, p) => a + p.length, 0) / info.sample_rate;
    const elapsed = (performance.now() - started) / 1000;
    showResult(wav, !player);
    if (player) void player.finished().then(() => player.close());
    tell(el.genStatus, ['output.done', { audio: { s: total }, time: { s: elapsed }, rtf: { n: total / Math.max(0.001, elapsed), d: 2 } }]);
    el.genStatus.dataset.kind = 'ok';
    say(el.resultStats, [`${opened?.name ?? info.name} · ${info.precision} · ${info.kernels} · `], ['output.seed', { seed }]);
    await addHistory({ created: Date.now(), text, seconds: total, wav, model: opened?.name ?? info.name, seed });
  } catch (e) {
    const err = errorOf(e);
    player?.close();
    if (err.code === 'cancelled' || run.stopped) {
      el.genStatus.dataset.kind = '';
      tell(el.genStatus, ['output.cancelled']);
    } else {
      el.genStatus.dataset.kind = 'error';
      if (shortOfMemory(err)) tell(el.genStatus, ['output.memory']);
      else if (err.code === 'crashed') tell(el.genStatus, ['output.crashed']);
      else if (err.code === 'voice_model') tell(el.genStatus, ['voice.otherModel']);
      else tell(el.genStatus, ['output.error', { message: err.message }]);
    }
  } finally {
    if (own) void engine.forget(own).catch(() => undefined);
    generating = false;
    stopping = null;
    el.genProgress.hidden = true;
    updateGenerate();
    updateModel();
    if (document.activeElement === el.cancel || (focused && document.activeElement === document.body)) el.generate.focus();
    if (reopen && opened) {
      const was = opened;
      opened = null;
      void loadModel(was.file ?? undefined, was.file ? selected() : modelById(was.id)).finally(() => {
        reopen = false;
        updateGenerate();
      });
    } else reopen = false;
  }
}

function stopGeneration() {
  if (!stopping) return;
  stopping.stopped = true;
  if (stopping.flag) Atomics.store(stopping.flag, 0, 1);
  else {
    // Without shared memory nothing reaches the worker while it speaks: it is ended, and the model opened again.
    reopen = true;
    engine.stop(new EngineError('cancelled', 'stopped'));
  }
  stopping.player?.close();
  tell(el.genStatus, ['output.cancelled']);
}

function saveBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

function showResult(wav: Blob, play: boolean) {
  if (resultUrl) URL.revokeObjectURL(resultUrl);
  resultUrl = URL.createObjectURL(wav);
  const name = `irodori-${stamp(Date.now())}.wav`;
  lastWav = { blob: wav, name };
  el.player.src = resultUrl;
  el.download.href = resultUrl;
  el.download.download = name;
  el.result.hidden = false;
  const file = new File([wav], name, { type: 'audio/wav' });
  el.share.hidden = !(navigator.canShare?.({ files: [file] }) ?? false);
  if (play) void el.player.play().catch(() => undefined);
}

// History.

const historyUrls: string[] = [];

function renderHistory() {
  for (const u of historyUrls.splice(0)) URL.revokeObjectURL(u);
  const items = [...history].sort((a, b) => b.created - a.created).map((h) => {
    const li = document.createElement('li');
    const url = URL.createObjectURL(h.wav);
    historyUrls.push(url);
    const play = document.createElement('button');
    play.type = 'button';
    play.className = 'icon-button';
    play.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 4v16l13-8z"/></svg>';
    sayAttrs(play, { 'aria-label': 'history.play', title: 'history.play' });
    play.addEventListener('click', () => {
      if (resultUrl) URL.revokeObjectURL(resultUrl);
      resultUrl = URL.createObjectURL(h.wav);
      lastWav = { blob: h.wav, name: `irodori-${stamp(h.created)}.wav` };
      el.player.src = resultUrl;
      el.download.href = resultUrl;
      el.download.download = lastWav.name;
      el.result.hidden = false;
      say(el.resultStats, [`${h.model} · `], ['output.seed', { seed: h.seed }]);
      el.history.querySelectorAll('li[aria-current]').forEach((x) => x.removeAttribute('aria-current'));
      li.setAttribute('aria-current', 'true');
      void el.player.play().catch(() => undefined);
    });
    const body = document.createElement('div');
    const text = document.createElement('div');
    text.className = 'text';
    text.lang = 'ja';
    text.textContent = h.text;
    const meta = document.createElement('div');
    meta.className = 'meta';
    say(meta, ['history.item', { duration: { s: h.seconds }, date: { at: h.created } }]);
    body.append(text, meta);
    const tools = document.createElement('div');
    tools.className = 'tools';
    const dl = document.createElement('a');
    dl.className = 'icon-button';
    dl.href = url;
    dl.download = `irodori-${stamp(h.created)}.wav`;
    dl.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v12M7 11l5 5 5-5M4 20h16"/></svg>';
    sayAttrs(dl, { 'aria-label': 'history.download', title: 'history.download' });
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'icon-button';
    del.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/></svg>';
    sayAttrs(del, { 'aria-label': 'history.delete', title: 'history.delete' });
    del.addEventListener('click', async () => {
      try {
        if (h.id !== undefined) await historyStore.remove(h.id);
      } catch {
        // Gone from the list all the same.
      }
      history = history.filter((x) => x !== h);
      renderHistory();
    });
    tools.append(dl, del);
    li.append(play, body, tools);
    return li;
  });
  el.history.replaceChildren(...items);
  el.historyEmpty.hidden = history.length > 0;
  el.historyClear.hidden = history.length === 0;
}

async function loadHistory() {
  try {
    history = await historyStore.all();
  } catch {
    history = [];
  }
  renderHistory();
}

async function addHistory(h: HistoryRecord) {
  try {
    h.id = await historyStore.add(h);
    // The newest 30.
    const old = [...history, h].sort((a, b) => b.created - a.created).slice(30);
    for (const o of old) if (o.id !== undefined) await historyStore.remove(o.id);
    history = [...history, h].filter((x) => !old.includes(x));
  } catch {
    history = [...history, h];
  }
  renderHistory();
}

// Settings controls.

const showSpeed = () => (el.speedOut.value = `${num(settings.speed, 2)}×`);

function setupSettings() {
  el.model.value = settings.model;
  el.precision.value = settings.precision;
  el.threads.max = String(cores);
  el.threads.value = String(settings.threads);
  el.threadsOut.value = String(settings.threads);
  el.seedRandom.checked = settings.seedRandom;
  el.seed.value = String(settings.seed);
  el.speed.value = String(settings.speed);
  showSpeed();
  el.steps.value = settings.steps;
  el.pause.value = String(settings.pause);
  el.split.checked = settings.split;
  el.stream.checked = settings.stream;
  el.instructions.value = settings.instructions;
  el.caption.value = settings.caption;

  const changed = () => {
    saveSettings();
    if (!task) restingStatus();
    updateModel();
  };
  el.model.addEventListener('change', () => {
    settings.model = el.model.value;
    changed();
  });
  el.precision.addEventListener('change', () => {
    settings.precision = el.precision.value as Precision;
    changed();
  });
  el.threads.addEventListener('input', () => {
    settings.threads = Number(el.threads.value);
    el.threadsOut.value = el.threads.value;
    changed();
  });
  el.seedRandom.addEventListener('change', () => {
    settings.seedRandom = el.seedRandom.checked;
    saveSettings();
  });
  el.seed.addEventListener('change', () => {
    settings.seed = Math.max(0, Math.floor(Number(el.seed.value) || 0));
    settings.seedRandom = false;
    el.seedRandom.checked = false;
    saveSettings();
  });
  el.seedDice.addEventListener('click', () => {
    el.seed.value = String(random());
    el.seed.dispatchEvent(new Event('change'));
  });
  el.speed.addEventListener('input', () => {
    settings.speed = Number(el.speed.value);
    showSpeed();
    saveSettings();
  });
  el.steps.addEventListener('change', () => {
    settings.steps = el.steps.value.trim();
    saveSettings();
  });
  el.pause.addEventListener('change', () => {
    settings.pause = Number(el.pause.value);
    saveSettings();
  });
  el.split.addEventListener('change', () => {
    settings.split = el.split.checked;
    saveSettings();
  });
  el.stream.addEventListener('change', () => {
    settings.stream = el.stream.checked;
    saveSettings();
  });
  el.instructions.addEventListener('change', () => {
    settings.instructions = el.instructions.value;
    saveSettings();
  });
  el.caption.addEventListener('change', () => {
    settings.caption = el.caption.value;
    saveSettings();
  });
}

function setupOutput() {
  el.generate.addEventListener('click', () => void generate());
  el.cancel.addEventListener('click', stopGeneration);
  el.share.addEventListener('click', async () => {
    if (!lastWav) return;
    try {
      await navigator.share({ files: [new File([lastWav.blob], lastWav.name, { type: 'audio/wav' })], title: 'Irodori TTS' });
    } catch {
      // Dismissed.
    }
  });
  el.historyClear.addEventListener('click', async () => {
    if (!confirm(t('history.clearConfirm'))) return;
    try {
      await historyStore.clear();
    } catch {
      // Gone from the list all the same.
    }
    history = [];
    renderHistory();
  });
}

function setupModel() {
  el.modelLoad.addEventListener('click', () => void loadModel());
  el.modelLocal.addEventListener('click', () => el.modelFile.click());
  el.modelFile.addEventListener('change', () => {
    const file = el.modelFile.files?.[0];
    el.modelFile.value = '';
    if (file) void loadModel(file);
  });
  engine.onLost = (e) => {
    opened = null;
    modelFailed = true;
    el.modelStatus.dataset.kind = 'error';
    tell(el.modelStatus, [shortOfMemory(e) ? 'output.memory' : 'output.crashed']);
    updateModel();
    updateGenerate();
  };
}

async function main() {
  await loadLang(langOfPath(location.pathname));
  setupTheme();
  setupFullscreen();
  setupLangMenu();
  setupSettings();
  setupText();
  setupVoices();
  setupModel();
  setupOutput();
  checkSupport();
  updateModel();
  updateGenerate();
  stored = await storedModels();
  restingStatus();
  updateModel();
  void renderStorage();
  void loadVoices();
  void loadHistory();
  // One offer of a new version at a time: the later says more, as another tab has taken the version already.
  let offer: HTMLElement | null = null;
  const offerUpdate = (key: string, run: () => void) => {
    offer?.remove();
    offer = toast([[key]], { key: 'toast.updateAction', run });
  };
  registerServiceWorker({
    update: (apply) => offerUpdate('toast.update', apply),
    updated: () => offerUpdate('toast.updated', () => location.reload()),
    offline: () => toast([['toast.offline']]),
  });
  // After the reload that isolation took, or on a return visit, the model opens by itself.
  let resume: string | null = null;
  try {
    resume = sessionStorage.getItem('irodori.resume');
    sessionStorage.removeItem('irodori.resume');
  } catch {
    resume = null;
  }
  const entry = selected();
  const crashed = await openingCrashed();
  if (crashed && resume !== entry.id) setNotice('crashed', [['model.lastFailed']]);
  else if (!unsupported && (resume === entry.id || (settings.autoload && stored.get(entry.file)?.verified))) {
    const start = () => void loadModel();
    if ('requestIdleCallback' in window) requestIdleCallback(start, { timeout: 2000 });
    else setTimeout(start, 500);
  }
}

void main();
