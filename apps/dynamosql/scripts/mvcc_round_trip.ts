import { createDynamoDB } from '../src/lib/dynamodb';
import { MVCC_TABLES } from '../src/lib/engine/mvcc/storage';

const dynamodb = createDynamoDB({
  namespace: process.env.DYNAMO_NAMESPACE,
  region: process.env.AWS_REGION,
});

async function time(label: string, fn: () => Promise<unknown>) {
  const runs: number[] = [];
  for (let i = 0; i < 10; i++) {
    const start = performance.now();
    await fn();
    runs.push(performance.now() - start);
  }
  runs.sort((a, b) => a - b);
  console.log(
    label,
    'median ms',
    runs[5]?.toFixed(1),
    'min',
    runs[0]?.toFixed(1)
  );
}

async function main() {
  const sql = `SELECT * FROM "${MVCC_TABLES.state}" WHERE tx_domain = '__dynamosql_default'`;
  await time('state point read', () =>
    dynamodb.queryQL({ sql, consistent: true, limit: 1 })
  );
  const tables = (
    await dynamodb.queryQL({
      sql: `SELECT * FROM "__mvcc_schema"`,
      consistent: true,
    })
  ).length;
  console.log('schema rows', tables);
}
void main();
