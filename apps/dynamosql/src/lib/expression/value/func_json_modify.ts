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

import { compileJsonArgs, compileNodeConverters } from './func_json_common';

import type { GetValueResult } from '../evaluate';
import type { CompileState, FunctionHandler } from './types';
import type { Function as FunctionExpr } from 'node-sql-parser/build/mysql';

type AssignMode = 'set' | 'insert' | 'replace';

const REMOVED = Symbol('removed');

function modifyHandler(fnName: string, mode: AssignMode): FunctionHandler {
  return (expr: FunctionExpr, state: CompileState): GetValueResult => {
    assertArgCount(expr, 3, Infinity);
    const args = expr.args.value;
    if (args.length % 2 === 0) {
      throw new SQLError({
        err: 'ER_WRONG_PARAMCOUNT_TO_NATIVE_FCT',
        args: [fnName.toUpperCase()],
      });
    }
    getExprMysqlType(expr, state);
    const toDoc = compileDocument(getExprMysqlType(args[0], state), fnName, 1);
    const toNodes = compileNodeConverters(args, state, 2);
    return compileJsonArgs(args, state, (values) => {
      const hasNullPath = values.some(
        (value, index) => index % 2 === 1 && value === null
      );
      if (values[0] === null || hasNullPath) {
        return null;
      }
      let node = toDoc(values[0]);
      for (let index = 1; index < values.length; index += 2) {
        const path = _parsePath(String(values[index]));
        const toNode = toNodes[(index - 1) / 2];
        const value = toNode ? toNode(values[index + 1]) : values[index + 1];
        node = _assignAt(node, path, value, mode);
      }
      return new SQLJson(node);
    });
  };
}

function removeHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 2, Infinity);
  const args = expr.args.value;
  getExprMysqlType(expr, state);
  const toDoc = compileDocument(
    getExprMysqlType(args[0], state),
    'json_remove',
    1
  );
  return compileJsonArgs(args, state, (values) => {
    if (values.includes(null)) {
      return null;
    }
    let node = toDoc(values[0]);
    for (const value of values.slice(1)) {
      const segment_list = _parsePath(String(value));
      if (segment_list.length === 0) {
        throw new SQLError({ err: 'ER_JSON_VACUOUS_PATH' });
      }
      const result = _removeAt(node, segment_list);
      if (result !== REMOVED) {
        node = result;
      }
    }
    return new SQLJson(node);
  });
}

function _removeAt(node: unknown, path: SinglePathSegment[]): unknown {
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
    const child =
      rest.length === 0 ? REMOVED : _removeAt(record[segment.key], rest);
    if (child === REMOVED) {
      return Object.fromEntries(
        Object.entries(record).filter(([key]) => key !== segment.key)
      );
    }
    return { ...record, [segment.key]: child };
  } else if (Array.isArray(node)) {
    const index = _arrayIndex(segment, node.length);
    if (index < 0 || index >= node.length) {
      return node;
    }
    const child = rest.length === 0 ? REMOVED : _removeAt(node[index], rest);
    if (child === REMOVED) {
      return [...node.slice(0, index), ...node.slice(index + 1)];
    }
    const copy: unknown[] = [...node];
    copy[index] = child;
    return copy;
  }
  if (segment.index !== 0) {
    return node;
  }
  return rest.length === 0 ? REMOVED : _removeAt(node, rest);
}

function _assignAt(
  node: unknown,
  path: SinglePathSegment[],
  value: unknown,
  mode: AssignMode
): unknown {
  const [segment, ...rest] = path;
  if (segment === undefined) {
    return mode === 'insert' ? node : value;
  } else if (segment.kind === 'key') {
    if (typeof node !== 'object' || node === null || Array.isArray(node)) {
      return node;
    }
    const record = node as Record<string, unknown>;
    if (Object.hasOwn(record, segment.key)) {
      return {
        ...record,
        [segment.key]: _assignAt(record[segment.key], rest, value, mode),
      };
    }
    return rest.length === 0 && mode !== 'replace'
      ? { ...record, [segment.key]: value }
      : node;
  }
  const list: unknown[] = Array.isArray(node) ? node : [node];
  const index = _arrayIndex(segment, list.length);
  if (index >= 0 && index < list.length) {
    const copy = [...list];
    copy[index] = _assignAt(list[index], rest, value, mode);
    return Array.isArray(node) ? copy : copy[0];
  }
  if (rest.length === 0 && mode !== 'replace') {
    const position = Math.min(Math.max(index, 0), list.length);
    return [...list.slice(0, position), value, ...list.slice(position)];
  }
  return node;
}

export const JsonModifyFunctions: Record<string, FunctionHandler> = {
  json_insert: modifyHandler('json_insert', 'insert'),
  json_remove: removeHandler,
  json_replace: modifyHandler('json_replace', 'replace'),
  json_set: modifyHandler('json_set', 'set'),
};
