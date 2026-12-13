// The speech worker: it downloads a model into the origin private file system, opens it with irodori-cpu compiled to
// WebAssembly, and synthesizes. The runtime reads the model file synchronously (a FileSystemSyncAccessHandle, or
// FileReaderSync on a File the reader opened), which only a worker can do. A synthesis blocks this worker; the page
// stops one through a shared flag, which the runtime reads at every step and window.

import { MODEL_DIR, SHORT_OF_MEMORY, VERIFIED, type FromWorker, type ModelInfo, type ModelSource, type SynthesisResult, type ToWorker, type VoiceInput } from './protocol';

declare const __WASM_DIR__: string;

interface HostFile {
  size: number;
  read(offset: number, length: number): Uint8Array;
  close(): void;
}

/** The module irodori-cpu's build exports (native/wasm/api.cpp, js-file.cpp). Pointers are 32-bit, so >>> 0 them. */
interface Irodori {
  _irodori_open(file: number, precision: number, threads: number, window: number): number;
  _irodori_synthesize(json: number): number;
  _irodori_voice_from_latent(latent: number, frames: number): number;
  _irodori_voice_from_speaker(speaker: number, tokens: number): number;
  _irodori_voice_remove(id: number): void;
  _irodori_encode_audio(samples: number, n: number, rate: number, normalize: number, lufs: number): number;
  _irodori_sha256_begin(): void;
  _irodori_sha256_update(data: number, n: number): void;
  _irodori_sha256_end(): number;
  _irodori_alloc(n: number): number;
  _irodori_free(p: number): void;
  UTF8ToString(p: number): string;
  stringToNewUTF8(s: string): number;
  wasmMemory: WebAssembly.Memory;
  irodoriFiles?: HostFile[];
  irodoriStep?: (step: number, steps: number) => void;
  irodoriAudio?: (samples: Float32Array) => void;
  irodoriCancelled?: () => boolean;
}

interface Reply {
  ok: boolean;
  error?: { code: string; option: string | null; message: string };
  [key: string]: unknown;
}

class Failure extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly option: string | null = null,
  ) {
    super(message);
  }
}

let runtime: Irodori | null = null;
let runtimeThreads = 1;
let multithreaded = false;
/** Set once the module trapped: its memory may be anything, so the page starts a new worker. */
let broken = false;
let file: HostFile | null = null;
let model: ModelInfo | null = null;
/** The runtime's voice numbers, by the page's voice keys, for the open model. */
const voices = new Map<string, string>();
const aborts = new Map<number, AbortController>();

const post = (message: FromWorker, transfer: Transferable[] = []) => self.postMessage(message, transfer);

async function make(variant: 'mt' | 'st', pool: number): Promise<Irodori> {
  const url = new URL(`${import.meta.env.BASE_URL}${__WASM_DIR__}irodori-${variant}.js`, self.location.href).href;
  const { default: create } = (await import(/* @vite-ignore */ url)) as { default: (options: object) => Promise<Irodori> };
  // The threads are made before the module runs: a blocked worker cannot start a new one.
  return create({ irodoriPool: pool });
}

async function load(threads: number): Promise<Irodori> {
  if (runtime) return runtime;
  if (self.crossOriginIsolated && typeof SharedArrayBuffer === 'function' && threads > 1) {
    // The threaded module needs its shared memory and its threads; where it cannot have them, or its threads never
    // start (their workers' errors left the module's promise unsettled), it runs on one thread.
    let timer = 0;
    try {
      runtime = await Promise.race([
        make('mt', threads - 1),
        new Promise<never>((_, reject) => {
          timer = self.setTimeout(() => reject(new Error('the threads did not start')), 30000);
        }),
      ]);
      multithreaded = true;
      runtimeThreads = threads;
      return runtime;
    } catch (e) {
      console.warn('irodori: one thread, as the threaded runtime did not start:', e);
    } finally {
      self.clearTimeout(timer);
    }
  }
  runtime = await make('st', 0);
  multithreaded = false;
  runtimeThreads = 1;
  return runtime;
}

function reply(m: Irodori, pointer: number): Reply {
  const r = JSON.parse(m.UTF8ToString(pointer >>> 0)) as Reply;
  if (!r.ok) throw new Failure(r.error?.code ?? 'internal', r.error?.message ?? 'the runtime failed', r.error?.option ?? null);
  return r;
}

function withString<T>(m: Irodori, s: string, fn: (p: number) => T): T {
  const p = m.stringToNewUTF8(s);
  if (!p) throw new Failure('memory', 'out of memory');
  try {
    return fn(p);
  } finally {
    m._irodori_free(p);
  }
}

function alloc(m: Irodori, bytes: number): number {
  const p = m._irodori_alloc(bytes);
  if (!p) throw new Failure('memory', 'out of memory: close other tabs, or choose int8');
  return p;
}

async function modelDir(): Promise<FileSystemDirectoryHandle> {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(MODEL_DIR, { create: true });
}

const pause = () => new Promise((resolve) => setTimeout(resolve, 0));

const isGguf = (b: Uint8Array) => b.length >= 4 && b[0] === 0x47 && b[1] === 0x47 && b[2] === 0x55 && b[3] === 0x46;
const locked = (e: unknown) => e instanceof DOMException && e.name === 'NoModificationAllowedError';

/** Downloads `url` into the model folder, resuming a partial file, and checks its SHA-256 as the bytes arrive. */
async function download(msg: Extract<ToWorker, { type: 'download' }>): Promise<{ sha256: string }> {
  // Made when the message came, so that an abort while it waited behind another task reaches it.
  const controller = aborts.get(msg.id) ?? new AbortController();
  aborts.set(msg.id, controller);
  try {
    if (controller.signal.aborted) throw new Failure('aborted', 'the download was stopped');
    return await fetchModel(msg, controller);
  } finally {
    // A response whose body was left unread, after an error, is let go.
    controller.abort();
    aborts.delete(msg.id);
  }
}

async function fetchModel(msg: Extract<ToWorker, { type: 'download' }>, controller: AbortController): Promise<{ sha256: string }> {
  const m = await load(msg.threads);
  const dir = await modelDir();
  let handle: FileSystemSyncAccessHandle;
  try {
    handle = await (await dir.getFileHandle(msg.name, { create: true })).createSyncAccessHandle();
  } catch (e) {
    // An access handle is exclusive: another tab or window is downloading the model.
    if (locked(e)) throw new Failure('locked', 'another tab or window is using the model');
    throw e;
  }
  const scratchSize = 4 << 20;
  let scratch = 0;
  try {
    scratch = alloc(m, scratchSize);
  } catch (e) {
    handle.close();
    throw e;
  }
  await dir.removeEntry(msg.name + VERIFIED).catch(() => undefined);
  let last = 0;
  const progress = (phase: 'download' | 'hash', done: number, force = false) => {
    const now = performance.now();
    if (!force && now - last < 200) return;
    last = now;
    post({ type: 'progress', id: msg.id, phase, done, total: msg.size });
  };
  const hash = (bytes: Uint8Array) => {
    for (let o = 0; o < bytes.length; o += scratchSize) {
      const n = Math.min(scratchSize, bytes.length - o);
      new Uint8Array(m.wasmMemory.buffer, scratch >>> 0, n).set(bytes.subarray(o, o + n));
      m._irodori_sha256_update(scratch, n);
    }
  };
  try {
    let at = handle.getSize();
    if (at > 0) {
      // A partial download that is not the start of a GGUF file (once a server's error page) starts over.
      const magic = new Uint8Array(4);
      if (at > msg.size || at < 4 || handle.read(magic, { at: 0 }) !== 4 || !isGguf(magic)) {
        handle.truncate(0);
        at = 0;
      }
    }
    m._irodori_sha256_begin();
    // The part an earlier visit downloaded, hashed again.
    const chunk = new Uint8Array(scratchSize);
    for (let o = 0; o < at; o += scratchSize) {
      if (controller.signal.aborted) throw new Failure('aborted', 'the download was stopped');
      const n = Math.min(scratchSize, at - o);
      const view = n === scratchSize ? chunk : chunk.subarray(0, n);
      if (handle.read(view, { at: o }) !== n) throw new Failure('storage', 'the partial download could not be read');
      hash(view);
      progress('hash', o + n);
      if ((o / scratchSize) % 16 === 15) await pause();
    }
    if (at < msg.size) {
      const response = await fetch(msg.url, {
        headers: at > 0 ? { Range: `bytes=${at}-` } : {},
        signal: controller.signal,
        cache: 'no-store',
        credentials: 'omit',
      });
      // A 200 to a resume is the whole file again. It replaces the partial download only if it is as long as the model
      // and starts as a GGUF file does: a page of HTML once took the partial download's place.
      const restart = response.status === 200 && at > 0;
      if (restart) {
        if (Number(response.headers.get('Content-Length') ?? NaN) !== msg.size) throw new Failure('network', 'the server did not resume the download');
      } else if (response.status === 206) {
        const range = /^bytes (\d+)-\d+\/(\d+|\*)$/.exec((response.headers.get('Content-Range') ?? '').trim());
        if (!range || Number(range[1]) !== at || (range[2] !== '*' && Number(range[2]) !== msg.size)) {
          throw new Failure('network', 'the server sent another part of the file');
        }
      } else if (response.status !== 200) {
        throw new Failure('network', `the server answered ${response.status} ${response.statusText}`.trim());
      }
      if (!response.body) throw new Failure('network', 'the response has no body');
      const reader = response.body.getReader();
      // The file's first bytes, held until there are four to check.
      let head: Uint8Array | null = restart || at === 0 ? new Uint8Array(0) : null;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          let bytes = value;
          if (head) {
            bytes = new Uint8Array(head.length + value.length);
            bytes.set(head);
            bytes.set(value, head.length);
            if (bytes.length < 4) {
              head = bytes;
              continue;
            }
            if (!isGguf(bytes)) throw new Failure('network', 'the server did not send the model file');
            head = null;
            if (restart) {
              handle.truncate(0);
              at = 0;
              m._irodori_sha256_begin();
            }
          }
          if (at + bytes.length > msg.size) throw new Failure('network', 'the file is larger than expected');
          if (handle.write(bytes, { at }) !== bytes.length) throw new Failure('storage', 'the browser has no room left for the model');
          hash(bytes);
          at += bytes.length;
          progress('download', at);
        }
      } finally {
        reader.releaseLock();
      }
      handle.flush();
      progress('download', at, true);
    }
    if (at !== msg.size) throw new Failure('network', `the download ended after ${at} of ${msg.size} bytes`);
    const sha256 = m.UTF8ToString(m._irodori_sha256_end() >>> 0);
    if (sha256 !== msg.sha256) {
      handle.truncate(0);
      throw new Failure('checksum', 'the downloaded file is damaged');
    }
    const marker = await (await dir.getFileHandle(msg.name + VERIFIED, { create: true })).createSyncAccessHandle();
    try {
      const bytes = new TextEncoder().encode(sha256);
      marker.truncate(0);
      marker.write(bytes, { at: 0 });
      marker.flush();
    } finally {
      marker.close();
    }
    return { sha256 };
  } catch (e) {
    if (e instanceof DOMException && e.name === 'AbortError') throw new Failure('aborted', 'the download was stopped');
    if (e instanceof DOMException && e.name === 'QuotaExceededError') throw new Failure('storage', 'the browser has no room left for the model');
    if (e instanceof TypeError) throw new Failure('network', e.message);
    throw e;
  } finally {
    m._irodori_free(scratch);
    handle.close();
  }
}

function readFile(f: File): HostFile {
  const reader = new FileReaderSync();
  return {
    size: f.size,
    read: (offset, length) => new Uint8Array(reader.readAsArrayBuffer(f.slice(offset, offset + length))),
    close() {},
  };
}

async function hostFile(source: ModelSource): Promise<HostFile> {
  if (source.kind === 'file') return readFile(source.file);
  const entry = await (await modelDir()).getFileHandle(source.name);
  let handle: FileSystemSyncAccessHandle;
  try {
    handle = await entry.createSyncAccessHandle();
  } catch (e) {
    // Another tab or window has the model open, and an access handle is exclusive: this one reads it as a File.
    if (locked(e)) return readFile(await entry.getFile());
    throw e;
  }
  return {
    size: handle.getSize(),
    read(offset, length) {
      const bytes = new Uint8Array(length);
      const n = handle.read(bytes, { at: offset });
      return n === length ? bytes : bytes.subarray(0, n);
    },
    close: () => handle.close(),
  };
}

async function open(msg: Extract<ToWorker, { type: 'open' }>): Promise<ModelInfo> {
  const m = await load(msg.threads);
  model = null;
  voices.clear();
  file?.close();
  file = null;
  file = await hostFile(msg.source);
  m.irodoriFiles = [file];
  try {
    const threads = Math.max(1, Math.min(msg.threads, runtimeThreads));
    const r = withString(m, msg.precision, (p) => reply(m, m._irodori_open(0, p, threads, msg.window)));
    const { ok: _ok, ...rest } = r;
    model = { ...(rest as unknown as ModelInfo), multithreaded };
    return model;
  } catch (e) {
    file.close();
    file = null;
    throw e;
  }
}

function voiceNumber(m: Irodori, voice: VoiceInput): string {
  const known = voices.get(voice.key);
  if (known) return known;
  if (!model) throw new Failure('internal', 'no model is open');
  const width = voice.kind === 'latent' ? model.latent_dim : model.speaker_dim;
  if (voice.length <= 0 || voice.data.length !== voice.length * width) throw new Failure('invalid_argument', 'the voice does not fit the model', 'voice');
  const p = alloc(m, voice.data.length * 4);
  try {
    new Float32Array(m.wasmMemory.buffer, p >>> 0, voice.data.length).set(voice.data);
    const r = reply(m, voice.kind === 'latent' ? m._irodori_voice_from_latent(p, voice.length) : m._irodori_voice_from_speaker(p, voice.length));
    voices.set(voice.key, String(r.voice));
    return String(r.voice);
  } finally {
    m._irodori_free(p);
  }
}

/** Frees the voice made for a key, if there is one. */
function forget(key: string) {
  const known = voices.get(key);
  if (known === undefined) return;
  voices.delete(key);
  runtime?._irodori_voice_remove(Number(known));
}

function synthesize(msg: Extract<ToWorker, { type: 'synthesize' }>) {
  const m = runtime;
  if (!m || !model) throw new Failure('internal', 'no model is open');
  const q = msg.request;
  const voice = q.voice ? voiceNumber(m, q.voice) : 'none';
  const cancel = msg.cancel;
  m.irodoriStep = (step, steps) => post({ type: 'step', id: msg.id, step, steps });
  m.irodoriAudio = (samples) => post({ type: 'audio', id: msg.id, samples }, [samples.buffer]);
  m.irodoriCancelled = () => cancel !== null && Atomics.load(cancel, 0) !== 0;
  const body: Record<string, string | number> = { text: q.text, voice, seed: q.seed };
  if (q.steps !== undefined) body.steps = q.steps;
  if (q.speed !== undefined && q.speed !== 1) body.speed = q.speed;
  if (q.instructions && model.style) body.instructions = q.instructions;
  if (q.voice_caption && model.caption && voice === 'none') body.voice_caption = q.voice_caption;
  try {
    const { ok: _ok, latent: at, ...result } = withString(m, JSON.stringify(body), (p) => reply(m, m._irodori_synthesize(p)));
    const frames = Number(result.latent_frames) || 0;
    const latent = new Float32Array(m.wasmMemory.buffer, Number(at) >>> 0, frames * model.latent_dim).slice();
    return { ...result, latent } as unknown as SynthesisResult;
  } finally {
    m.irodoriStep = undefined;
    m.irodoriAudio = undefined;
    m.irodoriCancelled = undefined;
  }
}

function encode(msg: Extract<ToWorker, { type: 'encode' }>) {
  const m = runtime;
  if (!m || !model) throw new Failure('internal', 'no model is open');
  const n = msg.samples.length;
  const p = alloc(m, Math.max(1, n) * 4);
  try {
    new Float32Array(m.wasmMemory.buffer, p >>> 0, n).set(msg.samples);
    const r = reply(m, m._irodori_encode_audio(p, n, msg.rate, msg.normalize ? 1 : 0, model.reference_lufs));
    const frames = Number(r.frames);
    const latent = new Float32Array(m.wasmMemory.buffer, Number(r.pointer), frames * model.latent_dim).slice();
    return { latent, frames, seconds: Number(r.seconds) };
  } finally {
    m._irodori_free(p);
  }
}

async function handle(msg: ToWorker): Promise<void> {
  if (msg.type === 'abort') return;
  try {
    if (broken) throw new Failure('crashed', 'the speech engine stopped');
    let value: unknown;
    const transfer: Transferable[] = [];
    if (msg.type === 'download') value = await download(msg);
    else if (msg.type === 'open') value = await open(msg);
    else if (msg.type === 'forget') forget(msg.key);
    else if (msg.type === 'synthesize') {
      const r = synthesize(msg);
      transfer.push(r.latent.buffer);
      value = r;
    } else {
      const r = encode(msg);
      transfer.push(r.latent.buffer);
      value = r;
    }
    post({ type: 'result', id: msg.id, value }, transfer);
  } catch (e) {
    if (e instanceof Failure) {
      post({ type: 'error', id: msg.id, error: { code: e.code, message: e.message, option: e.option } });
      return;
    }
    // A trap, or the module's abort(): nothing it holds can be trusted now, and the page needs a new worker. It is a
    // crash whatever it says, "memory access out of bounds" among them; the page tells memory running short by the
    // message. Short of memory outside the module, it goes on.
    const wasm = e instanceof WebAssembly.RuntimeError || (e instanceof Error && /^Aborted\(/.test(e.message));
    if (wasm) broken = true;
    const message = e instanceof Error ? e.message : String(e);
    const code = wasm ? 'crashed' : SHORT_OF_MEMORY.test(message) ? 'memory' : 'internal';
    post({ type: 'error', id: msg.id, error: { code, message } });
  }
}

// One task at a time, in order; an abort goes straight to its download.
let queue = Promise.resolve();
self.onmessage = (event: MessageEvent<ToWorker>) => {
  const msg = event.data;
  if (msg.type === 'abort') {
    aborts.get(msg.id)?.abort();
    return;
  }
  if (msg.type === 'download') aborts.set(msg.id, new AbortController());
  // handle() answers every message; should posting its answer throw, the tasks after it still run.
  queue = queue.then(() => handle(msg)).catch((e: unknown) => console.error(e));
};
