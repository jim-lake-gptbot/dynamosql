import { SQLError } from '@/error';

import { compileAsync } from '../expression/value';

import type { CellValue } from '../engine';
import type { EvaluationState } from '../expression';
import type { SourceRow } from '../handler_types';

const EMPTY_ROW: SourceRow = { source: new Map(), group: null, result: null };

export async function evaluateCell(
  expr: unknown,
  state: EvaluationState,
  row: SourceRow = EMPTY_ROW
): Promise<CellValue> {
  const compiled = compileAsync(expr, state);
  const value =
    compiled.kind === 'static'
      ? compiled.value
      : compiled.kind === 'row'
        ? compiled.func(state, row)
        : await compiled.func(state, row);
  return value ?? null;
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
