#!/usr/bin/env bash
set -euo pipefail
umask 077

# The public build fallback cannot authenticate a real test account.
missing=()
for name in NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY CLERK_SECRET_KEY E2E_CLERK_USER E2E_CLERK_PASSWORD E2E_CLERK_USER_ID E2E_CLERK_ORG_ID PERCY_TOKEN; do
  if [[ -z ${!name:-} ]]; then missing+=("$name"); fi
done
if [[ ${NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY:-} == pk_test_ZXhhbXBsZS5jbGVyay5hY2NvdW50cy5kZXYk ]]; then
  missing+=(NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY)
fi
if (( ${#missing[@]} )); then
  echo "::error::Missing required Commerce browser settings: ${missing[*]}" >&2
  exit 1
fi
if [[ $NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY != pk_test_* || $CLERK_SECRET_KEY != sk_test_* ||
      $CLERK_SECRET_KEY == sk_test_build || ${STRIPE_MODE:-} != test || ${CI:-} != true ]]; then
  echo 'Commerce CI requires dedicated Clerk and Stripe test configuration.' >&2
  exit 1
fi

# Keep credentials out of the web server, browser workers and Percy subprocesses.
login=$E2E_CLERK_USER password=$E2E_CLERK_PASSWORD token=$PERCY_TOKEN
unset E2E_CLERK_USER E2E_CLERK_PASSWORD PERCY_TOKEN
unset VOYAGE_API_KEY BOOKING_VOYAGE_METER_URL BOOKING_VOYAGE_CAPABILITY
private=$(mktemp -d /tmp/commerce-ci.XXXXXXXX)
export PATH="/usr/lib/postgresql/16/bin:$PATH"
export PGHOST="$private" PGPORT=55432 PGUSER=postgres PGDATABASE=commerce_ci
export DB_HOST="$PGHOST" DB_PORT="$PGPORT" DB_USER=dcart_app DB_NAME="$PGDATABASE"
export PORT=33829 E2E_STORAGE_STATE_PATH="$private/state.json" E2E_BASE_URL=http://localhost:33829
server=
stop_server() {
  if [[ -n $server ]]; then
    kill "$server" 2>/dev/null || true
    wait "$server" || true
    server=
  fi
}
cleanup() {
  stop_server
  if [[ -f "$private/db/postmaster.pid" ]]; then
    pg_ctl -D "$private/db" -m fast -w stop || return 1
  fi
  rm -rf -- "$private"
}
trap cleanup EXIT
initdb -U postgres -D "$private/db" --auth-local=trust --auth-host=reject >/dev/null
pg_ctl -D "$private/db" -l "$private/postgres.log" -o "-k $private -p $PGPORT -h ''" -w start
createdb "$PGDATABASE"
psql -X -v ON_ERROR_STOP=1 -c 'CREATE ROLE dcart_app LOGIN; CREATE ROLE dcart_publication_owner NOLOGIN;'
node scripts/commerce-migrate.mjs migrate
for browser in chromium firefox; do
  createdb -T "$PGDATABASE" "commerce_$browser"
done

node_modules/.bin/next start -H 127.0.0.1 -p "$PORT" >"$private/server.log" 2>&1 &
server=$!
node_modules/.bin/wait-on --timeout 60000 tcp:127.0.0.1:33829
kill -0 "$server"
E2E_CLERK_USER="$login" E2E_CLERK_PASSWORD="$password" npm run e2e:auth:setup -- --ci
stop_server
unset login password E2E_CLERK_USER_ID E2E_CLERK_ORG_ID

# Keep a single Percy build. The CLI can continue after failing to start.
PERCY_TOKEN="$token" node_modules/.bin/percy exec -- bash -ec '
  curl --fail --silent --show-error "${PERCY_SERVER_ADDRESS:?Percy unavailable}/percy/healthcheck" >/dev/null
  unset PERCY_TOKEN
  status=0
  for browser in chromium firefox; do
    DB_NAME="commerce_$browser" npm run test:e2e -- --project="$browser" --workers=1 --output="test-results/$browser" || status=1
  done
  exit "$status"
'
