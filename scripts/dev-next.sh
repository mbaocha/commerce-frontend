#!/usr/bin/env bash
set -euo pipefail

if [[ -n "${DIALOGCART_SERVING_VALIDATOR_MANIFEST:-}" ]]; then
  if [[ "$DIALOGCART_SERVING_VALIDATOR_MANIFEST" != /* || ! -f "$DIALOGCART_SERVING_VALIDATOR_MANIFEST" || ! -r "$DIALOGCART_SERVING_VALIDATOR_MANIFEST" ]]; then
    echo "DIALOGCART_SERVING_VALIDATOR_MANIFEST must name a readable absolute path." >&2
    exit 1
  fi
elif [[ -x ../dialogcart/.venv/bin/python ]]; then
  mkdir -p .cache
  DIALOGCART_SERVING_VALIDATOR_MANIFEST="$(mktemp "$PWD/.cache/dev-serving-validator.XXXXXXXX")"
  export DIALOGCART_SERVING_VALIDATOR_MANIFEST
  trap 'rm -f "$DIALOGCART_SERVING_VALIDATOR_MANIFEST"' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  (
    cd ../dialogcart/src
    env -i NODE_ENV=production PYTHONNOUSERSITE=1 \
      ../.venv/bin/python -B -m core.config.validate_entity_publication --local-manifest
  ) > "$DIALOGCART_SERVING_VALIDATOR_MANIFEST"
else
  echo "Booking Requirements validation requires the sibling DialogCart Python environment or an exported validator manifest." >&2
fi

next dev -H 0.0.0.0 "$@"
