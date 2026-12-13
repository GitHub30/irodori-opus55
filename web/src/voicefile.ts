// Voice files (.voice.gguf) as irodori-cpu and speech.cpp read and write them: a GGUF with a reference's codec latent
// (source "references", tensor "latent" [32, frames]) or a speaker condition (source "embedding", tensor "speaker").

export interface VoiceFile {
  kind: 'latent' | 'speaker';
  data: Float32Array;
  /** Frames of the latent, or tokens of the speaker condition. */
  length: number;
  width: number;
  codec: string;
  seconds?: number[];
  rates?: number[];
  normalized?: boolean;
  lufs?: number;
}

type Value = number | bigint | boolean | string | Value[];

/** What is wrong with a voice file: `reason` names it for the reader (voice.reason.*), the message for a developer. */
export class VoiceFileError extends Error {
  constructor(
    readonly reason: 'notGguf' | 'version' | 'damaged' | 'notVoice',
    message: string,
  ) {
    super(message);
  }
}

/** Reads a voice file; throws a VoiceFileError that says what is wrong with it. */
export function readVoiceFile(buffer: ArrayBuffer): VoiceFile {
  const v = new DataView(buffer);
  let at = 0;
  const damaged = (message: string) => new VoiceFileError('damaged', message);
  const need = (n: number) => {
    if (at + n > buffer.byteLength) throw damaged('the file ends too soon');
  };
  const u32 = () => (need(4), (at += 4), v.getUint32(at - 4, true));
  const u64 = () => {
    need(8);
    at += 8;
    const n = v.getBigUint64(at - 8, true);
    if (n > BigInt(Number.MAX_SAFE_INTEGER)) throw damaged('a count of the file is too large');
    return Number(n);
  };
  const str = () => {
    const n = u64();
    need(n);
    at += n;
    return new TextDecoder().decode(new Uint8Array(buffer, at - n, n));
  };
  const scalar = (type: number): Value => {
    switch (type) {
      case 0: return (need(1), (at += 1), v.getUint8(at - 1));
      case 1: return (need(1), (at += 1), v.getInt8(at - 1));
      case 2: return (need(2), (at += 2), v.getUint16(at - 2, true));
      case 3: return (need(2), (at += 2), v.getInt16(at - 2, true));
      case 4: return u32();
      case 5: return (need(4), (at += 4), v.getInt32(at - 4, true));
      case 6: return (need(4), (at += 4), v.getFloat32(at - 4, true));
      case 7: return (need(1), (at += 1), v.getUint8(at - 1) !== 0);
      case 8: return str();
      case 9: {
        const inner = u32();
        const n = u64();
        if (n > 1 << 20) throw damaged('an array of the file is too long');
        return Array.from({ length: n }, () => scalar(inner));
      }
      case 10: return (need(8), (at += 8), v.getBigUint64(at - 8, true));
      case 11: return (need(8), (at += 8), v.getBigInt64(at - 8, true));
      case 12: return (need(8), (at += 8), v.getFloat64(at - 8, true));
      default: throw damaged(`the file has a value of unknown type ${type}`);
    }
  };
  need(4);
  if (new TextDecoder().decode(new Uint8Array(buffer, 0, 4)) !== 'GGUF') throw new VoiceFileError('notGguf', 'it is not a GGUF file');
  at = 4;
  const version = u32();
  if (version < 2 || version > 3) throw new VoiceFileError('version', `GGUF version ${version} is not supported`);
  const tensors = u64();
  const count = u64();
  const kv = new Map<string, Value>();
  for (let i = 0; i < count; i++) {
    const key = str();
    kv.set(key, scalar(u32()));
  }
  const infos = new Map<string, { dims: number[]; type: number; offset: number }>();
  for (let i = 0; i < tensors; i++) {
    const name = str();
    const n = u32();
    if (n > 4) throw damaged('a tensor of the file has too many dimensions');
    const dims = Array.from({ length: n }, () => u64());
    const type = u32();
    infos.set(name, { dims, type, offset: u64() });
  }
  // A positive power of two, as ggml takes it: -16 and 0.5 were taken, and the tensor read from another place.
  const alignment = Number(kv.get('general.alignment') ?? 32);
  if (!Number.isInteger(alignment) || alignment < 1 || alignment > 2 ** 30 || (alignment & (alignment - 1)) !== 0) {
    throw damaged('its alignment is not a power of two');
  }
  const data = Math.ceil(at / alignment) * alignment;
  const notVoice = (message: string) => new VoiceFileError('notVoice', message);
  if (kv.get('general.architecture') !== 'irodori-tts-voice') throw notVoice('it is not an Irodori-TTS voice file');
  const source = kv.get('irodori-tts-voice.source');
  const kind = source === 'embedding' ? 'speaker' : source === 'references' ? 'latent' : null;
  if (!kind) throw notVoice(`its source ${String(source)} is unknown`);
  const info = infos.get(kind);
  if (!info || info.dims.length !== 2) throw notVoice(`it has no ${kind} tensor`);
  if (info.type !== 0) throw notVoice(`its ${kind} tensor is not F32`);
  const [width, length] = info.dims;
  const bytes = width * length * 4;
  if (length <= 0 || width <= 0 || data + info.offset + bytes > buffer.byteLength) throw damaged('its tensor runs past the end of the file');
  const out = new Float32Array(buffer.slice(data + info.offset, data + info.offset + bytes));
  // A voice of NaN or infinities spoke silence, which was reported as speech.
  if (!out.every(Number.isFinite)) throw damaged('its values are not all numbers');
  const numbers = (k: string) => {
    const x = kv.get(k);
    return Array.isArray(x) ? x.map(Number) : undefined;
  };
  const lufs = kv.get('irodori-tts-voice.lufs');
  return {
    kind,
    data: out,
    length,
    width,
    codec: String(kv.get('irodori-tts-voice.codec_sha256') ?? ''),
    seconds: numbers('irodori-tts-voice.references.seconds'),
    rates: numbers('irodori-tts-voice.references.sample_rates'),
    normalized: kv.get('irodori-tts-voice.normalized') === true,
    lufs: typeof lufs === 'number' ? lufs : undefined,
  };
}

/** A voice file, byte for byte as voice-file.cpp's GgufWriter (ggml's writer) writes one. */
export function writeVoiceFile(voice: VoiceFile): Blob {
  const kvs: Uint8Array[] = [];
  let count = 0;
  const enc = new TextEncoder();
  const bytes = (n: number, fill: (v: DataView) => void) => {
    const b = new Uint8Array(n);
    fill(new DataView(b.buffer));
    kvs.push(b);
  };
  const putString = (s: string) => {
    const e = enc.encode(s);
    bytes(8, (v) => v.setBigUint64(0, BigInt(e.length), true));
    kvs.push(e);
  };
  const key = (k: string, type: number) => {
    putString(k);
    bytes(4, (v) => v.setUint32(0, type, true));
    count++;
  };
  const str = (k: string, s: string) => (key(k, 8), putString(s));
  const u32 = (k: string, n: number) => (key(k, 4), bytes(4, (v) => v.setUint32(0, n, true)));
  const f32 = (k: string, n: number) => (key(k, 6), bytes(4, (v) => v.setFloat32(0, n, true)));
  const bool = (k: string, b: boolean) => (key(k, 7), bytes(1, (v) => v.setInt8(0, b ? 1 : 0)));
  const array = (k: string, type: 5 | 6, xs: number[]) => {
    key(k, 9);
    bytes(12, (v) => {
      v.setUint32(0, type, true);
      v.setBigUint64(4, BigInt(xs.length), true);
    });
    bytes(xs.length * 4, (v) => xs.forEach((x, i) => (type === 5 ? v.setInt32(i * 4, x, true) : v.setFloat32(i * 4, x, true))));
  };
  str('general.architecture', 'irodori-tts-voice');
  u32('speech.layout', 2);
  str('speech.requires', '0.8.0');
  str('irodori-tts-voice.source', voice.kind === 'latent' ? 'references' : 'embedding');
  str('irodori-tts-voice.codec_sha256', voice.codec);
  if (voice.kind === 'latent') {
    array('irodori-tts-voice.references.seconds', 6, voice.seconds ?? []);
    array('irodori-tts-voice.references.sample_rates', 5, voice.rates ?? []);
    bool('irodori-tts-voice.normalized', voice.normalized === true);
    if (voice.normalized && voice.lufs !== undefined) f32('irodori-tts-voice.lufs', voice.lufs);
  }
  str('irodori-tts-voice.device_kind', 'cpu');
  const name = enc.encode(voice.kind);
  const head = new Uint8Array(24);
  const hv = new DataView(head.buffer);
  head.set(enc.encode('GGUF'), 0);
  hv.setUint32(4, 3, true);
  hv.setBigInt64(8, 1n, true);
  hv.setBigInt64(16, BigInt(count), true);
  const tensor = new Uint8Array(8 + name.length + 4 + 16 + 4 + 8);
  const tv = new DataView(tensor.buffer);
  tv.setBigUint64(0, BigInt(name.length), true);
  tensor.set(name, 8);
  const o = 8 + name.length;
  tv.setUint32(o, 2, true);
  tv.setBigInt64(o + 4, BigInt(voice.width), true);
  tv.setBigInt64(o + 12, BigInt(voice.length), true);
  tv.setUint32(o + 20, 0, true);
  tv.setBigUint64(o + 24, 0n, true);
  const size = head.length + kvs.reduce((a, b) => a + b.length, 0) + tensor.length;
  const pad1 = new Uint8Array((32 - (size % 32)) % 32);
  const payload = new Uint8Array(voice.data.buffer.slice(voice.data.byteOffset, voice.data.byteOffset + voice.data.byteLength));
  const pad2 = new Uint8Array((32 - (payload.length % 32)) % 32);
  return new Blob([head, ...kvs, tensor, pad1, payload, pad2] as BlobPart[], { type: 'application/octet-stream' });
}
