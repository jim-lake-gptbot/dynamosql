import { expect } from 'chai';
import { createConnection, SQLError } from '../../src';
import type { Connection } from '../../src';
import { testNamespace } from '../test_namespace';

const DATABASE = 'query_abort_db';
const SLOW_SQL = 'SELECT SLEEP(30)';

async function sleep(ms: number): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function errorCode(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (err) {
    return err instanceof SQLError ? err.code : String(err);
  }
  return 'resolved';
}

async function openSession(
  extra: { queryTimeout?: number } = {}
): Promise<Connection> {
  const conn = await createConnection({ namespace: testNamespace(), ...extra });
  await conn.query(`CREATE DATABASE IF NOT EXISTS ${DATABASE}`);
  await conn.query(`USE ${DATABASE}`);
  return conn;
}

describe('Statement abort and timeout', () => {
  it('user signal aborted during SLEEP rejects with ER_QUERY_INTERRUPTED and the session stays usable', async () => {
    const conn = await openSession();
    try {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 100);
      const started = Date.now();
      const code = await errorCode(() =>
        conn.query({ sql: SLOW_SQL, signal: controller.signal })
      );
      expect(code).to.equal('ER_QUERY_INTERRUPTED');
      expect(Date.now() - started).to.be.lessThan(5000);
      const [rows] = await conn.query('SELECT 1 AS one');
      expect(rows[0].one).to.equal(1);
    } finally {
      conn.destroy();
    }
  });

  it('already-aborted signal rejects with ER_QUERY_INTERRUPTED', async () => {
    const conn = await openSession();
    try {
      const controller = new AbortController();
      controller.abort();
      const code = await errorCode(() =>
        conn.query({ sql: 'SELECT 1 AS one', signal: controller.signal })
      );
      expect(code).to.equal('ER_QUERY_INTERRUPTED');
    } finally {
      conn.destroy();
    }
  });

  it('per-query timeout rejects with ER_QUERY_TIMEOUT and the session stays usable', async () => {
    const conn = await openSession();
    try {
      const code = await errorCode(() =>
        conn.query({ sql: SLOW_SQL, timeout: 200 })
      );
      expect(code).to.equal('ER_QUERY_TIMEOUT');
      const [rows] = await conn.query('SELECT 2 AS two');
      expect(rows[0].two).to.equal(2);
    } finally {
      conn.destroy();
    }
  });

  it('session queryTimeout applies by default and a per-query timeout of 0 overrides it', async () => {
    const conn = await openSession({ queryTimeout: 200 });
    try {
      const code = await errorCode(() => conn.query(SLOW_SQL));
      expect(code).to.equal('ER_QUERY_TIMEOUT');
      const [rows] = await conn.query({
        sql: 'SELECT SLEEP(0.5) AS slept',
        timeout: 0,
      });
      expect(rows[0].slept).to.equal(0);
    } finally {
      conn.destroy();
    }
  });

  it('abort inside an explicit transaction keeps earlier rows and the transaction open', async () => {
    const conn = await openSession();
    try {
      await conn.query(
        'CREATE TEMPORARY TABLE qa_tx (id INT PRIMARY KEY, v INT)'
      );
      await conn.query('BEGIN');
      await conn.query('INSERT INTO qa_tx (id, v) VALUES (1, 1), (2, 2)');
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 100);
      const code = await errorCode(() =>
        conn.query({ sql: SLOW_SQL, signal: controller.signal })
      );
      expect(code).to.equal('ER_QUERY_INTERRUPTED');
      let count = -1;
      for (let attempt = 0; attempt < 15 && count !== 2; attempt++) {
        if (attempt > 0) {
          await sleep(200);
        }
        const [rows] = await conn.query('SELECT COUNT(*) AS n FROM qa_tx');
        count = Number(rows[0].n);
      }
      expect(count).to.equal(2);
      await conn.query('ROLLBACK');
      const [after] = await conn.query('SELECT COUNT(*) AS n FROM qa_tx');
      expect(Number(after[0].n)).to.equal(0);
    } finally {
      conn.destroy();
    }
  });

  it('abort during a large INSERT ... SELECT leaves no partial rows', async () => {
    const conn = await openSession();
    try {
      await conn.query('CREATE TEMPORARY TABLE qa_src (id INT PRIMARY KEY)');
      await conn.query(
        'CREATE TEMPORARY TABLE qa_dst (id INT PRIMARY KEY, v INT)'
      );
      const values: string[] = [];
      for (let id = 1; id <= 500; id++) {
        values.push(`(${id})`);
      }
      await conn.query(`INSERT INTO qa_src (id) VALUES ${values.join(', ')}`);
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 300);
      const code = await errorCode(() =>
        conn.query({
          sql: 'INSERT INTO qa_dst (id, v) SELECT id, SLEEP(0.01) FROM qa_src',
          signal: controller.signal,
        })
      );
      expect(code).to.equal('ER_QUERY_INTERRUPTED');
      let count = -1;
      for (let attempt = 0; attempt < 15 && count !== 0; attempt++) {
        if (attempt > 0) {
          await sleep(200);
        }
        const [rows] = await conn.query('SELECT COUNT(*) AS n FROM qa_dst');
        count = Number(rows[0].n);
      }
      expect(count).to.equal(0);
    } finally {
      conn.destroy();
    }
  });

  it('aborted autocommit statement leaves no transaction behind for the next statement', async () => {
    const conn = await openSession();
    const other = await openSession();
    try {
      await conn.query('DROP TABLE IF EXISTS qa_auto');
      await conn.query(
        'CREATE TABLE qa_auto (id INT PRIMARY KEY, v INT) ENGINE=MEMORY'
      );
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 300);
      const code = await errorCode(() =>
        conn.query({
          sql: 'INSERT INTO qa_auto (id, v) SELECT 1, SLEEP(30)',
          signal: controller.signal,
        })
      );
      expect(code).to.equal('ER_QUERY_INTERRUPTED');
      await conn.query('INSERT INTO qa_auto (id, v) VALUES (2, 2)');
      const [rows] = await other.query('SELECT id FROM qa_auto ORDER BY id');
      expect(rows.map((row: { id: number }) => Number(row.id))).to.deep.equal([
        2,
      ]);
    } finally {
      conn.destroy();
      other.destroy();
    }
  });

  it('aborted autocommit locking select detaches its transaction and releases its row lock once settled', async () => {
    const conn = await openSession();
    const other = await openSession();
    try {
      await conn.query('DROP TABLE IF EXISTS qa_lock');
      await conn.query(
        'CREATE TABLE qa_lock (id INT PRIMARY KEY, v INT) ENGINE=MEMORY'
      );
      await conn.query('INSERT INTO qa_lock (id, v) VALUES (1, 1)');
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 300);
      const code = await errorCode(() =>
        conn.query({
          sql: 'SELECT id, SLEEP(2) FROM qa_lock WHERE id = 1 FOR UPDATE',
          signal: controller.signal,
        })
      );
      expect(code).to.equal('ER_QUERY_INTERRUPTED');
      await conn.query('INSERT INTO qa_lock (id, v) VALUES (2, 2)');
      let locked = true;
      const started = Date.now();
      while (locked && Date.now() - started < 8000) {
        const probe = await errorCode(() =>
          other.query('SELECT id FROM qa_lock WHERE id = 1 FOR UPDATE NOWAIT')
        );
        locked = probe !== 'resolved';
        if (locked) {
          await sleep(200);
        }
      }
      expect(locked).to.equal(false);
      const [rows] = await other.query('SELECT id FROM qa_lock ORDER BY id');
      expect(rows.map((row: { id: number }) => Number(row.id))).to.deep.equal([
        1, 2,
      ]);
    } finally {
      conn.destroy();
      other.destroy();
    }
  });

  it('aborted CREATE TABLE AS SELECT drops the partly filled target table', async () => {
    const conn = await openSession();
    try {
      await conn.query('DROP TABLE IF EXISTS qa_ctas');
      await conn.query('DROP TABLE IF EXISTS qa_ctas_src');
      await conn.query(
        'CREATE TABLE qa_ctas_src (id INT PRIMARY KEY) ENGINE=MEMORY'
      );
      const values: string[] = [];
      for (let id = 1; id <= 500; id++) {
        values.push(`(${id})`);
      }
      await conn.query(
        `INSERT INTO qa_ctas_src (id) VALUES ${values.join(', ')}`
      );
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 300);
      const code = await errorCode(() =>
        conn.query({
          sql: 'CREATE TABLE qa_ctas ENGINE=MEMORY AS SELECT id, SLEEP(0.01) AS v FROM qa_ctas_src',
          signal: controller.signal,
        })
      );
      expect(code).to.equal('ER_QUERY_INTERRUPTED');
      const after = await errorCode(() =>
        conn.query('SELECT COUNT(*) AS n FROM qa_ctas')
      );
      expect(after).to.equal('ER_NO_SUCH_TABLE');
    } finally {
      conn.destroy();
    }
  });
});
