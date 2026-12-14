#!/usr/bin/env bash
#
# Read-only watcher for the 2026-12-14 WhatsApp Business login outage.
#
# The three production sessions stop reconnecting because WhatsApp returns
# CB:failure -> statusCode 500 with `biz vname fetch error` on the LOGIN path.
# Fresh (unpaired) sessions still get a QR, so this is a server-side failure on
# the business login flow, not bad credentials. Pairing again would burn a
# companion-device slot for nothing, so this script only OBSERVES.
#
# It never calls /repair, never deletes credentials, never restarts the container.
#
# Usage (on the VPS):
#   bash scripts/watch-whatsapp-recovery.sh            # one snapshot
#   bash scripts/watch-whatsapp-recovery.sh --watch    # poll every 5 min
#
# Exit codes: 0 = at least one session open (recovered), 1 = still down.
#
set -uo pipefail

CONTAINER="${CONTAINER:-baileys-server-pro}"
BASE="${BASE:-http://127.0.0.1:3000}"
INTERVAL="${INTERVAL:-300}"

key() {
    docker exec "$CONTAINER" sh -c 'grep ^API_KEY= /usr/src/app/stack.env | cut -d= -f2' 2>/dev/null
}

snapshot() {
    local api_key now body report open_count
    api_key="$(key)"
    now="$(date '+%F %T %Z')"

    body="$(curl -s --max-time 15 -H "X-API-Key: ${api_key}" "${BASE}/api/sessions")"
    if [ -z "${body}" ]; then
        echo "[${now}] UNREACHABLE - ${BASE}/api/sessions returned nothing"
        return 1
    fi

    echo "[${now}]"
    report="$(printf '%s' "${body}" | python3 -c '
import json, sys
try:
    data = json.load(sys.stdin)
except Exception:
    print("PARSE-ERROR")
    raise SystemExit(0)
opened = 0
for s in data.get("sessions", []):
    sid = s.get("sessionId", "?")
    st = s.get("status", "?")
    if st == "open":
        opened += 1
        mark = "OK  "
    elif st in ("max_retries_reached", "needs_repair", "close"):
        mark = "DOWN"
    else:
        mark = "...."
    print("  %s %-26s %s" % (mark, sid, st))
print("OPEN=%d" % opened)
')"

    # Print everything except the trailing OPEN=<n> marker.
    printf '%s\n' "${report}" | sed '$d'
    open_count="$(printf '%s\n' "${report}" | sed -n 's/^OPEN=//p')"

    case "${open_count}" in
        ''|*[!0-9]*) return 1 ;;
    esac
    [ "${open_count}" -gt 0 ]
}

if [ "${1:-}" != "--watch" ]; then
    snapshot
    exit $?
fi

echo "Watching every ${INTERVAL}s (Ctrl-C to stop). Read-only - nothing is modified."
while true; do
    if snapshot; then
        echo
        echo "RECOVERED - at least one session is open. Safe to stop watching."
        exit 0
    fi
    echo
    sleep "${INTERVAL}"
done
