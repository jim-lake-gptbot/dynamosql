import { assert } from 'chai';

import * as DynamoSQL from '../../src/callbacks';
import { testNamespace } from '../test_namespace';

import type { Session } from '../../src/session';

const DB = 'mvcc_vacuum';
const ANCHOR = `${DB}.anchor`;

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

describe('mvcc namespace optimize', function () {
  this.timeout(120000);
  let conn: Session;

  before(async function () {
    if (!process.env.TEST_RUN_SLOW) {
      return this.skip();
    }
    conn = DynamoSQL.createConnection({
      namespace: testNamespace(),
    }) as Session;
    await runQuery(conn, `CREATE DATABASE IF NOT EXISTS ${DB}`);
    await runQuery(
      conn,
      `CREATE TABLE IF NOT EXISTS ${ANCHOR} (id INT PRIMARY KEY) ENGINE=mvcc`
    );
  });

  after(function () {
    if (!process.env.TEST_RUN_SLOW) {
      return;
    }
    conn.destroy();
  });

  it('OPTIMIZE TABLE on the namespace anchor returns one OK status row', async function () {
    const rows = await runQuery(conn, `OPTIMIZE TABLE ${ANCHOR}`);
    assert.lengthOf(rows, 1);
    assert.equal(rows[0]?.Table, ANCHOR);
    assert.equal(rows[0]?.Op, 'optimize');
    assert.equal(rows[0]?.Msg_type, 'status');
    assert.equal(rows[0]?.Msg_text, 'OK');
  });
});
