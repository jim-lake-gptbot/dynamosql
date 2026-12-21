import { assert } from 'chai';

import * as DynamoSQL from '../../src/callbacks';
import { createDynamoDB } from '../../src/lib/dynamodb';
import { invalidateStrayTransactions } from '../mvcc_stray_transactions';
import { testNamespace } from '../test_namespace';

import type { Session } from '../../src/session';

type Tri = boolean | null;

interface Row {
  id: number;
  qty: number | null;
  name: string | null;
  label: string | null;
  d: string | null;
  price: number | null;
  big: number | null;
}

interface Query {
  sql: string;
  shape: 'full' | 'name' | 'count';
  keep: (row: Row) => Tri;
}

const DB = 'mvcc_pushdown_suite';
const TABLE = `${DB}.t`;
const DOMAIN = '__dynamosql_default';

const SEED: Row[] = [
  { id: 1, qty: 5, name: 'a', label: 'a', d: '2024-01-01', price: 1, big: 0.5 },
  { id: 2, qty: 3, name: 'b', label: 'B', d: '2024-01-02', price: 2.5, big: 1 },
  { id: 3, qty: null, name: 'b', label: 'b', d: null, price: null, big: 10 },
  {
    id: 4,
    qty: 1,
    name: 'e',
    label: 'C',
    d: '2024-03-01',
    price: 3.75,
    big: 25.1234,
  },
  {
    id: 5,
    qty: 4,
    name: 'c',
    label: 'b',
    d: '2024-02-10',
    price: 2.5,
    big: 0.9999,
  },
  { id: 6, qty: 2, name: null, label: 'x', d: '2023-12-31', price: 0, big: 2 },
];

const NEW_ROW: Row = {
  id: 7,
  qty: 7,
  name: 'e',
  label: 'A',
  d: '2024-05-05',
  price: 9.99,
  big: 1.5,
};

function and(a: Tri, b: Tri): Tri {
  if (a === false || b === false) {
    return false;
  }
  return a === null || b === null ? null : true;
}

function or(a: Tri, b: Tri): Tri {
  if (a === true || b === true) {
    return true;
  }
  return a === null || b === null ? null : false;
}

function not(a: Tri): Tri {
  return a === null ? null : !a;
}

function cmp<T extends number | string>(
  a: T | null,
  b: T,
  op: (x: T, y: T) => boolean
): Tri {
  return a === null ? null : op(a, b);
}

const QUERIES: Query[] = [
  {
    sql: `SELECT * FROM ${TABLE} WHERE qty > 2 ORDER BY id`,
    shape: 'full',
    keep: (r) => cmp(r.qty, 2, (x, y) => x > y),
  },
  {
    sql: `SELECT * FROM ${TABLE} WHERE qty = 3 ORDER BY id`,
    shape: 'full',
    keep: (r) => cmp(r.qty, 3, (x, y) => x === y),
  },
  {
    sql: `SELECT * FROM ${TABLE} WHERE qty <> 3 ORDER BY id`,
    shape: 'full',
    keep: (r) => cmp(r.qty, 3, (x, y) => x !== y),
  },
  {
    sql: `SELECT * FROM ${TABLE} WHERE qty IS NULL ORDER BY id`,
    shape: 'full',
    keep: (r) => r.qty === null,
  },
  {
    sql: `SELECT * FROM ${TABLE} WHERE qty IS NOT NULL ORDER BY id`,
    shape: 'full',
    keep: (r) => r.qty !== null,
  },
  {
    sql: `SELECT * FROM ${TABLE} WHERE qty BETWEEN 2 AND 4 ORDER BY id`,
    shape: 'full',
    keep: (r) =>
      and(
        cmp(r.qty, 2, (x, y) => x >= y),
        cmp(r.qty, 4, (x, y) => x <= y)
      ),
  },
  {
    sql: `SELECT * FROM ${TABLE} WHERE qty IN (1, 4) ORDER BY id`,
    shape: 'full',
    keep: (r) => (r.qty === null ? null : r.qty === 1 || r.qty === 4),
  },
  {
    sql: `SELECT * FROM ${TABLE} WHERE qty < 3 OR name = 'e' ORDER BY id`,
    shape: 'full',
    keep: (r) =>
      or(
        cmp(r.qty, 3, (x, y) => x < y),
        cmp(r.name, 'e', (x, y) => x === y)
      ),
  },
  {
    sql: `SELECT * FROM ${TABLE} WHERE NOT (qty >= 4) ORDER BY id`,
    shape: 'full',
    keep: (r) => not(cmp(r.qty, 4, (x, y) => x >= y)),
  },
  {
    sql: `SELECT * FROM ${TABLE} WHERE name = 'b' ORDER BY id`,
    shape: 'full',
    keep: (r) => cmp(r.name, 'b', (x, y) => x === y),
  },
  {
    sql: `SELECT * FROM ${TABLE} WHERE name >= 'c' ORDER BY id`,
    shape: 'full',
    keep: (r) => cmp(r.name, 'c', (x, y) => x >= y),
  },
  {
    sql: `SELECT * FROM ${TABLE} WHERE label = 'B' ORDER BY id`,
    shape: 'full',
    keep: (r) =>
      cmp(r.label, 'b', (x, y) => x.toLowerCase() === y.toLowerCase()),
  },
  {
    sql: `SELECT * FROM ${TABLE} WHERE qty > 1.5 ORDER BY id`,
    shape: 'full',
    keep: (r) => cmp(r.qty, 1.5, (x, y) => x > y),
  },
  {
    sql: `SELECT * FROM ${TABLE} WHERE qty >= '2' ORDER BY id`,
    shape: 'full',
    keep: (r) => cmp(r.qty, 2, (x, y) => x >= y),
  },
  {
    sql: `SELECT * FROM ${TABLE} WHERE price > 2.5 ORDER BY id`,
    shape: 'full',
    keep: (r) => cmp(r.price, 2.5, (x, y) => x > y),
  },
  {
    sql: `SELECT * FROM ${TABLE} WHERE big > 1 ORDER BY id`,
    shape: 'full',
    keep: (r) => cmp(r.big, 1, (x, y) => x > y),
  },
  {
    sql: `SELECT * FROM ${TABLE} WHERE d >= '2024-01-02' ORDER BY id`,
    shape: 'full',
    keep: (r) => cmp(r.d, '2024-01-02', (x, y) => x >= y),
  },
  {
    sql: `SELECT name FROM ${TABLE} WHERE qty > 1 ORDER BY id`,
    shape: 'name',
    keep: (r) => cmp(r.qty, 1, (x, y) => x > y),
  },
  {
    sql: `SELECT COUNT(*) AS n FROM ${TABLE}`,
    shape: 'count',
    keep: () => true,
  },
  {
    sql: `SELECT * FROM ${TABLE} WHERE qty > 0 ORDER BY id`,
    shape: 'full',
    keep: (r) => cmp(r.qty, 0, (x, y) => x > y),
  },
];

function runQuery(
  conn: Session,
  sql: string
): Promise<Record<string, unknown>[]> {
  return new Promise((resolve, reject) => {
    const rows: Record<string, unknown>[] = [];
    const q = conn.query(sql, []);
    q.on('error', reject);
    q.on('result', (row: Record<string, unknown>) => rows.push(row));
    q.on('end', () => resolve(rows));
  });
}

function text(v: unknown): string | null {
  if (v === null || v === undefined) {
    return null;
  }
  if (v instanceof Date) {
    const mm = String(v.getMonth() + 1).padStart(2, '0');
    const dd = String(v.getDate()).padStart(2, '0');
    return `${v.getFullYear()}-${mm}-${dd}`;
  }
  return String(v);
}

function num(v: unknown): number | null {
  return v === null || v === undefined ? null : Number(v);
}

function expected(query: Query, rows: Row[]): unknown[] {
  const kept = rows
    .filter((r) => query.keep(r) === true)
    .sort((a, b) => a.id - b.id);
  if (query.shape === 'count') {
    return [{ n: kept.length }];
  }
  if (query.shape === 'name') {
    return kept.map((r) => ({ name: r.name }));
  }
  return kept.map((r) => ({
    id: r.id,
    qty: r.qty,
    name: r.name,
    label: r.label,
    d: r.d,
    price: r.price,
    big: r.big,
  }));
}

function actual(query: Query, rows: Record<string, unknown>[]): unknown[] {
  return rows.map((row) => {
    if (query.shape === 'count') {
      return { n: Number(row.n) };
    }
    if (query.shape === 'name') {
      return { name: text(row.name) };
    }
    return {
      id: Number(row.id),
      qty: num(row.qty),
      name: text(row.name),
      label: text(row.label),
      d: text(row.d),
      price: num(row.price),
      big: num(row.big),
    };
  });
}

function insertSql(row: Row): string {
  const values = [
    row.id,
    row.qty,
    row.name,
    row.label,
    row.d,
    row.price,
    row.big,
  ].map((v) => {
    if (v === null) {
      return 'NULL';
    }
    return typeof v === 'number' ? String(v) : `'${v}'`;
  });
  return `INSERT INTO ${TABLE} (id, qty, name, label, d, price, big) VALUES (${values.join(', ')})`;
}

describe('mvcc pushdown', function () {
  this.timeout(120000);
  const namespace = testNamespace();
  const dynamo = createDynamoDB({ namespace, region: process.env.AWS_REGION });
  let conn: Session;

  before(async function () {
    if (!process.env.TEST_RUN_SLOW) {
      return this.skip();
    }
    conn = DynamoSQL.createConnection({ namespace }) as Session;
    await runQuery(conn, `DROP DATABASE IF EXISTS ${DB}`);
    await runQuery(conn, `CREATE DATABASE IF NOT EXISTS ${DB}`);
    await invalidateStrayTransactions(dynamo, DOMAIN);
  });

  after(async function () {
    if (!process.env.TEST_RUN_SLOW) {
      return;
    }
    try {
      await runQuery(conn, `DROP DATABASE IF EXISTS ${DB}`);
    } finally {
      conn.destroy();
    }
  });

  async function expectAll(state: string, rows: Row[]): Promise<void> {
    for (const query of QUERIES) {
      const got = actual(query, await runQuery(conn, query.sql));
      assert.deepEqual(got, expected(query, rows), `${state}: ${query.sql}`);
    }
  }

  it('full-scan results match the model in clean, dirty, vacuumed, and transaction states', async function () {
    await runQuery(conn, `DROP TABLE IF EXISTS ${TABLE}`);
    await runQuery(
      conn,
      `CREATE TABLE ${TABLE} (id INT PRIMARY KEY, qty INT, name VARCHAR(20) COLLATE utf8mb4_0900_bin, label VARCHAR(20) COLLATE utf8mb4_0900_ai_ci, d DATE, price DECIMAL(8,2), big DECIMAL(30,4)) ENGINE=mvcc`
    );

    let committed: Row[] = [];
    for (const row of SEED) {
      await runQuery(conn, insertSql(row));
      committed = [...committed, row];
    }
    await expectAll('clean', committed);

    await runQuery(conn, `UPDATE ${TABLE} SET qty = 1 WHERE id = 1`);
    await runQuery(conn, `UPDATE ${TABLE} SET qty = 3 WHERE id = 6`);
    await runQuery(conn, `DELETE FROM ${TABLE} WHERE id = 5`);
    committed = committed
      .filter((r) => r.id !== 5)
      .map((r) => {
        if (r.id === 1) {
          return { ...r, qty: 1 };
        }
        if (r.id === 6) {
          return { ...r, qty: 3 };
        }
        return r;
      });
    await expectAll('dirty', committed);

    await runQuery(conn, `OPTIMIZE TABLE ${TABLE}`);
    await expectAll('vacuumed', committed);

    await runQuery(conn, 'BEGIN');
    let working = committed;
    try {
      await runQuery(conn, insertSql(NEW_ROW));
      working = [...working, NEW_ROW];
      await runQuery(conn, `DELETE FROM ${TABLE} WHERE id = 2`);
      working = working.filter((r) => r.id !== 2);
      await expectAll('in transaction', working);
    } finally {
      await runQuery(conn, 'ROLLBACK');
    }
    await expectAll('after rollback', committed);
  });
});
