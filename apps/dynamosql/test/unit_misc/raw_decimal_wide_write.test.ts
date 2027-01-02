import { assert } from 'chai';
import * as DynamoSQL from '../../src/callbacks';
import { testNamespace } from '../test_namespace';

type Connection = ReturnType<typeof DynamoSQL.createConnection>;

const SNAPSHOT_SQL =
  "SELECT id, other, comment FROM _dynamodb.foo WHERE id LIKE 'rdw%' ORDER BY id";
const WIDE = '9007199254740993.25';
const REJECTED_WRITES = [
  `INSERT INTO _dynamodb.foo (id, other) VALUES ('rdw_c', ${WIDE})`,
  `INSERT INTO _dynamodb.foo (id, other) VALUES ('rdw_c', 1), ('rdw_d', ${WIDE})`,
  `UPDATE _dynamodb.foo SET other = ${WIDE} WHERE id = 'rdw_a'`,
  `UPDATE _dynamodb.foo SET other = ${WIDE} WHERE id LIKE 'rdw%'`,
  `INSERT INTO _dynamodb.foo (id, other) VALUES ('rdw_a', 5) ON DUPLICATE KEY UPDATE other = ${WIDE}`,
  `INSERT INTO _dynamodb.foo (id, other) VALUES ('rdw_a', 5), ('rdw_a', 6) ON DUPLICATE KEY UPDATE other = ${WIDE}`,
  `INSERT INTO _dynamodb.foo (id, other) VALUES ('rdw_e', 1), ('rdw_a', 5) ON DUPLICATE KEY UPDATE other = ${WIDE}`,
];
const INDEX_SQL = 'SHOW INDEX FROM _dynamodb.foo';
const REJECTED_INDEXES = [
  'CREATE INDEX rdw_wide_idx ON _dynamodb.foo (other)',
  'ALTER TABLE _dynamodb.foo ADD INDEX rdw_wide_idx (other)',
];

async function runQuery(conn: Connection, sql: string): Promise<unknown[]> {
  return new Promise((resolve, reject) => {
    const rows: unknown[] = [];
    const q = conn.query(sql, []);
    q.on('error', reject);
    q.on('result', (row: unknown) => rows.push(row));
    q.on('end', () => resolve(rows));
  });
}

describe('raw DECIMAL wide writes are rejected without partial writes', () => {
  let conn: Connection;
  let baseline: unknown[];
  let baselineIndexes: unknown[];

  before(async () => {
    conn = DynamoSQL.createConnection({ namespace: testNamespace() });
    await runQuery(conn, "DELETE FROM _dynamodb.foo WHERE id LIKE 'rdw%'");
    await runQuery(
      conn,
      "INSERT INTO _dynamodb.foo (id, other, comment) VALUES ('rdw_a', 1, 1), ('rdw_b', 2, 2)"
    );
    baseline = await runQuery(conn, SNAPSHOT_SQL);
    baselineIndexes = await runQuery(conn, INDEX_SQL);
  });

  after(async () => {
    try {
      await runQuery(conn, "DELETE FROM _dynamodb.foo WHERE id LIKE 'rdw%'");
      if (process.env.TEST_RUN_SLOW) {
        await runQuery(conn, 'DROP TABLE IF EXISTS _dynamodb.rdw_wide_pk');
      }
    } finally {
      conn.destroy();
    }
  });

  it(`CREATE TABLE with a DECIMAL(20,2) primary key fails with ER_NOT_SUPPORTED_YET and creates nothing`, async function () {
    if (!process.env.TEST_RUN_SLOW) {
      return this.skip();
    }
    let code: unknown = null;
    try {
      await runQuery(conn, 'DROP TABLE IF EXISTS _dynamodb.rdw_wide_pk');
      await runQuery(
        conn,
        'CREATE TABLE _dynamodb.rdw_wide_pk (id DECIMAL(20,2) PRIMARY KEY, v INT)'
      );
    } catch (err) {
      code = (err as { code?: unknown }).code;
    }
    assert.equal(code, 'ER_NOT_SUPPORTED_YET');
    const rows = await runQuery(conn, 'SHOW TABLES FROM _dynamodb');
    const names = rows.flatMap((row) => Object.values(row as object).map(String));
    assert.notInclude(names, 'rdw_wide_pk');
  });

  for (const sql of REJECTED_WRITES) {
    it(`${sql} fails with ER_NOT_SUPPORTED_YET and leaves the rows unchanged`, async () => {
      let code: unknown = null;
      try {
        await runQuery(conn, sql);
      } catch (err) {
        code = (err as { code?: unknown }).code;
      }
      assert.equal(code, 'ER_NOT_SUPPORTED_YET');
      assert.deepEqual(await runQuery(conn, SNAPSHOT_SQL), baseline);
    });
  }

  for (const sql of REJECTED_INDEXES) {
    it(`${sql} fails with ER_KEY_COLUMN_DOES_NOT_EXITS and leaves the indexes unchanged`, async () => {
      let code: unknown = null;
      try {
        await runQuery(conn, sql);
      } catch (err) {
        code = (err as { code?: unknown }).code;
      }
      assert.equal(code, 'ER_KEY_COLUMN_DOES_NOT_EXITS');
      assert.deepEqual(await runQuery(conn, INDEX_SQL), baselineIndexes);
      assert.deepEqual(await runQuery(conn, SNAPSHOT_SQL), baseline);
    });
  }

  it('narrow DECIMAL writes to the same table succeed', async () => {
    await runQuery(conn, "UPDATE _dynamodb.foo SET other = 2.50 WHERE id = 'rdw_a'");
    await runQuery(
      conn,
      "INSERT INTO _dynamodb.foo (id, other) VALUES ('rdw_c', 1.25), ('rdw_d', 3.75)"
    );
    await runQuery(
      conn,
      "INSERT INTO _dynamodb.foo (id, other) VALUES ('rdw_c', 9.99) ON DUPLICATE KEY UPDATE other = 4.50"
    );
    const rows = (await runQuery(
      conn,
      "SELECT id, other = 2.5 AS a_upd, other = 4.5 AS a_odku FROM _dynamodb.foo WHERE id IN ('rdw_a', 'rdw_c') ORDER BY id"
    )) as { id: string; a_upd: unknown; a_odku: unknown }[];
    assert.equal(rows.length, 2);
    assert.isTrue(Boolean(rows[0]?.a_upd));
    assert.isTrue(Boolean(rows[1]?.a_odku));
  });
});
