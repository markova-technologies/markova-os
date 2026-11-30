#!/usr/bin/env bash
# Markova OS — Docker Build-Context Secret Leak Prevention Gate (P0-SEC-005 / SEC-TC-08)
# Verifies that local .env*, *.pem, and *.db files never enter any V1 Docker image layer.
set -euo pipefail

IMAGE_TAG="${1:-markova-sec-canary:test}"
DOCKERFILE="${2:-services/auth-service/Dockerfile}"
CANARY_ENV=".env.canary.sec08"
CANARY_PEM="canary_sec08.pem"
CANARY_TOKEN="CANARY_LEAK_MARKER_SEC08_9941"

cleanup() {
  rm -f "$CANARY_ENV" "$CANARY_PEM"
  docker rmi -f "$IMAGE_TAG" >/dev/null 2>&1 || true
}
trap cleanup EXIT

if [[ ! -f ".dockerignore" ]]; then
  echo "FAIL: Root .dockerignore is missing!" >&2
  exit 1
fi

printf "SECRET_KEY=%s\n" "$CANARY_TOKEN" > "$CANARY_ENV"
printf -- "-----BEGIN PRIVATE KEY-----\n%s\n-----END PRIVATE KEY-----\n" "$CANARY_TOKEN" > "$CANARY_PEM"

echo "[SEC-TC-08] Building $DOCKERFILE with canary secret files in workspace root..."
docker build -f "$DOCKERFILE" -t "$IMAGE_TAG" .

echo "[SEC-TC-08] Scanning image filesystem for leaked .env*, *.pem, *.db, or canary marker..."
LEAKS=$(docker run --rm --entrypoint sh "$IMAGE_TAG" -c '
  find /app / -maxdepth 4 \( -name ".env*" -o -name "*.pem" -o -name "system.db" -o -name "*.sqlite*" \) 2>/dev/null \
    | grep -v "/etc/ssl" | grep -v "/usr/share/ca-certificates" | grep -v "/usr/local/lib/python" || true
')

if [[ -n "$LEAKS" ]]; then
  echo "FAIL [SEC-TC-08]: Sensitive files leaked into Docker image:" >&2
  echo "$LEAKS" >&2
  exit 1
fi

CANARY_HIT=$(docker run --rm --entrypoint sh "$IMAGE_TAG" -c "grep -rn '$CANARY_TOKEN' /app 2>/dev/null || true")
if [[ -n "$CANARY_HIT" ]]; then
  echo "FAIL [SEC-TC-08]: Canary secret content found inside image:" >&2
  echo "$CANARY_HIT" >&2
  exit 1
fi

echo "PASS [SEC-TC-08]: Zero .env, .pem, .db, or canary secrets found in $IMAGE_TAG ($DOCKERFILE)."
