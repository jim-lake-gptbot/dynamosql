import { expect } from 'chai';
import { createDynamoDB } from '../../src/lib/dynamodb';
import { testNamespace } from '../test_namespace';

const TABLE = 'mvcc_partiql_slow';
const DOMAIN = 'pg';
const ROWS = 120;
const CHUNK = 25;

describe('mvcc PartiQL reads and waits', function () {
  this.timeout(120000);
  const signal = new AbortController().signal;
  const dynamo = createDynamoDB({
    namespace: testNamespace(),
    region: process.env.AWS_REGION,
  });

  before(async function () {
    if (!process.env.TEST_RUN_SLOW) {
      return this.skip();
    }
    await dynamo.createTable(
      {
        table: TABLE,
        primary_key: [
          { name: 'tx_domain', type: 'S' },
          { name: 'tx_id', type: 'N' },
        ],
      },
      signal
    );
    await dynamo.waitForTable(TABLE, { max_ms: 120_000, signal });
    for (let first = 1; first <= ROWS; first += CHUNK) {
      const sql_list: string[] = [];
      for (let id = first; id < first + CHUNK && id <= ROWS; id++) {
        sql_list.push(
          `INSERT INTO "${TABLE}" VALUE {'tx_domain': '${DOMAIN}', 'tx_id': ${id}, 'tag': '${id > ROWS - 5 ? 'match' : 'skip'}'}`
        );
      }
      await dynamo.transactionQL(sql_list, signal);
    }
  });

  after(async function () {
    if (!process.env.TEST_RUN_SLOW) {
      return;
    }
    await dynamo.deleteTable(TABLE, signal).catch(() => undefined);
  });

  it('ORDER BY DESC with limit 1 returns the highest tx_id', async function () {
    const rows = await dynamo.queryQL({
      sql: `SELECT tx_id FROM "${TABLE}" WHERE tx_domain = '${DOMAIN}' ORDER BY tx_id DESC`,
      consistent: true,
      limit: 1,
      signal,
    });
    expect(rows).to.have.lengthOf(1);
    expect(Number(rows[0]?.tx_id?.N)).to.equal(ROWS);
  });

  it('limit with a filter keeps paging until it finds matches past non-matching rows', async function () {
    const rows = await dynamo.queryQL({
      sql: `SELECT tx_id FROM "${TABLE}" WHERE tx_domain = '${DOMAIN}' AND tag = 'match'`,
      consistent: true,
      limit: 2,
      signal,
    });
    expect(rows).to.have.lengthOf(2);
    for (const row of rows) {
      expect(Number(row.tx_id?.N)).to.be.greaterThan(ROWS - 5);
    }
  });

  it('waitForTable with max_ms resolves for an active table', async function () {
    await dynamo.waitForTable(TABLE, { max_ms: 5000, signal });
  });

  it('waitForTable with max_ms throws when the table does not exist', async function () {
    let caught: unknown;
    try {
      await dynamo.waitForTable(`${TABLE}_missing`, { max_ms: 1000, signal });
    } catch (err) {
      caught = err;
    }
    expect(caught).to.be.instanceOf(Error);
  });
});
