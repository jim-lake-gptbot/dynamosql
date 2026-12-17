import { assert } from 'chai';
import * as mysql2 from 'mysql2';
import * as mysql2Promise from 'mysql2/promise';
import * as DynamoSQL from '../../src/callbacks';
import * as DynamoSQLPromise from '../../src/index';
import { testNamespace } from '../test_namespace';

const STATUS_MASK = 0x2003;

const dbConfig = {
  host: process.env.DB_HOST ?? 'localhost',
  port: parseInt(process.env.DB_PORT ?? '3306'),
  user: process.env.DB_USER ?? 'root',
  password: process.env.DB_PASSWORD ?? '',
};

interface Step {
  sql: string;
}

type Client =
  'mysql-promise' | 'mysql-callback' | 'dynamo-promise' | 'dynamo-callback';

const CLIENTS: Client[] = [
  'mysql-promise',
  'mysql-callback',
  'dynamo-promise',
  'dynamo-callback',
];

interface MysqlStatusHolder {
  connection: { serverStatus: number };
}

interface Runner {
  run(sql: string): Promise<number | string>;
  close(): Promise<void>;
}

function mysqlOpts() {
  return {
    host: dbConfig.host,
    port: dbConfig.port,
    user: dbConfig.user,
    password: dbConfig.password,
    multipleStatements: true,
    dateStrings: true,
    decimalNumbers: true,
  };
}

function errorCode(err: unknown): string {
  return String((err as { code?: string }).code ?? err);
}

async function openRunner(client: Client): Promise<Runner> {
  if (client === 'mysql-promise') {
    const conn = await mysql2Promise.createConnection(mysqlOpts());
    return {
      async run(sql) {
        try {
          await conn.query(sql);
        } catch (err) {
          return errorCode(err);
        }
        return (conn as unknown as MysqlStatusHolder).connection.serverStatus;
      },
      close: () => conn.end(),
    };
  }
  if (client === 'mysql-callback') {
    const conn = mysql2.createConnection(mysqlOpts());
    conn.on('error', () => {});
    return {
      run(sql) {
        return new Promise((resolve) => {
          conn.query(sql, (err) => {
            if (err) {
              resolve(errorCode(err));
              return;
            }
            resolve((conn as unknown as { serverStatus: number }).serverStatus);
          });
        });
      },
      close: () => new Promise<void>((resolve) => conn.end(() => resolve())),
    };
  }
  if (client === 'dynamo-promise') {
    const conn = await DynamoSQLPromise.createConnection({
      namespace: testNamespace(),
      decimalNumbers: true,
    });
    return {
      async run(sql) {
        try {
          await conn.query(sql);
        } catch (err) {
          return errorCode(err);
        }
        return conn.connection.serverStatus;
      },
      close: () => conn.end(),
    };
  }
  const session = DynamoSQL.createConnection({
    namespace: testNamespace(),
    decimalNumbers: true,
  });
  return {
    run(sql) {
      return new Promise((resolve) => {
        session.query(sql, [], (err) => {
          if (err) {
            resolve(errorCode(err));
            return;
          }
          resolve(session.serverStatus);
        });
      });
    },
    close: async () => {
      session.destroy();
    },
  };
}

async function statusSequence(
  client: Client,
  steps: Step[]
): Promise<Array<{ sql: string; connStatus: number | string }>> {
  const runner = await openRunner(client);
  const out: Array<{ sql: string; connStatus: number | string }> = [];
  try {
    for (const step of steps) {
      const status = await runner.run(step.sql);
      out.push({
        sql: step.sql,
        connStatus: typeof status === 'number' ? status & STATUS_MASK : status,
      });
    }
  } finally {
    await runner.close();
  }
  return out;
}

async function expectSameStatus(steps: Step[]): Promise<void> {
  const reference = await statusSequence('mysql-promise', steps);
  for (const client of CLIENTS.slice(1)) {
    const actual = await statusSequence(client, steps);
    assert.deepEqual(actual, reference, `${client} differs from MySQL`);
  }
}

const SETUP = [
  'DROP DATABASE IF EXISTS server_status_db',
  'CREATE DATABASE server_status_db',
  'USE server_status_db',
  'CREATE TEMPORARY TABLE tt (id INT PRIMARY KEY, v INT)',
  'INSERT INTO tt VALUES (1, 10), (2, 20)',
  'COMMIT',
];

const TEARDOWN = ['COMMIT', 'DROP DATABASE server_status_db'];

function scenario(name: string, steps: string[]): void {
  it(`${name} matches MySQL on all four clients`, async function () {
    this.timeout(15000);
    const all: Step[] = [
      ...SETUP.map((sql) => ({ sql })),
      ...steps.map((sql) => ({ sql })),
      ...TEARDOWN.map((sql) => ({ sql })),
    ];
    await expectSameStatus(all);
  });
}

describe('serverStatus', () => {
  scenario('autocommit on by default and SELECT leaves it unchanged', [
    'SELECT 1',
    'SELECT * FROM tt',
    'SELECT @@autocommit',
  ]);

  scenario('SET autocommit = 0 and 1 toggle with no transaction open', [
    'SET autocommit = 0',
    'SET autocommit = 1',
    "SET autocommit = 'OFF'",
    'SET autocommit = FALSE',
    'SET autocommit = OFF',
    'SET autocommit = ON',
  ]);

  scenario('DML with autocommit off opens the implicit transaction', [
    'SET autocommit = 0',
    'UPDATE tt SET v = 11 WHERE id = 1',
    'COMMIT',
    'SET autocommit = 0',
    'UPDATE tt SET v = 99 WHERE id = 999',
    'COMMIT',
  ]);

  scenario('SELECT with autocommit off opens the transaction', [
    'SET autocommit = 0',
    'SELECT * FROM tt',
    'COMMIT',
  ]);

  scenario('SHOW TABLES with autocommit off opens the transaction', [
    'SET autocommit = 0',
    'SHOW TABLES',
    'COMMIT',
  ]);

  scenario('SELECT 1, USE, and SET @a do not open the transaction', [
    'SET autocommit = 0',
    'SELECT 1',
    'USE server_status_db',
    'SET @a = 1',
    'SELECT @a',
  ]);

  scenario('temporary table CREATE and DROP open the transaction', [
    'SET autocommit = 0',
    'CREATE TEMPORARY TABLE tt2 (id INT PRIMARY KEY)',
    'COMMIT',
    'DROP TEMPORARY TABLE tt2',
    'COMMIT',
  ]);

  scenario('START TRANSACTION and BEGIN open an explicit transaction', [
    'START TRANSACTION',
    'COMMIT',
    'BEGIN',
    'COMMIT',
  ]);

  scenario('START TRANSACTION READ ONLY sets the read-only status', [
    'START TRANSACTION READ ONLY',
    'SELECT * FROM tt',
    'COMMIT',
  ]);

  scenario(
    'SET autocommit = 1 inside an explicit transaction does not commit',
    [
      'SET autocommit = 0',
      'START TRANSACTION',
      'SET autocommit = 1',
      'SET autocommit = 1',
      'COMMIT',
    ]
  );

  scenario('SET autocommit = 0 inside an explicit transaction keeps status', [
    'START TRANSACTION',
    'SET autocommit = 0',
    'COMMIT',
  ]);

  scenario(
    'a failed statement inside a transaction keeps the transaction open',
    ['START TRANSACTION', 'SELECT * FROM no_such_table_here', 'COMMIT']
  );

  scenario('rejected SET autocommit values leave status unchanged', [
    'SET autocommit = 0',
    'SET autocommit = 2',
    'SET autocommit = 1.5',
    'SET autocommit = 0',
    'COMMIT',
  ]);

  scenario('non-temp ALTER, CREATE INDEX and DROP INDEX leave status clear', [
    'CREATE TABLE mt_ss (id INT PRIMARY KEY, v INT) ENGINE=MEMORY',
    'SET autocommit = 0',
    'ALTER TABLE mt_ss ADD COLUMN w INT',
    'CREATE INDEX ix_ss ON mt_ss (v)',
    'DROP INDEX ix_ss ON mt_ss',
    'INSERT INTO tt VALUES (3, 30)',
    'COMMIT',
  ]);

  scenario('INSERT into a temporary table after DDL sets status', [
    'CREATE TABLE mt_ss (id INT PRIMARY KEY, v INT) ENGINE=MEMORY',
    'SET autocommit = 0',
    'ALTER TABLE mt_ss ADD COLUMN w INT',
    'INSERT INTO tt VALUES (3, 30)',
    'COMMIT',
  ]);

  scenario('SELECT from information_schema.TABLES sets status', [
    'SET autocommit = 0',
    "SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = 'server_status_db'",
    'COMMIT',
  ]);

  scenario('every statement leaves status clear under autocommit on', [
    'CREATE TABLE mt_ss (id INT PRIMARY KEY, v INT) ENGINE=MEMORY',
    'ALTER TABLE mt_ss ADD COLUMN w INT',
    'CREATE INDEX ix_ss ON mt_ss (v)',
    'INSERT INTO tt VALUES (3, 30)',
    'SELECT * FROM tt',
    'DROP INDEX ix_ss ON mt_ss',
    'DROP TABLE mt_ss',
  ]);
});
