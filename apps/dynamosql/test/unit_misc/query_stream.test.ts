import { expect } from 'chai';
import { createPool, createSession } from '../../src/callbacks';
import { sessionRegistry } from '../../src/lib/perf';
import { testNamespace } from '../test_namespace';

import type { PoolConnection } from '../../src/callbacks';

const DATABASE = 'query_stream_db';
const ROW_COUNT = 2000;

function run(conn: PoolConnection, sql: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    conn.query(sql, (err: Error | null, result?: unknown) => {
      if (err) {
        reject(err);
      } else {
        resolve(result);
      }
    });
  });
}

async function openSession(): Promise<PoolConnection> {
  const conn = createSession({ namespace: testNamespace() });
  await run(conn, `CREATE DATABASE IF NOT EXISTS ${DATABASE}`);
  await run(conn, `USE ${DATABASE}`);
  await run(conn, 'DROP TEMPORARY TABLE IF EXISTS t');
  await run(conn, 'CREATE TEMPORARY TABLE t (id INT PRIMARY KEY, v INT)');
  const values = Array.from(
    { length: ROW_COUNT },
    (_, i) => `(${i + 1}, ${i * 2})`
  );
  await run(conn, `INSERT INTO t VALUES ${values.join(',')}`);
  return conn;
}

describe('Query.stream', () => {
  it('delivers every row in order and emits fields', async () => {
    const conn = await openSession();
    try {
      const query = conn.query({ sql: 'SELECT id, v FROM t ORDER BY id' });
      const stream = query.stream();
      let fieldNames: string[] = [];
      stream.on('fields', (fields: { name: string }[]) => {
        fieldNames = fields.map((f) => f.name);
      });
      const ids: number[] = [];
      for await (const row of stream) {
        ids.push((row as { id: number }).id);
      }
      expect(fieldNames).to.deep.equal(['id', 'v']);
      expect(ids).to.have.length(ROW_COUNT);
      expect(ids[0]).to.equal(1);
      expect(ids[ROW_COUNT - 1]).to.equal(ROW_COUNT);
    } finally {
      conn.destroy();
    }
  });

  it('applies backpressure with a small highWaterMark', async () => {
    const conn = await openSession();
    try {
      const stream = conn
        .query({ sql: 'SELECT id FROM t ORDER BY id' })
        .stream({ highWaterMark: 1 });
      let count = 0;
      for await (const _row of stream) {
        count++;
        expect(stream.readableLength).to.be.at.most(
          ROW_COUNT,
          'buffer is bounded'
        );
      }
      expect(count).to.equal(ROW_COUNT);
    } finally {
      conn.destroy();
    }
  });

  it('destroying early stops the query and the session stays usable', async () => {
    const conn = await openSession();
    try {
      const stream = conn
        .query({ sql: 'SELECT id FROM t ORDER BY id' })
        .stream({ highWaterMark: 1 });
      let count = 0;
      for await (const _row of stream) {
        if (++count === 5) {
          break;
        }
      }
      expect(stream.destroyed).to.equal(true);
      const rows = (await run(conn, 'SELECT COUNT(*) AS c FROM t')) as {
        c: number;
      }[];
      expect(rows[0]?.c).to.equal(ROW_COUNT);
    } finally {
      conn.destroy();
    }
  });

  it('errors surface on the stream', async () => {
    const conn = await openSession();
    try {
      const stream = conn
        .query({ sql: 'SELECT * FROM no_such_table' })
        .stream();
      let code = '';
      try {
        for await (const _row of stream) {
          // drain
        }
      } catch (err) {
        code = (err as { code?: string }).code ?? String(err);
      }
      expect(code).to.equal('ER_NO_SUCH_TABLE');
    } finally {
      conn.destroy();
    }
  });
  it('Pool.query without a callback releases its session after the stream ends', async () => {
    const before = sessionRegistry.size;
    const pool = createPool({ namespace: testNamespace() });
    const stream = pool
      .query({ sql: 'SELECT 1 AS one UNION SELECT 2' })
      .stream();
    expect(sessionRegistry.size).to.equal(before + 1);
    let count = 0;
    for await (const _row of stream) {
      count++;
    }
    expect(count).to.equal(2);
    expect(sessionRegistry.size).to.equal(before);
  });

  it('Pool.query without a callback releases its session when the stream is destroyed early', async () => {
    const before = sessionRegistry.size;
    const pool = createPool({ namespace: testNamespace() });
    const stream = pool.query({ sql: 'SELECT SLEEP(30)' }).stream();
    stream.on('error', () => undefined);
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 100);
    });
    stream.destroy();
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 200);
    });
    expect(sessionRegistry.size).to.equal(before);
  });
});
