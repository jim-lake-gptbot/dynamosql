import { assert } from 'chai';

import * as DynamoSQL from '../../src/callbacks';
import { testNamespace } from '../test_namespace';

import type { Session } from '../../src/session';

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

describe('mvcc boot optimize', function () {
  let conn: Session;

  before(function () {
    conn = DynamoSQL.createConnection({
      namespace: testNamespace(),
    }) as Session;
  });

  after(function () {
    conn.destroy();
  });

  it('OPTIMIZE TABLE on an mvcc_boot table returns one OK status row', async function () {
    const rows = await runQuery(conn, 'OPTIMIZE TABLE mvcc_boot.orders');
    assert.lengthOf(rows, 1);
    assert.equal(rows[0]?.Table, 'mvcc_boot.orders');
    assert.equal(rows[0]?.Op, 'optimize');
    assert.equal(rows[0]?.Msg_type, 'status');
    assert.equal(rows[0]?.Msg_text, 'OK');
  });

  it('a SELECT COUNT(*) on an mvcc_boot table succeeds after OPTIMIZE', async function () {
    const rows = await runQuery(
      conn,
      'SELECT COUNT(*) AS n FROM mvcc_boot.orders'
    );
    assert.lengthOf(rows, 1);
    assert.typeOf(Number(rows[0]?.n), 'number');
  });
});
