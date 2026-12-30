import { SQLError } from '@/error';

import { compileAsync } from '../expression/value';

import type { CellValue } from '../engine';
import type { EvaluationState, GetValueResult } from '../expression';
import type { SourceRow } from '../handler_types';

const EMPTY_ROW: SourceRow = { source: new Map(), group: null, result: null };

export function evaluateCompiled(
  compiled: GetValueResult,
  state: EvaluationState,
  row: SourceRow = EMPTY_ROW
): CellValue | Promise<CellValue> {
  if (compiled.kind === 'async') {
    return compiled.func(state, row).then((value) => value ?? null);
  }
  const value =
    compiled.kind === 'static' ? compiled.value : compiled.func(state, row);
  return value ?? null;
}

export function evaluateCellValue(
  expr: unknown,
  state: EvaluationState,
  row: SourceRow = EMPTY_ROW
): CellValue | Promise<CellValue> {
  return evaluateCompiled(compileAsync(expr, state), state, row);
}

export async function evaluateCell(
  expr: unknown,
  state: EvaluationState,
  row: SourceRow = EMPTY_ROW
): Promise<CellValue> {
  const value = evaluateCellValue(expr, state, row);
  return value instanceof Promise ? await value : value;
}

export function staticCell(
  expr: unknown,
  state: EvaluationState
): { value: CellValue } | null {
  try {
    const result = compileAsync(expr, state);
    return result.kind === 'static' ? { value: result.value } : null;
  } catch (err) {
    if (err instanceof SQLError) {
      return null;
    }
    throw err;
  }
}
