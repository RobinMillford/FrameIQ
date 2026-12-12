#!/usr/bin/env bash
# Install or remove FrameIQ's VPS crontab entries idempotently.
#
# Run on the VPS as the deploy user (e.g. `deployer`):
#   bash scripts/install_vps_cron.sh
#
# Override paths via environment variables if needed:
#   FRAMEIQ_APP_DIR=/home/deployer/FrameIQ FRAMEIQ_LOG_DIR=/home/deployer/frameiq-logs \
#     bash scripts/install_vps_cron.sh
set -euo pipefail

APP_DIR="${FRAMEIQ_APP_DIR:-/home/deployer/FrameIQ}"
LOG_DIR="${FRAMEIQ_LOG_DIR:-$HOME/frameiq-logs}"
RUNNER="${APP_DIR}/scripts/run_nightly_maintenance.sh"

BEGIN_MARK="# BEGIN FRAMEIQ NIGHTLY"
END_MARK="# END FRAMEIQ NIGHTLY"

if [[ "${1:-}" == "--remove" ]]; then
  EXISTING="$(crontab -l 2>/dev/null || true)"
  UPDATED="$(printf '%s\n' "$EXISTING" | awk -v b="$BEGIN_MARK" -v e="$END_MARK" '
    $0 == b { skip=1; next }
    $0 == e { skip=0; next }
    !skip { print }
  ')"
  printf '%s\n' "$UPDATED" | crontab -
  echo "Removed FrameIQ crontab block."
  exit 0
fi

mkdir -p "$LOG_DIR"
chmod +x "$RUNNER"

BLOCK=$(cat <<EOF
${BEGIN_MARK}
CRON_TZ=Asia/Dhaka
# 01:30 AM Asia/Dhaka (19:30 UTC) — Nightly taste profiles + directors + analytics
30 1 * * * FRAMEIQ_APP_DIR=${APP_DIR} ${RUNNER} taste >> ${LOG_DIR}/taste.log 2>&1
# 08:00 AM Asia/Dhaka (02:00 UTC) — Upcoming TV episodes
0 8 * * * FRAMEIQ_APP_DIR=${APP_DIR} ${RUNNER} episodes >> ${LOG_DIR}/episodes.log 2>&1
# 08:30 AM Asia/Dhaka (02:30 UTC) — Watchlist movie release dates
30 8 * * * FRAMEIQ_APP_DIR=${APP_DIR} ${RUNNER} releases >> ${LOG_DIR}/releases.log 2>&1
${END_MARK}
EOF
)

EXISTING="$(crontab -l 2>/dev/null || true)"
CLEANED="$(printf '%s\n' "$EXISTING" | awk -v b="$BEGIN_MARK" -v e="$END_MARK" '
  $0 == b { skip=1; next }
  $0 == e { skip=0; next }
  !skip { print }
')"

{
  if [[ -n "${CLEANED//[$'\n\r\t ']/}" ]]; then
    printf '%s\n\n' "$CLEANED"
  fi
  printf '%s\n' "$BLOCK"
} | crontab -

echo "Installed FrameIQ nightly crontab entries (logs: ${LOG_DIR}):"
crontab -l | awk -v b="$BEGIN_MARK" -v e="$END_MARK" '
  $0 == b { show=1 }
  show { print }
  $0 == e { show=0 }
'
