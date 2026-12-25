#!/usr/bin/env bash
# Exhaustively verify every invariant and compare each verdict with the one
# spec/README.md documents. Exits non-zero when a verdict differs or when
# quint fails for any other reason — some counterexamples are expected, so
# quint's own exit status is not enough.
#
# Usage: spec/tools/verify.sh   (needs quint on PATH and a JVM; QUINT overrides)
set -uo pipefail
cd "$(dirname "$0")/../quint" || exit 1
failed=0

check() { # model max-steps holds|violated invariant...
  local model=$1 steps=$2 expected=$3 invariant output verdict
  shift 3
  for invariant in "$@"; do
    output=$("${QUINT:-quint}" verify "$model" --invariant="$invariant" --max-steps="$steps" 2>&1)
    case $output in
      *'[violation]'*) verdict=violated ;;
      *'[ok]'*) verdict=holds ;;
      *) verdict=error ;;
    esac
    if [ "$verdict" = "$expected" ]; then
      echo "ok    $model $invariant: $verdict"
    else
      echo "FAIL  $model $invariant: $verdict (expected $expected)"
      if [ "$verdict" = error ]; then echo "$output" | tail -5; fi
      failed=1
    fi
  done
}

check billing_sync_2ev.qnt 12 violated \
  convPayloadAtomic convFetchLwwAtomic convFetchGuardAtomic convPayloadKv convFetchGuardKv convFetchTieKv
check billing_sync_2ev.qnt 12 holds convFetchTieAtomic neverAhead
check billing_refetch.qnt 14 violated convForce
check billing_refetch.qnt 14 holds convCas

exit "$failed"
