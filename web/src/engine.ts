// The page's side of the speech worker: requests as promises, and a new worker when the old one cannot serve.

import type {
  EncodeResult,
  FromWorker,
  ModelInfo,
  ModelSource,
  Phase,
  Precision,
  SynthesisRequest,
  SynthesisResult,
  ToWorker,
  WorkerError,
} from './worker/protocol';

export class EngineError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly option: string | null = null,
  ) {
    super(message);
  }
}

interface Pending {
  resolve(value: unknown): void;
  reject(error: EngineError): void;
  progress?: (phase: Phase, done: number, total: number) => void;
  step?: (step: number, steps: number) => void;
  audio?: (samples: Float32Array) => void;
}

/** Whether this page may run WebAssembly threads: it must be cross-origin isolated. */
export const canThread = () => globalThis.crossOriginIsolated === true && typeof SharedArrayBuffer === 'function';

export class Engine {
  private worker: Worker | null = null;
  /** The threads the worker's runtime was made for; 0 until it has one. */
  private threads = 0;
  private next = 1;
  private pending = new Map<number, Pending>();
  /** The open model, or null. */
  info: ModelInfo | null = null;
  /** Called when the worker stopped and took the open model with it. */
  onLost: ((error: EngineError) => void) | null = null;

  private ensure(threads: number): Worker {
    const want = canThread() ? Math.max(1, threads) : 1;
    // A runtime's threads are made with it, so more of them need a new worker.
    if (this.worker && this.threads !== 0 && want > this.threads) this.stop();
    if (!this.worker) {
      const worker = new Worker(new URL('./worker/tts.worker.ts', import.meta.url), { type: 'module', name: 'irodori-tts' });
      worker.onmessage = (event: MessageEvent<FromWorker>) => this.receive(event.data);
      worker.onerror = (event) => {
        event.preventDefault();
        this.lose(new EngineError('crashed', event.message || 'the speech engine stopped'));
      };
      this.worker = worker;
      this.threads = 0;
    }
    if (this.threads === 0) this.threads = want;
    return this.worker;
  }

  private receive(msg: FromWorker) {
    const p = this.pending.get(msg.id);
    if (!p) return;
    switch (msg.type) {
      case 'progress':
        p.progress?.(msg.phase, msg.done, msg.total);
        break;
      case 'step':
        p.step?.(msg.step, msg.steps);
        break;
      case 'audio':
        p.audio?.(msg.samples);
        break;
      case 'result':
        this.pending.delete(msg.id);
        p.resolve(msg.value);
        break;
      case 'error': {
        this.pending.delete(msg.id);
        const error = toError(msg.error);
        p.reject(error);
        if (error.code === 'crashed') this.lose(error);
        break;
      }
    }
  }

  private request<T>(msg: ToWorker, threads: number, handlers: Omit<Pending, 'resolve' | 'reject'> = {}, transfer: Transferable[] = []): Promise<T> {
    const worker = this.ensure(threads);
    return new Promise<T>((resolve, reject) => {
      this.pending.set(msg.id, { resolve: resolve as (v: unknown) => void, reject, ...handlers });
      worker.postMessage(msg, transfer);
    });
  }

  /** Stops the worker and fails what it was doing. */
  stop(reason = new EngineError('aborted', 'stopped')) {
    this.worker?.terminate();
    this.worker = null;
    this.threads = 0;
    this.info = null;
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const p of pending) p.reject(reason);
  }

  private lose(error: EngineError) {
    const had = this.info !== null;
    this.stop(error);
    if (had) this.onLost?.(error);
  }

  download(
    file: { name: string; url: string; size: number; sha256: string },
    threads: number,
    progress: (phase: Phase, done: number, total: number) => void,
  ): { done: Promise<void>; abort(): void } {
    const id = this.next++;
    const done = this.request<void>({ type: 'download', id, ...file, threads }, threads, { progress });
    return { done, abort: () => this.worker?.postMessage({ type: 'abort', id } satisfies ToWorker) };
  }

  async open(source: ModelSource, precision: Precision, threads: number, window = 128): Promise<ModelInfo> {
    this.info = null;
    const id = this.next++;
    this.info = await this.request<ModelInfo>({ type: 'open', id, source, precision, threads, window }, threads);
    return this.info;
  }

  synthesize(
    request: SynthesisRequest,
    handlers: { step?: (step: number, steps: number) => void; audio?: (samples: Float32Array) => void },
    cancel: Int32Array | null,
  ): Promise<SynthesisResult> {
    const id = this.next++;
    return this.request<SynthesisResult>({ type: 'synthesize', id, request, cancel }, this.threads || 1, handlers);
  }

  /** Frees the voice the worker made for a key; there is nothing to free without a worker. */
  forget(key: string): Promise<void> {
    if (!this.worker) return Promise.resolve();
    const id = this.next++;
    return this.request<void>({ type: 'forget', id, key }, this.threads || 1);
  }

  encode(samples: Float32Array, rate: number, normalize: boolean): Promise<EncodeResult> {
    const id = this.next++;
    return this.request<EncodeResult>({ type: 'encode', id, samples, rate, normalize }, this.threads || 1);
  }
}

function toError(e: WorkerError): EngineError {
  return new EngineError(e.code, e.message, e.option ?? null);
}
