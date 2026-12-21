const { expect } = require('chai');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const mysql = require('mysql2');
const Session = require('../../src/session');
const { createDynamoDB } = require('../../src/lib/dynamodb');
const { bootstrap } = require('../../src/lib/engine/mvcc/storage');
const { parallelLimit } = require('../../src/tools/parallel_limit');
const { testNamespace } = require('../test_namespace');

const CLEAR_CONCURRENCY = 50;
const BOOTSTRAP_CONCURRENCY = 4;
const CLEAR_POLL_MS = 1000;
const CLEAR_RETRYABLE = new Set([
  'resource_in_use',
  'LimitExceededException',
  'ThrottlingException',
]);

const mysql_conn = mysql.createConnection({
  host: process.env.DB_HOST ?? 'localhost',
  port: parseInt(process.env.DB_PORT ?? '3306'),
  user: process.env.DB_USER ?? 'root',
  password: process.env.DB_PASSWORD ?? '',
  //database: config.db.database,
  charset: 'utf8mb4',
  multipleStatements: true,
  dateStrings: true,
});

const namespace = testNamespace();
const mysql_raw_database = process.env.TEST_MYSQL_RAW_DATABASE;
const region = process.env.AWS_REGION;
console.log('namespace:', namespace);
console.log('region:', region);

const ddb_session = Session.createSession({ namespace, region });

after(() => {
  mysql_conn.destroy();
});

if (!process.env.TEST_SETUP_RAW_ONLY) {
  before(async function () {
    this.timeout(600000);
    const signal = globalThis.AbortSignal.timeout(590000);
    const dynamodb = createDynamoDB({ namespace: '', region });
    // Test groups run in their own namespaces, named t<group>_ + namespace.
    const tables = (await dynamodb.getTableList(signal)).filter((name) => {
      const at = name.indexOf(namespace);
      return at !== -1 && /^(t[A-Za-z0-9_]*_)?$/.test(name.slice(0, at));
    });
    console.log('clearing tables:', tables.length);
    await parallelLimit(
      tables,
      CLEAR_CONCURRENCY,
      async (table) => {
        for (;;) {
          try {
            await dynamodb.deleteTable(table, signal);
            break;
          } catch (err) {
            if (err?.message === 'resource_not_found') {
              return;
            }
            if (
              !CLEAR_RETRYABLE.has(err?.message) &&
              !CLEAR_RETRYABLE.has(err?.name)
            ) {
              throw err;
            }
          }
          await sleep(CLEAR_POLL_MS, undefined, { signal });
        }
        for (;;) {
          try {
            await dynamodb.getTable(table, signal);
          } catch (err) {
            if (err?.message === 'resource_not_found') {
              return;
            }
            throw err;
          }
          await sleep(CLEAR_POLL_MS, undefined, { signal });
        }
      },
      signal
    );
    const namespaces = [
      ...new Set(
        tables.map((name) => name.slice(0, name.indexOf(namespace)) + namespace)
      ),
    ];
    // Recreate system tables here so the parallel test groups do not burst CreateTable.
    await parallelLimit(
      namespaces,
      BOOTSTRAP_CONCURRENCY,
      async (name) => {
        const session = Session.createSession({ namespace: name, region });
        try {
          await bootstrap({
            dynamodb: createDynamoDB({ namespace: name, region }),
            session,
            signal,
          });
        } finally {
          session.destroy();
        }
      },
      signal
    );
  });
}

const SQL_LIST = fs
  .readFileSync(path.join(__dirname, 'setup.sql'), 'utf8')
  .split(';')
  .map((s) => s.trim())
  .filter((s) => s.length > 0);

describe('setup.sql', function () {
  this.timeout(15000);
  SQL_LIST.forEach((sql) => _runTest(sql));
});

if (process.env.TEST_SETUP_RAW_ONLY) {
  return;
}

const MVCC_SQL_LIST = fs
  .readFileSync(path.join(__dirname, 'setup_mvcc.sql'), 'utf8')
  .split(';')
  .map((s) => s.trim())
  .filter((s) => s.length > 0);

describe('setup_mvcc.sql', function () {
  this.timeout(60000);
  MVCC_SQL_LIST.forEach((sql) => _runMvccTest(sql));
});

function mysqlQuery(sql) {
  return new Promise((resolve, reject) => {
    mysql_conn.query(sql, (err, results) => {
      if (err) {
        reject(err);
      } else {
        resolve(results);
      }
    });
  });
}

function ddbQuery(sql) {
  return new Promise((resolve, reject) => {
    ddb_session.query(sql, (err, results) => {
      if (err) {
        reject(err);
      } else {
        resolve(results);
      }
    });
  });
}

function _runMvccTest(sql) {
  it(sql, async function () {
    await mysqlQuery(sql.replace('ENGINE=mvcc', 'ENGINE=InnoDB'));
    await ddbQuery(sql);
  });
}

function _runTest(sql) {
  it(sql, async function () {
    const mysql_result = {};
    const ddb_result = {};

    const mysql_sql = mysql_raw_database
      ? sql.replaceAll(/\b_dynamodb\b/g, mysql_raw_database)
      : sql;
    await new Promise((resolve) => {
      mysql_conn.query(mysql_sql, (err, results, columns) => {
        mysql_result.err = err;
        mysql_result.results = results;
        mysql_result.columns = columns;
        resolve();
      });
    });
    await new Promise((resolve) => {
      ddb_session.query(sql, (err, results, columns) => {
        ddb_result.err = err;
        ddb_result.results = results;
        ddb_result.columns = columns;
        resolve();
      });
    });

    if (
      ddb_result.err?.code === 'ER_DBACCESS_DENIED_ERROR' &&
      sql.includes('DROP DATABASE')
    ) {
      // ignore DROP DATABASE MISMATCH
      return;
    }

    expect(ddb_result.err, 'err equality').to.equal(mysql_result.err);
    expect(ddb_result.results.length, 'results length').to.equal(
      mysql_result.results.length
    );
  });
}
