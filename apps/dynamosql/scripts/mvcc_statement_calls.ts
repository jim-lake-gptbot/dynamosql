import { DynamoDBClient } from '@aws-sdk/client-dynamodb';

import * as Session from '../src/session';

const calls: string[] = [];
const original = DynamoDBClient.prototype.send;
DynamoDBClient.prototype.send = function (
  this: DynamoDBClient,
  ...args: unknown[]
) {
  const command = args[0] as {
    constructor: { name: string };
    input: { Statement?: string; TransactStatements?: unknown[] };
  };
  calls.push(
    `${command.constructor.name} ${command.input.Statement?.slice(0, 110) ?? `tx x${command.input.TransactStatements?.length ?? ''}`}`
  );
  return (original as (...a: unknown[]) => unknown).apply(this, args);
} as typeof original;

const session = Session.createSession({
  namespace: process.env.DYNAMO_NAMESPACE,
  region: process.env.AWS_REGION,
});

function run(sql: string): Promise<void> {
  return new Promise((resolve, reject) => {
    session.query(sql, (err: unknown) => (err ? reject(err) : resolve()));
  });
}

async function main() {
  const list = process.argv.slice(2);
  for (const sql of list) {
    calls.length = 0;
    const start = performance.now();
    await run(sql);
    const ms = performance.now() - start;
    const counts = new Map<string, number>();
    for (const call of calls) {
      const key = call.replace(/\d{3,}/g, 'N');
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    console.log(`\n${sql}\n  ${ms.toFixed(0)} ms, ${calls.length} calls`);
    for (const [key, n] of counts) {
      console.log(`  ${n}x ${key}`);
    }
  }
  session.end();
}
void main();
