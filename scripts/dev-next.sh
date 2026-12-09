#!/usr/bin/env bash
set -euo pipefail

if [[ -z "${DIALOGCART_SERVING_VALIDATOR_MANIFEST:-}" && -x ../dialogcart/.venv/bin/python ]]; then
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
fi

next dev -H 0.0.0.0 "$@"
