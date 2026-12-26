import { expect } from 'chai';
import { Parser } from 'node-sql-parser/build/mysql';

import * as DynamoSQL from '../../src/callbacks';
import { NoSingleOperationError } from '../../src/error';
import { singleDelete } from '../../src/lib/engine/mvcc/delete';
import { resolveReferences } from '../../src/lib/helpers/column_ref_helper';
import { Transaction } from '../../src/lib/transaction_manager';
import { testNamespace } from '../test_namespace';

import type { DeleteParams } from '../../src/lib/engine';
import type { Session } from '../../src/session';
import type { BaseFrom, Delete } from 'node-sql-parser/build/mysql';

const parser = new Parser();

const UNSUPPORTED_SQL = [
  'DELETE FROM mvcc_boot.orders',
  'DELETE FROM mvcc_boot.orders WHERE id > 1',
  "DELETE FROM mvcc_boot.orders WHERE name = 'widget'",
  'DELETE FROM mvcc_boot.orders WHERE id = qty',
  'DELETE FROM mvcc_boot.pair WHERE a = 1',
  'DELETE FROM mvcc_boot.heap WHERE v = 10',
  'DELETE FROM mvcc_boot.typed WHERE id = 1.505',
  'DELETE FROM mvcc_boot.orders WHERE id = 1.5',
  "DELETE FROM mvcc_boot.orders WHERE id = 'abc'",
  'DELETE FROM mvcc_boot.orders WHERE 1 = 1',
  'DELETE FROM mvcc_boot.orders WHERE id NOT IN (1, 2)',
  'DELETE FROM mvcc_boot.orders WHERE id = 1 OR qty = 5',
  'DELETE FROM mvcc_boot.orders WHERE id = 1 OR id > 4',
  "DELETE FROM mvcc_boot.pair WHERE a = 1 AND (b = 'x' OR c = 999)",
  'DELETE FROM mvcc_boot.orders WHERE id = NULL',
  'DELETE FROM mvcc_boot.orders WHERE id = (SELECT 1)',
  'DELETE FROM mvcc_boot.orders WHERE id IN (SELECT 1)',
  'DELETE FROM mvcc_boot.orders WHERE id = 1 + 0',
  'DELETE FROM mvcc_boot.orders WHERE qty = 5',
];

function overLimitInList(): string {
  const ids = Array.from({ length: 101 }, (_, i) => i + 1000);
  return `DELETE FROM mvcc_boot.orders WHERE id IN (${ids.join(', ')})`;
}

function parseDelete(sql: string): Delete {
  const ast = parser.astify(sql, { database: 'MySQL' });
  if (Array.isArray(ast) || ast.type !== 'delete') {
    throw new Error(`not a single DELETE: ${sql}`);
  }
  return ast;
}

function deleteParams(session: Session, sql: string): DeleteParams {
  const ast = parseDelete(sql);
  const [from] = ast.from as BaseFrom[];
  if (from === undefined) {
    throw new Error(`no FROM table: ${sql}`);
  }
  return {
    dynamodb: session.dynamodb!,
    session,
    signal: new AbortController().signal,
    transaction: new Transaction(false, false),
    from,
    where: ast.where as DeleteParams['where'],
    columnRefMap: resolveReferences(ast, 'mvcc_boot').columnRefMap,
  };
}

function runQuery(
  session: Session,
  sql: string
): Promise<Record<string, unknown>[]> {
  return new Promise((resolve, reject) => {
    const rows: Record<string, unknown>[] = [];
    const query = session.query(sql, []);
    query.on('error', reject);
    query.on('result', (row: Record<string, unknown>) => rows.push(row));
    query.on('end', () => resolve(rows));
  });
}

describe('mvcc_single_delete_fallback', () => {
  let session: Session;

  before(() => {
    session = DynamoSQL.createConnection({
      namespace: testNamespace(),
      region: process.env.AWS_REGION,
    }) as Session;
  });

  for (const sql of [...UNSUPPORTED_SQL, overLimitInList()]) {
    it(`rejects with NoSingleOperationError: ${sql.slice(0, 120)}`, async () => {
      const params = deleteParams(session, sql);
      let caught: unknown;
      try {
        await singleDelete(params);
      } catch (err) {
        caught = err;
      }
      expect(caught).to.be.instanceOf(NoSingleOperationError);
    });
  }

  it('resolves a delete of an absent key to zero affected rows', async () => {
    const params = deleteParams(
      session,
      'DELETE FROM mvcc_boot.orders WHERE id = 987654'
    );
    const result = await singleDelete(params);
    expect(result).to.deep.equal({ affectedRows: 0 });
  });

  it('leaves mvcc_boot.orders and mvcc_boot.heap unchanged', async () => {
    const orders = await runQuery(
      session,
      'SELECT id FROM mvcc_boot.orders ORDER BY id'
    );
    expect(orders.map((row) => row.id)).to.deep.equal([1, 2, 3, 4, 5]);
    const heap = await runQuery(
      session,
      'SELECT v FROM mvcc_boot.heap ORDER BY v'
    );
    expect(heap.map((row) => row.v)).to.deep.equal([10, 20, 30]);
  });
});
