import type { COLLATIONS } from '@/constants/mysql';
import { FAMILY_BY_MYSQL_TYPE } from '@/constants/mysql_type';
import type { Session } from '@/session';

import { decimalFromValue, MAX_NARROW_PRECISION } from '../helpers/exact_decimal';
import { exactDecimalCoefficient } from '../helpers/sql_conversion';
import { SQLJson } from '../types/sql_json';

import { chooseCompare } from './value/func_comparison';

import type { CellValue, ColumnDef, TableInfoMap } from '../engine';
import type {
  SourceRow,
  SourceRowResult,
  SourceRowGroup,
  SourceRowResultGroup,
} from '../handler_types';
import type { SelectSubquery } from '../helpers/ast_helper';
import type { ColumnRefInfo } from '../helpers/column_ref_helper';
import type { MysqlValue } from '../types/value_type';
import type { ExprResult } from './collation/types';
import type { MysqlTypeInfo } from './mysql_type';
import type { CompileState } from './value/types';
import type {
  AggrFunc,
  ColumnRef,
  From,
  Function as FunctionExpr,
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

export type ValueEqual = (
  a: CellValue | undefined,
  b: CellValue | undefined
) => boolean;

// Change detection per column; text and binary compare as stored bytes, not by collation, unlike SQL `=`.
export function createValueEqual(
  column: ColumnDef,
  session: Session,
  signal: AbortSignal
): ValueEqual {
  const mysqlType = column.mysqlType;
  const family = FAMILY_BY_MYSQL_TYPE[mysqlType];
  if (
    mysqlType === 'ENUM' ||
    mysqlType === 'SET' ||
    family === 'char' ||
    family === 'varchar' ||
    family === 'text' ||
    family === 'binary'
  ) {
    return (a, b) => {
      if (a === b) {
        return true;
      }
      if (a === null || b === null || a === undefined || b === undefined) {
        return false;
      }
      return _bytesEqual(a, b);
    };
  }
  const name_lc = column.name.toLowerCase();
  const from = { db: null, table: null, as: null } as unknown as From;
  const ref: ColumnRef = { type: 'column_ref', table: null, column: name_lc };
  const columnRefMap = new Map<ColumnRef, ColumnRefInfo>([[ref, { from }]]);
  const tableInfoMap: TableInfoMap = new Map([
    [
      from,
      {
        isCaseSensitive: false,
        is_open: false,
        columns: [{ ...column, name_lc }],
      },
    ],
  ]);
  const state: CompileState = {
    session,
    signal,
    columnRefMap,
    tableInfoMap,
    operands: [],
    scope: null,
  };
  const compare = chooseCompare(ref, ref, state);
  const isJson = mysqlType === 'JSON';
  if (mysqlType === 'DECIMAL' || mysqlType === 'NUMERIC') {
    const precision = column.precision ?? 10;
    const scale = column.scale ?? 0;
    if (precision > MAX_NARROW_PRECISION) {
      return (a, b) => {
        if (a === b) {
          return true;
        }
        if (a === null || b === null || a === undefined || b === undefined) {
          return false;
        }
        const left = decimalFromValue(a, precision, scale, false);
        const right = decimalFromValue(b, precision, scale, false);
        return left.coefficient === right.coefficient;
      };
    }
    return (a, b) => {
      if (a === b) {
        return true;
      }
      if (a === null || b === null || a === undefined || b === undefined) {
        return false;
      }
      const left = exactDecimalCoefficient(String(a), precision, scale);
      const right = exactDecimalCoefficient(String(b), precision, scale);
      if (left !== null && right !== null) {
        return left === right;
      }
      return compare(a, b) === 0;
    };
  }
  return (a, b) => {
    if (a === b) {
      return true;
    }
    if (a === null || b === null || a === undefined || b === undefined) {
      return false;
    }
    return (
      compare(isJson ? _jsonValue(a) : a, isJson ? _jsonValue(b) : b) === 0
    );
  };
}

function _bytesEqual(a: MysqlValue, b: MysqlValue): boolean {
  if (typeof a === 'string' && typeof b === 'string') {
    return a === b;
  }
  const left = Buffer.isBuffer(a) ? a : Buffer.from(String(a));
  const right = Buffer.isBuffer(b) ? b : Buffer.from(String(b));
  return Buffer.compare(left, right) === 0;
}

function _jsonValue(value: MysqlValue): MysqlValue {
  if (value instanceof SQLJson) {
    return value;
  }
  const text =
    typeof value === 'string'
      ? value
      : Buffer.isBuffer(value)
        ? value.toString('utf8')
        : undefined;
  if (text === undefined) {
    return value;
  }
  try {
    return new SQLJson(JSON.parse(text));
  } catch {
    return value;
  }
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
