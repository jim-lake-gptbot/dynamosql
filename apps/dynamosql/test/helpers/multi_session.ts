import { assert } from 'chai';
import * as mysql from 'mysql2';
import * as DynamoSQL from '../../src/callbacks';
import { testNamespace } from '../test_namespace';

type Row = Record<string, unknown>;

export interface Session {
  run(sql: string): Promise<Row[]>;
}

export interface SessionContext {
  engine: 'InnoDB' | 'MEMORY';
  db: string;
  open(label: string): Promise<Session>;
  log(label: string, value: unknown): void;
}

interface Conn {
  query(sql: string, callback: (err: unknown, results: unknown) => void): void;
  destroy(): void;
}

interface Driver {
  engine: 'InnoDB' | 'MEMORY';
  connect(): Conn;
}

interface LogEntry {
  label: string;
  value: unknown;
}

const dbConfig = {
  socketPath: process.env.DB_SOCKET,
  host: process.env.DB_HOST ?? 'localhost',
  port: parseInt(process.env.DB_PORT ?? '3306'),
  user: process.env.DB_USER ?? 'root',
  password: process.env.DB_PASSWORD ?? '',
};

const mysqlDriver: Driver = {
  engine: 'InnoDB',
  connect() {
    const opts = {
      socketPath: dbConfig.socketPath,
      host: dbConfig.host,
      port: dbConfig.port,
      user: dbConfig.user,
      password: dbConfig.password,
      multipleStatements: true,
      dateStrings: true,
      decimalNumbers: true,
    };
    const conn = mysql.createConnection(opts);
    conn.on('error', () => {});
    return {
      query(sql, callback) {
        conn.query(sql, callback);
      },
      destroy() {
        conn.destroy();
      },
    };
  },
};

const dynamoDriver: Driver = {
  engine: 'MEMORY',
  connect() {
    const conn = DynamoSQL.createConnection({
      namespace: testNamespace(),
      decimalNumbers: true,
      dynamoDBClientConfig: process.env.DYNAMO_NULL === '1' ? null : undefined,
    });
    return {
      query(sql, callback) {
        conn.query(sql, callback);
      },
      destroy() {
        conn.destroy();
      },
    };
  },
};

function normalizeValue(value: unknown): unknown {
  if (typeof value === 'bigint') {
    const n = Number(value);
    return Number.isSafeInteger(n) ? n : value.toString();
  }
  if (Buffer.isBuffer(value)) {
    return value.toString('hex');
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (Array.isArray(value)) {
    return value.map(normalizeValue);
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, normalizeValue(v)])
    );
  }
  return value;
}

function exec(conn: Conn, sql: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    conn.query(sql, (err, results) => {
      if (err) {
        reject(err);
      } else {
        resolve(results);
      }
    });
  });
}

async function runCase(
  name: string,
  driver: Driver,
  fn: (ctx: SessionContext) => Promise<void>
): Promise<LogEntry[]> {
  const suffix = `_${driver.engine.toLowerCase()}_${process.pid}`;
  const safe = name.toLowerCase().replaceAll(/[^a-z0-9]+/g, '_');
  const db = `mmc_${safe}`.slice(0, 60 - suffix.length) + suffix;
  const logs: LogEntry[] = [];
  const conns: Conn[] = [];
  const admin = driver.connect();
  const ctx: SessionContext = {
    engine: driver.engine,
    db,
    async open() {
      const conn = driver.connect();
      conns.push(conn);
      await exec(conn, `USE ${db}`);
      return {
        run(sql) {
          return new Promise<Row[]>((resolve) => {
            conn.query(sql, (err, results) => {
              if (err) {
                const e = err as { errno?: number | string; code?: string };
                resolve([{ error: e.errno ?? e.code }]);
                return;
              }
              resolve(
                Array.isArray(results) ? (normalizeValue(results) as Row[]) : []
              );
            });
          });
        },
      };
    },
    log(label, value) {
      logs.push({ label, value: normalizeValue(value) });
    },
  };
  try {
    await exec(admin, `DROP DATABASE IF EXISTS ${db}`);
    await exec(admin, `CREATE DATABASE ${db}`);
    await fn(ctx);
  } finally {
    for (const conn of conns) {
      conn.destroy();
    }
    try {
      await exec(admin, `DROP DATABASE IF EXISTS ${db}`);
    } finally {
      admin.destroy();
    }
  }
  return logs;
}

export function addSessionTest(
  name: string,
  fn: (ctx: SessionContext) => Promise<void>
) {
  it(name, async function () {
    this.timeout(30000);
    const [mysqlResult, dynamoResult] = await Promise.allSettled([
      runCase(name, mysqlDriver, fn),
      runCase(name, dynamoDriver, fn),
    ]);
    if (mysqlResult.status === 'rejected') {
      throw mysqlResult.reason;
    }
    if (dynamoResult.status === 'rejected') {
      throw dynamoResult.reason;
    }
    const mysqlLogs = mysqlResult.value;
    const dynamoLogs = dynamoResult.value;
    assert.equal(
      dynamoLogs.length,
      mysqlLogs.length,
      `${name}: log entry count differs`
    );
    for (const [i, entry] of mysqlLogs.entries()) {
      assert.deepEqual(
        dynamoLogs[i],
        entry,
        `${name}: log "${entry.label}" differs from InnoDB`
      );
    }
  });
}
