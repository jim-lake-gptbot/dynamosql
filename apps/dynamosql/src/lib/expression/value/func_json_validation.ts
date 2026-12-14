import { Validator } from '@cfworker/json-schema';

import { SQLError } from '@/error';
import { assertArgCount } from '@/lib/helpers/arg_count';
import { _isRecord, compileDocument } from '@/lib/helpers/json_helper';
import { SQLJson } from '@/lib/types/sql_json';
import type { MysqlValue } from '@/lib/types/value_type';

import { getExprMysqlType } from '../mysql_type';

import { compileJsonArgs } from './func_json_common';

import type { GetValueResult } from '../evaluate';
import type { CompileState, FunctionHandler } from './types';
import type { Schema, ValidationResult } from '@cfworker/json-schema';
import type { Function as FunctionExpr } from 'node-sql-parser/build/mysql';

const DATA_KEYWORDS = ['const', 'enum', 'default', 'examples'];
const LATER_DRAFT_KEYWORDS = [
  'const',
  'contains',
  'propertyNames',
  'if',
  'then',
  'else',
];
const SCHEMA_MAP_KEYWORDS = [
  'properties',
  'patternProperties',
  'definitions',
  '$defs',
  'dependentSchemas',
];

function compileValidation(
  expr: FunctionExpr,
  state: CompileState,
  fnName: string,
  build: (result: ValidationResult) => MysqlValue
): GetValueResult {
  assertArgCount(expr, 2, 2);
  const args = expr.args.value;
  getExprMysqlType(expr, state);
  const toSchema = compileDocument(getExprMysqlType(args[0], state), fnName, 1);
  const toInstance = compileDocument(
    getExprMysqlType(args[1], state),
    fnName,
    2
  );
  return compileJsonArgs(args, state, (values) => {
    const [schema, doc] = values;
    if (schema === null || doc === null) {
      return null;
    }
    const schema_node = toSchema(schema);
    const instance = toInstance(doc);
    if (!_isRecord(schema_node)) {
      throw new SQLError({
        message: `Invalid JSON type in argument 1 to function ${fnName}; an object is required.`,
      });
    }
    const validator = new Validator(
      _toDraft4Schema(schema_node) as Schema,
      '4'
    );
    return build(validator.validate(instance));
  });
}

function _toDraft4Schema(node: unknown): unknown {
  if (Array.isArray(node)) {
    return node.map(_toDraft4Schema);
  }
  if (!_isRecord(node)) {
    return node;
  }
  const stripped: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === 'format' && typeof value === 'string') {
      continue;
    }
    if (LATER_DRAFT_KEYWORDS.includes(key)) {
      continue;
    }
    if (DATA_KEYWORDS.includes(key)) {
      stripped[key] = value;
    } else if (SCHEMA_MAP_KEYWORDS.includes(key) && _isRecord(value)) {
      stripped[key] = Object.fromEntries(
        Object.entries(value).map(([name, sub]) => [name, _toDraft4Schema(sub)])
      );
    } else {
      stripped[key] = _toDraft4Schema(value);
    }
  }
  return stripped;
}

export const JsonValidationFunctions: Record<string, FunctionHandler> = {
  json_schema_valid: (expr, state) =>
    compileValidation(expr, state, 'json_schema_valid', (result) =>
      result.valid ? 1 : 0
    ),
  json_schema_validation_report: (expr, state) =>
    compileValidation(
      expr,
      state,
      'json_schema_validation_report',
      (result) => {
        const report: Record<string, unknown> = { valid: result.valid };
        const leaf = result.errors.at(-1);
        const parent = result.errors.at(-2);
        if (leaf !== undefined) {
          const reported =
            leaf.keyword === 'false' && parent !== undefined ? parent : leaf;
          const schema_location = reported.keywordLocation.slice(
            0,
            -(reported.keyword.length + 1)
          );
          report.reason = `The JSON document location '${leaf.instanceLocation}' failed requirement '${reported.keyword}' at JSON Schema location '${schema_location}'`;
          report['schema-location'] = schema_location;
          report['document-location'] = leaf.instanceLocation;
          report['schema-failed-keyword'] = reported.keyword;
        }
        return new SQLJson(report);
      }
    ),
};
