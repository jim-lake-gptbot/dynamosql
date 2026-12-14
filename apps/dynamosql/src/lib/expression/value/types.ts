import type { MysqlValue } from '@/lib/types/value_type';

import type {
  AccumulatorFactory,
  AsyncFunc,
  WindowAccumulatorFactory,
  EvaluationState,
  Frame,
  GetValueResult,
  RowFunc,
} from '../evaluate';
import type {
  AggrFunc,
  Binary,
  ExpressionValue,
  Function as FunctionExpr,
} from 'node-sql-parser/build/mysql';

export type SyncGetValueResult = Exclude<GetValueResult, { kind: 'async' }>;

export interface AsyncOperand {
  func: AsyncFunc;
  slot: { value: MysqlValue };
}

export interface CompileState extends EvaluationState {
  operands: AsyncOperand[];
  scope: 'aggregate' | 'window' | null;
}

export type FunctionHandler = (
  expr: FunctionExpr,
  state: CompileState
) => GetValueResult;
export type OperatorHandler = (
  expr: Binary,
  state: CompileState
) => GetValueResult;
export type AggregateFunction = (
  expr: AggrFunc,
  state: CompileState
) => AccumulatorFactory;

export type WindowFunction = (
  expr: AggrFunc | FunctionExpr,
  state: CompileState
) => { frame: Frame; create: WindowAccumulatorFactory };

export interface FrameBoundNode {
  type: string;
  value: unknown;
}
export type FrameClause =
  | { type: 'rows'; expr: FrameBoundNode }
  | {
      type: 'binary_expr';
      operator: 'BETWEEN';
      left: FrameBoundNode;
      right: { value: FrameBoundNode[] };
    };
export interface WindowSpecification {
  partitionby: { expr: ExpressionValue }[] | null;
  orderby: { expr: ExpressionValue; type: 'ASC' | 'DESC' | null }[] | null;
  window_frame_clause: FrameClause | null;
}
export interface WindowOver {
  type: 'window';
  as_window_specification:
    string | { window_specification: WindowSpecification };
}

export type { RowFunc };
