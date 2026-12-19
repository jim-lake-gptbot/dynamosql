import { assert } from 'chai';
import * as DynamoSQL from '../../src/callbacks';
import { testNamespace } from '../test_namespace';

type Connection = ReturnType<typeof DynamoSQL.createConnection>;

const FIXTURE_SQL = 'SELECT id FROM _dynamodb.foo ORDER BY id';
const CONCURRENT_SESSIONS = 4;

function runQuery(
  conn: Connection,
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

describe('shared DynamoDB instance concurrent reads', () => {
  it('concurrent reads in one namespace return identical results from every session', async () => {
    const conns = Array.from({ length: CONCURRENT_SESSIONS }, () =>
      DynamoSQL.createConnection({
        namespace: testNamespace(),
        decimalNumbers: true,
      })
    );
    try {
      const rounds = await Promise.all(
        conns.map(async (conn) => {
          const ids = await runQuery(conn, FIXTURE_SQL);
          const [count] = await runQuery(
            conn,
            'SELECT COUNT(*) AS n FROM _dynamodb.foo'
          );
          return { ids, count };
        })
      );
      const [first] = rounds;
      assert.isNotEmpty(first?.ids);
      for (const round of rounds) {
        assert.deepEqual(round, first);
      }
    } finally {
      for (const conn of conns) {
        conn.destroy();
      }
    }
  });
});
