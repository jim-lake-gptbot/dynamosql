import type { COLLATIONS } from '@/constants/mysql';
import type { Session } from '@/session';

import type { TableInfoMap } from '../engine';
import type {
  SourceRow,
  SourceRowResult,
  SourceRowGroup,
  SourceRowResultGroup,
} from '../handler_types';
import type { ColumnRefInfo } from '../helpers/column_ref_helper';
import type { MysqlValue } from '../types/value_type';
import type { ExprResult } from './collation/types';
import type { MysqlTypeInfo } from './mysql_type';
import type {
  AggrFunc,
  ColumnRef,
  From,
  Function as FunctionExpr,
  Select,
} from 'node-sql-parser/build/mysql';

export interface EvaluationState {
  session: Session;
  row?: SourceRow | SourceRowResult | SourceRowGroup | SourceRowResultGroup;
  columnRefMap?: Map<ColumnRef, ColumnRefInfo>;
  tableInfoMap?: TableInfoMap;
  nullableFroms?: Set<From>;
  insertRow?: Record<string, MysqlValue>;
  subqueryValues?: SubqueryValues;
  isWrite?: boolean;
  isIgnore?: boolean;
  isImplicitGroup?: boolean;
  beforeProjection?: boolean;
  signal: AbortSignal;
  aggregates?: AggregateRegistration[];
  windows?: WindowRegistration[];
  namedWindows?: Map<string, NonNullable<AggrFunc['over']>>;
}

export function isStrictWrite(state: EvaluationState): boolean {
  return (
    state.isWrite === true &&
    state.session.strictMode &&
    state.isIgnore !== true
  );
}
export type RowFunc = (state: EvaluationState, row: SourceRow) => MysqlValue;
export type AsyncFunc = (
  state: EvaluationState,
  row: SourceRow
) => Promise<MysqlValue>;
export type GetValueResult =
  | { kind: 'static'; value: MysqlValue }
  | { kind: 'row'; func: RowFunc }
  | { kind: 'async'; func: AsyncFunc };

export interface Accumulator {
  add(state: EvaluationState, row: SourceRow): void;
  result(state: EvaluationState, row: SourceRow): MysqlValue;
}
export type AccumulatorFactory = (state: EvaluationState) => Accumulator;

export interface WindowPosition {
  index: number;
  count: number;
  peerStart: number;
  peerEnd: number;
  peerGroup: number;
}
export interface WindowAccumulator {
  add(state: EvaluationState, row: SourceRow): void;
  remove(state: EvaluationState, row: SourceRow): void;
  result(
    state: EvaluationState,
    row: SourceRow,
    position: WindowPosition
  ): MysqlValue;
}
export type WindowAccumulatorFactory = (
  state: EvaluationState
) => WindowAccumulator;

export type FrameBound =
  | 'unbounded'
  | 'peer_group_start'
  | 'peer_group_end'
  | 'before_peer_group'
  | number;
export interface Frame {
  start: FrameBound;
  end: FrameBound;
}
export interface WindowKey {
  result: GetValueResult;
  collation: COLLATIONS;
  descending: boolean;
}
export interface AggregateRegistration {
  node: AggrFunc;
  create: AccumulatorFactory;
  add: (
    accumulator: Accumulator,
    state: EvaluationState,
    row: SourceRow
  ) => void | Promise<void>;
}
export interface WindowRegistration {
  node: AggrFunc | FunctionExpr;
  slot: number;
  passKey: string;
  partitionKeys: WindowKey[];
  orderKeys: WindowKey[];
  frame: Frame;
  create: WindowAccumulatorFactory;
  add: (
    accumulator: WindowAccumulator,
    state: EvaluationState,
    row: SourceRow
  ) => void | Promise<void>;
}
export interface SelectSubquery {
  ast: Select;
}
export function isSelectSubquery(expr: unknown): expr is SelectSubquery {
  return typeof expr === 'object' && expr !== null && 'ast' in expr;
}
export type SubqueryValues = Map<
  SelectSubquery,
  {
    value: MysqlValue;
    type: MysqlTypeInfo;
    collation: ExprResult;
    column?: MysqlValue[];
  }
>;

const LITERAL_ESCAPES: Record<string, string> = {
  '0': '\0',
  b: '\b',
  n: '\n',
  r: '\r',
  t: '\t',
  Z: '\x1a',
};
export function unescapeLiteral(raw: string, quote: string): string {
  const pattern = new RegExp(`${quote}${quote}|\\\\(.)`, 'gs');
  return raw.replace(pattern, (match: string, char?: string) => {
    if (char === undefined) {
      return quote;
    } else if (char === '%' || char === '_') {
      return match;
    } else {
      return LITERAL_ESCAPES[char] ?? char;
    }
  });
}
