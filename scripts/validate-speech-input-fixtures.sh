#!/usr/bin/env bash
set -euo pipefail

FIXTURE_DIR="${1:-}"
if [[ -z "$FIXTURE_DIR" ]]; then
  echo "usage: $0 <fixture-dir>" >&2
  exit 1
fi

if [[ ! -d "$FIXTURE_DIR" ]]; then
  echo "fixture dir not found: $FIXTURE_DIR" >&2
  exit 1
fi

if [[ -z "${OPENAI_API_KEY:-}" ]]; then
  echo "OPENAI_API_KEY must be set in the current shell" >&2
  exit 1
fi

TRANSCRIBE_CLI="${TRANSCRIBE_CLI:-$HOME/.agents/skills/transcribe/scripts/transcribe_diarize.py}"
if [[ ! -f "$TRANSCRIBE_CLI" ]]; then
  echo "transcribe CLI not found: $TRANSCRIBE_CLI" >&2
  exit 1
fi

OUT_DIR="$FIXTURE_DIR/validation"
mkdir -p "$OUT_DIR"

python3 "$TRANSCRIBE_CLI" \
  "$FIXTURE_DIR"/*.wav \
  --model gpt-4o-mini-transcribe \
  --response-format text \
  --out-dir "$OUT_DIR"
