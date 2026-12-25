#!/usr/bin/env bash
set -euo pipefail

if [ "$#" -lt 1 ]; then
  echo "Usage: $0 <input-f16.gguf> [output-dir] [calibration-corpus.txt]" >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
INPUT_GGUF="$1"
OUT_DIR="${2:-${SCRIPT_DIR}/artifacts/quants}"
CALIB_FILE="${3:-${SCRIPT_DIR}/calibration_corpus.txt}"

if [ ! -f "$INPUT_GGUF" ]; then
  echo "Missing input GGUF: $INPUT_GGUF" >&2
  exit 1
fi
if [ ! -f "$CALIB_FILE" ]; then
  echo "Missing calibration corpus: $CALIB_FILE" >&2
  exit 1
fi

LLAMA_QUANTIZE="${LLAMA_QUANTIZE:-$(command -v llama-quantize || true)}"
LLAMA_IMATRIX="${LLAMA_IMATRIX:-$(command -v llama-imatrix || true)}"

if [ -z "$LLAMA_QUANTIZE" ] || [ ! -x "$LLAMA_QUANTIZE" ]; then
  echo "llama-quantize not found in PATH" >&2
  exit 1
fi

mkdir -p "$OUT_DIR"
BASE_NAME="$(basename "$INPUT_GGUF" .gguf)"
IMATRIX_PATH="$OUT_DIR/${BASE_NAME}.imatrix"

if [ -n "$LLAMA_IMATRIX" ] && [ -x "$LLAMA_IMATRIX" ] && [ ! -f "$IMATRIX_PATH" ]; then
  echo "[compress_matrix] Generating CoEdit domain imatrix -> $IMATRIX_PATH"
  "$LLAMA_IMATRIX" -m "$INPUT_GGUF" -f "$CALIB_FILE" -c 1024 --chunks 24 -o "$IMATRIX_PATH" >/dev/null 2>&1 || true
fi

quantize_one() {
  local tag="$1"
  local qtype="$2"
  local extra_flags=("${@:3}")
  local out_file="$OUT_DIR/${BASE_NAME}-${tag}.gguf"
  local base_cmd=("$LLAMA_QUANTIZE")
  if [ -f "$IMATRIX_PATH" ]; then
    base_cmd+=(--imatrix "$IMATRIX_PATH")
  fi
  echo "[compress_matrix] Building $tag ($qtype)..."
  if ! "${base_cmd[@]}" "${extra_flags[@]}" "$INPUT_GGUF" "$out_file" "$qtype" >/dev/null 2>&1; then
    rm -f "$out_file"
    if [ "${#extra_flags[@]}" -gt 0 ] && "${base_cmd[@]}" --token-embedding-type Q4_0 --output-tensor-type Q4_0 "$INPUT_GGUF" "$out_file" "$qtype" >/dev/null 2>&1; then
      :
    elif ! "${base_cmd[@]}" "$INPUT_GGUF" "$out_file" "$qtype" >/dev/null 2>&1; then
      echo "[compress_matrix] Warning: skipped $tag ($qtype unsupported on this architecture)" >&2
      rm -f "$out_file"
      return 0
    fi
  fi
  local bytes
  bytes=$(stat -f%z "$out_file" 2>/dev/null || stat -c%s "$out_file" 2>/dev/null || echo 0)
  printf "  -> %-28s %6.1f MB\n" "$(basename "$out_file")" "$(awk "BEGIN {printf \"%.1f\", $bytes / 1048576}")"
}

quantize_one "q4_k_m" "Q4_K_M" --token-embedding-type Q4_K
quantize_one "iq4_xs" "IQ4_XS" --token-embedding-type Q4_K --output-tensor-type Q6_K
quantize_one "q3_k_m" "Q3_K_M" --token-embedding-type Q4_K --output-tensor-type Q6_K
quantize_one "iq3_xs-slim" "IQ3_XS" --token-embedding-type Q4_K --output-tensor-type Q6_K
quantize_one "q2_k-slim" "Q2_K" --token-embedding-type Q3_K --output-tensor-type Q4_K
quantize_one "iq2_xs-slim" "IQ2_XS" --token-embedding-type Q3_K --output-tensor-type Q4_K
