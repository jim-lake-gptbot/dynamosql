import * as DynamoSQL from '../src/callbacks';
import { createDynamoDB } from '../src/lib/dynamodb';
import { bootstrap } from '../src/lib/engine/mvcc/storage';
import { testNamespace } from './test_namespace';
import { g_sqlSuites } from './test_sql_helper';

import type { Session } from '../src/session';

const SHARD_COUNT = parseInt(process.env.TEST_SHARD_COUNT ?? '1');
const SHARD_INDEX = parseInt(process.env.TEST_SHARD_INDEX ?? '0');

function splitTests(suite: Mocha.Suite, counter: { position: number }) {
  if (!g_sqlSuites.has(suite)) {
    suite.tests = suite.tests.filter(
      () => counter.position++ % SHARD_COUNT === SHARD_INDEX
    );
  }
  suite.suites.forEach((child) => splitTests(child, counter));
}

export const mochaHooks = {
  async beforeAll(this: Mocha.Context) {
    this.timeout(120000);
    const root = this.test?.parent;
    if (SHARD_COUNT > 1 && root) {
      splitTests(root, { position: 0 });
    }
    if (process.env.TEST_MVCC_BOOTSTRAP) {
      const namespace = testNamespace();
      const session = DynamoSQL.createConnection({ namespace }) as Session;
      try {
        await bootstrap({
          dynamodb: createDynamoDB({
            namespace,
            region: process.env.AWS_REGION,
          }),
          session,
          signal: new AbortController().signal,
        });
      } finally {
        session.destroy();
      }
    }
  },
};
