#!/usr/bin/env bash
set -uo pipefail

# Runs the suite as resource groups, in parallel processes.
#   free       no raw or mvcc tables; sharded across TEST_FREE_SHARDS processes,
#              in an empty DynamoDB namespace so raw DDL elsewhere is invisible
#   raw        _dynamodb fixture tables; two shards, the second using its own
#              copy of the fixtures (namespace t_raw1_, MySQL database _dynamodb_r1)
#   mvcc       mvcc_boot tables; one process, concurrent with raw and free
#   exclusive  touches the base namespace and server-wide state; starts once raw
#              and mvcc finish, alongside the rest of free
#   globals    writes MySQL global variables; runs alone at the end
# With TEST_RUN_SLOW=1 the slow-only work also runs, concurrently, in jobs that
# each use their own DynamoDB namespace (TEST_NAMESPACE_PREFIX), so they need no
# fixtures and cannot see each other. Slow work that needs the fixtures runs in
# the raw process.
# Each process writes its own /tmp log, combined into one log at the end.
# Extra arguments (for example --grep <pattern>) are passed to every mocha process.
# Prints the combined log path and one summary line.

cd "$(dirname "$0")/.."

start=$SECONDS
label=test
[ "${TEST_RUN_SLOW:-}" = "1" ] && label=slow
combined="/tmp/dynamosql-${label}-$(date +%Y%m%d-%H%M%S)-$$.txt"

extra_args=("$@")
rm -rf .build
node scripts/build-tests.cjs "$PWD/.build" || { echo "FAIL 0/0 (test build failed)"; exit 1; }
export TEST_BUILD_DIR="$PWD/.build"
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
  test/unit_misc/query_abort.test.ts
  test/unit_misc/query_stream.test.ts
  test/unit_misc/user_functions.test.ts
  test/unit_misc/wait_for_table_signal.test.ts
)
free_specs=(
  test/expression/expression.test.js
  test/expression/get_value_interval.test.js
  test/expression/get_value_phase1.test.js
  test/ctas_types/ctas_types.test.js
  test/memory/memory.test.js
  test/memory/memory_multi_commit.test.ts
  test/lock/row_lock.test.ts
)
lock_specs=( test/lock/ddl_lock.test.ts )
raw_specs=(
  test/expression/expression_raw.test.js
  test/select/select.test.js
  test/insert/insert.test.js
  test/update/update.test.js
  test/delete/delete.test.js
  test/replace/replace.test.js
  test/join/join.test.js
  test/client_opts/client_opts.test.js
  test/ddl/ddl_raw.test.js
  test/raw_only/raw_only_fixture.test.js
)
raw_unit_specs=(
  test/client_opts/option_smoke.test.js
  test/client_opts/promise_api.test.js
  test/unit_misc/raw_ctas_no_pk.test.ts
  test/unit_misc/shared_instance_reads.test.ts
  test/unit_misc/show_raw_format.test.ts
  test/unit_misc/atomic_update_concurrency.test.ts
)
mvcc_specs=(
  test/mvcc_select/*.test.js
  test/mvcc_select/mvcc_reader_lease.test.ts
  test/mvcc_select/mvcc_read_conflict.test.ts
  test/mvcc_select/mvcc_multi_delete_conflict.test.ts
  test/mvcc_select/mvcc_multi_update_conflict.test.ts
  test/unit_misc/mvcc_single_delete_fallback.test.ts
  test/unit_misc/mvcc_single_update_fallback.test.ts
)
slow_mvcc_specs=(
  test/mvcc/mvcc.test.ts
  test/mvcc/mvcc_ddl_concurrent.test.ts
  test/mvcc/mvcc_transaction.test.ts
  test/mvcc/mvcc_out_of_order_vacuum.test.ts
  test/mvcc/mvcc_insert.test.ts
  test/mvcc/mvcc_spec_storage.test.ts
  test/mvcc/mvcc_vacuum.test.ts
)
slow_mvcc_misc_specs=(
  test/mvcc/mvcc_partiql.test.ts
  test/mvcc/mvcc_ddl.test.js
  test/mvcc/mvcc_select.test.js
  test/mvcc/mvcc_pushdown.test.ts
)
slow_raw_only_specs=(
  test/raw_only/raw_only.test.js
)
# Slow registrations in these specs create their own raw tables and read no fixtures.
slow_raw_ddl_specs=(
  test/ddl/ddl.test.js
  test/insert/insert.test.js
  test/join/join.test.js
)
slow_shared_ddl_specs=(
  test/unit_misc/shared_instance_ddl.test.ts
)
slow_raw_ddl_fixture_sql=default_insert_raw.sql
globals_specs=(
  test/expression/expression_globals.test.js
)
namespace_optimize_specs=(
  test/mvcc/mvcc_namespace_optimize.test.ts
)
exclusive_specs=(
  test/expression/expression_exclusive.test.js
  test/ctas_types/ctas_types_exclusive.test.js
  test/ddl/ddl.test.js
  test/information_schema/information_schema.test.js
  test/performance_schema/performance_schema.test.js
  test/performance_schema/performance_schema_error.test.js
  test/lock/lock.test.js
  test/lock/lock_contention.test.ts
  test/unit_misc/show_binary_log_status.test.ts
  test/unit_misc/show_binary_logs.test.ts
  test/unit_misc/show_grants.test.ts
  test/unit_misc/show_replica_status.test.ts
  test/unit_misc/show_variables.test.ts
  test/unit_misc/unit_query.test.ts
  test/mvcc_select/mvcc_boot_optimize.test.ts
)

assigned=" ${free_unit_specs[*]} ${free_specs[*]} ${lock_specs[*]} ${raw_specs[*]} ${raw_unit_specs[*]} ${mvcc_specs[*]} ${slow_mvcc_specs[*]} ${slow_mvcc_misc_specs[*]} ${slow_raw_only_specs[*]} ${slow_shared_ddl_specs[*]} ${exclusive_specs[*]} ${globals_specs[*]} ${namespace_optimize_specs[*]} "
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
  local envs=()
  while [ "$1" != "--" ]; do
    envs+=("$1")
    shift
  done
  shift
  names+=("$name")
  env "${envs[@]}" bash scripts/run-tests.sh "test-$name" "$env_spec" "$@" "${extra_args[@]}" > "$tmp/$name.out" 2>&1 &
  pids+=($!)
  if [[ "$name" == raw* || "$name" == mvcc ]]; then
    blockers+=($!)
  fi
}
blockers=()

if [ "${TEST_RUN_SLOW:-}" = "1" ]; then
  # Each job is one namespace; its specs run in sequence and split across its shards.
  slow_jobs=(
    "storage 2 test/mvcc/mvcc_spec_storage.test.ts"
    "insert 2 test/mvcc/mvcc_insert.test.ts"
    "ddl_concurrent 1 test/mvcc/mvcc_ddl_concurrent.test.ts"
    "transaction 1 test/mvcc/mvcc_transaction.test.ts"
    "ooo_vacuum 1 test/mvcc/mvcc_out_of_order_vacuum.test.ts"
    "lifecycle 2 test/mvcc/mvcc.test.ts ${slow_mvcc_misc_specs[*]}"
    "vacuum 1 test/mvcc/mvcc_vacuum.test.ts"
    "rawonly 2 ${slow_raw_only_specs[*]}"
    "ddl 1 ${slow_raw_ddl_specs[*]}"
    "shared_ddl 1 ${slow_shared_ddl_specs[*]}"
  )
  for job in "${slow_jobs[@]}"; do
    read -r job_name job_shards job_specs <<< "$job"
    read -r -a job_specs <<< "$job_specs"
    for ((i = 0; i < job_shards; i++)); do
      launch "slow-$job_name$i" TEST_NAMESPACE_PREFIX="t_${job_name}${i}_" TEST_MVCC_BOOTSTRAP=1 TEST_REGISTRATION=slow TEST_SQL_EXCLUDE=$slow_raw_ddl_fixture_sql TEST_SHARD_COUNT=$job_shards TEST_SHARD_INDEX=$i -- --require test/shard_hooks.ts "${job_specs[@]}"
    done
  done

  launch raw TEST_SQL_EXCLUDE=insert_numeric_key_error.sql,insert_numeric_key_ignore.sql,join_right_raw.sql -- "${raw_specs[@]}" "${raw_unit_specs[@]}"
  launch free0 TEST_NAMESPACE_PREFIX=t_free_ -- "${free_specs[@]}" "${free_unit_specs[@]}"
  launch lock TEST_NAMESPACE_PREFIX=t_lock_ -- "${lock_specs[@]}"
  launch mvcc -- "${mvcc_specs[@]}"
  exclusive_env=(TEST_REGISTRATION=fast)
else
  launch raw0 TEST_SHARD_COUNT=2 TEST_SHARD_INDEX=0 -- "${raw_specs[@]}" "${raw_unit_specs[@]}" "${slow_raw_only_specs[@]}"
  launch raw1 TEST_SHARD_COUNT=2 TEST_SHARD_INDEX=1 TEST_NAMESPACE_PREFIX=t_raw1_ TEST_MYSQL_RAW_DATABASE=_dynamodb_r1 -- "${raw_specs[@]}" "${slow_raw_only_specs[@]}" "${free_unit_specs[@]}"
  exclusive_env=()
  mvcc_specs+=("${slow_mvcc_specs[@]}" "${slow_mvcc_misc_specs[@]}")

  for ((i = 0; i < shards; i++)); do
    launch "free$i" TEST_NAMESPACE_PREFIX=t_free_ TEST_MVCC_BOOTSTRAP=1 TEST_SHARD_COUNT=$shards TEST_SHARD_INDEX=$i -- --require test/shard_hooks.ts "${free_specs[@]}"
  done
  launch lock TEST_NAMESPACE_PREFIX=t_lock_ -- "${lock_specs[@]}"
  launch mvcc -- "${mvcc_specs[@]}"
fi

status=0
for pid in "${blockers[@]}"; do
  wait "$pid" || status=1
done
launch exclusive "${exclusive_env[@]}" -- "${exclusive_specs[@]}"
for pid in "${pids[@]}"; do
  wait "$pid" || status=1
done

names+=(globals)
env "${exclusive_env[@]}" bash scripts/run-tests.sh test-globals "$env_spec" "${globals_specs[@]}" "${extra_args[@]}" > "$tmp/globals.out" 2>&1 || status=1

optimize_prefixes=(t_raw1_ t_free_)
if [ "${TEST_RUN_SLOW:-}" = "1" ]; then
  optimize_prefixes=(t_free_)
  for job in "${slow_jobs[@]}"; do
    read -r job_name job_shards _ <<< "$job"
    for ((i = 0; i < job_shards; i++)); do
      optimize_prefixes+=("t_${job_name}${i}_")
    done
  done
fi
optimize_pids=()
for prefix in "${optimize_prefixes[@]}"; do
  launch "optimize-${prefix%_}" TEST_NAMESPACE_PREFIX="$prefix" TEST_MVCC_BOOTSTRAP=1 -- "${namespace_optimize_specs[@]}"
  optimize_pids+=($!)
done
for pid in "${optimize_pids[@]}"; do
  wait "$pid" || status=1
done

passing=0
failing=0
skipped=0
index=""
logs=()
for name in "${names[@]}"; do
  log=$(sed -n 1p "$tmp/$name.out")
  logs+=("$log")
  result=$(tail -n 1 "$tmp/$name.out")
  group_passing=$(sed -n -E 's/^ *([0-9]+) passing\b.*/\1/p' "$log" 2>/dev/null | tail -n 1)
  group_failing=$(sed -n -E 's/^ *([0-9]+) failing\b.*/\1/p' "$log" 2>/dev/null | tail -n 1)
  group_pending=$(sed -n -E 's/^ *([0-9]+) pending\b.*/\1/p' "$log" 2>/dev/null | tail -n 1)
  index+="$name: ${group_passing:-0} passing, ${group_failing:-0} failing, ${group_pending:-0} pending"$'\n'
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
      failing=$((failing + 1))
      ;;
  esac
done
rm -rf "$tmp"

elapsed=$((SECONDS - start))
elapsed_text=$(printf '%02d:%02d' $((elapsed / 60)) $((elapsed % 60)))
: > "$combined"
if [ "$status" -eq 0 ] && [ "$failing" -eq 0 ]; then
  summary="SUCCESS: $passing, SKIP: $skipped"
  code=0
else
  printf '%s\n' "$index" >> "$combined"
  summary="FAIL: $failing/$((passing + failing)), SKIP: $skipped"
  code=1
fi
for i in "${!names[@]}"; do
  echo "===== ${names[$i]} =====" >> "$combined"
  cat "${logs[$i]}" >> "$combined" 2>/dev/null
  rm -f "${logs[$i]}"
done
echo "$combined"
echo "TIME: $elapsed_text, $summary"
exit "$code"
