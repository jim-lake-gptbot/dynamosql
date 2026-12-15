import * as mysql from 'mysql2';
import { assert } from 'chai';
import * as DynamoSQL from '../../src/callbacks';
import type { PoolConnection } from '../../src/types';
import { testNamespace } from '../test_namespace';

type Row = Record<string, unknown>;
type Body = (
  open: () => Promise<PoolConnection>,
  engine: string
) => Promise<void>;
type Scenario = {
  name: string;
  body: (
    lib: typeof DynamoSQL,
    config: Record<string, unknown>
  ) => Promise<void>;
};
type Task = { key: string; run: () => Promise<void> };
type Outcome = { error?: unknown };

const scenarios: Scenario[] = [];

function scenario(name: string, body: Scenario['body']): void {
  scenarios.push({ name, body });
}

const mysqlOpts = {
  host: process.env.DB_HOST ?? 'localhost',
  port: parseInt(process.env.DB_PORT ?? '3306'),
  user: process.env.DB_USER ?? 'root',
  password: process.env.DB_PASSWORD ?? '',
  multipleStatements: true,
  dateStrings: true,
  decimalNumbers: true,
};

// mysql2 emits an unhandled 'error' when a connection is destroyed mid-handshake, which node-mysql swallowed.
const referenceClient = {
  ...mysql,
  createConnection(opts: mysql.ConnectionOptions) {
    const conn = mysql.createConnection(opts);
    conn.on('error', () => {});
    return conn;
  },
} as unknown as typeof DynamoSQL;

function run(conn: PoolConnection, sql: string): Promise<Row[]> {
  return new Promise<Row[]>((resolve, reject) => {
    const rows: Row[] = [];
    const q = conn.query(sql, []);
    q.on('result', (row: Row) => {
      rows.push(row);
    });
    q.on('error', reject);
    q.on('end', () => {
      resolve(rows);
    });
  });
}

function errnoOf(conn: PoolConnection, sql: string): Promise<number | null> {
  return run(conn, sql).then(
    () => null,
    (err: { errno?: number }) => err.errno ?? -1
  );
}

async function inSchema(
  mod: typeof DynamoSQL,
  config: Record<string, unknown>,
  db: string,
  body: Body
): Promise<void> {
  const admin = mod.createConnection(config);
  const sessions: PoolConnection[] = [];
  async function open(): Promise<PoolConnection> {
    const conn = mod.createConnection(config);
    sessions.push(conn);
    await run(conn, `USE ${db}`);
    return conn;
  }
  const engine = config.namespace ? 'ENGINE=MEMORY' : 'ENGINE=InnoDB';
  try {
    await run(admin, `DROP DATABASE IF EXISTS ${db}`);
    await run(admin, `CREATE DATABASE ${db}`);
    await body(open, engine);
  } finally {
    for (const conn of sessions) {
      conn.destroy();
    }
    try {
      await run(admin, `DROP DATABASE IF EXISTS ${db}`);
    } finally {
      admin.destroy();
    }
  }
}

async function seedT(conn: PoolConnection, engine: string): Promise<void> {
  await run(conn, `CREATE TABLE t (id INT PRIMARY KEY, v INT) ${engine}`);
  await run(conn, 'INSERT INTO t (id, v) VALUES (1, 10)');
}

async function blockedUntilRelease(
  holder: PoolConnection,
  holderSql: string[],
  release: string,
  waiter: PoolConnection,
  ddl: string
): Promise<void> {
  for (const sql of holderSql) {
    await run(holder, sql);
  }
  await run(waiter, 'SET SESSION lock_wait_timeout = 1');
  assert.equal(await errnoOf(waiter, ddl), 1205);
  await run(holder, release);
  await run(waiter, ddl);
}

describe('Memory DDL lock', () => {
  scenario(
    'ALTER ADD COLUMN waits for an uncommitted INSERT and completes after COMMIT',
    async (mod, config) => {
      await inSchema(
        mod,
        config,
        'ddl_lock_alter_insert',
        async (open, engine) => {
          const a = await open();
          const b = await open();
          await seedT(a, engine);
          await blockedUntilRelease(
            a,
            ['BEGIN', 'INSERT INTO t (id, v) VALUES (2, 20)'],
            'COMMIT',
            b,
            'ALTER TABLE t ADD COLUMN c2 INT'
          );
          assert.deepEqual(await run(b, 'SELECT * FROM t ORDER BY id'), [
            { id: 1, v: 10, c2: null },
            { id: 2, v: 20, c2: null },
          ]);
        }
      );
    }
  );

  scenario(
    'ALTER ADD COLUMN waits for an uncommitted UPDATE and completes after ROLLBACK',
    async (mod, config) => {
      await inSchema(
        mod,
        config,
        'ddl_lock_alter_update',
        async (open, engine) => {
          const a = await open();
          const b = await open();
          await seedT(a, engine);
          await blockedUntilRelease(
            a,
            ['BEGIN', 'UPDATE t SET v = 11 WHERE id = 1'],
            'ROLLBACK',
            b,
            'ALTER TABLE t ADD COLUMN c2 INT'
          );
          assert.deepEqual(await run(b, 'SELECT * FROM t ORDER BY id'), [
            { id: 1, v: 10, c2: null },
          ]);
        }
      );
    }
  );

  scenario(
    'ALTER ADD COLUMN waits for an uncommitted DELETE and completes after COMMIT',
    async (mod, config) => {
      await inSchema(
        mod,
        config,
        'ddl_lock_alter_delete',
        async (open, engine) => {
          const a = await open();
          const b = await open();
          await seedT(a, engine);
          await blockedUntilRelease(
            a,
            ['BEGIN', 'DELETE FROM t WHERE id = 1'],
            'COMMIT',
            b,
            'ALTER TABLE t ADD COLUMN c2 INT'
          );
          assert.deepEqual(await run(b, 'SELECT * FROM t ORDER BY id'), []);
        }
      );
    }
  );

  scenario(
    'ALTER ADD COLUMN waits for an uncommitted INSERT and completes after ROLLBACK',
    async (mod, config) => {
      await inSchema(
        mod,
        config,
        'ddl_lock_alter_rollback',
        async (open, engine) => {
          const a = await open();
          const b = await open();
          await seedT(a, engine);
          await blockedUntilRelease(
            a,
            ['BEGIN', 'INSERT INTO t (id, v) VALUES (2, 20)'],
            'ROLLBACK',
            b,
            'ALTER TABLE t ADD COLUMN c2 INT'
          );
          assert.deepEqual(await run(b, 'SELECT * FROM t ORDER BY id'), [
            { id: 1, v: 10, c2: null },
          ]);
        }
      );
    }
  );

  scenario(
    'DROP TABLE waits for an uncommitted INSERT and completes after COMMIT',
    async (mod, config) => {
      await inSchema(
        mod,
        config,
        'ddl_lock_drop_table',
        async (open, engine) => {
          const a = await open();
          const b = await open();
          await seedT(a, engine);
          await blockedUntilRelease(
            a,
            ['BEGIN', 'INSERT INTO t (id, v) VALUES (2, 20)'],
            'COMMIT',
            b,
            'DROP TABLE t'
          );
          assert.equal(await errnoOf(b, 'SELECT * FROM t'), 1146);
        }
      );
    }
  );

  scenario(
    'CREATE INDEX waits for an uncommitted INSERT and completes after COMMIT',
    async (mod, config) => {
      await inSchema(
        mod,
        config,
        'ddl_lock_create_index',
        async (open, engine) => {
          const a = await open();
          const b = await open();
          await seedT(a, engine);
          await blockedUntilRelease(
            a,
            ['BEGIN', 'INSERT INTO t (id, v) VALUES (2, 20)'],
            'COMMIT',
            b,
            'CREATE INDEX i ON t (v)'
          );
          assert.equal(await errnoOf(b, 'CREATE INDEX i ON t (v)'), 1061);
        }
      );
    }
  );

  scenario(
    'DROP INDEX waits for an uncommitted INSERT and completes after COMMIT',
    async (mod, config) => {
      await inSchema(
        mod,
        config,
        'ddl_lock_drop_index',
        async (open, engine) => {
          const a = await open();
          const b = await open();
          await seedT(a, engine);
          await run(a, 'CREATE INDEX i ON t (v)');
          await blockedUntilRelease(
            a,
            ['BEGIN', 'INSERT INTO t (id, v) VALUES (2, 20)'],
            'COMMIT',
            b,
            'DROP INDEX i ON t'
          );
          assert.equal(await errnoOf(b, 'DROP INDEX i ON t'), 1091);
        }
      );
    }
  );

  scenario(
    'RENAME TABLE waits for an uncommitted INSERT and completes after COMMIT',
    async (mod, config) => {
      await inSchema(mod, config, 'ddl_lock_rename', async (open, engine) => {
        const a = await open();
        const b = await open();
        await seedT(a, engine);
        await blockedUntilRelease(
          a,
          ['BEGIN', 'INSERT INTO t (id, v) VALUES (2, 20)'],
          'COMMIT',
          b,
          'ALTER TABLE t RENAME TO t2'
        );
        assert.equal(await errnoOf(b, 'SELECT * FROM t'), 1146);
        assert.deepEqual(await run(b, 'SELECT * FROM t2 ORDER BY id'), [
          { id: 1, v: 10 },
          { id: 2, v: 20 },
        ]);
      });
    }
  );

  scenario(
    'ALTER waits for an UPDATE that matches no rows',
    async (mod, config) => {
      await inSchema(mod, config, 'ddl_lock_no_match', async (open, engine) => {
        const a = await open();
        const b = await open();
        await seedT(a, engine);
        await blockedUntilRelease(
          a,
          ['BEGIN', 'UPDATE t SET v = 1 WHERE 0'],
          'COMMIT',
          b,
          'ALTER TABLE t ADD COLUMN c2 INT'
        );
        assert.deepEqual(await run(b, 'SELECT * FROM t ORDER BY id'), [
          { id: 1, v: 10, c2: null },
        ]);
      });
    }
  );

  scenario(
    'ALTER fails with ER_LOCK_WAIT_TIMEOUT and the holder transaction stays usable',
    async (mod, config) => {
      await inSchema(mod, config, 'ddl_lock_timeout', async (open, engine) => {
        const a = await open();
        const b = await open();
        await seedT(a, engine);
        await run(a, 'BEGIN');
        await run(a, 'INSERT INTO t (id, v) VALUES (2, 20)');
        await run(b, 'SET SESSION lock_wait_timeout = 1');
        assert.equal(await errnoOf(b, 'ALTER TABLE t ADD COLUMN c2 INT'), 1205);
        await run(a, 'INSERT INTO t (id, v) VALUES (3, 30)');
        await run(a, 'COMMIT');
        await run(b, 'ALTER TABLE t ADD COLUMN c2 INT');
        assert.deepEqual(await run(b, 'SELECT * FROM t ORDER BY id'), [
          { id: 1, v: 10, c2: null },
          { id: 2, v: 20, c2: null },
          { id: 3, v: 30, c2: null },
        ]);
      });
    }
  );

  scenario(
    'a queued writer runs before a later autocommit INSERT',
    async (mod, config) => {
      await inSchema(
        mod,
        config,
        'ddl_lock_writer_order',
        async (open, engine) => {
          const a = await open();
          const b = await open();
          const c = await open();
          await seedT(a, engine);
          await run(a, 'BEGIN');
          await run(a, 'INSERT INTO t (id, v) VALUES (2, 20)');
          const alter = errnoOf(b, 'ALTER TABLE t ADD COLUMN c2 INT');
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 100);
          });
          const insert = errnoOf(
            c,
            'INSERT INTO t (id, v, c2) VALUES (3, 30, 33)'
          );
          await run(a, 'COMMIT');
          const [alterErrno, insertErrno] = await Promise.all([alter, insert]);
          assert.isNull(alterErrno);
          assert.isNull(insertErrno);
          assert.deepEqual(await run(a, 'SELECT * FROM t ORDER BY id'), [
            { id: 1, v: 10, c2: null },
            { id: 2, v: 20, c2: null },
            { id: 3, v: 30, c2: 33 },
          ]);
        }
      );
    }
  );

  scenario(
    'a queued INSERT proceeds after a waiting ALTER times out',
    async (mod, config) => {
      await inSchema(
        mod,
        config,
        'ddl_lock_writer_timeout',
        async (open, engine) => {
          const a = await open();
          const b = await open();
          const c = await open();
          await seedT(a, engine);
          await run(a, 'BEGIN');
          await run(a, 'INSERT INTO t (id, v) VALUES (2, 20)');
          await run(b, 'SET SESSION lock_wait_timeout = 1');
          const alter = errnoOf(b, 'ALTER TABLE t ADD COLUMN c2 INT');
          await run(c, 'SELECT 1');
          const insert = errnoOf(c, 'INSERT INTO t (id, v) VALUES (3, 30)');
          assert.equal(await alter, 1205);
          assert.isNull(await insert);
          await run(a, 'COMMIT');
          assert.deepEqual(await run(b, 'SELECT * FROM t ORDER BY id'), [
            { id: 1, v: 10 },
            { id: 2, v: 20 },
            { id: 3, v: 30 },
          ]);
        }
      );
    }
  );

  scenario(
    'a transaction that holds the lock can write the table again while ALTER waits',
    async (mod, config) => {
      await inSchema(
        mod,
        config,
        'ddl_lock_reentrant',
        async (open, engine) => {
          const a = await open();
          const b = await open();
          await seedT(a, engine);
          await run(a, 'BEGIN');
          await run(a, 'INSERT INTO t (id, v) VALUES (2, 20)');
          const alter = errnoOf(b, 'ALTER TABLE t ADD COLUMN c2 INT');
          await run(a, 'SELECT 1');
          await run(a, 'INSERT INTO t (id, v) VALUES (3, 30)');
          await run(a, 'COMMIT');
          assert.isNull(await alter);
          assert.deepEqual(await run(b, 'SELECT * FROM t ORDER BY id'), [
            { id: 1, v: 10, c2: null },
            { id: 2, v: 20, c2: null },
            { id: 3, v: 30, c2: null },
          ]);
        }
      );
    }
  );

  scenario(
    'an open write on one table does not block DDL on another table',
    async (mod, config) => {
      await inSchema(
        mod,
        config,
        'ddl_lock_other_table',
        async (open, engine) => {
          const a = await open();
          const b = await open();
          await seedT(a, engine);
          await run(a, `CREATE TABLE t2 (id INT PRIMARY KEY, v INT) ${engine}`);
          await run(a, 'INSERT INTO t2 (id, v) VALUES (1, 5)');
          await run(a, 'BEGIN');
          await run(a, 'INSERT INTO t (id, v) VALUES (2, 20)');
          await run(b, 'ALTER TABLE t2 ADD COLUMN c2 INT');
          await run(a, 'COMMIT');
          assert.deepEqual(await run(b, 'SELECT * FROM t2'), [
            { id: 1, v: 5, c2: null },
          ]);
        }
      );
    }
  );

  scenario(
    'an autocommit INSERT leaves no lock behind',
    async (mod, config) => {
      await inSchema(
        mod,
        config,
        'ddl_lock_autocommit',
        async (open, engine) => {
          const a = await open();
          const b = await open();
          await seedT(a, engine);
          await run(a, 'INSERT INTO t (id, v) VALUES (2, 20)');
          await run(b, 'ALTER TABLE t ADD COLUMN c2 INT');
          assert.deepEqual(await run(b, 'SELECT * FROM t ORDER BY id'), [
            { id: 1, v: 10, c2: null },
            { id: 2, v: 20, c2: null },
          ]);
        }
      );
    }
  );

  scenario(
    'SET autocommit=1 releases the lock and commits the open transaction',
    async (mod, config) => {
      await inSchema(
        mod,
        config,
        'ddl_lock_set_autocommit',
        async (open, engine) => {
          const a = await open();
          const b = await open();
          await seedT(a, engine);
          await run(a, 'SET autocommit = 0');
          await run(a, 'INSERT INTO t (id, v) VALUES (2, 20)');
          await run(a, 'SET autocommit = 1');
          await run(b, 'ALTER TABLE t ADD COLUMN c2 INT');
          assert.deepEqual(await run(b, 'SELECT * FROM t ORDER BY id'), [
            { id: 1, v: 10, c2: null },
            { id: 2, v: 20, c2: null },
          ]);
        }
      );
    }
  );

  scenario(
    'closing the holder connection releases the lock and rolls back its transaction',
    async (mod, config) => {
      await inSchema(mod, config, 'ddl_lock_close', async (open, engine) => {
        const a = await open();
        const b = await open();
        await seedT(a, engine);
        await run(a, 'BEGIN');
        await run(a, 'INSERT INTO t (id, v) VALUES (2, 20)');
        const alter = errnoOf(b, 'ALTER TABLE t ADD COLUMN c2 INT');
        a.destroy();
        assert.isNull(await alter);
        assert.deepEqual(await run(b, 'SELECT * FROM t ORDER BY id'), [
          { id: 1, v: 10, c2: null },
        ]);
      });
    }
  );

  scenario(
    'ALTER in the holder session commits its own open transaction first',
    async (mod, config) => {
      await inSchema(mod, config, 'ddl_lock_own_tx', async (open, engine) => {
        const a = await open();
        await seedT(a, engine);
        await run(a, 'BEGIN');
        await run(a, 'INSERT INTO t (id, v) VALUES (2, 20)');
        await run(a, 'ALTER TABLE t ADD COLUMN c2 INT');
        assert.deepEqual(await run(a, 'SELECT * FROM t ORDER BY id'), [
          { id: 1, v: 10, c2: null },
          { id: 2, v: 20, c2: null },
        ]);
      });
    }
  );

  scenario(
    'TEMPORARY tables take no DDL lock and same-named temporary tables are independent',
    async (mod, config) => {
      await inSchema(mod, config, 'ddl_lock_temp', async (open, engine) => {
        const a = await open();
        const b = await open();
        await run(
          a,
          `CREATE TEMPORARY TABLE tt (id INT PRIMARY KEY, v INT) ${engine}`
        );
        await run(a, 'BEGIN');
        await run(a, 'INSERT INTO tt (id, v) VALUES (1, 10)');
        await run(
          b,
          `CREATE TEMPORARY TABLE tt (id INT PRIMARY KEY, v INT) ${engine}`
        );
        await run(b, 'INSERT INTO tt (id, v) VALUES (5, 50)');
        await run(b, 'ALTER TABLE tt ADD COLUMN c2 INT');
        await run(a, 'ALTER TABLE tt ADD COLUMN c3 INT');
        assert.deepEqual(await run(a, 'SELECT * FROM tt'), [
          { id: 1, v: 10, c3: null },
        ]);
        assert.deepEqual(await run(b, 'SELECT * FROM tt'), [
          { id: 5, v: 50, c2: null },
        ]);
      });
    }
  );

  const tasks: Task[] = [];
  for (const { name, body } of scenarios) {
    tasks.push({
      key: `${name} => mysql`,
      run: () => body(referenceClient, mysqlOpts),
    });
    tasks.push({
      key: `${name} => dynamosql`,
      run: () =>
        body(DynamoSQL, { namespace: testNamespace(), decimalNumbers: true }),
    });
  }
  tasks.push({
    key: 'a plain SELECT in an open transaction does not block DDL',
    run: () =>
      inSchema(
        DynamoSQL,
        { namespace: testNamespace(), decimalNumbers: true },
        'ddl_lock_select_only',
        async (open, engine) => {
          const a = await open();
          const b = await open();
          await seedT(a, engine);
          await run(a, 'BEGIN');
          await run(a, 'SELECT * FROM t');
          await run(b, 'ALTER TABLE t ADD COLUMN c2 INT');
          await run(a, 'COMMIT');
          assert.deepEqual(await run(b, 'SELECT * FROM t ORDER BY id'), [
            { id: 1, v: 10, c2: null },
          ]);
        }
      ),
  });

  const results = new Map<string, Promise<Outcome>>();

  before(async function () {
    this.timeout(60000);
    const queue = tasks.values();
    async function worker(): Promise<void> {
      for (const task of queue) {
        const outcome = task.run().then(
          () => {
            return {};
          },
          (error: unknown) => {
            return { error };
          }
        );
        results.set(task.key, outcome);
        await outcome;
      }
    }
    await Promise.all(Array.from({ length: 8 }, worker));
  });

  for (const task of tasks) {
    it(task.key, async () => {
      const outcome = await results.get(task.key);
      if (!outcome) {
        throw new Error(`no result recorded for ${task.key}`);
      }
      if ('error' in outcome) {
        throw outcome.error;
      }
    });
  }
});
