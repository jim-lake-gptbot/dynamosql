import { SQLError } from '@/error';
import { convertNum } from '@/lib/helpers/sql_conversion';
import type { MysqlValue } from '@/lib/types/value_type';

import { getExprMysqlType } from '../mysql_type';

import { minMaxComparison } from './aggregates_basic';
import { createBitReader } from './aggregates_extra';
import { createUnitTotal, createUnitReader, decimalMean } from './decimal_arith';
import { resolveFrame } from './frame';
import { getValue } from './get_value';

import type { RowFunc, WindowAccumulatorFactory } from '../evaluate';
import type { CompileState, WindowFunction } from './types';
import type { AggrFunc } from 'node-sql-parser/build/mysql';

interface Queue<T> {
  push(item: T): void;
  shift(): T | undefined;
}

function createQueue<T>(): Queue<T> {
  const items: T[] = [];
  let head = 0;
  return {
    push(item) {
      items.push(item);
    },
    shift() {
      const item = items[head];
      head++;
      if (head * 2 > items.length) {
        items.splice(0, head);
        head = 0;
      }
      return item;
    },
  };
}

function rejectDistinct(expr: AggrFunc): void {
  if (expr.args.distinct) {
    throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
  }
}

function windowAggregate(
  build: (
    expr: AggrFunc,
    state: CompileState,
    sliding: boolean
  ) => WindowAccumulatorFactory
): WindowFunction {
  return (expr, state) => {
    if (expr.type !== 'aggr_func' || expr.args.orderby) {
      throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
    }
    const frame = resolveFrame(expr);
    if (!frame) {
      throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
    }
    return { frame, create: build(expr, state, frame.start !== 'unbounded') };
  };
}

function minMaxWindow(
  expr: AggrFunc,
  state: CompileState,
  sliding: boolean,
  pickGreater: boolean
): WindowAccumulatorFactory {
  const { convert, better } = minMaxComparison(expr, state, pickGreater);
  const operand = getValue(expr.args.expr, state);
  const read: RowFunc =
    operand.kind === 'static' ? () => operand.value : operand.func;
  return () => {
    let best: MysqlValue = null;
    const candidates: { seq: number; value: MysqlValue }[] = [];
    let head = 0;
    let added = 0;
    let removed = 0;
    return {
      add(runState, row) {
        const seq = added++;
        const value = convert(read(runState, row));
        if (value === null) {
          return;
        }
        if (!sliding) {
          if (best === null || better(value, best)) {
            best = value;
          }
          return;
        }
        while (candidates.length > head) {
          const back = candidates[candidates.length - 1];
          if (back === undefined || better(back.value, value)) {
            break;
          }
          candidates.pop();
        }
        candidates.push({ seq, value });
      },
      remove() {
        const seq = removed++;
        if (candidates[head]?.seq === seq) {
          head++;
        }
        if (head * 2 > candidates.length) {
          candidates.splice(0, head);
          head = 0;
        }
      },
      result() {
        if (!sliding) {
          return best;
        }
        const front = candidates[head];
        return front === undefined ? null : front.value;
      },
    };
  };
}

function statsWindow(
  expr: AggrFunc,
  state: CompileState,
  sliding: boolean,
  sample: boolean,
  root: boolean
): WindowAccumulatorFactory {
  rejectDistinct(expr);
  getExprMysqlType(expr, state);
  const operand = getValue(expr.args.expr, state);
  const read: RowFunc =
    operand.kind === 'static' ? () => operand.value : operand.func;
  return () => {
    let count = 0;
    let mean = 0;
    let sumSquares = 0;
    const entered = createQueue<number | null>();
    return {
      add(runState, row) {
        const value = convertNum(read(runState, row));
        if (sliding) {
          entered.push(value);
        }
        if (value === null) {
          return;
        }
        count++;
        const delta = value - mean;
        mean += delta / count;
        sumSquares += delta * (value - mean);
      },
      remove() {
        const value = entered.shift();
        if (value === null || value === undefined) {
          return;
        }
        count--;
        if (count === 0) {
          mean = 0;
          sumSquares = 0;
          return;
        }
        const previousMean = mean - (value - mean) / count;
        sumSquares -= (value - previousMean) * (value - mean);
        mean = previousMean;
      },
      result() {
        const divisor = sample ? count - 1 : count;
        if (divisor <= 0) {
          return null;
        }
        const variance = Math.max(0, sumSquares) / divisor;
        return root ? Math.sqrt(variance) : variance;
      },
    };
  };
}

function bitWindow(
  expr: AggrFunc,
  state: CompileState,
  sliding: boolean,
  include: (count: number, nonNull: number) => boolean
): WindowAccumulatorFactory {
  rejectDistinct(expr);
  getExprMysqlType(expr, state);
  const readBits = createBitReader(expr, state);
  return () => {
    const counts = Array.from({ length: 64 }, () => 0);
    let nonNull = 0;
    const entered = createQueue<bigint | null>();
    function apply(bits: bigint, delta: number) {
      for (let bit = 0; bit < 64; bit++) {
        if ((bits >> BigInt(bit)) & 1n) {
          counts[bit] = (counts[bit] ?? 0) + delta;
        }
      }
    }
    return {
      add(runState, row) {
        const bits = readBits(runState, row);
        if (sliding) {
          entered.push(bits);
        }
        if (bits !== null) {
          apply(bits, 1);
          nonNull++;
        }
      },
      remove() {
        const bits = entered.shift();
        if (bits !== null && bits !== undefined) {
          apply(bits, -1);
          nonNull--;
        }
      },
      result() {
        let total = 0n;
        for (const [bit, count] of counts.entries()) {
          if (include(count, nonNull)) {
            total |= 1n << BigInt(bit);
          }
        }
        return total;
      },
    };
  };
}

export const WindowAggregateFunctions: Record<string, WindowFunction> = {
  count: windowAggregate((expr, state, sliding) => {
    rejectDistinct(expr);
    if ((expr.args.expr as { type?: string }).type === 'star') {
      return () => {
        let total = 0;
        return {
          add() {
            total++;
          },
          remove() {
            total--;
          },
          result() {
            return total;
          },
        };
      };
    }
    const operand = getValue(expr.args.expr, state);
    const read: RowFunc =
      operand.kind === 'static' ? () => operand.value : operand.func;
    return () => {
      let total = 0;
      const entered = createQueue<boolean>();
      return {
        add(runState, row) {
          const value = read(runState, row);
          const present = value !== null;
          if (sliding) {
            entered.push(present);
          }
          if (present) {
            total++;
          }
        },
        remove() {
          if (entered.shift()) {
            total--;
          }
        },
        result() {
          return total;
        },
      };
    };
  }),
  avg: windowAggregate((expr, state, sliding) => {
    rejectDistinct(expr);
    const info = getExprMysqlType(expr, state);
    const operand = getValue(expr.args.expr, state);
    const read: RowFunc =
      operand.kind === 'static' ? () => operand.value : operand.func;
    if (info.type === 'DECIMAL') {
      const argInfo = getExprMysqlType(expr.args.expr, state);
      const unitsOf = createUnitReader(argInfo);
      return () => {
        const total = createUnitTotal();
        let count = 0;
        const entered = createQueue<number | bigint | null>();
        return {
          add(runState, row) {
            const units = unitsOf(read(runState, row));
            if (sliding) {
              entered.push(units);
            }
            if (units !== null) {
              total.add(units);
              count++;
            }
          },
          remove() {
            const units = entered.shift();
            if (units !== null && units !== undefined) {
              total.remove(units);
              count--;
            }
          },
          result() {
            return count === 0
              ? null
              : decimalMean(total.result(), count, argInfo, info);
          },
        };
      };
    }
    return () => {
      let total = 0;
      let count = 0;
      const entered = createQueue<number | null>();
      return {
        add(runState, row) {
          const value = convertNum(read(runState, row));
          if (sliding) {
            entered.push(value);
          }
          if (value !== null) {
            total += value;
            count++;
          }
        },
        remove() {
          const value = entered.shift();
          if (value !== null && value !== undefined) {
            total -= value;
            count--;
          }
        },
        result() {
          return count === 0 ? null : total / count;
        },
      };
    };
  }),
  min: windowAggregate((expr, state, sliding) =>
    minMaxWindow(expr, state, sliding, false)
  ),
  max: windowAggregate((expr, state, sliding) =>
    minMaxWindow(expr, state, sliding, true)
  ),
  std: windowAggregate((expr, state, sliding) =>
    statsWindow(expr, state, sliding, false, true)
  ),
  stddev: windowAggregate((expr, state, sliding) =>
    statsWindow(expr, state, sliding, false, true)
  ),
  stddev_pop: windowAggregate((expr, state, sliding) =>
    statsWindow(expr, state, sliding, false, true)
  ),
  stddev_samp: windowAggregate((expr, state, sliding) =>
    statsWindow(expr, state, sliding, true, true)
  ),
  variance: windowAggregate((expr, state, sliding) =>
    statsWindow(expr, state, sliding, false, false)
  ),
  var_pop: windowAggregate((expr, state, sliding) =>
    statsWindow(expr, state, sliding, false, false)
  ),
  var_samp: windowAggregate((expr, state, sliding) =>
    statsWindow(expr, state, sliding, true, false)
  ),
  bit_and: windowAggregate((expr, state, sliding) =>
    bitWindow(expr, state, sliding, (count, nonNull) => count === nonNull)
  ),
  bit_or: windowAggregate((expr, state, sliding) =>
    bitWindow(expr, state, sliding, (count) => count > 0)
  ),
  bit_xor: windowAggregate((expr, state, sliding) =>
    bitWindow(expr, state, sliding, (count) => count % 2 === 1)
  ),
};
