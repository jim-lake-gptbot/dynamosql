import { FAMILY_BY_MYSQL_TYPE } from '@/constants/mysql_type';
import type { Family } from '@/constants/mysql_type';
import { SQLError } from '@/error';

import { SQLJson } from '../types/sql_json';

import {
  convertDate,
  convertDateTime,
  convertTime,
  roundDecimalText,
} from './sql_conversion';

import type { MysqlTypeInfo } from '../expression/mysql_type';
import type { MysqlValue } from '../types/value_type';

export interface IndexBound {
  index: number;
  from_last: boolean;
}

export type SinglePathSegment =
  { kind: 'key'; key: string } | ({ kind: 'index' } & IndexBound);

export type PathSegment =
  | SinglePathSegment
  | { kind: 'member_all' }
  | { kind: 'range'; from: IndexBound; to: IndexBound; is_all?: true };

export const NOT_FOUND = Symbol('not_found');

export const NUMERIC_TEXT = /^\s*[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?\s*$/;
const DOUBLE_TEXT = /^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/;
const YEAR_TEXT = /^\d+$/;

export interface ScalarTarget {
  type: string;
  length?: number;
  scale?: number;
  timeZone: string;
}

export function toNumber(node: unknown, text_pattern: RegExp): number | null {
  if (typeof node === 'boolean') {
    return node ? 1 : 0;
  }
  if (typeof node === 'number') {
    return node;
  }
  if (typeof node === 'string' && text_pattern.test(node)) {
    return Number(node);
  }
  return null;
}

export function convertScalar(
  node: unknown,
  text: string,
  target: ScalarTarget
): MysqlValue | typeof NOT_FOUND {
  const { type, length, scale = 0, timeZone } = target;
  const decimals = length ?? 0;
  if (type === 'SIGNED' || type === 'UNSIGNED') {
    const is_unsigned = type === 'UNSIGNED';
    const max_int = is_unsigned ? 18446744073709551615n : 9223372036854775807n;
    const min_int = is_unsigned ? 0n : -9223372036854775808n;
    let int: bigint | null = null;
    if (typeof node === 'boolean') {
      int = node ? 1n : 0n;
    } else if (typeof node === 'number') {
      const floor = Math.floor(node);
      const is_tie = node - floor === 0.5;
      const rounded = is_tie
        ? floor + (floor % 2 === 0 ? 0 : 1)
        : Math.round(node);
      int = BigInt(rounded);
    } else if (typeof node === 'string' && /^-?\d+$/.test(node)) {
      int = BigInt(node);
    }
    return int !== null && int >= min_int && int <= max_int ? int : NOT_FOUND;
  }
  if (type === 'DECIMAL') {
    const num = toNumber(node, NUMERIC_TEXT);
    const precision = length ?? 10;
    if (
      num === null ||
      Math.trunc(Math.abs(num)) >= 10 ** (precision - scale)
    ) {
      return NOT_FOUND;
    }
    const rounded = roundDecimalText(Math.abs(num), scale);
    return num < 0 && rounded !== 0 ? -rounded : rounded;
  }
  if (type === 'DOUBLE' || type === 'REAL' || type === 'FLOAT') {
    const num = node === '' ? 0 : toNumber(node, DOUBLE_TEXT);
    return num ?? NOT_FOUND;
  }
  if (type === 'YEAR') {
    const num = toNumber(node, YEAR_TEXT);
    const year = num === null ? null : Math.round(num);
    const is_year =
      year !== null && (year === 0 || (year >= 1901 && year <= 2155));
    return is_year ? year : NOT_FOUND;
  }
  if (type === 'CHAR') {
    return Array.from(text).length <= (length ?? Infinity) ? text : NOT_FOUND;
  }
  if (type === 'JSON') {
    return new SQLJson(node);
  }
  if (type === 'DATE') {
    return convertDate({ value: text, timeZone });
  }
  if (type === 'DATETIME') {
    return convertDateTime({ value: text, decimals, timeZone });
  }
  return convertTime({ value: text, decimals });
}

export const TEXT_FAMILIES: ReadonlySet<Family> = new Set<Family>([
  'char',
  'varchar',
  'text',
]);

export function compileJsonText(
  info: MysqlTypeInfo,
  fnName: string,
  position: number
): (value: MysqlValue | undefined) => unknown {
  if (FAMILY_BY_MYSQL_TYPE[info.type] === 'json') {
    return (value) => (value as SQLJson).node;
  }
  return (value) => {
    try {
      const node: unknown = JSON.parse(String(value));
      return node;
    } catch {
      throw new SQLError({
        err: 'ER_INVALID_JSON_TEXT_IN_PARAM',
        args: [position, fnName],
      });
    }
  };
}

export function compileDocument(
  info: MysqlTypeInfo,
  fnName: string,
  position: number
): (value: MysqlValue | undefined) => unknown {
  const family = FAMILY_BY_MYSQL_TYPE[info.type];
  if (
    family === 'json' ||
    (family !== undefined && TEXT_FAMILIES.has(family))
  ) {
    return compileJsonText(info, fnName, position);
  }
  return () => {
    throw new SQLError({
      err: 'ER_INVALID_TYPE_FOR_JSON',
      args: [position, fnName],
    });
  };
}

export function _isRecord(node: unknown): node is Record<string, unknown> {
  return typeof node === 'object' && node !== null && !Array.isArray(node);
}

function _parseIndexBound(text: string): IndexBound | null {
  const last_match = /^last\s*(?:-\s*(\d+))?$/.exec(text);
  if (last_match) {
    return { index: Number(last_match[1] ?? 0), from_last: true };
  }
  return /^\d+$/.test(text) ? { index: Number(text), from_last: false } : null;
}

export function _parsePath(
  path: string,
  allow_range?: false,
  allow_all?: false
): SinglePathSegment[];
export function _parsePath(
  path: string,
  allow_range: true,
  allow_all?: boolean
): PathSegment[];
export function _parsePath(
  path: string,
  allow_range = false,
  allow_all = false
): PathSegment[] {
  if (!path.startsWith('$')) {
    throw new SQLError({ err: 'ER_INVALID_JSON_PATH', args: [1] });
  }
  const segment_list: PathSegment[] = [];
  let pos = 1;
  while (pos < path.length) {
    const token = path.charAt(pos);
    if (token === '*') {
      throw new SQLError({ err: 'ER_INVALID_JSON_PATH_WILDCARD' });
    } else if (token === '.') {
      if (path.charAt(pos + 1) === '*') {
        if (!allow_all) {
          throw new SQLError({ err: 'ER_INVALID_JSON_PATH_WILDCARD' });
        }
        segment_list.push({ kind: 'member_all' });
        pos += 2;
        continue;
      }
      const match = /^(?:"([^"]+)"|([^.[\]"*\s]+))/.exec(path.slice(pos + 1));
      const key = match?.[1] ?? match?.[2];
      if (match === null || key === undefined) {
        throw new SQLError({ err: 'ER_INVALID_JSON_PATH', args: [pos + 2] });
      }
      segment_list.push({ kind: 'key', key });
      pos += 1 + match[0].length;
    } else if (token === '[') {
      const end = path.indexOf(']', pos);
      if (end < 0) {
        throw new SQLError({ err: 'ER_INVALID_JSON_PATH', args: [pos + 1] });
      }
      const inner = path.slice(pos + 1, end).trim();
      if (inner === '*') {
        if (!allow_all) {
          throw new SQLError({ err: 'ER_INVALID_JSON_PATH_WILDCARD' });
        }
        segment_list.push({
          kind: 'range',
          from: { index: 0, from_last: false },
          to: { index: 0, from_last: true },
          is_all: true,
        });
        pos = end + 1;
        continue;
      }
      const range_match = /^(.+?)\s+to\s+(.+)$/.exec(inner);
      if (range_match === null) {
        const bound = _parseIndexBound(inner);
        if (bound === null) {
          throw new SQLError({ err: 'ER_INVALID_JSON_PATH', args: [pos + 1] });
        }
        segment_list.push({ kind: 'index', ...bound });
      } else {
        if (!allow_range) {
          throw new SQLError({ err: 'ER_INVALID_JSON_PATH_WILDCARD' });
        }
        const [, from_text = '', to_text = ''] = range_match;
        const from = _parseIndexBound(from_text);
        const to = _parseIndexBound(to_text);
        const is_reversed =
          from !== null &&
          to !== null &&
          !from.from_last &&
          !to.from_last &&
          from.index > to.index;
        if (from === null || to === null || is_reversed) {
          throw new SQLError({ err: 'ER_INVALID_JSON_PATH', args: [pos + 1] });
        }
        segment_list.push({ kind: 'range', from, to });
      }
      pos = end + 1;
    } else {
      throw new SQLError({ err: 'ER_INVALID_JSON_PATH', args: [pos + 1] });
    }
  }
  return segment_list;
}

export function _arrayIndex(bound: IndexBound, length: number): number {
  return bound.from_last ? length - 1 - bound.index : bound.index;
}

export function _select(
  node: unknown,
  path: PathSegment[],
  auto_wrap = true
): unknown[] {
  const [segment, ...rest] = path;
  if (segment === undefined) {
    return [node];
  } else if (segment.kind === 'key') {
    if (!_isRecord(node) || !Object.hasOwn(node, segment.key)) {
      return [];
    }
    return _select(node[segment.key], rest, auto_wrap);
  } else if (segment.kind === 'member_all') {
    return _isRecord(node)
      ? Object.values(node).flatMap((value) => _select(value, rest, auto_wrap))
      : [];
  }
  const is_wrapped =
    auto_wrap && !(segment.kind === 'range' && segment.is_all === true);
  const item_list = Array.isArray(node) ? node : is_wrapped ? [node] : [];
  const length = item_list.length;
  const first = segment.kind === 'index' ? segment : segment.from;
  const last = segment.kind === 'index' ? segment : segment.to;
  const start = Math.max(0, _arrayIndex(first, length));
  const end = Math.min(length - 1, _arrayIndex(last, length));
  const index_list = Array.from(
    { length: Math.max(0, end - start + 1) },
    (_, offset) => start + offset
  );
  return index_list.flatMap((index) =>
    _select(item_list[index], rest, auto_wrap)
  );
}

export function _lookup(
  node: unknown,
  path: PathSegment[],
  auto_wrap = true
): unknown {
  const match_list = _select(node, path, auto_wrap);
  return match_list.length === 0 ? NOT_FOUND : match_list[0];
}
