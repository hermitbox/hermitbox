#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Names the run whose Rust build cache this job starts from: the newest artifact called
# $HERMITBOX_CACHE_NAME that a push to main of this repository left, from this run's own workflow
# file. Nothing else is trusted: not another branch's run, a dispatch or pull request on main,
# a fork's branch of that name, nor another workflow. Writes run-id=<id> to $GITHUB_OUTPUT, or
# nothing when there is none or the API can't say, and the job compiles cold. It never fails a job.
#
# A branch's runs can't read main's Actions caches (GitHub scopes them by branch), so the cache
# travels as an artifact, which any run of this repository may download.
set -uo pipefail

repo=$GITHUB_REPOSITORY
summary=${GITHUB_STEP_SUMMARY:-/dev/null}

cold() {
  echo "Rust build cache $HERMITBOX_CACHE_NAME: none ($1); compiling cold" | tee -a "$summary"
  exit 0
}

workflow=$(gh api "repos/$repo/actions/runs/$GITHUB_RUN_ID" --jq .path) || cold "this run's workflow is unknown"
[ -n "$workflow" ] || cold "this run's workflow is unknown"

candidates=$(gh api "repos/$repo/actions/artifacts?name=$HERMITBOX_CACHE_NAME&per_page=100" --jq '
  [.artifacts[] | select(.expired == false and .workflow_run.head_branch == "main"
    and .workflow_run.head_repository_id == .workflow_run.repository_id)]
  | sort_by(.created_at) | reverse | .[].workflow_run.id') || cold "the artifacts could not be listed"

for run in $candidates; do
  fields=$(gh api "repos/$repo/actions/runs/$run" \
    --jq '[.event, .path, .head_branch, .head_repository.full_name, .repository.full_name] | @tsv') || continue
  IFS=$'\t' read -r event path branch head base <<< "$fields"
  if [ "$event" = push ] && [ "$path" = "$workflow" ] && [ "$branch" = main ] \
    && [ "$head" = "$repo" ] && [ "$base" = "$repo" ]; then
    echo "run-id=$run" >> "$GITHUB_OUTPUT"
    echo "Rust build cache $HERMITBOX_CACHE_NAME: from main's push run $run" | tee -a "$summary"
    exit 0
  fi
done
cold "no push to main has left one"
