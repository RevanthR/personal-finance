#!/usr/bin/env bash
# Copies the whole database from the current Neon project to a new one
# (used for the Nov 2026 move from US East to Mumbai).
#
# Needs in .env:
#   DATABASE_URL_UNPOOLED      current database (direct, not pooled)
#   NEW_DATABASE_URL_UNPOOLED  new, empty database (direct, not pooled)
# and pg_dump/pg_restore 17+ (brew install postgresql@17).
#
# Usage: bash scripts/move-db.sh
set -euo pipefail
cd "$(dirname "$0")/.."

val() { grep "^$1=" .env | head -1 | cut -d= -f2- | tr -d "\"'"; }
OLD=$(val DATABASE_URL_UNPOOLED)
NEW=$(val NEW_DATABASE_URL_UNPOOLED)
[ -n "$OLD" ] && [ -n "$NEW" ] || { echo "Set DATABASE_URL_UNPOOLED and NEW_DATABASE_URL_UNPOOLED in .env"; exit 1; }

PGBIN=$(brew --prefix postgresql@17 2>/dev/null)/bin
[ -x "$PGBIN/pg_dump" ] || { echo "Install pg 17 tools: brew install postgresql@17"; exit 1; }

DUMP=$(mktemp -d)/db.dump
echo "Dumping current database..."
"$PGBIN/pg_dump" "$OLD" --format=custom --schema=public --no-owner --no-privileges --file "$DUMP"

echo "Restoring into new database..."
# The dump recreates the public schema. A fresh Neon database already has
# an empty one, so drop it first, but only if it holds no tables.
EXISTING=$(psql "$NEW" -X -A -t -c "select count(*) from pg_tables where schemaname='public'")
[ "$EXISTING" = "0" ] || { echo "New database already has $EXISTING tables. Refusing to overwrite."; exit 1; }
psql "$NEW" -X -q -c "drop schema public cascade"
"$PGBIN/pg_restore" --dbname "$NEW" --no-owner --no-privileges --exit-on-error "$DUMP"

echo "Comparing row counts (old vs new)..."
TABLES=$(psql "$OLD" -X -A -t -c "select tablename from pg_tables where schemaname='public' order by 1")
BAD=0
for t in $TABLES; do
  a=$(psql "$OLD" -X -A -t -c "select count(*) from \"$t\"")
  b=$(psql "$NEW" -X -A -t -c "select count(*) from \"$t\"")
  [ "$a" = "$b" ] || { echo "MISMATCH $t: $a vs $b"; BAD=1; }
done
[ $BAD = 0 ] && echo "All tables match." || { echo "Row counts differ. Do not switch."; exit 1; }
rm -f "$DUMP"
