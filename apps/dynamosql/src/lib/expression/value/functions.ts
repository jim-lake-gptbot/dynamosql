import { setTimeout as sleepTimer } from 'node:timers/promises';

import { SQLError } from '@/error';
import { assertArgCount } from '@/lib/helpers/arg_count';
import { convertNum } from '@/lib/helpers/sql_conversion';

import { convertHandler } from './cast';
import { CompareFunctions } from './func_compare';
import { DateBasicFunctions } from './func_date_basic';
import { DateCalcFunctions } from './func_date_calc';
import { JsonArrayFunctions } from './func_json_array';
import { JsonBuildFunctions } from './func_json_build';
import { JsonInspectFunctions } from './func_json_inspect';
import { JsonModifyFunctions } from './func_json_modify';
import { JsonQueryFunctions } from './func_json_query';
import { JsonSearchFunctions } from './func_json_search';
import { JsonValidationFunctions } from './func_json_validation';
import { MathAdvancedFunctions } from './func_math_advanced';
import { MathBasicFunctions } from './func_math_basic';
import { MathExtraFunctions } from './func_math_extra';
import { MiscFunctions } from './func_misc';
import { StringAdvancedFunctions } from './func_string_advanced';
import { StringBasicAFunctions } from './func_string_basic_a';
import { StringBasicBFunctions } from './func_string_basic_b';
import { StringEncodingFunctions } from './func_string_encoding';
import { StringRegexpFunctions } from './func_string_regexp';
import { TimeFunctions } from './func_time';
import { ValuesFunctions } from './func_values';
import { getValue } from './get_value';

import type { EvaluationState, GetValueResult } from '../evaluate';
import type { CompileState, FunctionHandler } from './types';
import type { Function as FunctionExpr } from 'node-sql-parser/build/mysql';

function sleepHandler(expr: FunctionExpr, state: CompileState): GetValueResult {
  assertArgCount(expr, 1);
  const arg = getValue(expr.args.value[0], state);
  async function sleep(
    seconds: number | null,
    runState: EvaluationState
  ): Promise<bigint> {
    const { signal } = runState;
    if (seconds === null || seconds < 0) {
      if (runState.session.strictMode) {
        throw new SQLError({ err: 'ER_WRONG_ARGUMENTS', args: ['sleep'] });
      }
      return 0n;
    }
    try {
      await sleepTimer(seconds * 1000, undefined, { signal });
    } catch (err) {
      throw signal.aborted
        ? new SQLError({ err: 'ER_QUERY_INTERRUPTED' })
        : err;
    }
    return 0n;
  }
  if (arg.kind === 'static') {
    const seconds = convertNum(arg.value);
    return { kind: 'async', func: (runState) => sleep(seconds, runState) };
  }
  const { func } = arg;
  return {
    kind: 'async',
    func: (runState, row) => sleep(convertNum(func(runState, row)), runState),
  };
}

export const FunctionHandlers: Record<string, FunctionHandler> = {
  ...CompareFunctions,
  ...DateBasicFunctions,
  ...DateCalcFunctions,
  ...JsonArrayFunctions,
  ...JsonBuildFunctions,
  ...JsonInspectFunctions,
  ...JsonModifyFunctions,
  ...JsonQueryFunctions,
  ...JsonSearchFunctions,
  ...JsonValidationFunctions,
  ...MathAdvancedFunctions,
  ...MathBasicFunctions,
  ...MathExtraFunctions,
  ...MiscFunctions,
  ...StringAdvancedFunctions,
  ...StringBasicAFunctions,
  ...StringBasicBFunctions,
  ...StringEncodingFunctions,
  ...StringRegexpFunctions,
  ...TimeFunctions,
  ...ValuesFunctions,
  convert: convertHandler,
  sleep: sleepHandler,
};
