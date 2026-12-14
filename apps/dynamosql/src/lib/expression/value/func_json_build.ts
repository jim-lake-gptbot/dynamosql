import { FAMILY_BY_MYSQL_TYPE } from '@/constants/mysql_type';
import { SQLError } from '@/error';
import { assertArgCount } from '@/lib/helpers/arg_count';
import {
  TEXT_FAMILIES,
  _isRecord,
  compileDocument,
  compileJsonText,
} from '@/lib/helpers/json_helper';
import { SQLJson } from '@/lib/types/sql_json';

import { getExprMysqlType } from '../mysql_type';

import { compileJsonArgs, compileNode } from './func_json_common';

import type { GetValueResult } from '../evaluate';
import type { CompileState, FunctionHandler } from './types';
import type { Function as FunctionExpr } from 'node-sql-parser/build/mysql';

function jsonObjectHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 0, Infinity);
  const args = expr.args.value;
  if (args.length % 2 === 1) {
    throw new SQLError({
      err: 'ER_WRONG_PARAMCOUNT_TO_NATIVE_FCT',
      args: ['JSON_OBJECT'],
    });
  }
  const { timeZone } = state.session;
  const converters = args.map((arg) =>
    compileNode(getExprMysqlType(arg, state), timeZone)
  );
  return compileJsonArgs(args, state, (values) => {
    if (values.some((value, index) => index % 2 === 0 && value === null)) {
      throw new SQLError({ err: 'ER_JSON_DOCUMENT_NULL_KEY' });
    }
    const converted = converters.map((convert, index) =>
      convert(values[index])
    );
    const entry_list: [string, unknown][] = [];
    for (let index = 0; index < converted.length; index += 2) {
      entry_list.push([String(converted[index]), converted[index + 1]]);
    }
    return new SQLJson(Object.fromEntries(entry_list));
  });
}

function jsonQuoteHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 1, 1);
  const args = expr.args.value;
  const family = FAMILY_BY_MYSQL_TYPE[getExprMysqlType(args[0], state).type];
  const is_text = family !== undefined && TEXT_FAMILIES.has(family);
  return compileJsonArgs(args, state, ([value]) => {
    if (value === null) {
      return null;
    }
    if (!is_text) {
      throw new SQLError({ err: 'ER_INCORRECT_TYPE', args: [1, 'json_quote'] });
    }
    return JSON.stringify(String(value));
  });
}

function jsonUnquoteHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 1, 1);
  const args = expr.args.value;
  const info = getExprMysqlType(args[0], state);
  const family = FAMILY_BY_MYSQL_TYPE[info.type];
  const is_json = family === 'json';
  const is_text = family !== undefined && TEXT_FAMILIES.has(family);
  const parseText = compileJsonText(info, 'json_unquote', 1);
  return compileJsonArgs(args, state, ([value]) => {
    if (value === null) {
      return null;
    }
    if (is_json) {
      const node = (value as SQLJson).node;
      if (typeof node === 'string') {
        return node;
      }
      return String(value);
    }
    if (!is_text) {
      throw new SQLError({
        err: 'ER_INCORRECT_TYPE',
        args: [1, 'json_unquote'],
      });
    }
    const text = String(value);
    const is_quoted =
      text.length >= 2 && text.startsWith('"') && text.endsWith('"');
    return is_quoted ? String(parseText(value)) : text;
  });
}

function jsonPrettyHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 1, 1);
  const args = expr.args.value;
  const toDoc = compileDocument(
    getExprMysqlType(args[0], state),
    'json_pretty',
    1
  );
  return compileJsonArgs(args, state, ([value]) =>
    value === null ? null : JSON.stringify(toDoc(value), null, 2)
  );
}

function jsonMergeHandler(
  fnName: string,
  merge: (left: unknown, right: unknown) => unknown
): FunctionHandler {
  return (expr: FunctionExpr, state: CompileState): GetValueResult => {
    assertArgCount(expr, 2, Infinity);
    const args = expr.args.value;
    const converters = args.map((arg, index) =>
      compileDocument(getExprMysqlType(arg, state), fnName, index + 1)
    );
    return compileJsonArgs(args, state, (values) => {
      if (values.some((value) => value === null)) {
        return null;
      }
      const docs = converters.map((convert, index) => convert(values[index]));
      return new SQLJson(docs.reduce(merge));
    });
  };
}

function _mergePatch(target: unknown, patch: unknown): unknown {
  if (!_isRecord(patch)) {
    return patch;
  }
  const merged: Record<string, unknown> = _isRecord(target)
    ? { ...target }
    : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) {
      Reflect.deleteProperty(merged, key);
    } else {
      merged[key] = _mergePatch(merged[key], value);
    }
  }
  return merged;
}

function _mergePreserve(left: unknown, right: unknown): unknown {
  if (_isRecord(left) && _isRecord(right)) {
    const merged: Record<string, unknown> = { ...left };
    for (const [key, value] of Object.entries(right)) {
      merged[key] = Object.hasOwn(merged, key)
        ? _mergePreserve(merged[key], value)
        : value;
    }
    return merged;
  }
  const left_list = Array.isArray(left) ? left : [left];
  const right_list = Array.isArray(right) ? right : [right];
  return [...left_list, ...right_list];
}

export const JsonBuildFunctions: Record<string, FunctionHandler> = {
  json_object: jsonObjectHandler,
  json_merge_patch: jsonMergeHandler('json_merge_patch', _mergePatch),
  json_merge_preserve: jsonMergeHandler('json_merge_preserve', _mergePreserve),
  json_merge: jsonMergeHandler('json_merge_preserve', _mergePreserve),
  json_pretty: jsonPrettyHandler,
  json_quote: jsonQuoteHandler,
  json_unquote: jsonUnquoteHandler,
};
