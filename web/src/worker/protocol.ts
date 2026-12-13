// The messages between the page and the speech worker (tts.worker.ts).

export type Precision = 'int8' | 'f32';

/** A model file: one the worker keeps in the origin private file system, or one the reader opened from the device. */
export type ModelSource = { kind: 'opfs'; name: string } | { kind: 'file'; file: File };

/** What irodori_open() tells of the model it opened. */
export interface ModelInfo {
  name: string;
  sample_rate: number;
  meanflow: boolean;
  caption: boolean;
  style: boolean;
  tags: boolean;
  steps: number;
  kernels: string;
  precision: Precision;
  threads: number;
  codec_sha256: string;
  speaker_dim: number;
  latent_dim: number;
  reference_lufs: number;
  reference_max_seconds: number;
  heap: number;
  /** Whether the worker runs WebAssembly threads. */
  multithreaded: boolean;
}

/** A voice as the synthesis takes it: a reference's latent [length, latent_dim] or a speaker condition [length, speaker_dim]. */
export interface VoiceInput {
  key: string;
  kind: 'latent' | 'speaker';
  data: Float32Array;
  length: number;
}

export interface SynthesisRequest {
  text: string;
  seed: number;
  voice?: VoiceInput;
  steps?: number;
  speed?: number;
  instructions?: string;
  voice_caption?: string;
}

export interface SynthesisResult {
  seed: number;
  samples: number;
  frames: number;
  /** The latent the samples were decoded from, [latent_frames, latent_dim]: a voice can be made of it. */
  latent: Float32Array;
  latent_frames: number;
  text_seconds: number;
  sampling_seconds: number;
  codec_seconds: number;
}

export interface EncodeResult {
  latent: Float32Array;
  frames: number;
  seconds: number;
}

export type ToWorker =
  | { type: 'download'; id: number; name: string; url: string; size: number; sha256: string; threads: number }
  | { type: 'abort'; id: number }
  | { type: 'open'; id: number; source: ModelSource; precision: Precision; threads: number; window: number }
  | { type: 'synthesize'; id: number; request: SynthesisRequest; cancel: Int32Array | null }
  | { type: 'encode'; id: number; samples: Float32Array; rate: number; normalize: boolean }
  | { type: 'forget'; id: number; key: string };

export type Phase = 'download' | 'hash' | 'open';

export type FromWorker =
  | { type: 'progress'; id: number; phase: Phase; done: number; total: number }
  | { type: 'step'; id: number; step: number; steps: number }
  | { type: 'audio'; id: number; samples: Float32Array }
  | { type: 'result'; id: number; value: unknown }
  | { type: 'error'; id: number; error: WorkerError };

/**
 * Codes: the runtime's (cancelled, memory, internal, invalid_argument, out_of_range, unsupported), and the worker's:
 * aborted, network, checksum, storage, crashed.
 */
export interface WorkerError {
  code: string;
  message: string;
  option?: string | null;
}

/** The folder of the origin private file system that holds the models, and a verified model's marker suffix. */
/** A message that says memory ran short: the module's abort ("Cannot enlarge memory"), or an allocation that failed. */
export const SHORT_OF_MEMORY = /allocation|Cannot enlarge|out of memory/i;

export const MODEL_DIR = 'models';
export const VERIFIED = '.ok';
