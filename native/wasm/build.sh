#!/usr/bin/env bash
# Builds irodori-cpu for the browser: irodori-mt (WebAssembly threads, for a cross-origin isolated page) and irodori-st
# (one thread), each a JavaScript module and its .wasm, into web/wasm/, where the web build takes them. Needs
# Emscripten's em++ on PATH.
#
# usage: native/wasm/build.sh [out-dir]
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
out="${1:-$root/web/wasm}"
src="$root/native/irodori-cpu/src"
mkdir -p "$out"

sources=(
  "$src"/codec.cpp "$src"/dit.cpp "$src"/duration.cpp "$src"/encoder.cpp "$src"/gguf.cpp "$src"/json.cpp
  "$src"/linear.cpp "$src"/loudness.cpp "$src"/options.cpp "$src"/parallel.cpp "$src"/resample.cpp "$src"/sampler.cpp
  "$src"/speaker.cpp "$src"/stages.cpp "$src"/synthesizer.cpp "$src"/text-encoder.cpp "$src"/text-normalizer.cpp
  "$src"/tokenizer.cpp "$src"/unicode.cpp "$src"/voice-file.cpp "$src"/wav.cpp
  "$src"/kernels/dispatch.cpp "$src"/kernels/plain.cpp
  "$root"/native/irodori-cpu/tools/sha256.cpp
  "$here"/kernels-wasm.cpp "$here"/api.cpp "$here"/js-file.cpp
)

exported=_irodori_open,_irodori_synthesize,_irodori_voice_from_latent,_irodori_voice_from_speaker,_irodori_voice_remove
exported+=,_irodori_encode_audio,_irodori_sha256_begin,_irodori_sha256_update,_irodori_sha256_end,_irodori_alloc
exported+=,_irodori_free,_irodori_heap_size

cflags=(-std=c++17 -O3 -DNDEBUG -msimd128 -fwasm-exceptions -I"$src")
lflags=(
  -O3 -msimd128 -fwasm-exceptions
  -sMODULARIZE=1 -sEXPORT_ES6=1 -sEXPORT_NAME=createIrodori -sENVIRONMENT=web,worker,node
  -sALLOW_MEMORY_GROWTH=1 -sMAXIMUM_MEMORY=4GB -sINITIAL_MEMORY=64MB -sSTACK_SIZE=1MB
  -sFILESYSTEM=0 -sEXPORTED_FUNCTIONS="$exported" -sEXPORTED_RUNTIME_METHODS=UTF8ToString,stringToNewUTF8,wasmMemory
)

# build name "compile flags" link flags...
build() {
  local name="$1" extra="$2"; shift 2
  local objs=() dir="$here/obj/$name"
  mkdir -p "$dir"
  for s in "${sources[@]}"; do
    local o="$dir/$(basename "${s%.cpp}").o"
    objs+=("$o")
    if [[ ! -f "$o" || "$s" -nt "$o" || "$0" -nt "$o" ]] || find "$src" "$here" "$root/native/irodori-cpu/tools" -name '*.h' -newer "$o" | grep -q .; then
      # The old object goes first: the last jobs' statuses reach only the final wait, which ignores them, so a failed
      # compile would otherwise link the object of the last good one.
      rm -f "$o"
      # shellcheck disable=SC2086
      em++ -c "${cflags[@]}" $extra "$s" -o "$o" &
      while [[ $(jobs -r | wc -l) -ge "${JOBS:-4}" ]]; do wait -n; done
    fi
  done
  wait
  # shellcheck disable=SC2086
  em++ "${lflags[@]}" $extra "$@" "${objs[@]}" -o "$out/$name.js"
}

build irodori-mt -pthread -sPTHREAD_POOL_SIZE="Module['irodoriPool']||0" -sPTHREAD_POOL_SIZE_STRICT=2 -sDEFAULT_PTHREAD_STACK_SIZE=1MB
build irodori-st ""
ls -la "$out"
