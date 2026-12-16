#!/usr/bin/env bash
# Loads a phpMyAdmin dump of the old system (ikwim_ikwi, MariaDB) into the
# database the migration reads (LEGACY_DB, default ikwim_old), on the same
# MySQL server as the new system's database.
#
#   scripts/legacy/load-old-dump.sh /path/to/ikwim_ikwi.sql
#
# MySQL is reached with the `mysql` client as usual: put the user and password
# in ~/.my.cnf ([client] user=… password=…), or set MYSQL_OPTS, e.g.
#   MYSQL_OPTS="--defaults-extra-file=/root/old.cnf" scripts/legacy/load-old-dump.sh dump.sql
#
# - Keeps the migration's own tables (legacy_id_map, legacy_phase_log, and the
#   old balances a top-up moves from: legacy_prev_cards, legacy_prev_advances)
#   across a reload: they say what is already carried over. Dropping them would
#   make the next run copy everything again.
# - Makes the MariaDB dump load on MySQL 8 without changing any data:
#   view owners (DEFINER) removed; `date … DEFAULT current_timestamp()` →
#   DEFAULT (curdate()); a default on a TEXT column → an expression default.
# - Two old report views call a function the dump does not carry
#   (viewTransactionByCard1/3); they fail and are skipped — the migration
#   does not read them.
set -euo pipefail

DUMP="${1:?usage: $0 <old-system dump .sql or .sql.gz>}"
DB="${LEGACY_DB:-ikwim_old}"
MYSQL="mysql ${MYSQL_OPTS:-}"
[ -r "$DUMP" ] || { echo "cannot read $DUMP" >&2; exit 1; }
KEEP="$(mktemp --suffix=.sql)"
trap 'rm -f "$KEEP"' EXIT

keep=$($MYSQL -N -e "SELECT GROUP_CONCAT(table_name SEPARATOR ' ') FROM information_schema.tables WHERE table_schema='$DB' AND table_name IN ('legacy_id_map','legacy_phase_log','legacy_prev_cards','legacy_prev_advances')")
if [ -n "$keep" ] && [ "$keep" != "NULL" ]; then
  echo "keeping the migration's own tables from $DB: $keep"
  mysqldump ${MYSQL_OPTS:-} --single-transaction --no-tablespaces "$DB" $keep > "$KEEP"
fi

echo "loading $DUMP into $DB …"
$MYSQL -e "DROP DATABASE IF EXISTS \`$DB\`; CREATE DATABASE \`$DB\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;"
case "$DUMP" in *.gz) READ="zcat" ;; *) READ="cat" ;; esac
$READ "$DUMP" \
  | sed -E '/^CREATE DATABASE /d; /^USE `/d' \
  | sed -E 's/DEFINER=`[^`]+`@`[^`]+`//g' \
  | sed -E '/^  `[^`]+` date (NOT NULL |NULL )?DEFAULT current_timestamp\(\)/ s/DEFAULT current_timestamp\(\)/DEFAULT (curdate())/' \
  | sed -E "/^  \`[^\`]+\` (tiny|medium|long)?(text|blob)/ s/DEFAULT ('[^']*')/DEFAULT (\1)/" \
  | $MYSQL --force "$DB" 2> >(grep -vE "get_transaction_shift_day|character_set_client|collation_connection" >&2) || true

if [ -s "$KEEP" ]; then
  echo "putting the migration's own tables back"
  $MYSQL "$DB" < "$KEEP"
fi

$MYSQL -N -e "SELECT CONCAT('loaded: ', COUNT(*), ' tables') FROM information_schema.tables WHERE table_schema='$DB'"
$MYSQL -N "$DB" -e "SELECT CONCAT('old sales: ', COUNT(*), ', latest ', MAX(createdAt)) FROM tbl_transaction"
