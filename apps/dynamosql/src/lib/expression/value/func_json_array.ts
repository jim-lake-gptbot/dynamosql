import { SQLError } from '@/error';
import { assertArgCount } from '@/lib/helpers/arg_count';
import {
  _arrayIndex,
  _parsePath,
  compileDocument,
} from '@/lib/helpers/json_helper';
import type { SinglePathSegment } from '@/lib/helpers/json_helper';
import { SQLJson } from '@/lib/types/sql_json';

import { getExprMysqlType } from '../mysql_type';

import {
  compileJsonArgs,
  compileNode,
  compileNodeConverters,
} from './func_json_common';

import type { GetValueResult } from '../evaluate';
import type { CompileState, FunctionHandler } from './types';
import type { Function as FunctionExpr } from 'node-sql-parser/build/mysql';

function jsonArrayHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 0, Infinity);
  const args = expr.args.value;
  const { timeZone } = state.session;
  const converters = args.map((arg) =>
    compileNode(getExprMysqlType(arg, state), timeZone)
  );
  return compileJsonArgs(
    args,
    state,
    (values) =>
      new SQLJson(converters.map((convert, index) => convert(values[index])))
  );
}

function jsonArrayAppendHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 3, Infinity);
  const args = expr.args.value;
  if (args.length % 2 === 0) {
    throw new SQLError({
      err: 'ER_WRONG_PARAMCOUNT_TO_NATIVE_FCT',
      args: ['JSON_ARRAY_APPEND'],
    });
  }
  const toDoc = compileDocument(
    getExprMysqlType(args[0], state),
    'json_array_append',
    1
  );
  const toNodes = compileNodeConverters(args, state, 2);
  return compileJsonArgs(args, state, (values) => {
    const hasNullPath = values.some(
      (value, index) => index % 2 === 1 && value === null
    );
    if (values[0] === null || hasNullPath) {
      return null;
    }
    let node = toDoc(values[0]);
    for (const [pairIndex, toNode] of toNodes.entries()) {
      const path = _parsePath(String(values[1 + pairIndex * 2]));
      node = _appendAt(node, path, toNode(values[2 + pairIndex * 2]));
    }
    return new SQLJson(node);
  });
}

function jsonArrayInsertHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 3, Infinity);
  const args = expr.args.value;
  if (args.length % 2 === 0) {
    throw new SQLError({
      err: 'ER_WRONG_PARAMCOUNT_TO_NATIVE_FCT',
      args: ['JSON_ARRAY_INSERT'],
    });
  }
  const toDoc = compileDocument(
    getExprMysqlType(args[0], state),
    'json_array_insert',
    1
  );
  const toNodes = compileNodeConverters(args, state, 2);
  return compileJsonArgs(args, state, (values) => {
    const hasNullPath = values.some(
      (value, index) => index % 2 === 1 && value === null
    );
    if (values[0] === null || hasNullPath) {
      return null;
    }
    let node = toDoc(values[0]);
    for (const [pairIndex, toNode] of toNodes.entries()) {
      const path = _parsePath(String(values[1 + pairIndex * 2]));
      if (path.at(-1)?.kind !== 'index') {
        throw new SQLError({ err: 'ER_INVALID_JSON_PATH_ARRAY_CELL' });
      }
      node = _insertAt(node, path, toNode(values[2 + pairIndex * 2]));
    }
    return new SQLJson(node);
  });
}

function _appendAt(
  node: unknown,
  path: SinglePathSegment[],
  value: unknown
): unknown {
  const [segment, ...rest] = path;
  if (segment === undefined) {
    return Array.isArray(node) ? [...node, value] : [node, value];
  } else if (segment.kind === 'key') {
    if (
      typeof node !== 'object' ||
      node === null ||
      Array.isArray(node) ||
      !Object.hasOwn(node, segment.key)
    ) {
      return node;
    }
    const record = node as Record<string, unknown>;
    return {
      ...record,
      [segment.key]: _appendAt(record[segment.key], rest, value),
    };
  } else if (Array.isArray(node)) {
    const index = _arrayIndex(segment, node.length);
    if (index < 0 || index >= node.length) {
      return node;
    }
    const copy: unknown[] = [...node];
    copy[index] = _appendAt(node[index], rest, value);
    return copy;
  }
  return segment.index === 0 ? _appendAt(node, rest, value) : node;
}

function _insertAt(
  node: unknown,
  path: SinglePathSegment[],
  value: unknown
): unknown {
  const [segment, ...rest] = path;
  if (segment === undefined) {
    return node;
  } else if (segment.kind === 'key') {
    if (
      typeof node !== 'object' ||
      node === null ||
      Array.isArray(node) ||
      !Object.hasOwn(node, segment.key)
    ) {
      return node;
    }
    const record = node as Record<string, unknown>;
    return {
      ...record,
      [segment.key]: _insertAt(record[segment.key], rest, value),
    };
  } else if (!Array.isArray(node)) {
    return node;
  }
  const index = _arrayIndex(segment, node.length);
  if (rest.length === 0) {
    const position = Math.min(Math.max(index, 0), node.length);
    return [...node.slice(0, position), value, ...node.slice(position)];
  }
  if (index < 0 || index >= node.length) {
    return node;
  }
  const copy: unknown[] = [...node];
  copy[index] = _insertAt(node[index], rest, value);
  return copy;
}

export const JsonArrayFunctions: Record<string, FunctionHandler> = {
  json_array: jsonArrayHandler,
  json_array_append: jsonArrayAppendHandler,
  json_array_insert: jsonArrayInsertHandler,
};
