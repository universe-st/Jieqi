#!/usr/bin/env bash
#
# Builds the single-threaded PikaJieQi WebAssembly engine into public/pikajieqi/.
#
#   ./scripts/build-pikajieqi-wasm.sh            # uses `em++` from PATH (or $EMSDK)
#   EMXX=/path/to/em++ ./scripts/build-pikajieqi-wasm.sh
#
# Source: vendor/pikajieqi/src — Pikafish's `jieqi_old` branch at 23b9466, plus
#   * public/pikajieqi/pikajieqi-source.patch (brianhliou's WASM entry points + two engine fixes), and
#   * a small single-threaded Emscripten patch to thread.cpp / thread_win32_osx.h.
# No pthreads → no SharedArrayBuffer / cross-origin isolation requirement, so the engine loads in a
# plain Android WebView. The generated files are committed, so normal app builds do not need Emscripten.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="${PIKAJIEQI_SRC:-$ROOT/vendor/pikajieqi/src}"
OUT="${1:-$ROOT/public/pikajieqi}"

if [[ -z "${EMXX:-}" ]]; then
  if ! command -v em++ >/dev/null 2>&1 && [[ -n "${EMSDK:-}" && -f "$EMSDK/emsdk_env.sh" ]]; then
    # shellcheck disable=SC1090
    source "$EMSDK/emsdk_env.sh" >/dev/null
  fi
  EMXX="$(command -v em++ || true)"
fi
if [[ -z "$EMXX" || ! -x "$EMXX" ]]; then
  echo "error: em++ not found. Activate emsdk (e.g. source ~/emsdk/emsdk_env.sh) or set EMXX." >&2
  exit 1
fi

mkdir -p "$OUT"
sources=(
  benchmark.cpp bitboard.cpp evaluate.cpp main.cpp material.cpp misc.cpp
  movegen.cpp movepick.cpp position.cpp psqt.cpp search.cpp thread.cpp
  timeman.cpp tt.cpp uci.cpp ucioption.cpp tune.cpp
  nnue/evaluate_nnue.cpp nnue/features/half_ka_v2_hm.cpp compression/zip.cpp
)
paths=()
for f in "${sources[@]}"; do paths+=("$SRC/$f"); done

"$EMXX" "${paths[@]}" \
  -I"$SRC" \
  -std=c++17 \
  -O3 \
  -DNDEBUG \
  -DIS_64BIT \
  -DNO_PREFETCH \
  -msimd128 \
  -fno-exceptions \
  -sWASM=1 \
  -sMODULARIZE=1 \
  -sEXPORT_NAME=PikaJieQi \
  -sENVIRONMENT=web,worker \
  -sEXPORTED_FUNCTIONS=_pikajieqi_initialize,_pikajieqi_command,_malloc,_free \
  -sEXPORTED_RUNTIME_METHODS=cwrap \
  -sINITIAL_MEMORY=64MB \
  -sALLOW_MEMORY_GROWTH=1 \
  -sSTACK_SIZE=3MB \
  -sNO_EXIT_RUNTIME=1 \
  -o "$OUT/pikajieqi.js"

cp "$ROOT/public/pikajieqi/COPYING.txt" "$OUT/COPYING.txt" 2>/dev/null || true
ls -la "$OUT/pikajieqi.js" "$OUT/pikajieqi.wasm"
