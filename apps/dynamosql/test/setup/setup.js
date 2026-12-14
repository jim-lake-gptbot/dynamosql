const { expect } = require('chai');
const fs = require('node:fs');
const path = require('node:path');
const mysql = require('mysql2');
const Session = require('../../src/session');
const { testNamespace } = require('../test_namespace');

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
