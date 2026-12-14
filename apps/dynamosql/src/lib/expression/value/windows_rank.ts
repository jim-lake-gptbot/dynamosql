import { SQLError } from '@/error';
import { assertArgCount } from '@/lib/helpers/arg_count';
import { convertBigInt } from '@/lib/helpers/sql_conversion';

import type { WindowFunction } from './types';
import type { Function as FunctionExpr } from 'node-sql-parser/build/mysql';

const noAccumulate = { add() {}, remove() {} };

function rowNumber(): ReturnType<WindowFunction> {
  return {
    frame: { start: 'unbounded', end: 0 },
    create: () => ({
      ...noAccumulate,
      result: (_state, _row, position) => position.index + 1,
    }),
  };
}

function rank(): ReturnType<WindowFunction> {
  return {
    frame: { start: 'unbounded', end: 'before_peer_group' },
    create: () => ({
      ...noAccumulate,
      result: (_state, _row, position) => position.peerStart + 1,
    }),
  };
}

function denseRank(): ReturnType<WindowFunction> {
  return {
    frame: { start: 'unbounded', end: 'peer_group_end' },
    create: () => ({
      ...noAccumulate,
      result: (_state, _row, position) => position.peerGroup + 1,
    }),
  };
}

function percentRank(): ReturnType<WindowFunction> {
  return {
    frame: { start: 'unbounded', end: 'before_peer_group' },
    create: () => ({
      ...noAccumulate,
      result: (_state, _row, position) =>
        position.count === 1 ? 0 : position.peerStart / (position.count - 1),
    }),
  };
}

function cumeDist(): ReturnType<WindowFunction> {
  return {
    frame: { start: 'unbounded', end: 'peer_group_end' },
    create: () => ({
      ...noAccumulate,
      result: (_state, _row, position) =>
        (position.peerEnd + 1) / position.count,
    }),
  };
}

function ntile(
  expr: Parameters<WindowFunction>[0]
): ReturnType<WindowFunction> {
  const call = expr as FunctionExpr;
  assertArgCount(call, 1);
  const [arg] = call.args.value as {
    type?: string;
    value?: number | bigint | string;
  }[];
  if (arg?.type !== 'number' && arg?.type !== 'bigint') {
    throw new SQLError({ err: 'ER_WRONG_ARGUMENTS', args: ['ntile'] });
  }
  const buckets = convertBigInt(arg.value);
  if (buckets === null || buckets < 1n || buckets > 9223372036854775807n) {
    throw new SQLError({ err: 'ER_WRONG_ARGUMENTS', args: ['ntile'] });
  }
  return {
    frame: { start: 'unbounded', end: 'unbounded' },
    create: () => ({
      ...noAccumulate,
      result: (_state, _row, position) => {
        const total = BigInt(position.count);
        const size = total / buckets;
        const extra = total % buckets;
        const index = BigInt(position.index);
        const cutoff = extra * (size + 1n);
        return index < cutoff
          ? index / (size + 1n) + 1n
          : (index - cutoff) / size + extra + 1n;
      },
    }),
  };
}

export const WindowRankFunctions: Record<string, WindowFunction> = {
  row_number: rowNumber,
  rank,
  dense_rank: denseRank,
  percent_rank: percentRank,
  cume_dist: cumeDist,
  ntile,
};
