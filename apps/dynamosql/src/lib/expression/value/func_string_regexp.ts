import { SQLError } from '@/error';
import type { SourceRow } from '@/lib/handler_types';
import { assertArgCount } from '@/lib/helpers/arg_count';
import { isCaseInsensitive } from '@/lib/helpers/collation';
import type { MysqlValue } from '@/lib/types/value_type';

import { getExprCollation } from '../collation';

import { countArg, textArg } from './func_string_basic_b';
import { getValue } from './get_value';

import type { ExprArgument } from '../collation';
import type { EvaluationState, GetValueResult } from '../evaluate';
import type {
  CompileState,
  FunctionHandler,
  SyncGetValueResult,
} from './types';
import type {
  Binary,
  Function as FunctionExpr,
} from 'node-sql-parser/build/mysql';

type Reader<T> = (runState: EvaluationState, row: SourceRow) => T;
type CompiledRegexp =
  | { kind: 'static'; value: RegExp | null }
  | { kind: 'row'; func: Reader<RegExp | null> };

const SYNTAX_ERROR_CODES: [RegExp, string][] = [
  [/Unterminated group|Unmatched '\)'/, 'ER_REGEXP_MISMATCHED_PAREN'],
  [/Unterminated character class/, 'ER_REGEXP_MISSING_CLOSE_BRACKET'],
  [/at end of pattern|Invalid escape/, 'ER_REGEXP_BAD_ESCAPE_SEQUENCE'],
  [/numbers out of order/, 'ER_REGEXP_MAX_LT_MIN'],
];

const POSIX_CLASS_SETS = new Map<string, string>([
  ['alpha', '\\p{Alphabetic}'],
  ['digit', '\\p{Nd}'],
  ['alnum', '\\p{Alphabetic}\\p{Nd}'],
  ['space', '\\p{White_Space}'],
  ['blank', '\\p{Zs}\\t'],
  ['upper', '\\p{Uppercase}'],
  ['lower', '\\p{Lowercase}'],
  ['punct', '\\p{P}'],
  ['xdigit', '0-9A-Fa-f'],
  ['cntrl', '\\p{Cc}'],
  ['graph', '\\p{L}\\p{M}\\p{N}\\p{P}\\p{S}'],
  ['print', '\\p{L}\\p{M}\\p{N}\\p{P}\\p{S}\\p{Zs}'],
]);

function buildRegExp(
  pattern: string,
  matchType: string,
  caseInsensitive: boolean,
  functionName: string
): RegExp {
  let ignoreCase = caseInsensitive;
  let multiline = false;
  let dotAll = false;
  for (const letter of matchType) {
    if (letter === 'c' || letter === 'i') {
      ignoreCase = letter === 'i';
    } else if (letter === 'm') {
      multiline = true;
    } else if (letter === 'n') {
      dotAll = true;
    } else if (letter !== 'u') {
      throw new SQLError({ err: 'ER_WRONG_ARGUMENTS', args: [functionName] });
    }
  }
  if (pattern === '') {
    throw new SQLError({ err: 'ER_REGEXP_ILLEGAL_ARGUMENT' });
  }
  const flags = `${ignoreCase ? 'i' : ''}${multiline ? 'm' : ''}${dotAll ? 's' : ''}gu`;
  const source = pattern.replaceAll(
    /\\.|\[(\^?)((?:\\.|\[:\w*:\]|[^\]\\])*)\]/g,
    (match, negate: string, content: string | undefined) => {
      if (content === undefined) {
        return match;
      }
      const translated = content.replaceAll(
        /\[:(\w*):\]/g,
        (_, name: string) => {
          const set = POSIX_CLASS_SETS.get(name);
          if (set === undefined) {
            throw new SQLError({ err: 'ER_REGEXP_ILLEGAL_ARGUMENT' });
          }
          return set;
        }
      );
      return `[${negate}${translated}]`;
    }
  );
  try {
    return new RegExp(source, flags);
  } catch (err) {
    if (!(err instanceof SyntaxError)) {
      throw err;
    }
    const found = SYNTAX_ERROR_CODES.find(([re]) => re.test(err.message));
    throw new SQLError({ err: found?.[1] ?? 'ER_REGEXP_RULE_SYNTAX' });
  }
}

function readerFrom<T>(
  result: SyncGetValueResult,
  convert: (value: MysqlValue) => T
): Reader<T> {
  if (result.kind === 'static') {
    const value = convert(result.value);
    return () => value;
  }
  const { func } = result;
  return (runState, row) => convert(func(runState, row));
}

function compileRegexp(
  patternArg: ExprArgument,
  matchTypeArg: ExprArgument | undefined,
  state: CompileState,
  caseInsensitive: boolean,
  functionName: string
): CompiledRegexp {
  const pattern = getValue(patternArg, state);
  const matchType: SyncGetValueResult =
    matchTypeArg === undefined
      ? { kind: 'static', value: '' }
      : getValue(matchTypeArg, state);
  const [, convertPattern] = textArg(patternArg, state);
  const convertMatchType =
    matchTypeArg === undefined
      ? (value: MysqlValue) => value
      : textArg(matchTypeArg, state, true)[1];

  if (pattern.kind === 'static' && matchType.kind === 'static') {
    const patternText = convertPattern(pattern.value);
    const flags = convertMatchType(matchType.value);
    if (patternText === null || flags === null) {
      return { kind: 'static', value: null };
    }
    try {
      const regex = buildRegExp(
        patternText as string,
        flags as string,
        caseInsensitive,
        functionName
      );
      return { kind: 'static', value: regex };
    } catch (err) {
      if (!(err instanceof SQLError)) {
        throw err;
      }
      return {
        kind: 'row',
        func: () => {
          throw err;
        },
      };
    }
  }

  const readPattern = readerFrom(pattern, convertPattern);
  const readMatchType = readerFrom(matchType, convertMatchType);
  return {
    kind: 'row',
    func: (runState, row) => {
      const patternText = readPattern(runState, row);
      const flags = readMatchType(runState, row);
      if (patternText === null || flags === null) {
        return null;
      }
      return buildRegExp(
        patternText as string,
        flags as string,
        caseInsensitive,
        functionName
      );
    },
  };
}

function matchValue(
  regex: RegExp | null,
  text: MysqlValue,
  negate: boolean
): MysqlValue {
  if (regex === null || text === null) {
    return null;
  }
  return ((text as string).search(regex) !== -1) !== negate ? 1 : 0;
}

function compileRegexpMatch(
  subjectArg: ExprArgument,
  patternArg: ExprArgument,
  matchTypeArg: ExprArgument | undefined,
  state: CompileState,
  negate: boolean
): GetValueResult {
  const caseInsensitive = isCaseInsensitive(
    getExprCollation([subjectArg, patternArg], state)
  );
  const regex = compileRegexp(
    patternArg,
    matchTypeArg,
    state,
    caseInsensitive,
    'regexp_like'
  );
  const subject = getValue(subjectArg, state);
  const [, convertSubject] = textArg(subjectArg, state);
  const readRegex: Reader<RegExp | null> =
    regex.kind === 'static' ? () => regex.value : regex.func;
  const readSubject = readerFrom(subject, convertSubject);
  if (regex.kind === 'static' && subject.kind === 'static') {
    const text = convertSubject(subject.value);
    return { kind: 'static', value: matchValue(regex.value, text, negate) };
  }
  return {
    kind: 'row',
    func: (runState, row) => {
      const compiled = readRegex(runState, row);
      return matchValue(compiled, readSubject(runState, row), negate);
    },
  };
}

function locate(
  regex: RegExp,
  text: string,
  position: number,
  occurrence: number,
  returnOption: number
): number {
  const length = Array.from(text).length;
  if (position < 1 || (length > 0 && position > length)) {
    throw new SQLError({ err: 'ER_REGEXP_INDEX_OUTOFBOUNDS_ERROR' });
  }
  if (returnOption !== 0 && returnOption !== 1) {
    throw new SQLError({ err: 'ER_WRONG_ARGUMENTS', args: ['regexp_instr'] });
  }
  const tail = Array.from(text)
    .slice(position - 1)
    .join('');
  regex.lastIndex = 0;
  let match = regex.exec(tail);
  for (let found = 1; found < occurrence && match !== null; found++) {
    if (match[0] === '') {
      regex.lastIndex++;
    }
    match = regex.exec(tail);
  }
  if (match === null) {
    return 0;
  }
  const before = Array.from(tail.slice(0, match.index)).length;
  const matched = returnOption === 1 ? Array.from(match[0]).length : 0;
  return position + before + matched;
}

function regexpLikeHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 2, 3);
  const [subjectArg, patternArg, matchTypeArg] = expr.args.value;
  return compileRegexpMatch(subjectArg, patternArg, matchTypeArg, state, false);
}

export function regexpOperator(
  expr: Binary,
  state: CompileState
): GetValueResult {
  return compileRegexpMatch(expr.left, expr.right, undefined, state, false);
}

export function notRegexpOperator(
  expr: Binary,
  state: CompileState
): GetValueResult {
  return compileRegexpMatch(expr.left, expr.right, undefined, state, true);
}

function regexpInstrHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 2, 6);
  const [
    subjectArg,
    patternArg,
    positionArg,
    occurrenceArg,
    returnArg,
    matchTypeArg,
  ] = expr.args.value;
  const caseInsensitive = isCaseInsensitive(
    getExprCollation([subjectArg, patternArg], state)
  );
  const regex = compileRegexp(
    patternArg,
    matchTypeArg,
    state,
    caseInsensitive,
    'regexp_instr'
  );
  const subject = getValue(subjectArg, state);
  const [, convertSubject] = textArg(subjectArg, state);
  const position: SyncGetValueResult =
    positionArg === undefined
      ? { kind: 'static', value: 1 }
      : getValue(positionArg, state);
  const [, convertPosition] = countArg(positionArg);
  const occurrence: SyncGetValueResult =
    occurrenceArg === undefined
      ? { kind: 'static', value: 1 }
      : getValue(occurrenceArg, state);
  const [, convertOccurrence] = countArg(occurrenceArg);
  const returnOption: SyncGetValueResult =
    returnArg === undefined
      ? { kind: 'static', value: 0 }
      : getValue(returnArg, state);
  const [, convertReturn] = countArg(returnArg);

  if (
    regex.kind === 'static' &&
    subject.kind === 'static' &&
    position.kind === 'static' &&
    occurrence.kind === 'static' &&
    returnOption.kind === 'static'
  ) {
    const text = convertSubject(subject.value);
    const pos = convertPosition(position.value);
    const occ = convertOccurrence(occurrence.value);
    const ret = convertReturn(returnOption.value);
    if (
      regex.value === null ||
      text === null ||
      pos === null ||
      occ === null ||
      ret === null
    ) {
      return { kind: 'static', value: null };
    }
    try {
      const value = locate(
        regex.value,
        text as string,
        pos as number,
        occ as number,
        ret as number
      );
      return { kind: 'static', value };
    } catch (err) {
      if (!(err instanceof SQLError)) {
        throw err;
      }
      return {
        kind: 'row',
        func: () => {
          throw err;
        },
      };
    }
  }

  const readRegex: Reader<RegExp | null> =
    regex.kind === 'static' ? () => regex.value : regex.func;
  const readSubject = readerFrom(subject, convertSubject);
  const readPosition = readerFrom(position, convertPosition);
  const readOccurrence = readerFrom(occurrence, convertOccurrence);
  const readReturn = readerFrom(returnOption, convertReturn);
  return {
    kind: 'row',
    func: (runState, row) => {
      const compiled = readRegex(runState, row);
      const text = readSubject(runState, row);
      const pos = readPosition(runState, row);
      const occ = readOccurrence(runState, row);
      const ret = readReturn(runState, row);
      if (
        compiled === null ||
        text === null ||
        pos === null ||
        occ === null ||
        ret === null
      ) {
        return null;
      }
      return locate(
        compiled,
        text as string,
        pos as number,
        occ as number,
        ret as number
      );
    },
  };
}

function regexpCallResult(
  regex: RegExp | null,
  text: MysqlValue,
  replacement: MysqlValue,
  position: MysqlValue,
  occurrence: MysqlValue,
  functionName: string,
  replacing: boolean
): MysqlValue {
  if (
    regex === null ||
    text === null ||
    position === null ||
    occurrence === null ||
    (replacing && replacement === null)
  ) {
    return null;
  }
  const subject = text as string;
  const pos = position as number;
  const length = Array.from(subject).length;
  if (pos < 1) {
    throw new SQLError({
      err: 'ER_WRONG_PARAMETERS_TO_NATIVE_FCT',
      args: [functionName],
    });
  }
  if (pos > length + 1 || (length === 0 && pos > 1)) {
    throw new SQLError({ err: 'ER_REGEXP_INDEX_OUTOFBOUNDS_ERROR' });
  }
  if (pos === length + 1 && length > 0) {
    return replacing ? subject : null;
  }
  if (length === 0 && replacing) {
    return subject;
  }
  const start = Array.from(subject)
    .slice(0, pos - 1)
    .join('').length;
  const occ = occurrence as number;
  const target = Math.max(occ, 1);
  regex.lastIndex = start;
  if (!replacing) {
    let match = regex.exec(subject);
    for (let found = 1; found < target && match !== null; found++) {
      if (match[0] === '') {
        regex.lastIndex++;
      }
      match = regex.exec(subject);
    }
    return match === null ? null : match[0];
  }

  const template = replacement as string;
  const replaceAll = occ === 0;
  let out = subject.slice(0, start);
  let last = start;
  let seen = 0;
  for (
    let match = regex.exec(subject);
    match !== null;
    match = regex.exec(subject)
  ) {
    seen++;
    if (replaceAll || seen === target) {
      const groups = match.length - 1;
      let expanded = '';
      for (let i = 0; i < template.length; i++) {
        const ch = template.charAt(i);
        if (ch === '\\' && i + 1 < template.length) {
          expanded += template.charAt(++i);
        } else if (ch === '$') {
          let end = i + 1;
          if (!/\d/.test(template.charAt(end))) {
            throw new SQLError({ err: 'ER_REGEXP_INVALID_CAPTURE_GROUP_NAME' });
          }
          let num = Number(template.charAt(end));
          if (num > groups) {
            throw new SQLError({ err: 'ER_REGEXP_INDEX_OUTOFBOUNDS_ERROR' });
          }
          end++;
          while (
            /\d/.test(template.charAt(end)) &&
            num * 10 + Number(template.charAt(end)) <= groups
          ) {
            num = num * 10 + Number(template.charAt(end));
            end++;
          }
          expanded += match[num] ?? '';
          i = end - 1;
        } else {
          expanded += ch;
        }
      }
      out += subject.slice(last, match.index) + expanded;
      last = match.index + match[0].length;
      if (!replaceAll) {
        break;
      }
    }
    if (match[0] === '') {
      regex.lastIndex++;
    }
  }
  return out + subject.slice(last);
}

function compileRegexpCall(
  expr: FunctionExpr,
  state: CompileState,
  functionName: string,
  replacing: boolean
): GetValueResult {
  const replaceCount = replacing ? 1 : 0;
  assertArgCount(expr, 2 + replaceCount, 5 + replaceCount);
  const [subjectArg, patternArg, ...rest] = expr.args.value;
  const replacementArg = replacing ? rest[0] : undefined;
  const [positionArg, occurrenceArg, matchTypeArg] = replacing
    ? rest.slice(1)
    : rest;
  const caseInsensitive = isCaseInsensitive(
    getExprCollation([subjectArg, patternArg], state)
  );
  const regex = compileRegexp(
    patternArg,
    matchTypeArg,
    state,
    caseInsensitive,
    functionName
  );
  const subject = getValue(subjectArg, state);
  const [, convertSubject] = textArg(subjectArg, state);
  const replacement: SyncGetValueResult =
    replacementArg === undefined
      ? { kind: 'static', value: '' }
      : getValue(replacementArg, state);
  const convertReplacement =
    replacementArg === undefined
      ? (value: MysqlValue) => value
      : textArg(replacementArg, state, true)[1];
  const position: SyncGetValueResult =
    positionArg === undefined
      ? { kind: 'static', value: 1 }
      : getValue(positionArg, state);
  const [, convertPosition] = countArg(positionArg);
  const occurrence: SyncGetValueResult =
    occurrenceArg === undefined
      ? { kind: 'static', value: replacing ? 0 : 1 }
      : getValue(occurrenceArg, state);
  const [, convertOccurrence] = countArg(occurrenceArg);

  if (
    regex.kind === 'static' &&
    subject.kind === 'static' &&
    replacement.kind === 'static' &&
    position.kind === 'static' &&
    occurrence.kind === 'static'
  ) {
    try {
      const value = regexpCallResult(
        regex.value,
        convertSubject(subject.value),
        convertReplacement(replacement.value),
        convertPosition(position.value),
        convertOccurrence(occurrence.value),
        functionName,
        replacing
      );
      return { kind: 'static', value };
    } catch (err) {
      if (!(err instanceof SQLError)) {
        throw err;
      }
      return {
        kind: 'row',
        func: () => {
          throw err;
        },
      };
    }
  }

  const readRegex: Reader<RegExp | null> =
    regex.kind === 'static' ? () => regex.value : regex.func;
  const readSubject = readerFrom(subject, convertSubject);
  const readReplacement = readerFrom(replacement, convertReplacement);
  const readPosition = readerFrom(position, convertPosition);
  const readOccurrence = readerFrom(occurrence, convertOccurrence);
  return {
    kind: 'row',
    func: (runState, row) =>
      regexpCallResult(
        readRegex(runState, row),
        readSubject(runState, row),
        readReplacement(runState, row),
        readPosition(runState, row),
        readOccurrence(runState, row),
        functionName,
        replacing
      ),
  };
}

export const StringRegexpFunctions: Record<string, FunctionHandler> = {
  regexp_like: regexpLikeHandler,
  regexp_instr: regexpInstrHandler,
  regexp_substr: (expr, state) =>
    compileRegexpCall(expr, state, 'regexp_substr', false),
  regexp_replace: (expr, state) =>
    compileRegexpCall(expr, state, 'regexp_replace', true),
};
