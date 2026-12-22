#!/bin/sh
# BENCH.md section 3, task 15: one probe, run in order. Only one timing process runs at a time
# because bench/mysql.mjs starts its workers one after another, and this script starts nothing else.
#
#   sh bench/investigation/task15-run-probe.sh <name> [candidate.mjs]
#
# With no candidate the script runs the self run (baseline against itself) for the noise floor.
# Steps: idle check -> paired timing (5 pairs, 3 warm-up passes, 3 samples x 1 pass; the timing run
# also runs the candidate oracle compare and stores it in timing.json) -> keep a copy of the candidate
# oracle -> untimed semantic check -> untimed memory check.
# Output: bench-results/investigation/15/<name>/ (timing.json, stdout/stderr, oracle-candidate.jsonl,
# semantics.json). The memory record goes to bench-results/investigation/15/memory/<name>-candidate.json.

set -u
NAME="${1:?probe name}"
CAND="${2:-}"
cd "$(dirname "$0")/../.." || exit 2
OUT="bench-results/investigation/15/$NAME"
mkdir -p "$OUT"

# Idle check: no node process other than the Kiro agent may be running (the agent is a node process
# whose command line contains "kiro"). Bench workers and the driver are all node processes.
for pid in $(pgrep -x node 2>/dev/null); do
  if ! tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null | grep -qi kiro; then
    echo "node process $pid is running; refusing to start $NAME" >&2
    tr '\0' ' ' < "/proc/$pid/cmdline" >&2; echo >&2
    exit 2
  fi
done

echo "start $(date -u +%FT%TZ) load $(cat /proc/loadavg)" > "$OUT/run-log.txt"
if [ -n "$CAND" ]; then
  node bench/mysql.mjs --candidate-build "$CAND" --pairs 5 --warmup-passes 3 --samples 3 --passes-per-sample 1 \
    --out "$OUT/timing.json" > "$OUT/stdout.log" 2> "$OUT/stderr.log"
else
  node bench/mysql.mjs --pairs 5 --warmup-passes 3 --samples 3 --passes-per-sample 1 \
    --out "$OUT/timing.json" > "$OUT/stdout.log" 2> "$OUT/stderr.log"
fi
echo "timing exit $? $(date -u +%FT%TZ) load $(cat /proc/loadavg)" >> "$OUT/run-log.txt"

# The timing run writes its candidate oracle to the shared bench-results/oracle-candidate.jsonl.
# Keep a per-probe copy, because the next run overwrites it.
if [ -n "$CAND" ] && [ -f bench-results/oracle-candidate.jsonl ]; then
  cp bench-results/oracle-candidate.jsonl "$OUT/oracle-candidate.jsonl"
  node bench/investigation/task15-semantics.mjs --build "$CAND" --out "$OUT/semantics.json" \
    > "$OUT/semantics.stdout" 2> "$OUT/semantics.stderr"
  echo "semantics exit $?" >> "$OUT/run-log.txt"
  node --expose-gc bench/investigation/task15-memory.mjs --build "$CAND" --label "$NAME-candidate" \
    > "$OUT/memory.stdout" 2> "$OUT/memory.stderr"
  echo "memory exit $?" >> "$OUT/run-log.txt"
fi
echo "done $(date -u +%FT%TZ)" >> "$OUT/run-log.txt"
cat "$OUT/run-log.txt"
