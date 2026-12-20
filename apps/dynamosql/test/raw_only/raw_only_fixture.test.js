const { runDynamoTests } = require('../test_dynamo_sql_helper');
const path = require('node:path');

describe('Raw only fixtures', function () {
  runDynamoTests(
    'join_using_raw_only.sql',
    path.join(__dirname, 'join_using_raw_only.sql'),
    { timeout: 15000, slow: true }
  );
  runDynamoTests(
    'atomic_update_raw_only.sql',
    path.join(__dirname, 'atomic_update_raw_only.sql'),
    { timeout: 15000 }
  );
});
