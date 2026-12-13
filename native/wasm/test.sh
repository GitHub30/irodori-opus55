#!/usr/bin/env bash
# Checks the WebAssembly kernels against the plain ones (tests/kernels-check.cpp) under Node.js. Needs Emscripten's em++
# and node on PATH; exits non-zero if a kernel is off.
#
# usage: native/wasm/test.sh
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
src="$root/native/irodori-cpu/src"
out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT

em++ -std=c++17 -O2 -msimd128 -fwasm-exceptions -I"$src" \
  "$here"/tests/kernels-check.cpp "$here"/kernels-wasm.cpp "$here"/js-file.cpp \
  "$src"/kernels/plain.cpp "$src"/kernels/dispatch.cpp "$src"/gguf.cpp "$src"/parallel.cpp \
  -sALLOW_MEMORY_GROWTH=1 -sENVIRONMENT=node -o "$out/kernels-check.js"
node "$out/kernels-check.js"
