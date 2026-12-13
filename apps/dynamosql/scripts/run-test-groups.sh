#!/usr/bin/env bash
set -uo pipefail

# Runs the default (non-slow) suite as four resource groups.
#   free       no raw or mvcc tables; sharded across TEST_FREE_SHARDS processes
#   raw        _dynamodb tables; one process
#   mvcc       mvcc_boot tables; one process, concurrent with raw and free
#   exclusive  touches everything; runs alone after the others finish
# Each process writes its own /tmp log. Prints the logs and one merged result.

cd "$(dirname "$0")/.."

shards=${TEST_FREE_SHARDS:-3}
env_spec=test/environment.test.js

free_unit_specs=(
  test/unit_misc/dynamodb_helper.test.ts
  test/unit_misc/hash_index.test.ts
  test/unit_misc/utils.test.ts
  test/unit_misc/mvcc_remove_table.test.ts
  test/unit_misc/mvcc_spec_catalog.test.ts
  test/unit_misc/mvcc_spec_values.test.ts
  test/unit_misc/mvcc_strict_reader.test.ts
  test/unit_misc/mvcc_values.test.ts
  test/unit_misc/optimize_memory.test.ts
  test/unit_misc/server_status.test.ts
  test/unit_misc/user_functions.test.ts
  test/unit_misc/wait_for_table_signal.test.ts
)
free_specs=(
  test/expression/expression.test.js
  test/expression/get_value_interval.test.js
  test/expression/get_value_phase1.test.js
  test/ctas_types/ctas_types.test.js
  test/memory/memory.test.js
)
raw_specs=(
  test/expression/expression_raw.test.js
  test/select/select.test.js
  test/insert/insert.test.js
  test/update/update.test.js
  test/delete/delete.test.js
  test/replace/replace.test.js
  test/join/join.test.js
  test/client_opts/client_opts.test.js
  test/client_opts/option_smoke.test.js
  test/client_opts/promise_api.test.js
  test/raw_only/raw_only.test.js
  test/unit_misc/raw_ctas_no_pk.test.ts
  test/unit_misc/show_raw_format.test.ts
)
mvcc_specs=(
  test/mvcc/*.test.*
  test/mvcc_select/*.test.js
  test/unit_misc/mvcc_partiql.test.ts
  test/unit_misc/mvcc_single_delete_fallback.test.ts
)
exclusive_specs=(
  test/expression/expression_exclusive.test.js
  test/ctas_types/ctas_types_exclusive.test.js
  test/ddl/ddl.test.js
  test/information_schema/information_schema.test.js
  test/lock/lock.test.js
  test/lock/lock_contention.test.ts
  test/unit_misc/show_binary_log_status.test.ts
  test/unit_misc/show_binary_logs.test.ts
  test/unit_misc/show_grants.test.ts
  test/unit_misc/show_replica_status.test.ts
  test/unit_misc/show_variables.test.ts
  test/unit_misc/unit_query.test.ts
)

assigned=" ${free_unit_specs[*]} ${free_specs[*]} ${raw_specs[*]} ${mvcc_specs[*]} ${exclusive_specs[*]} "
unassigned=()
while IFS= read -r spec; do
  [[ "$assigned" == *" $spec "* ]] || unassigned+=("$spec")
done < <(find test -name '*.test.js' -o -name '*.test.ts' | grep -vx "$env_spec" | sort)
if [ "${#unassigned[@]}" -gt 0 ]; then
  echo "FAIL 0/0 (spec files not in any group in scripts/run-test-groups.sh: ${unassigned[*]})"
  exit 1
fi

tmp=$(mktemp -d)
pids=()
names=()

launch() {
  local name=$1
  shift
  names+=("$name")
  bash scripts/run-tests.sh "test-$name" "$env_spec" "$@" > "$tmp/$name.out" 2>&1 &
  pids+=($!)
}

for ((i = 0; i < shards; i++)); do
  extra=()
  if [ "$i" -eq 0 ]; then
    extra=("${free_unit_specs[@]}")
  fi
  TEST_SHARD_COUNT=$shards TEST_SHARD_INDEX=$i launch "free$i" "${free_specs[@]}" "${extra[@]}"
done
launch raw "${raw_specs[@]}"
launch mvcc "${mvcc_specs[@]}"

status=0
for pid in "${pids[@]}"; do
  wait "$pid" || status=1
done

names+=(exclusive)
bash scripts/run-tests.sh test-exclusive "$env_spec" "${exclusive_specs[@]}" > "$tmp/exclusive.out" 2>&1 || status=1

passing=0
failing=0
skipped=0
for name in "${names[@]}"; do
  log=$(sed -n 1p "$tmp/$name.out")
  echo "$name: $log"
  result=$(tail -n 1 "$tmp/$name.out")
  case "$result" in
    SUCCESS*)
      p=$(sed -E 's/^SUCCESS ([0-9]+),.*/\1/' <<< "$result")
      s=$(sed -E 's/.*SKIP: ([0-9]+)$/\1/' <<< "$result")
      passing=$((passing + p))
      skipped=$((skipped + s))
      ;;
    FAIL\ *[0-9]/*)
      f=$(sed -E 's/^FAIL ([0-9]+)\/([0-9]+),.*/\1/' <<< "$result")
      t=$(sed -E 's/^FAIL ([0-9]+)\/([0-9]+),.*/\2/' <<< "$result")
      s=$(sed -E 's/.*SKIP: ([0-9]+)$/\1/' <<< "$result")
      failing=$((failing + f))
      passing=$((passing + t - f))
      skipped=$((skipped + s))
      ;;
    *)
      echo "$name: $result"
      failing=$((failing + 1))
      ;;
  esac
done
rm -rf "$tmp"

if [ "$status" -eq 0 ] && [ "$failing" -eq 0 ]; then
  echo "SUCCESS $passing, SKIP: $skipped"
  exit 0
fi
echo "FAIL $failing/$((passing + failing)), SKIP: $skipped"
exit 1
