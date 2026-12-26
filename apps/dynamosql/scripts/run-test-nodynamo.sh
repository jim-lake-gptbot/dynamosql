#!/usr/bin/env bash
set -uo pipefail

# Runs tests that don't require DynamoDB storage:
# - Pure unit tests (no MySQL, no DynamoDB)
# - Memory engine tests (use ENGINE=MEMORY tables, need MySQL)
# - Expression tests (use TEMPORARY tables, need MySQL)
# - Other tests (CTAS, lock tests)
#
# Sessions run with dynamoDBClientConfig: null (DYNAMO_NULL=1), so no AWS
# credentials are needed; regular tables use the memory engine.

cd "$(dirname "$0")/.."

start=$SECONDS
combined="/tmp/dynamosql-nodynamo-$(date +%Y%m%d-%H%M%S)-$$.txt"

export FORCE_COLOR=0
export NO_COLOR=1
export PATH="$PWD/../../node_modules/.bin:$PATH"
export DYNAMO_MAX_ATTEMPTS=1
export DYNAMO_NULL=1

# Memory-suite teardowns do `USE _dynamodb` to switch away from a scratch database
# before dropping it; MySQL needs that database to exist even without DynamoDB.
node --env-file-if-exists=.env -e 'const m=require("mysql2");const c=m.createConnection({socketPath:process.env.DB_SOCKET,host:process.env.DB_HOST??"localhost",port:parseInt(process.env.DB_PORT??"3306"),user:process.env.DB_USER??"root",password:process.env.DB_PASSWORD??""});c.query("CREATE DATABASE IF NOT EXISTS _dynamodb",e=>{c.end();if(e){console.error(e.message);process.exit(1);}});' \
  || { echo "FAIL 0/0 (mysql setup failed)"; exit 1; }

# Pure unit tests (no MySQL, no DynamoDB)
unit_specs=(
  test/unit_misc/hash_index.test.ts
  test/unit_misc/utils.test.ts
  test/unit_misc/mvcc_remove_table.test.ts
  test/unit_misc/mvcc_spec_catalog.test.ts
  test/unit_misc/mvcc_spec_values.test.ts
  test/unit_misc/mvcc_strict_reader.test.ts
  test/unit_misc/mvcc_values.test.ts
  test/unit_misc/wait_for_table_signal.test.ts
)

# Memory engine tests (use ENGINE=MEMORY tables, need MySQL)
memory_specs=(
  test/memory/memory.test.js
  test/memory/memory_multi_commit.test.ts
)

# Expression tests (use TEMPORARY tables, need MySQL)
expression_specs=(
  test/expression/expression.test.js
  test/expression/get_value_interval.test.js
  test/expression/get_value_phase1.test.js
)

# Other tests that use TEMPORARY tables
other_specs=(
  test/ctas_types/ctas_types.test.js
  test/lock/row_lock.test.ts
)

tmp=$(mktemp -d)
pids=()

# Run unit tests (fast, no MySQL needed)
node --env-file-if-exists=.env --require tsx/cjs ../../node_modules/mocha/bin/mocha.js \
  --timeout 15000 "${unit_specs[@]}" > "$tmp/unit.out" 2>&1 &
pids+=($!)

# Run memory tests
node --env-file-if-exists=.env --require tsx/cjs ../../node_modules/mocha/bin/mocha.js \
  --timeout 15000 "${memory_specs[@]}" > "$tmp/memory.out" 2>&1 &
pids+=($!)

# Run expression tests
node --env-file-if-exists=.env --require tsx/cjs ../../node_modules/mocha/bin/mocha.js \
  --timeout 15000 "${expression_specs[@]}" > "$tmp/expression.out" 2>&1 &
pids+=($!)

# Run other tests
node --env-file-if-exists=.env --require tsx/cjs ../../node_modules/mocha/bin/mocha.js \
  --timeout 15000 "${other_specs[@]}" > "$tmp/other.out" 2>&1 &
pids+=($!)

# Wait for all processes
status=0
for pid in "${pids[@]}"; do
  wait "$pid" || status=1
done

# Combine results
passing=0
failing=0
skipped=0

for out in "$tmp"/*.out; do
  p=$(sed -n -E 's/^ *([0-9]+) passing\b.*/\1/p' "$out" 2>/dev/null | tail -n 1)
  f=$(sed -n -E 's/^ *([0-9]+) failing\b.*/\1/p' "$out" 2>/dev/null | tail -n 1)
  s=$(sed -n -E 's/^ *([0-9]+) pending\b.*/\1/p' "$out" 2>/dev/null | tail -n 1)
  passing=$((passing + ${p:-0}))
  failing=$((failing + ${f:-0}))
  skipped=$((skipped + ${s:-0}))
done

elapsed=$((SECONDS - start))
elapsed_text=$(printf '%02d:%02d' $((elapsed / 60)) $((elapsed % 60)))

# Create combined log
: > "$combined"
for out in "$tmp"/*.out; do
  name=$(basename "$out" .out)
  echo "===== $name =====" >> "$combined"
  cat "$out" >> "$combined"
done
rm -rf "$tmp"

echo "$combined"

if [ "$status" -eq 0 ] && [ "$failing" -eq 0 ]; then
  echo "TIME: $elapsed_text, SUCCESS: $passing, SKIP: $skipped"
else
  echo "TIME: $elapsed_text, FAIL: $failing/$((passing + failing)), SKIP: $skipped"
fi
exit "$status"
