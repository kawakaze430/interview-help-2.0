#!/usr/bin/env bash
set -euo pipefail

REPO="${GITHUB_REPO:-kawakaze430/interview-help-2.0}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RULES_FILE="${SCRIPT_DIR}/main-rules.json"
RULESET_NAME="Protect main — Interview Help 2.0 Verification Gate"

if ! command -v gh >/dev/null 2>&1; then
  echo "Error: GitHub CLI (gh) is required but not installed." >&2
  exit 1
fi

if [[ ! -f "${RULES_FILE}" ]]; then
  echo "Error: Ruleset definition not found at ${RULES_FILE}" >&2
  exit 1
fi

gh auth status >/dev/null

EXISTING_ID="$(
  gh api \
    -H "Accept: application/vnd.github+json" \
    -H "X-GitHub-Api-Version: 2022-11-28" \
    "/repos/${REPO}/rulesets" \
    --jq ".[] | select(.name == \"${RULESET_NAME}\") | .id" \
    | head -n 1 || true
)"

if [[ -n "${EXISTING_ID}" ]]; then
  echo "Updating existing ruleset (id=${EXISTING_ID}) on ${REPO}..."
  gh api \
    --method PUT \
    -H "Accept: application/vnd.github+json" \
    -H "X-GitHub-Api-Version: 2022-11-28" \
    "/repos/${REPO}/rulesets/${EXISTING_ID}" \
    --input "${RULES_FILE}" >/dev/null
  echo "Updated ruleset '${RULESET_NAME}' (id=${EXISTING_ID}) on ${REPO}."
else
  echo "Creating new ruleset '${RULESET_NAME}' on ${REPO}..."
  CREATED_ID="$(
    gh api \
      --method POST \
      -H "Accept: application/vnd.github+json" \
      -H "X-GitHub-Api-Version: 2022-11-28" \
      "/repos/${REPO}/rulesets" \
      --input "${RULES_FILE}" \
      --jq ".id"
  )"
  echo "Created ruleset '${RULESET_NAME}' (id=${CREATED_ID}) on ${REPO}."
fi
