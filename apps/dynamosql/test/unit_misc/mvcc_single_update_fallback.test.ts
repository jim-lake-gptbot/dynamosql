import { expect } from 'chai';
import { Parser } from 'node-sql-parser/build/mysql';

import * as DynamoSQL from '../../src/callbacks';
import { NoSingleOperationError } from '../../src/error';
import { findTable } from '../../src/lib/engine/mvcc/catalog';
import { planExactKeys } from '../../src/lib/engine/mvcc/helpers/key_plan';
import { readSnapshot } from '../../src/lib/engine/mvcc/storage';
import { singleUpdate } from '../../src/lib/engine/mvcc/update';
import { resolveReferences } from '../../src/lib/helpers/column_ref_helper';
import { Transaction } from '../../src/lib/transaction_manager';
import { testNamespace } from '../test_namespace';

import type { UpdateParams } from '../../src/lib/engine';
import type { Session } from '../../src/session';
import type { BaseFrom, Update } from 'node-sql-parser/build/mysql';

const parser = new Parser();

const UNSUPPORTED_SQL = [
  'UPDATE mvcc_boot.orders SET qty = 1 WHERE id > 1',
  'UPDATE mvcc_boot.orders SET qty = 1 WHERE id NOT IN (1, 2)',
  'UPDATE mvcc_boot.orders SET qty = 1 WHERE id = 1 OR qty = 5',
  'UPDATE mvcc_boot.orders SET qty = 1 WHERE id = 1 OR id > 4',
  'UPDATE mvcc_boot.pair SET c = 1 WHERE a = 1',
  "UPDATE mvcc_boot.pair SET c = 1 WHERE a = 1 AND (b = 'x' OR c = 999)",
  "UPDATE mvcc_boot.orders SET qty = 1 WHERE name = 'widget'",
  'UPDATE mvcc_boot.orders SET qty = 1 WHERE id = qty',
  'UPDATE mvcc_boot.orders SET qty = 1 WHERE id = 1 + 0',
  'UPDATE mvcc_boot.orders SET qty = 1 WHERE id = NULL',
  'UPDATE mvcc_boot.orders SET qty = 1 WHERE id = (SELECT 1)',
  'UPDATE mvcc_boot.orders SET qty = 1 WHERE id IN (SELECT 1)',
  'UPDATE mvcc_boot.orders SET id = 2 WHERE id = 1',
  'UPDATE mvcc_boot.orders SET nope = 1 WHERE id = 1',
  'UPDATE mvcc_boot.orders SET qty = DEFAULT WHERE id = 1',
  'UPDATE mvcc_boot.orders SET qty = (SELECT 1) WHERE id = 1',
  'UPDATE mvcc_boot.orders SET qty = 1',
];

function parseUpdate(sql: string): Update {
  const ast = parser.astify(sql, { database: 'MySQL' });
  if (Array.isArray(ast) || ast.type !== 'update') {
    throw new Error(`not a single UPDATE: ${sql}`);
  }
  return ast;
}

function updateParams(session: Session, sql: string): UpdateParams {
  const ast = parseUpdate(sql);
  const [from] = ast.table as BaseFrom[];
  if (from === undefined) {
    throw new Error(`no table: ${sql}`);
  }
  return {
    dynamodb: session.dynamodb!,
    session,
    signal: new AbortController().signal,
    transaction: new Transaction(false, false),
    from,
    set: ast.set,
    where: ast.where as UpdateParams['where'],
    columnRefMap: resolveReferences(ast, 'mvcc_boot').columnRefMap,
  };
}

function overLimitInList(): string {
  const ids = Array.from({ length: 1001 }, (_, i) => i + 1000);
  return `UPDATE mvcc_boot.orders SET qty = 1 WHERE id IN (${ids.join(', ')})`;
}

describe('mvcc_single_update_fallback', () => {
  let session: Session;

  before(() => {
    session = DynamoSQL.createConnection({
      namespace: testNamespace(),
      region: process.env.AWS_REGION,
    }) as Session;
  });

  for (const sql of [...UNSUPPORTED_SQL, overLimitInList()]) {
    it(`rejects with NoSingleOperationError: ${sql.slice(0, 120)}`, async () => {
      const params = updateParams(session, sql);
      let caught: unknown;
      try {
        await singleUpdate(params);
      } catch (err) {
        caught = err;
      }
      expect(caught).to.be.instanceOf(NoSingleOperationError);
    });
  }

  it('plans a tuple IN on the full composite key into one key per tuple', async () => {
    const sql =
      "UPDATE mvcc_boot.pair SET c = 1 WHERE (a, b) IN ((1, 'x'), (1, 'y'), (2, 'z'))";
    const params = updateParams(session, sql);
    const snapshot = await readSnapshot({
      dynamodb: session.dynamodb!,
      session,
      signal: params.signal,
    });
    const table =
      snapshot === undefined
        ? undefined
        : findTable(snapshot.catalog, 'mvcc_boot', 'pair');
    if (table === undefined) {
      throw new Error('mvcc_boot.pair not in catalog');
    }
    const keys = planExactKeys(
      params.where,
      table,
      params.from,
      params.columnRefMap,
      session.timeZone
    );
    expect(keys).to.have.lengthOf(3);
  });
});
