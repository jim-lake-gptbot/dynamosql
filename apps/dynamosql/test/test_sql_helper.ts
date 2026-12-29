process.env.TZ = 'UTC';

import { assert, expect } from 'chai';
import fs from 'node:fs';
import * as mysql from 'mysql2';
import { createSession } from '../src/session';
import { testNamespace } from './test_namespace';
import { Types } from '../src/types';
import { isDeepStrictEqual } from 'node:util';

interface FieldInfo {
  name: string;
  table: string;
  type: number;
  length: number;
  decimals: number;
}

interface MysqlFieldWidth {
  columnLength: number;
  decimals: number;
}

interface TestExtra {
  mysql?: Record<string, unknown>;
  session?: Record<string, unknown>;
  timeout?: number;
  allowedErrors?: string;
  nestTables?: boolean | string;
  verify_field_types?: boolean;
  verify_field_widths?: boolean;
  skipAffected?: boolean;
  checkChanged?: boolean;
}

interface QueryOutcome {
  err?: any;
  results?: any;
  fields?: FieldInfo[];
}

const SECONDS_REGEX = /:[0-9]{2}(\.[0-9]*)?$/g;
export const SQL_MODE =
  'STRICT_TRANS_TABLES,STRICT_ALL_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,TRADITIONAL,NO_ENGINE_SUBSTITUTION';
export const CONNECTION_COLLATION = 'utf8mb4_0900_ai_ci';

if (!process.env.TEST_POOL_WORKER) {
  process.on('uncaughtException', (err) => {
    console.error('Caught uncaught exception:', err);
    process.exit(1);
  });
  process.on('unhandledRejection', (err) => {
    console.error('Caught unhandled rejection:', err);
    process.exit(1);
  });
}

const SHARD_COUNT = parseInt(process.env.TEST_SHARD_COUNT ?? '1');
const SHARD_INDEX = parseInt(process.env.TEST_SHARD_INDEX ?? '0');
const g_shardLoads: number[] = new Array(SHARD_COUNT).fill(0);
const SQL_EXCLUDE = process.env.TEST_SQL_EXCLUDE?.split(',') ?? [];
export const g_sqlSuites = new WeakSet<Mocha.Suite>();
const CURRENT_DATABASE_REGEX = /\b(DATABASE|SCHEMA)\s*\(\s*\)/i;
const MYSQL_RAW_DATABASE = process.env.TEST_MYSQL_RAW_DATABASE;

export function shouldRegister(
  file_path: string,
  sql_list: string[],
  slow: boolean
): boolean {
  const registration = process.env.TEST_REGISTRATION;
  if ((registration === 'fast' && slow) || (registration === 'slow' && !slow)) {
    return false;
  }
  if (SQL_EXCLUDE.some((entry) => file_path.endsWith(`/${entry}`))) {
    return false;
  }
  if (SHARD_COUNT > 1) {
    // DATABASE() would expose the renamed MySQL copy of _dynamodb, so keep those files on shard 0.
    const pinned = sql_list.some((sql) => CURRENT_DATABASE_REGEX.test(sql));
    const shard = pinned ? 0 : g_shardLoads.indexOf(Math.min(...g_shardLoads));
    g_shardLoads[shard] = (g_shardLoads[shard] ?? 0) + sql_list.length;
    return shard === SHARD_INDEX;
  }
  return true;
}

export function runTests(
  test_name: string,
  file_path: string,
  extra?: TestExtra,
  maybe_skip?: boolean
) {
  const skip = maybe_skip && !process.env.TEST_RUN_SLOW;

  const mysql_opts = Object.assign(
    {
      socketPath: process.env.DB_SOCKET,
      host: process.env.DB_HOST ?? 'localhost',
      port: parseInt(process.env.DB_PORT ?? '3306'),
      user: process.env.DB_USER ?? 'root',
      password: process.env.DB_PASSWORD ?? '',
      //database: config.db.database,
      dateStrings: true,
      decimalNumbers: true,
      charset: 'utf8mb4',
    },
    extra?.mysql
  );

  const session_opts = sessionOptions(extra?.session);

  const sql_list = readSqlStatements(file_path);

  if (!shouldRegister(file_path, sql_list, maybe_skip === true)) {
    return;
  }

  let mysql_conn: mysql.Connection;
  let ddb_session: ReturnType<typeof createSession>;
  describe(test_name, function (this: Mocha.Suite) {
    g_sqlSuites.add(this);
    this.timeout(extra?.timeout || 5000);
    before(async () => {
      if (skip) {
        return;
      }
      mysql_conn = mysql.createConnection(mysql_opts);
      ddb_session = createSession(session_opts);
      const set_mode = `SET SESSION sql_mode = '${SQL_MODE}'`;
      const set_collation = `SET SESSION collation_connection = '${CONNECTION_COLLATION}'`;
      await Promise.all([
        new Promise<void>((resolve, reject) => {
          mysql_conn.query(set_mode, (err) => (err ? reject(err) : resolve()));
        }),
        new Promise<void>((resolve, reject) => {
          ddb_session.query(set_mode, (err: unknown) =>
            err ? reject(err) : resolve()
          );
        }),
        new Promise<void>((resolve, reject) => {
          mysql_conn.query(set_collation, (err) =>
            err ? reject(err) : resolve()
          );
        }),
        new Promise<void>((resolve, reject) => {
          ddb_session.query(set_collation, (err: unknown) =>
            err ? reject(err) : resolve()
          );
        }),
      ]);
    });
    after(() => {
      mysql_conn?.destroy();
      ddb_session?.destroy();
    });
    sql_list.forEach((sql) => _runTest(sql));
  });
  function _runTest(sql: string) {
    it(sql, async function (this: Mocha.Context) {
      if (skip) {
        return this.skip();
      }
      const mysql_result: QueryOutcome = {};
      const ddb_result: QueryOutcome = {};
      let mysql_fields: MysqlFieldWidth[] = [];

      const opts: { sql: string; nestTables?: boolean | string } = { sql };
      if (extra?.nestTables !== undefined) {
        opts.nestTables = extra.nestTables;
      }
      const mysql_opts_query = MYSQL_RAW_DATABASE
        ? {
            ...opts,
            sql: sql.replaceAll(/\b_dynamodb\b/gi, MYSQL_RAW_DATABASE),
          }
        : opts;

      await Promise.all([
        new Promise<void>((resolve) => {
          mysql_conn.query(
            mysql_opts_query,
            (err: any, results: any, fields: any) => {
              mysql_result.err = err;
              mysql_result.results = results;
              mysql_result.fields = fields;
              mysql_fields = fields ?? [];
              resolve();
            }
          );
        }),
        new Promise<void>((resolve) => {
          ddb_session.query(opts, (err: any, results: any, fields: any) => {
            if (err) {
              err.cause = null;
            }
            ddb_result.err = err;
            ddb_result.results = results;
            ddb_result.fields = fields;
            resolve();
          });
        }),
      ]);

      if ((extra?.allowedErrors ?? 'NONE') === 'NONE') {
        expect(
          mysql_result.err?.code ?? null,
          `mysql error${
            mysql_result.err
              ? `: ${mysql_result.err.code}: ${mysql_result.err.message}`
              : ''
          }`
        ).to.equal(null);
        expect(
          ddb_result.err?.code ?? null,
          `dynamodb error${
            ddb_result.err
              ? `: ${ddb_result.err.code}: ${ddb_result.err.message}`
              : ''
          }`
        ).to.equal(null);
      }

      if (ddb_result.err && !mysql_result.err) {
        console.error('unexpected ddb_result.err:', ddb_result.err);
        expect(ddb_result.err, 'err equality').to.equal(mysql_result.err);
      } else if (!ddb_result.err && mysql_result.err) {
        console.error(
          'unexpected ddb_result success, mysql err:',
          mysql_result.err
        );
        expect(ddb_result.err, 'err equality').to.equal(mysql_result.err);
      } else if (
        ddb_result.err &&
        ddb_result.err.code !== mysql_result.err?.code
      ) {
        expect(ddb_result.err, 'err equality').to.equal(mysql_result.err);
      }

      expect(ddb_result.results?.length, 'results length').to.equal(
        mysql_result.results?.length
      );
      expect(
        Array.isArray(ddb_result.results),
        'results both arrays or both not arrays'
      ).to.equal(Array.isArray(mysql_result.results));

      if (Array.isArray(ddb_result.results)) {
        const ddb_fields = ddb_result.fields ?? [];
        const hasDefault = ddb_fields.some(
          (column) => column.name === 'Default'
        );
        ddb_result.results?.forEach?.((result: any, i: number) => {
          if (Array.isArray(result)) {
            const typeIndex = ddb_fields.findIndex(
              (column) => column.name === 'Type'
            );
            const floatRow =
              hasDefault &&
              (_isFloatType(result[typeIndex]) ||
                _isFloatType(mysql_result.results[i].Type));
            ddb_fields.forEach((column, j) => {
              const name = column.name;
              _checkCell(
                name,
                i,
                column.type,
                result[j],
                mysql_result.results[i][name],
                floatRow
              );
            });
          } else {
            const typeColumn = ddb_fields.find(
              (column) => column.name === 'Type'
            );
            const floatRow =
              hasDefault &&
              typeColumn !== undefined &&
              (_isFloatType(
                _nestedCell(result, typeColumn.table, 'Type', opts.nestTables)
              ) ||
                _isFloatType(
                  _nestedCell(
                    mysql_result.results[i],
                    typeColumn.table,
                    'Type',
                    opts.nestTables
                  )
                ));
            ddb_fields.forEach((column) => {
              const { table, name } = column;
              const left = _nestedCell(result, table, name, opts.nestTables);
              const right = _nestedCell(
                mysql_result.results[i],
                table,
                name,
                opts.nestTables
              );
              _checkCell(name, i, column.type, left, right, floatRow);
            });
          }
        });
        if (mysql_result.fields === undefined) {
          expect(ddb_result.fields, 'fields should be undefined').to.be
            .undefined;
        } else {
          expect(
            ddb_fields.length,
            'fields should be the same length'
          ).to.equal(mysql_result.fields.length);
          if (extra?.verify_field_types) {
            ddb_fields.forEach((ddb_field, i) => {
              const mysql_field = mysql_result.fields?.[i];
              const ddb_type = Types[ddb_field.type];
              const mysql_type = mysql_field
                ? Types[mysql_field.type]
                : undefined;
              expect(ddb_type, `field ${ddb_field.name} type`).to.equal(
                mysql_type
              );
            });
          }
          if (extra?.verify_field_widths) {
            ddb_fields.forEach((ddb_field, i) => {
              if (
                ddb_field.type === Types.DOUBLE ||
                ddb_field.type === Types.FLOAT
              ) {
                return;
              }
              const mysql_field = mysql_fields[i];
              expect(
                ddb_field.length,
                `field ${ddb_field.name} length`
              ).to.equal(mysql_field?.columnLength);
              expect(
                ddb_field.decimals,
                `field ${ddb_field.name} decimals`
              ).to.equal(mysql_field?.decimals);
            });
          }
        }
      } else {
        if (extra?.skipAffected !== true) {
          expect(
            ddb_result.results?.affectedRows,
            'affectedRows equal'
          ).to.equal(mysql_result.results?.affectedRows);
        }
        if (extra?.checkChanged) {
          expect(ddb_result.results?.changedRows, 'changedRows equal').to.equal(
            mysql_result.results?.changedRows
          );
        }
      }
    });
  }
}
export function sessionOptions(overrides?: Record<string, unknown>) {
  return Object.assign(
    {
      namespace: testNamespace(),
      region: process.env.AWS_REGION,
      dynamoDBClientConfig: process.env.DYNAMO_NULL === '1' ? null : undefined,
      maxAttempts: process.env.DYNAMO_MAX_ATTEMPTS
        ? parseInt(process.env.DYNAMO_MAX_ATTEMPTS)
        : undefined,
      resultObjects: false,
      dateStrings: true,
      decimalNumbers: true,
    },
    overrides
  );
}
export function readSqlStatements(file_path: string): string[] {
  const data = fs.readFileSync(file_path, 'utf8');
  return data
    .replaceAll(/--.*$/gm, '\n')
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}
function _nestedCell(
  row: any,
  table: string,
  name: string,
  nestTables?: boolean | string
): any {
  if (typeof nestTables === 'string') {
    return row[`${table}${nestTables}${name}`];
  } else if (nestTables) {
    return row[table]?.[name];
  } else {
    return row[name];
  }
}
function _isFloatType(text: any): boolean {
  return typeof text === 'string' && /^(double|float)\b/i.test(text);
}
function _checkCell(
  name: string,
  i: number,
  type: Types,
  left: any,
  right: any,
  floatRow = false
) {
  if (
    floatRow &&
    name === 'Default' &&
    left !== null &&
    right !== null &&
    left !== '' &&
    right !== '' &&
    Number.isFinite(Number(left)) &&
    Number.isFinite(Number(right))
  ) {
    expect(Number(left), `results[${i}].${name} numeric`).to.equal(
      Number(right)
    );
  } else if (type === Types.JSON && name !== 'json_unsorted_array') {
    expect(left, `results[${i}].${name} parsed JSON deep equal`).to.deep.equal(
      right
    );
  } else if (type === Types.JSON) {
    _checkEqual(name, i, JSON.stringify(left), JSON.stringify(right));
  } else if (left instanceof Date || Buffer.isBuffer(left)) {
    _checkEqual(name, i, left, right);
  } else {
    _checkEqual(
      name,
      i,
      _widthlessFloatType(String(left)),
      _widthlessFloatType(String(right))
    );
  }
}
function _widthlessFloatType(text: string): string {
  return text.replace(
    /^(double|float)\(\d+,\d+\)( unsigned)?$/i,
    (_match, base: string, unsigned?: string) => {
      return `${base.toLowerCase()}${unsigned ?? ''}`;
    }
  );
}
function _checkEqual(name: string, i: number, left: any, right: any) {
  if (name === 'approx_double') {
    const l = Number(left);
    const r = Number(right);
    expect(
      left === right ||
        Math.abs(l - r) <= 1e-15 * Math.max(Math.abs(l), Math.abs(r)),
      `results[${i}].${name} approx equal: ${left} vs ${right}`
    ).to.be.true;
  } else if (name === 'ignore_seconds') {
    expect(
      left.length,
      `results[${i}].${name}: (${left}).length === (${right}).length`
    ).to.equal(right.length);
    if (left.length === 8) {
      const l_time = Date.parse('2020-01-01 ' + left);
      const r_time = Date.parse('2020-01-01 ' + right);
      const delta = Math.abs(l_time - r_time);
      expect(
        delta,
        `delta results[${i}].${name} left: ${left} (${l_time}) right: ${right} (${r_time}) < 2000`
      ).to.be.lt(2000);
    } else if (left.length >= 19) {
      const l_time = Date.parse(left);
      const r_time = Date.parse(right);
      const delta = Math.abs(l_time - r_time);
      expect(
        delta,
        `delta results[${i}].${name} left: ${left} (${l_time}) right: ${right} (${r_time}) < 2000`
      ).to.be.lt(2000);
    } else {
      left = String(left).replaceAll(SECONDS_REGEX, '');
      right = String(right).replaceAll(SECONDS_REGEX, '');
      expect(left, `results[${i}].${name} equal`).to.equal(right);
    }
  } else if (name === 'json_value') {
    expect(
      left === right || isDeepStrictEqual(JSON.parse(left), JSON.parse(right)),
      `results[${i}].${name} json equal: ${left} vs ${right}`
    ).to.be.true;
  } else if (name === 'json_unsorted_array') {
    const left_array = JSON.parse(left);
    const right_array = JSON.parse(right);
    expect(Array.isArray(left_array), `results[${i}].${name} left is array`).to
      .be.true;
    expect(Array.isArray(right_array), `results[${i}].${name} right is array`)
      .to.be.true;
    expect(
      isDeepStrictEqual(left_array.sort(), right_array.sort()),
      `results[${i}].${name} unsorted json equal: ${left} vs ${right}`
    ).to.be.true;
  } else if (left instanceof Date) {
    assert(right instanceof Date, 'both are dates');
    expect(left.getTime(), `results[${i}].${name} typeof equal`).to.equal(
      right.getTime()
    );
  } else if (Buffer.isBuffer(left)) {
    assert(Buffer.isBuffer(right), 'both are buffers');
    assert(
      Buffer.compare(left, right) === 0,
      `results[${i}].${name} buffers not equal`
    );
  } else {
    expect(left, `results[${i}].${name} equal`).to.equal(right);
  }
}
