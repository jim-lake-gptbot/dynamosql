import { SQLError } from '@/error';
import { assertArgCount } from '@/lib/helpers/arg_count';
import {
  NOT_FOUND,
  _arrayIndex,
  _isRecord,
  _parsePath,
  compileDocument,
} from '@/lib/helpers/json_helper';
import type { SinglePathSegment } from '@/lib/helpers/json_helper';
import { SQLJson } from '@/lib/types/sql_json';

import { getExprMysqlType } from '../mysql_type';

import { compileJsonArgs } from './func_json_common';

import type { GetValueResult } from '../evaluate';
import type { CompileState, FunctionHandler } from './types';
import type { Function as FunctionExpr } from 'node-sql-parser/build/mysql';

interface LocatedNode {
  node: unknown;
  prefix: string;
}

const REGEX_SPECIAL_CHARS = /[.*+?^${}()|[\]\\]/g;

function jsonSearchHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 3, Infinity);
  const args = expr.args.value;
  getExprMysqlType(expr, state);
  const toDoc = compileDocument(
    getExprMysqlType(args[0], state),
    'json_search',
    1
  );
  return compileJsonArgs(args, state, (values) => {
    const [doc, mode, search, escape, ...path_list] = values;
    const mode_name = String(mode).toLowerCase();
    if (mode !== null && mode_name !== 'one' && mode_name !== 'all') {
      throw new SQLError({
        err: 'ER_JSON_BAD_ONE_OR_ALL_ARG',
        args: ['json_search'],
      });
    }
    if (
      doc === null ||
      mode === null ||
      search === null ||
      path_list.some((path) => path === null)
    ) {
      return null;
    }

    const escape_chars = Array.from(String(escape ?? '\\'));
    if (escape_chars.length > 1) {
      throw new SQLError({ err: 'ER_WRONG_ARGUMENTS', args: ['ESCAPE'] });
    }
    const escape_char = escape_chars[0] ?? '\\';
    const root = toDoc(doc);
    let source = '';
    let escaping = false;
    for (const char of Array.from(String(search))) {
      const escaped: boolean = escaping;
      escaping = !escaped && char === escape_char;
      if (escaping) {
        continue;
      }
      if (!escaped && char === '%') {
        source += '.*';
      } else if (!escaped && char === '_') {
        source += '.';
      } else {
        source += char.replaceAll(REGEX_SPECIAL_CHARS, '\\$&');
      }
    }
    if (escaping) {
      source += escape_char.replaceAll(REGEX_SPECIAL_CHARS, '\\$&');
    }
    const matcher = new RegExp(`^${source}$`, 's');

    const scope_list =
      path_list.length === 0
        ? [{ node: root, prefix: '$' }]
        : path_list
            .map((path) => _locate(root, _parsePath(String(path)), '$'))
            .filter((located): located is LocatedNode => located !== NOT_FOUND);
    const match_list: string[] = [];
    for (const { node, prefix } of scope_list) {
      _collectMatchPaths(node, prefix, matcher, match_list);
    }
    const found = mode_name === 'one' ? match_list.slice(0, 1) : match_list;
    if (found.length === 0) {
      return null;
    }
    return new SQLJson(found.length === 1 ? found[0] : found);
  });
}

function _pathKey(key: string): string {
  return /^[A-Za-z_]\w*$/.test(key) ? `.${key}` : `.${JSON.stringify(key)}`;
}

function _locate(
  node: unknown,
  path: SinglePathSegment[],
  prefix: string
): LocatedNode | typeof NOT_FOUND {
  const [segment, ...rest] = path;
  if (segment === undefined) {
    return { node, prefix };
  } else if (segment.kind === 'key') {
    if (!_isRecord(node) || !Object.hasOwn(node, segment.key)) {
      return NOT_FOUND;
    }
    return _locate(node[segment.key], rest, prefix + _pathKey(segment.key));
  } else if (!Array.isArray(node)) {
    return NOT_FOUND;
  }
  const index = _arrayIndex(segment, node.length);
  return index >= 0 && index < node.length
    ? _locate(node[index], rest, `${prefix}[${index}]`)
    : NOT_FOUND;
}

function _collectMatchPaths(
  node: unknown,
  prefix: string,
  matcher: RegExp,
  match_list: string[]
): void {
  if (typeof node === 'string') {
    if (matcher.test(node)) {
      match_list.push(prefix);
    }
  } else if (Array.isArray(node)) {
    for (const [index, child] of node.entries()) {
      _collectMatchPaths(child, `${prefix}[${index}]`, matcher, match_list);
    }
  } else if (_isRecord(node)) {
    for (const key of Object.keys(node)) {
      _collectMatchPaths(
        node[key],
        prefix + _pathKey(key),
        matcher,
        match_list
      );
    }
  }
}

export const JsonSearchFunctions: Record<string, FunctionHandler> = {
  json_search: jsonSearchHandler,
};
