#!/usr/bin/env bash
set -euo pipefail

REPO="${GITHUB_REPO:-kawakaze430/interview-help-2.0}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BODY_FILE="${SCRIPT_DIR}/standing-guide-issue.md"
ISSUE_TITLE="[Governance] Standing Engineering Guide — Interview Help 2.0"

if ! command -v gh >/dev/null 2>&1; then
  echo "Error: GitHub CLI (gh) is required but not installed." >&2
  exit 1
fi

if [[ ! -f "${BODY_FILE}" ]]; then
  echo "Error: Standing guide template not found at ${BODY_FILE}" >&2
  exit 1
fi

gh auth status >/dev/null

EXISTING_NUMBER="$(
  gh issue list \
    --repo "${REPO}" \
    --state open \
    --search "\"${ISSUE_TITLE}\" in:title" \
    --json number,title \
    --jq ".[] | select(.title == \"${ISSUE_TITLE}\") | .number" \
    | head -n 1 || true
)"

if [[ -n "${EXISTING_NUMBER}" ]]; then
  echo "Updating existing standing guide issue #${EXISTING_NUMBER} on ${REPO}..."
  gh issue edit "${EXISTING_NUMBER}" \
    --repo "${REPO}" \
    --title "${ISSUE_TITLE}" \
    --body-file "${BODY_FILE}"
  echo "Updated standing guide issue #${EXISTING_NUMBER} on ${REPO}."
else
  echo "Creating standing guide issue on ${REPO}..."
  gh issue create \
    --repo "${REPO}" \
    --title "${ISSUE_TITLE}" \
    --body-file "${BODY_FILE}"
fi
