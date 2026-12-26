#!/usr/bin/env bash
# Mutation testing of the functions a branch changed (mutator). Report only: undetected mutants do
# not fail the run. Settings: mutator.config.json.
#
# Usage:
#   ci-mutation-diff.sh           run mutator against the merge base with origin/main
#   ci-mutation-diff.sh --check   print "changed" or "unchanged"; any git error exits non-zero
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

git fetch --quiet origin main
BASE="$(git merge-base FETCH_HEAD HEAD)"

if [[ "${1:-}" == "--check" ]]; then
  # The setup files are listed so that a change to them is exercised on the branch that makes it.
  files="$(git diff --name-only "${BASE}" HEAD -- \
    src mutator.config.json vitest.mutation.config.ts scripts/ci-mutation-diff.sh \
    .circleci/mutation.yml)"
  if [[ -n "${files}" ]]; then echo changed; else echo unchanged; fi
  exit 0
fi

# The time budget only bounds the job; mutants it leaves out are listed as pending in the report.
pnpm exec mutator --since "${BASE}" --time-budget 600
