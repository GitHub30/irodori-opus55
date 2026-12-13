// The models the app downloads: speech.cpp's GGUF conversions on Hugging Face, pinned to a revision and a checksum.

export interface ModelEntry {
  id: string;
  /** The dictionary key of its name in the model menu. */
  label: string;
  name: string;
  file: string;
  url: string;
  size: number;
  sha256: string;
}

const hf = (repo: string, revision: string, file: string) => `https://huggingface.co/${repo}/resolve/${revision}/${file}`;

export const MODELS: ModelEntry[] = [
  {
    id: 'mf-q8',
    label: 'model.mf',
    name: 'Irodori-TTS v5-Small-MF',
    file: 'Irodori-TTS-1.3B-MF-v5-Q8_0.gguf',
    url: hf('sakasegawa/Irodori-TTS-v5-Small-MF-GGUF', '6b7f6db8ff613a2c176af66abca74abef3164246', 'Irodori-TTS-1.3B-MF-v5-Q8_0.gguf'),
    size: 1647491296,
    sha256: '4f490910588f6ca63165a397c822f7435d438830bbcbb68b36682c96b163d507',
  },
  {
    id: 'small-q8',
    label: 'model.small',
    name: 'Irodori-TTS v5-Small',
    file: 'Irodori-TTS-1.3B-v5-Q8_0.gguf',
    url: hf('sakasegawa/Irodori-TTS-v5-Small-GGUF', '2ee8d8a2446038ea34ef09d55f5c0ad51251af33', 'Irodori-TTS-1.3B-v5-Q8_0.gguf'),
    size: 1658369632,
    sha256: 'b7e32a22df96c0de6c720b8f1fefcb44e4f4f2660e8e55d1ca310e703ac6cda7',
  },
];

export const modelById = (id: string) => MODELS.find((m) => m.id === id) ?? MODELS[0];
