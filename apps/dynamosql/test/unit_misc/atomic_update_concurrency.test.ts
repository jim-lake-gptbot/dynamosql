import { expect } from 'chai';

import * as DynamoSQL from '../../src/callbacks';
import { testNamespace } from '../test_namespace';

type Connection = ReturnType<typeof DynamoSQL.createConnection>;

const CONCURRENT_UPDATES = 30;
const IDS = ['rc_counter', 'rc_list', 'rc_obj', 'rc_del'];

function runQuery(conn: Connection, sql: string): Promise<any> {
  return new Promise((resolve, reject) => {
    conn.query(sql, (err: unknown, results: unknown) =>
      err ? reject(err) : resolve(results)
    );
  });
}

function parseJson(value: unknown): unknown {
  return typeof value === 'string' ? JSON.parse(value) : value;
}

describe('atomic single-row updates under concurrency', function () {
  this.timeout(15000);

  let conn: Connection;

  before(async () => {
    conn = DynamoSQL.createConnection({
      namespace: testNamespace(),
      region: process.env.AWS_REGION,
      decimalNumbers: true,
    });
    for (const id of IDS) {
      await runQuery(conn, `DELETE FROM _dynamodb.foo WHERE id = '${id}'`);
    }
    await runQuery(
      conn,
      `INSERT INTO _dynamodb.foo (id, other, comment) VALUES
        ('rc_counter', 0, NULL),
        ('rc_list', '[]', NULL),
        ('rc_obj', '{}', NULL),
        ('rc_del', 1, NULL)`
    );
  });

  after(async () => {
    try {
      for (const id of IDS) {
        await runQuery(conn, `DELETE FROM _dynamodb.foo WHERE id = '${id}'`);
      }
    } finally {
      conn.destroy();
    }
  });

  it('concurrent other = other + 1 keeps every increment', async () => {
    await Promise.all(
      Array.from({ length: CONCURRENT_UPDATES }, () =>
        runQuery(
          conn,
          "UPDATE _dynamodb.foo SET other = other + 1 WHERE id = 'rc_counter'"
        )
      )
    );
    const [row] = await runQuery(
      conn,
      "SELECT other AS v FROM _dynamodb.foo WHERE id = 'rc_counter'"
    );
    expect(Number(row.v)).to.equal(CONCURRENT_UPDATES);
  });

  it('concurrent JSON_ARRAY_APPEND keeps every appended element', async () => {
    await Promise.all(
      Array.from({ length: CONCURRENT_UPDATES }, () =>
        runQuery(
          conn,
          "UPDATE _dynamodb.foo SET other = JSON_ARRAY_APPEND(other, '$', 1) WHERE id = 'rc_list'"
        )
      )
    );
    const [row] = await runQuery(
      conn,
      "SELECT JSON_LENGTH(other) AS n FROM _dynamodb.foo WHERE id = 'rc_list'"
    );
    expect(Number(row.n)).to.equal(CONCURRENT_UPDATES);
  });

  it('concurrent JSON_SET on distinct paths keeps every key', async () => {
    const statements = Array.from({ length: CONCURRENT_UPDATES }, (_, i) =>
      runQuery(
        conn,
        `UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.k${i}', ${i}) WHERE id = 'rc_obj'`
      )
    );
    await Promise.all(statements);
    const [row] = await runQuery(
      conn,
      "SELECT other AS v FROM _dynamodb.foo WHERE id = 'rc_obj'"
    );
    const stored = parseJson(row.v) as Record<string, unknown>;
    expect(Object.keys(stored)).to.have.lengthOf(CONCURRENT_UPDATES);
    for (let i = 0; i < CONCURRENT_UPDATES; i++) {
      expect(stored[`k${i}`]).to.equal(i);
    }
  });

  it('concurrent deletes of one row report exactly one affected row', async () => {
    const results = await Promise.all(
      Array.from({ length: CONCURRENT_UPDATES }, () =>
        runQuery(conn, "DELETE FROM _dynamodb.foo WHERE id = 'rc_del'")
      )
    );
    const total = results.reduce(
      (sum: number, result: { affectedRows: number }) =>
        sum + result.affectedRows,
      0
    );
    expect(total).to.equal(1);
    const remaining = await runQuery(
      conn,
      "SELECT COUNT(*) AS n FROM _dynamodb.foo WHERE id = 'rc_del'"
    );
    expect(Number(remaining[0].n)).to.equal(0);
  });
});
