import { SQLError } from '@/error';
import { assertArgCount } from '@/lib/helpers/arg_count';

import type { GetValueResult } from '../evaluate';
import type { CompileState, FunctionHandler } from './types';
import type {
  ColumnRef,
  Function as FunctionExpr,
} from 'node-sql-parser/build/mysql';

function valuesHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 1);
  const arg = expr.args.value[0] as ColumnRef | undefined;
  if (arg?.type !== 'column_ref' || !state.insertRow) {
    throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
  }
  const name = String(arg.column).toLowerCase();
  return {
    kind: 'row',
    func: (runState) => {
      return runState.insertRow?.[name] ?? null;
    },
  };
}

export const ValuesFunctions: Record<string, FunctionHandler> = {
  values: valuesHandler,
};
