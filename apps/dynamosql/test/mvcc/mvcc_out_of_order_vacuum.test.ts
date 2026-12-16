import { assert } from 'chai';
import { zstdDecompressSync } from 'node:zlib';
import { setTimeout } from 'node:timers/promises';

import * as DynamoSQL from '../../src/callbacks';
import { createDynamoDB } from '../../src/lib/dynamodb';
import { readAttr } from '../../src/lib/engine/mvcc/storage';
import { invalidateStrayTransactions } from '../mvcc_stray_transactions';
import { testNamespace } from '../test_namespace';

import type { Session } from '../../src/session';
import type { ItemRecord } from '../../src/tools/dynamodb_helper';

const DB = 'mvcc_out_of_order_vacuum';
const DOMAIN = '__dynamosql_default';

type Conn = Session;

function runQuery(conn: Conn, sql: string): Promise<Record<string, unknown>[]> {
  return new Promise((resolve, reject) => {
    const rows: Record<string, unknown>[] = [];
    const q = conn.query(sql, []);
    q.on('error', reject);
    q.on('result', (row: Record<string, unknown>) => rows.push(row));
    q.on('end', () => resolve(rows));
  });
}

function num(item: ItemRecord | undefined, name: string): number {
  return readAttr(item, name, name, 'N');
}

function requireRow(rows: ItemRecord[], what: string): ItemRecord {
  const [row] = rows;
  if (row === undefined) {
    throw new Error(`no row for ${what}`);
  }
  return row;
}

function decodeZstdJson(bytes: Uint8Array): unknown {
  return JSON.parse(zstdDecompressSync(bytes).toString('utf8'));
}

describe('mvcc out-of-order chain vacuum', function () {
  this.timeout(120000);
  const namespace = testNamespace();
  const dynamo = createDynamoDB({ namespace, region: process.env.AWS_REGION });
  const signal = new AbortController().signal;
  let conn: Conn;

  before(async function () {
    if (!process.env.TEST_RUN_SLOW) {
      return this.skip();
    }
    conn = DynamoSQL.createConnection({ namespace }) as Session;
    await runQuery(conn, `DROP DATABASE IF EXISTS ${DB}`);
    await runQuery(conn, `CREATE DATABASE ${DB}`);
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

  async function stateRow(): Promise<ItemRecord> {
    return requireRow(
      await dynamo.queryQL({
        sql: `SELECT * FROM "__mvcc_state" WHERE tx_domain = '${DOMAIN}'`,
        consistent: true,
        limit: 1,
        signal,
      }),
      'state'
    );
  }

  async function txRecord(tx: number): Promise<ItemRecord> {
    return requireRow(
      await dynamo.queryQL({
        sql: `SELECT * FROM "__mvcc_transaction" WHERE tx_domain = '${DOMAIN}' AND tx_id = ${tx}`,
        consistent: true,
        limit: 1,
        signal,
      }),
      `transaction ${tx}`
    );
  }

  it('out-of-order chain: a row committed above an earlier DDL stays visible after OPTIMIZE', async function () {
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.t_out_of_order_rows (id INT PRIMARY KEY, v INT) ENGINE=mvcc`
    );
    const connA = DynamoSQL.createConnection({ namespace }) as Session;
    let aPromise: Promise<unknown> | undefined;
    try {
      aPromise = runQuery(
        connA,
        `CREATE TABLE ${DB}.t_ooo_a (v INT) ENGINE=mvcc`
      );
      await setTimeout(300);
      await runQuery(
        conn,
        `INSERT INTO ${DB}.t_out_of_order_rows VALUES (1, 1)`
      );
      await aPromise;

      const state = await stateRow();
      const head = num(state, 'head_tx_id');
      const parent = num(state, 'parent_tx_id');
      const highest = num(state, 'highest_committed_tx_id');
      const floorBefore = num(state, 'none_uncommitted_below_tx_id');
      const headPayload = decodeZstdJson(
        readAttr(await txRecord(head), 'tx', 'payload_zstd', 'B')
      ) as { changes: { kind: string; dynamodb_table: string }[] };
      const values = `head ${head}, parent ${parent}, highest ${highest}, floor ${floorBefore}`;
      assert.isBelow(
        head,
        parent,
        `timing did not reproduce: the head is not below its parent (${values})`
      );
      assert.isTrue(
        headPayload.changes.some(
          (c) =>
            c.kind === 'create_table' && c.dynamodb_table.startsWith('t_ooo_a_')
        ),
        `timing did not reproduce: the head is not the t_ooo_a create (${values})`
      );

      await runQuery(conn, `OPTIMIZE TABLE ${DB}.t_out_of_order_rows`);
      const optimized = await stateRow();
      assert.isAtLeast(
        num(optimized, 'none_uncommitted_below_tx_id'),
        head,
        'precondition: OPTIMIZE did not advance the floor to the head; off-chain records capped it'
      );
      await runQuery(
        conn,
        `INSERT INTO ${DB}.t_out_of_order_rows VALUES (2, 2)`
      );

      const fresh = DynamoSQL.createConnection({ namespace }) as Session;
      let rows: Record<string, unknown>[];
      const finalState = await stateRow();
      try {
        rows = await runQuery(
          fresh,
          `SELECT id, v FROM ${DB}.t_out_of_order_rows ORDER BY id`
        );
      } finally {
        fresh.destroy();
      }
      assert.deepEqual(
        rows,
        [
          { id: 1, v: 1 },
          { id: 2, v: 2 },
        ],
        `head ${num(finalState, 'head_tx_id')}, parent ${num(finalState, 'parent_tx_id')}, highest ${num(finalState, 'highest_committed_tx_id')}, floor ${num(finalState, 'none_uncommitted_below_tx_id')}`
      );
    } finally {
      await Promise.allSettled([aPromise]);
      connA.destroy();
    }
  });
});
