# Changes to irodori-cpu in irodori-web

`src/`, `tools/sha256.*` and `LICENSE` are [nyosegawa/irodori-cpu](https://github.com/nyosegawa/irodori-cpu) at
commit `0a6682ba966c2331b38c477e4624da4b025a5b9c` (0.1.3, Apache License 2.0), changed as below for WebAssembly. Each
change is marked `irodori-web` where it is made; the native build behaves as before.

- `src/kernels/avx512*.cpp` and `src/kernels/avx512.h` are left out; `native/wasm/kernels-wasm.cpp` is the WebAssembly
  SIMD128 set in their place.
- `src/gguf.h`, `src/gguf.cpp`: in WebAssembly a model is the host's file `js:N`, its header read at once and each
  tensor when it is first asked for; `drop(name)` frees a tensor once its weights are packed and `release()` frees the
  large ones read, since nothing is mapped. `info(name)` gives a tensor's shape without reading it.
- `src/linear.cpp`, `src/codec.cpp`, `src/encoder.cpp`: a weight's file bytes are dropped once it is packed.
- `src/text-encoder.cpp`: the shapes of the embeddings and projectors are checked without reading them.
- `src/kernels.h`, `src/kernels/dispatch.cpp`, `src/kernels/plain.cpp`: the Q8 format (a Q8_0 weight's own blocks,
  multiplied as float32 at f32), the WebAssembly kernels' selection, and no BF16 in WebAssembly.
- `src/progress.h` (new), `src/sampler.cpp`, `src/synthesizer.cpp`, `src/codec.h`, `src/codec.cpp`: hooks for each
  sampler step and each part of the audio, through which a synthesis reports its progress and is stopped, and the
  codec's decode in windows of the latent with its reach on each side, which gives the same samples in bounded memory.
- `src/synthesizer.h`, `src/synthesizer.cpp`: a synthesis's result also holds the latent that its samples were decoded
  from, of which the page makes the voice for the rest of a long text, rather than encoding the speech again.
