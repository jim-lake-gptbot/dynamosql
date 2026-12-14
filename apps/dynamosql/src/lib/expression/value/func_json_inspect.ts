import { FAMILY_BY_MYSQL_TYPE } from '@/constants/mysql_type';
import { assertArgCount } from '@/lib/helpers/arg_count';
import {
  NOT_FOUND,
  TEXT_FAMILIES,
  _isRecord,
  _lookup,
  _parsePath,
  compileDocument,
} from '@/lib/helpers/json_helper';
import { SQLJson } from '@/lib/types/sql_json';

import { getExprMysqlType } from '../mysql_type';

import { compileJsonArgs } from './func_json_common';

import type { GetValueResult } from '../evaluate';
import type { CompileState, FunctionHandler } from './types';
import type { Function as FunctionExpr } from 'node-sql-parser/build/mysql';

function jsonLengthHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 1, 2);
  const args = expr.args.value;
  const toDoc = compileDocument(
    getExprMysqlType(args[0], state),
    'json_length',
    1
  );
  return compileJsonArgs(args, state, ([doc, path]) => {
    if (doc === null || path === null) {
      return null;
    }
    const root = toDoc(doc);
    const node =
      path === undefined ? root : _lookup(root, _parsePath(String(path)));
    if (node === NOT_FOUND) {
      return null;
    }
    if (Array.isArray(node)) {
      return node.length;
    }
    return _isRecord(node) ? Object.keys(node).length : 1;
  });
}

function jsonDepthHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 1, 1);
  const args = expr.args.value;
  const toDoc = compileDocument(
    getExprMysqlType(args[0], state),
    'json_depth',
    1
  );
  return compileJsonArgs(args, state, ([doc]) =>
    doc === null ? null : _depth(toDoc(doc))
  );
}

function _depth(node: unknown): number {
  if (typeof node !== 'object' || node === null) {
    return 1;
  }
  const child_list: unknown[] = Array.isArray(node)
    ? node
    : Object.values(node as Record<string, unknown>);
  let max_child_depth = 0;
  for (const child of child_list) {
    max_child_depth = Math.max(max_child_depth, _depth(child));
  }
  return 1 + max_child_depth;
}

function jsonValidHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 1, 1);
  const args = expr.args.value;
  const family = FAMILY_BY_MYSQL_TYPE[getExprMysqlType(args[0], state).type];
  const is_json = family === 'json';
  const is_text = family !== undefined && TEXT_FAMILIES.has(family);
  return compileJsonArgs(args, state, ([doc]) => {
    if (doc === null) {
      return null;
    }
    if (is_json) {
      return 1;
    }
    if (!is_text) {
      return 0;
    }
    try {
      JSON.parse(String(doc));
      return 1;
    } catch {
      return 0;
    }
  });
}

function jsonKeysHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 1, 2);
  const args = expr.args.value;
  const toDoc = compileDocument(
    getExprMysqlType(args[0], state),
    'json_keys',
    1
  );
  return compileJsonArgs(args, state, ([doc, path]) => {
    if (doc === null || path === null) {
      return null;
    }
    const root = toDoc(doc);
    const node =
      path === undefined
        ? root
        : _lookup(root, _parsePath(String(path)), false);
    if (!_isRecord(node)) {
      return null;
    }
    return new SQLJson(Object.keys(node));
  });
}

function jsonTypeHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 1, 1);
  const args = expr.args.value;
  const toDoc = compileDocument(
    getExprMysqlType(args[0], state),
    'json_type',
    1
  );
  return compileJsonArgs(args, state, ([doc]) => {
    if (doc === null) {
      return null;
    }
    const node = toDoc(doc);
    if (node === null) {
      return 'NULL';
    }
    if (Array.isArray(node)) {
      return 'ARRAY';
    }
    if (typeof node === 'object') {
      return 'OBJECT';
    }
    if (typeof node === 'string') {
      return 'STRING';
    }
    if (typeof node === 'boolean') {
      return 'BOOLEAN';
    }
    return /^-?\d+$/.test(String(doc).trim()) ? 'INTEGER' : 'DOUBLE';
  });
}

function jsonStorageSizeHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 1, 1);
  const args = expr.args.value;
  const toDoc = compileDocument(
    getExprMysqlType(args[0], state),
    'json_storage_size',
    1
  );
  return compileJsonArgs(args, state, ([doc]) =>
    doc === null ? null : JSON.stringify(toDoc(doc)).length
  );
}

function jsonStorageFreeHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 1, 1);
  const args = expr.args.value;
  const toDoc = compileDocument(
    getExprMysqlType(args[0], state),
    'json_storage_free',
    1
  );
  return compileJsonArgs(args, state, ([doc]) => {
    if (doc === null) {
      return null;
    }
    toDoc(doc);
    return 0;
  });
}

export const JsonInspectFunctions: Record<string, FunctionHandler> = {
  json_depth: jsonDepthHandler,
  json_keys: jsonKeysHandler,
  json_length: jsonLengthHandler,
  json_storage_free: jsonStorageFreeHandler,
  json_storage_size: jsonStorageSizeHandler,
  json_type: jsonTypeHandler,
  json_valid: jsonValidHandler,
};
