import { assert } from 'chai';
import * as DynamoSQL from '../../src/callbacks';
import { testNamespace } from '../test_namespace';

type Connection = ReturnType<typeof DynamoSQL.createConnection>;

const TABLE = 'shared_instance_probe';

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

async function listRawTables(conn: Connection): Promise<string[]> {
  const rows = await runQuery(conn, 'SHOW TABLES FROM _dynamodb');
  return rows.flatMap((row) => Object.values(row).map(String));
}

describe('shared DynamoDB instance DDL visibility', function () {
  this.timeout(120000);
  let creator: Connection | undefined;
  let observer: Connection | undefined;
  let outsider: Connection | undefined;

  before(function () {
    if (!process.env.TEST_RUN_SLOW) {
      return this.skip();
    }
    creator = DynamoSQL.createConnection({
      namespace: testNamespace(),
      decimalNumbers: true,
    });
    observer = DynamoSQL.createConnection({
      namespace: testNamespace(),
      decimalNumbers: true,
    });
    outsider = DynamoSQL.createConnection({
      namespace: `${testNamespace()}_shared_iso`,
      decimalNumbers: true,
    });
  });

  after(async () => {
    try {
      if (creator !== undefined) {
        await runQuery(creator, `DROP TABLE IF EXISTS _dynamodb.${TABLE}`);
      }
    } finally {
      creator?.destroy();
      observer?.destroy();
      outsider?.destroy();
    }
  });

  it('shares table DDL within a namespace and isolates it from other namespaces', async () => {
    if (
      creator === undefined ||
      observer === undefined ||
      outsider === undefined
    ) {
      throw new Error('connections not opened');
    }
    await runQuery(creator, `DROP TABLE IF EXISTS _dynamodb.${TABLE}`);

    assert.notInclude(await listRawTables(observer), TABLE);
    assert.notInclude(await listRawTables(outsider), TABLE);

    await runQuery(
      creator,
      `CREATE TABLE _dynamodb.${TABLE} (id VARCHAR(64) PRIMARY KEY)`
    );
    assert.include(await listRawTables(observer), TABLE);
    assert.notInclude(await listRawTables(outsider), TABLE);

    await runQuery(creator, `DROP TABLE _dynamodb.${TABLE}`);
    assert.notInclude(await listRawTables(observer), TABLE);
    assert.notInclude(await listRawTables(creator), TABLE);
  });
});
