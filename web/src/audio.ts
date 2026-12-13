// Audio in and out: WAVE files as irodori-cpu reads and writes them (src/wav.cpp), other formats through the
// browser's decoder, playback of speech as it arrives, and recording from the microphone.

export interface Mono {
  samples: Float32Array;
  rate: number;
}

/** A WAVE file's samples, its channels averaged, as wav.cpp reads them; null for anything else. */
export function parseWav(buffer: ArrayBuffer): Mono | null {
  const b = new Uint8Array(buffer);
  const v = new DataView(buffer);
  const tag = (at: number) => String.fromCharCode(b[at], b[at + 1], b[at + 2], b[at + 3]);
  if (b.length < 12 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return null;
  let format = 0;
  let bits = 0;
  let channels = 0;
  let rate = 0;
  let data = -1;
  let size = 0;
  for (let at = 12; at + 8 <= b.length; ) {
    const length = v.getUint32(at + 4, true);
    if (at + 8 + length > b.length) {
      // A file cut short: read what its data chunk holds.
      if (tag(at) === 'data') {
        data = at + 8;
        size = b.length - data;
      }
      break;
    }
    if (tag(at) === 'fmt ' && length >= 16) {
      format = v.getUint16(at + 8, true);
      channels = v.getUint16(at + 10, true);
      rate = v.getUint32(at + 12, true);
      bits = v.getUint16(at + 22, true);
      if (format === 0xfffe && length >= 40) format = v.getUint16(at + 32, true);
    } else if (tag(at) === 'data') {
      data = at + 8;
      size = length;
    }
    at += 8 + length + (length & 1);
  }
  const pcm = format === 1 && (bits === 16 || bits === 24 || bits === 32);
  const float = format === 3 && bits === 32;
  if (data < 0 || channels === 0 || rate === 0 || (!pcm && !float)) return null;
  const width = bits / 8;
  const frames = Math.floor(size / width / channels);
  const out = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    let sum = 0;
    for (let c = 0; c < channels; c++) {
      const p = data + (i * channels + c) * width;
      let s: number;
      if (float) s = v.getFloat32(p, true);
      else if (bits === 16) s = v.getInt16(p, true) / 32768;
      else if (bits === 24) s = ((b[p] | (b[p + 1] << 8) | (b[p + 2] << 16)) << 8 >> 8) / 8388608;
      else s = v.getInt32(p, true) / 2147483648;
      if (!Number.isFinite(s)) return null;
      sum = Math.fround(sum + Math.fround(s));
    }
    out[i] = sum / channels;
  }
  return { samples: out, rate };
}

/** 16-bit mono WAVE, rounded as write_wav() rounds. */
export function encodeWav(chunks: Float32Array[], rate: number): Blob {
  const n = chunks.reduce((a, c) => a + c.length, 0);
  const buffer = new ArrayBuffer(44 + n * 2);
  const v = new DataView(buffer);
  const text = (at: number, s: string) => {
    for (let i = 0; i < s.length; i++) v.setUint8(at + i, s.charCodeAt(i));
  };
  text(0, 'RIFF');
  v.setUint32(4, 36 + n * 2, true);
  text(8, 'WAVEfmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  text(36, 'data');
  v.setUint32(40, n * 2, true);
  const pcm = new Int16Array(buffer, 44, n);
  let k = 0;
  for (const c of chunks) {
    for (let i = 0; i < c.length; i++) {
      const s = Math.fround(Math.max(-1, Math.min(1, c[i])) * 32767);
      pcm[k++] = s < 0 ? -Math.round(-s) : Math.round(s);
    }
  }
  return new Blob([buffer], { type: 'audio/wav' });
}

/** A recording as mono samples: WAVE as irodori-cpu reads it, anything else decoded by the browser at 48 kHz. */
export async function decodeAudio(file: Blob): Promise<Mono> {
  const buffer = await file.arrayBuffer();
  const wav = parseWav(buffer);
  if (wav) return wav;
  const context = new OfflineAudioContext(1, 1, 48000);
  const audio = await context.decodeAudioData(buffer);
  const out = new Float32Array(audio.length);
  for (let c = 0; c < audio.numberOfChannels; c++) {
    const ch = audio.getChannelData(c);
    for (let i = 0; i < out.length; i++) out[i] += ch[i] / audio.numberOfChannels;
  }
  // As parseWav refuses them: a float file of NaN, which the browser decodes as it is, made a voice of silence.
  for (let i = 0; i < out.length; i++) if (!Number.isFinite(out[i])) throw new Error('the recording holds values that are not numbers');
  return { samples: out, rate: audio.sampleRate };
}

/** Plays pieces of speech one after another as they come. Make it in a click, which lets it play. */
export class StreamPlayer {
  private context: AudioContext;
  private end = 0;
  private sources = new Set<AudioBufferSourceNode>();
  private closed = false;

  constructor(rate: number) {
    const Context = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    this.context = new Context({ sampleRate: rate, latencyHint: 'playback' });
    void this.context.resume().catch(() => undefined);
  }

  push(samples: Float32Array, rate: number) {
    if (this.closed || samples.length === 0) return;
    const buffer = this.context.createBuffer(1, samples.length, rate);
    buffer.getChannelData(0).set(samples);
    const source = this.context.createBufferSource();
    source.buffer = buffer;
    source.connect(this.context.destination);
    const at = Math.max(this.context.currentTime + 0.06, this.end);
    source.start(at);
    this.end = at + buffer.duration;
    this.sources.add(source);
    source.onended = () => this.sources.delete(source);
  }

  /** Seconds of speech queued and not yet heard. */
  get ahead(): number {
    return Math.max(0, this.end - this.context.currentTime);
  }

  /** Resolves when everything queued has played. */
  async finished(): Promise<void> {
    while (!this.closed && this.ahead > 0) await new Promise((r) => setTimeout(r, Math.min(250, this.ahead * 1000 + 30)));
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    for (const s of this.sources) {
      try {
        s.stop();
      } catch {
        // Already stopped.
      }
    }
    this.sources.clear();
    void this.context.close().catch(() => undefined);
  }
}

/** What Recorder.start() throws where stop() or another start() came before the microphone was ready. */
export class RecordingEnded extends Error {
  constructor() {
    super('a later call ended this recording');
  }
}

const CAPTURE = `class Capture extends AudioWorkletProcessor{process(inputs){const c=inputs[0]&&inputs[0][0];if(c)this.port.postMessage(c.slice(0));return true}}registerProcessor("irodori-capture",Capture)`;

/** Records the microphone as mono samples at the device's rate, reporting each block's level. */
export class Recorder {
  private context: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private node: AudioWorkletNode | null = null;
  private blocks: Float32Array[] = [];
  /** Counts start() and stop() calls, so that a start() still waiting for the microphone knows a later call came. */
  private runs = 0;
  rate = 48000;
  onLevel: ((rms: number, seconds: number) => void) | null = null;

  get seconds(): number {
    return this.blocks.reduce((a, b) => a + b.length, 0) / this.rate;
  }

  /**
   * Starts recording, ending a recording already under way. Throws RecordingEnded where stop() or another start() came
   * before the microphone was ready; that call's stream and context are let go.
   */
  async start(): Promise<void> {
    const run = ++this.runs;
    this.release();
    this.blocks = [];
    const superseded = () => new RecordingEnded();
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });
    if (run !== this.runs) {
      stream.getTracks().forEach((t) => t.stop());
      throw superseded();
    }
    const Context = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    // Kept at once, so that a stop() or start() while the worklet loads lets them go.
    this.stream = stream;
    this.context = new Context();
    const context = this.context;
    this.rate = context.sampleRate;
    const url = URL.createObjectURL(new Blob([CAPTURE], { type: 'text/javascript' }));
    try {
      await context.audioWorklet.addModule(url);
    } finally {
      URL.revokeObjectURL(url);
    }
    if (run !== this.runs) throw superseded();
    const source = context.createMediaStreamSource(stream);
    this.node = new AudioWorkletNode(context, 'irodori-capture', { numberOfInputs: 1, numberOfOutputs: 0, channelCount: 1 });
    let total = 0;
    this.node.port.onmessage = (e: MessageEvent<Float32Array>) => {
      const block = e.data;
      this.blocks.push(block);
      total += block.length;
      let sum = 0;
      for (let i = 0; i < block.length; i++) sum += block[i] * block[i];
      this.onLevel?.(Math.sqrt(sum / Math.max(1, block.length)), total / this.rate);
    };
    source.connect(this.node);
  }

  /** Lets the microphone, the worklet and the context go. */
  private release() {
    if (this.node) {
      this.node.port.onmessage = null;
      this.node.disconnect();
    }
    this.node = null;
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    void this.context?.close().catch(() => undefined);
    this.context = null;
  }

  /** Stops and returns the recording. */
  stop(): Mono {
    this.runs++;
    this.release();
    const n = this.blocks.reduce((a, b) => a + b.length, 0);
    const samples = new Float32Array(n);
    let k = 0;
    for (const b of this.blocks) {
      samples.set(b, k);
      k += b.length;
    }
    this.blocks = [];
    return { samples, rate: this.rate };
  }
}
