import { isDeepStrictEqual } from 'node:util';

import { FAMILY_BY_MYSQL_TYPE } from '@/constants/mysql_type';
import { SQLError } from '@/error';
import { assertArgCount } from '@/lib/helpers/arg_count';
import {
  NOT_FOUND,
  TEXT_FAMILIES,
  _isRecord,
  _lookup,
  _parsePath,
  _select,
  compileDocument,
  convertScalar,
} from '@/lib/helpers/json_helper';
import { SQLJson } from '@/lib/types/sql_json';

import { getExprMysqlType } from '../mysql_type';

import { compileJsonArgs, compileNode } from './func_json_common';

import type { GetValueResult } from '../evaluate';
import type { CompileState, FunctionHandler } from './types';
import type {
  Binary,
  Function as FunctionExpr,
} from 'node-sql-parser/build/mysql';

interface ReturningType {
  dataType: string;
  length?: number;
  scale?: number;
}
type ReturningFunction = FunctionExpr & { returning?: ReturningType };

function compileContains(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 2, 3);
  const args = expr.args.value;
  getExprMysqlType(expr, state);
  const toDoc = compileDocument(
    getExprMysqlType(args[0], state),
    'json_contains',
    1
  );
  const toCandidate = compileDocument(
    getExprMysqlType(args[1], state),
    'json_contains',
    2
  );
  return compileJsonArgs(args, state, (values) => {
    const [doc, candidate, path] = values;
    if (doc === null || candidate === null || path === null) {
      return null;
    }
    const root = toDoc(doc);
    const candidate_node = toCandidate(candidate);
    const target =
      path === undefined ? root : _lookup(root, _parsePath(String(path)));
    if (target === NOT_FOUND) {
      return null;
    }
    return _contains(target, candidate_node) ? 1 : 0;
  });
}

function compileContainsPath(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 3, Infinity);
  const args = expr.args.value;
  getExprMysqlType(expr, state);
  const toDoc = compileDocument(
    getExprMysqlType(args[0], state),
    'json_contains_path',
    1
  );
  return compileJsonArgs(args, state, (values) => {
    const [doc, mode, ...path_list] = values;
    if (doc === null || mode === null) {
      return null;
    }
    const root = toDoc(doc);
    const mode_name = String(mode).toLowerCase();
    if (mode_name !== 'one' && mode_name !== 'all') {
      throw new SQLError({
        err: 'ER_JSON_BAD_ONE_OR_ALL_ARG',
        args: ['json_contains_path'],
      });
    }
    for (const path of path_list) {
      if (path === null) {
        return null;
      }
      const found = _lookup(root, _parsePath(String(path))) !== NOT_FOUND;
      if (mode_name === 'one' && found) {
        return 1;
      }
      if (mode_name === 'all' && !found) {
        return 0;
      }
    }
    return mode_name === 'one' ? 0 : 1;
  });
}

function compileOverlaps(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 2, 2);
  const args = expr.args.value;
  getExprMysqlType(expr, state);
  const toLeft = compileDocument(
    getExprMysqlType(args[0], state),
    'json_overlaps',
    1
  );
  const toRight = compileDocument(
    getExprMysqlType(args[1], state),
    'json_overlaps',
    2
  );
  return compileJsonArgs(args, state, (values) => {
    const [left, right] = values;
    if (left === null || right === null) {
      return null;
    }
    const left_node = toLeft(left);
    const right_node = toRight(right);
    let overlap: boolean;
    if (_isRecord(left_node) && _isRecord(right_node)) {
      overlap = Object.keys(left_node).some(
        (key) =>
          Object.hasOwn(right_node, key) &&
          isDeepStrictEqual(left_node[key], right_node[key])
      );
    } else {
      const left_list = Array.isArray(left_node) ? left_node : [left_node];
      const right_list = Array.isArray(right_node) ? right_node : [right_node];
      overlap = left_list.some((item) =>
        right_list.some((other) => isDeepStrictEqual(item, other))
      );
    }
    return overlap ? 1 : 0;
  });
}

function compileExtract(
  expr: unknown,
  args: unknown[],
  state: CompileState,
  unquote: boolean
): GetValueResult {
  getExprMysqlType(expr, state);
  const toDoc = compileDocument(
    getExprMysqlType(args[0], state),
    'json_extract',
    1
  );
  return compileJsonArgs(args, state, (values) => {
    if (values.includes(null)) {
      return null;
    }
    const root = toDoc(values[0]);
    const segment_lists = values
      .slice(1)
      .map((value) => _parsePath(String(value), true, true));
    const match_list = segment_lists.flatMap((segment_list) =>
      _select(root, segment_list)
    );
    if (match_list.length === 0) {
      return null;
    }
    const has_multi = segment_lists.some((segment_list) =>
      segment_list.some(({ kind }) => kind === 'range' || kind === 'member_all')
    );
    const result =
      values.length === 2 && !has_multi ? match_list[0] : match_list;
    if (unquote) {
      return typeof result === 'string' ? result : JSON.stringify(result);
    }
    return new SQLJson(result);
  });
}

const JSON_VALUE_TYPES = new Set([
  'SIGNED',
  'UNSIGNED',
  'DECIMAL',
  'DOUBLE',
  'REAL',
  'FLOAT',
  'YEAR',
  'CHAR',
  'JSON',
  'DATE',
  'DATETIME',
  'TIME',
]);

function compileValue(expr: FunctionExpr, state: CompileState): GetValueResult {
  assertArgCount(expr, 2, 2);
  const args = expr.args.value;
  getExprMysqlType(expr, state);
  const { timeZone } = state.session;
  const returning = (expr as ReturningFunction).returning;
  const type = returning?.dataType.toUpperCase();
  if (type !== undefined && !JSON_VALUE_TYPES.has(type)) {
    throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
  }
  const docInfo = getExprMysqlType(args[0], state);
  const docFamily = FAMILY_BY_MYSQL_TYPE[docInfo.type];
  const toNode =
    docFamily !== undefined && TEXT_FAMILIES.has(docFamily)
      ? (value: unknown): unknown => {
          try {
            return JSON.parse(String(value));
          } catch {
            return NOT_FOUND;
          }
        }
      : compileDocument(docInfo, 'json_value', 1);
  const target = {
    type: type ?? '',
    length: returning?.length,
    scale: returning?.scale,
    timeZone,
  };
  return compileJsonArgs(args, state, (values) => {
    const [doc, path] = values;
    if (doc === null || path === null) {
      return null;
    }
    const node = _lookup(toNode(doc), _parsePath(String(path)));
    if (node === NOT_FOUND || node === null) {
      return null;
    }
    const text = typeof node === 'object' ? JSON.stringify(node) : String(node);
    if (type === undefined) {
      return text;
    }
    const value = convertScalar(node, text, target);
    return value === NOT_FOUND ? null : value;
  });
}

function _contains(target: unknown, candidate: unknown): boolean {
  if (Array.isArray(candidate)) {
    return (
      Array.isArray(target) &&
      candidate.every((item) =>
        target.some((element) => _contains(element, item))
      )
    );
  }
  if (Array.isArray(target)) {
    return target.some((element) => _contains(element, candidate));
  }
  if (_isRecord(candidate)) {
    return (
      _isRecord(target) &&
      Object.entries(candidate).every(
        ([key, value]) =>
          Object.hasOwn(target, key) && _contains(target[key], value)
      )
    );
  }
  return isDeepStrictEqual(target, candidate);
}

export function jsonExtractOperator(
  expr: Binary,
  state: CompileState
): GetValueResult {
  return compileExtract(expr, [expr.left, expr.right], state, false);
}

export function jsonUnquoteExtractOperator(
  expr: Binary,
  state: CompileState
): GetValueResult {
  return compileExtract(expr, [expr.left, expr.right], state, true);
}

export function memberOfOperator(
  expr: Binary,
  state: CompileState
): GetValueResult {
  const right_items =
    'type' in expr.right && expr.right.type === 'expr_list'
      ? expr.right.value
      : null;
  if (!right_items || right_items.length !== 1) {
    throw new SQLError({ err: 'syntax_err', args: ['MEMBER OF'] });
  }
  getExprMysqlType(expr, state);
  const toCandidate = compileNode(
    getExprMysqlType(expr.left, state),
    state.session.timeZone
  );
  const toArray = compileDocument(
    getExprMysqlType(right_items[0], state),
    'member of',
    2
  );
  return compileJsonArgs([expr.left, right_items[0]], state, (values) => {
    const [candidate, array_value] = values;
    if (candidate === null || array_value === null) {
      return null;
    }
    const candidate_node = toCandidate(candidate);
    const array = toArray(array_value);
    const elements = Array.isArray(array) ? array : [array];
    return elements.some((item) => isDeepStrictEqual(item, candidate_node))
      ? 1
      : 0;
  });
}

export const JsonQueryFunctions: Record<string, FunctionHandler> = {
  json_contains: compileContains,
  json_contains_path: compileContainsPath,
  json_extract: (expr, state) => {
    assertArgCount(expr, 2, Infinity);
    return compileExtract(expr, expr.args.value, state, false);
  },
  json_overlaps: compileOverlaps,
  json_value: compileValue,
};
