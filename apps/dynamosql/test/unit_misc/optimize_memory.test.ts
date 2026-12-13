import { expect } from 'chai';
import * as DynamoSQL from '../../src/callbacks';
import { testNamespace } from '../test_namespace';

function queryRows(
  conn: ReturnType<typeof DynamoSQL.createConnection>,
  sql: string
): Promise<Record<string, unknown>[]> {
  return new Promise((resolve, reject) => {
    conn.query(sql, [], (err: unknown, rows: unknown) =>
      err ? reject(err) : resolve(rows as Record<string, unknown>[])
    );
  });
}

describe('OPTIMIZE TABLE on memory tables', () => {
  it('returns note and status rows for ENGINE=MEMORY tables', async () => {
    const conn = DynamoSQL.createConnection({
      namespace: testNamespace(),
      decimalNumbers: true,
    });
    try {
      await queryRows(conn, 'CREATE DATABASE IF NOT EXISTS opt_unit_mem_db');
      await queryRows(conn, 'USE opt_unit_mem_db');
      await queryRows(
        conn,
        'CREATE TEMPORARY TABLE opt_m1 (id INT PRIMARY KEY, v INT) ENGINE=MEMORY'
      );
      await queryRows(
        conn,
        'CREATE TEMPORARY TABLE opt_m2 (id INT PRIMARY KEY, v INT) ENGINE=MEMORY'
      );
      const rows = await queryRows(
        conn,
        'OPTIMIZE NO_WRITE_TO_BINLOG TABLE opt_m1, `opt_unit_mem_db`.`opt_m2`'
      );
      expect(rows.length).to.be.greaterThan(0);
      for (const row of rows) {
        expect(Object.keys(row)).to.deep.equal([
          'Table',
          'Op',
          'Msg_type',
          'Msg_text',
        ]);
        expect(row.Op).to.equal('optimize');
        expect(['note', 'status']).to.include(row.Msg_type);
        expect(typeof row.Msg_text).to.equal('string');
      }
      expect(rows[rows.length - 1]?.Msg_type).to.equal('status');
      expect(rows[rows.length - 1]?.Msg_text).to.equal('OK');
      expect(rows.map((row) => row.Table)).to.include('opt_unit_mem_db.opt_m1');
      expect(rows.map((row) => row.Table)).to.include('opt_unit_mem_db.opt_m2');
    } finally {
      conn.destroy();
    }
  });
});
