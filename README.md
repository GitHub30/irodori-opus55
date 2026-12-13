# Irodori TTS Web

Japanese text-to-speech that runs entirely in your browser: the [Irodori-TTS](https://huggingface.co/Aratako/Irodori-TTS-v5-Small-MF)
v5 models on WebAssembly, through a port of [irodori-cpu](https://github.com/nyosegawa/irodori-cpu). Text, recordings
and generated audio never leave the device.

**→ https://github30.github.io/irodori-opus55/**

ブラウザだけで動く日本語音声合成です。Irodori-TTS v5 を irodori-cpu の WebAssembly 版で動かします。テキストや録音、生成した
音声が端末の外に送られることはありません。

## Features

- Two models: **v5-Small-MF** (4 steps, fast, recommended) and **v5-Small** (40 steps, voice descriptions), as Q8_0 GGUF
  files downloaded once from Hugging Face, checked by SHA-256, and kept in the browser (Origin Private File System) with
  resumable downloads. A `.gguf` file on the device can be opened instead.
- WebAssembly SIMD and threads, int8 or float32 weights, speech played while it is generated, long text split into
  sentences and read in one voice, WAV download and a history kept in the browser.
- Delivery and sound tags (`[calm, measured narration]`, `[breath]`, …), style instructions, seeds, speed and steps.
- Voice cloning from a short recording or an audio file, with `.voice.gguf` import and export compatible with
  irodori-cpu.
- An installable full-screen PWA that works offline; light and dark themes.
- Japanese, English, Chinese, Korean and Vietnamese pages (the browser's language by default), with structured data,
  `hreflang`, a sitemap and [`llms.txt`](https://github30.github.io/irodori-opus55/llms.txt).

Browsers: Chrome and Edge 95+, Firefox 100+, Safari 16.4+. The model needs about 1.3 GB of memory with int8 and 1.7 GB
of storage, so a computer is the best fit.

## How it works

| Path | What it is |
| --- | --- |
| `native/irodori-cpu/` | irodori-cpu 0.1.3, changed for WebAssembly as listed in its [MODIFICATIONS.md](native/irodori-cpu/MODIFICATIONS.md). |
| `native/wasm/` | The browser build: the C API (`api.cpp`), SIMD128 kernels (`kernels-wasm.cpp`), model reading through JavaScript (`js-file.cpp`), `build.sh` and the kernel check `test.sh`. |
| `web/` | The app: Vite and TypeScript without a framework. The runtime runs in a module worker; `scripts/pages.mjs` renders a page per language. |
| `.github/workflows/pages.yml` | Builds the runtime with Emscripten, checks the kernels and the built site, and deploys to GitHub Pages. |

GitHub Pages cannot send the `Cross-Origin-Opener-Policy` and `Cross-Origin-Embedder-Policy` headers that WebAssembly
threads need, so the service worker adds them to the pages it serves: the app reloads once, when a model is first
loaded, to become cross-origin isolated. Without isolation it runs on one thread.

## Development

Needs [Emscripten](https://emscripten.org/) 7.0.5 and Node.js 22.

```bash
source /path/to/emsdk/emsdk_env.sh
native/wasm/test.sh      # check the SIMD kernels against the plain ones
native/wasm/build.sh     # build web/wasm/irodori-{mt,st}.{js,wasm}
cd web
npm ci
npm run dev              # http://localhost:5173/irodori-opus55/
npm run build            # pages, type check, build into web/dist and check its links
npm run preview
```

`npm run images` redraws the icons and social cards, and `node scripts/screenshots.mjs <site URL> [model.gguf]` the
manifest screenshots. To publish elsewhere, set `BASE`, `ORIGIN` and `REPOSITORY` when building (see
`web/scripts/site.mjs`); the workflow takes them from the repository's Pages settings.

## Credits and licenses

- [Irodori-TTS v5-Small-MF](https://huggingface.co/Aratako/Irodori-TTS-v5-Small-MF) and
  [v5-Small](https://huggingface.co/Aratako/Irodori-TTS-v5-Small) by Aratako, and the
  [Semantic-DACVAE-Japanese-32dim](https://huggingface.co/Aratako/Semantic-DACVAE-Japanese-32dim) codec: MIT License.
- [irodori-cpu](https://github.com/nyosegawa/irodori-cpu) by nyosegawa: Apache License 2.0.
- GGUF conversions of the models by [speech.cpp](https://github.com/nyosegawa/speech.cpp), hosted on
  [Hugging Face](https://huggingface.co/sakasegawa).
- This app: Apache License 2.0 ([LICENSE](LICENSE)).

Use voices only with the speaker's consent, and do not use generated speech to deceive.
