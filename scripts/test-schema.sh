#!/usr/bin/env bash
# Only a private socket and a new cluster. Never inherit an operator target.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
export PATH="/usr/lib/postgresql/16/bin:$PATH"
unset PGSERVICE PGSERVICEFILE PGHOSTADDR PGOPTIONS PGDATABASE PGUSER PGPORT PGHOST
root=$(mktemp -d /tmp/commerce-schema.XXXXXXXX)
export PGHOST="$root" PGPORT=55435 PGUSER=postgres PGDATABASE=postgres
export DB_HOST="$root" DB_PORT="$PGPORT" DB_NAME=upgrade DB_USER=dcart_app DB_SSL=false
cleanup() {
  if [[ -f $root/db/postmaster.pid ]]; then pg_ctl -D "$root/db" -m fast -w stop; fi
  rm -rf "$root"
}
trap cleanup EXIT
initdb -E UTF8 -U postgres -D "$root/db" --auth-local=trust --auth-host=reject >/dev/null
pg_ctl -D "$root/db" -l "$root/server.log" -o "-k $root -p $PGPORT -h ''" -w start
sql() { psql -Xq -v ON_ERROR_STOP=1 -c "$1"; }
reject() {
  if "$@" >"$root/rejection" 2>&1; then echo "Unexpected success: $1"; exit 1; fi
  grep -F "$expected" "$root/rejection"
}
verify() { PGOPTIONS='-c default_transaction_read_only=on' node scripts/commerce-migrate.mjs verify; }
health() {
  node --import tsx -e '
    const {GET} = require("./src/app/api/health/route.ts");
    GET().then(async r => {
      const ok = process.argv[1] === "200";
      if (r.status !== Number(process.argv[1]) || await r.text() !== JSON.stringify({status:ok?"ok":"unavailable"}))
        throw Error("unexpected readiness");
    }).finally(() => require("./src/libs/DB.ts").connection.end())' "$1"
}
sql 'CREATE ROLE dcart_app LOGIN; CREATE ROLE dcart_publication_owner NOLOGIN'
createdb upgrade
createdb fresh
export PGDATABASE=upgrade
# Reconstruct the exact journal prefix without modifying released inputs.
mkdir "$root/scripts"
ln -s "$PWD/node_modules" "$root/node_modules"
cp scripts/commerce-migrate.mjs "$root/scripts/"
mkdir "$root/migrations"
cp -r migrations/release "$root/migrations/"
for count in 3 4; do
  node -e 'const f="migrations/release/meta/_journal.json", j=require("./"+f);
    j.entries.length=Number(process.argv[2]); require("fs").writeFileSync(process.argv[1]+"/"+f, JSON.stringify(j))' "$root" "$count"
  node "$root/scripts/commerce-migrate.mjs" migrate
  expected='migrations are pending' reject verify
  expected='database unavailable or incompatible' reject npm run predev:next
  health 503
done
node scripts/commerce-migrate.mjs migrate
verify
npm run predev:next
health 200
DB_USER=postgres health 503
DB_NAME=absent health 503
sql "ALTER TABLE public.organization_entity_publications DISABLE TRIGGER guard_typed_publication"
health 503
expected='differs from the approved release' reject verify
sql "ALTER TABLE public.organization_entity_publications ENABLE TRIGGER guard_typed_publication"
verify
sql "UPDATE commerce_migrations.__drizzle_migrations SET hash=repeat('a',64) WHERE id=1"
expected='not an exact release prefix' reject verify
export PGDATABASE=fresh DB_NAME=fresh
node scripts/commerce-migrate.mjs migrate
verify
health 200
