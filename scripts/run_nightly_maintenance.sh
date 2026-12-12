#!/usr/bin/env bash
# Run FrameIQ scheduled maintenance tasks directly on the VPS.
#
# Replaces the GitHub Actions `schedule:` triggers so nightly jobs run at exact
# VPS time without SSH timeouts, 15-hour GitHub cron drift, or GitHub's 60-day
# repository-inactivity workflow auto-disable.
#
# Usage:
#   scripts/run_nightly_maintenance.sh episodes   # Sync upcoming TV episodes
#   scripts/run_nightly_maintenance.sh releases   # Sync watchlist movie release dates
#   scripts/run_nightly_maintenance.sh taste      # Enrich directors + taste + feedback
#   scripts/run_nightly_maintenance.sh all        # Run all three in order
set -euo pipefail

APP_DIR="${FRAMEIQ_APP_DIR:-/home/deployer/FrameIQ}"
LOCK_DIR="${FRAMEIQ_LOCK_DIR:-/tmp}"
TASK="${1:-}"

usage() {
  echo "Usage: $0 {episodes|releases|taste|all}" >&2
  exit 2
}

if [[ -z "$TASK" ]]; then
  usage
fi

cd "$APP_DIR"

run_episodes() {
  echo "[$(date -Iseconds)] [episodes] Starting upcoming TV episode sync"
  docker compose exec -T web python scripts/sync_upcoming_episodes.py
  echo "[$(date -Iseconds)] [episodes] Done"
}

run_releases() {
  echo "[$(date -Iseconds)] [releases] Checking schema readiness..."
  if ! docker compose run --rm --no-deps web python -m utils.schema_guard; then
    echo "[$(date -Iseconds)] [releases] ERROR: schema not ready; skipping sync" >&2
    return 1
  fi
  echo "[$(date -Iseconds)] [releases] Starting watchlist release date sync"
  docker compose run --rm --no-deps web python scripts/sync_watchlist_release_data.py
  echo "[$(date -Iseconds)] [releases] Done"
}

run_taste() {
  echo "[$(date -Iseconds)] [taste] Starting nightly taste pipeline"
  docker compose exec -T web python scripts/enrich_directors.py
  docker compose exec -T web python scripts/compute_taste_profiles.py
  docker compose exec -T web python scripts/verify_recommendation_feedback.py
  docker compose exec -T web python scripts/analyze_recommendation_feedback.py
  echo "[$(date -Iseconds)] [taste] Done"
}

run_with_lock() {
  local name="$1"
  local fn="$2"
  local lock_file="${LOCK_DIR}/frameiq-maintenance-${name}.lock"
  if command -v flock >/dev/null 2>&1; then
    exec 9>"$lock_file"
    if ! flock -n 9; then
      echo "[$(date -Iseconds)] [$name] Another run is already active; skipping."
      return 0
    fi
  fi
  "$fn"
}

case "$TASK" in
  episodes) run_with_lock episodes run_episodes ;;
  releases) run_with_lock releases run_releases ;;
  taste)    run_with_lock taste run_taste ;;
  all)
    run_with_lock episodes run_episodes
    run_with_lock releases run_releases
    run_with_lock taste run_taste
    ;;
  *) usage ;;
esac
