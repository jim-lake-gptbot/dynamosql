const { runDynamoTests } = require('../test_dynamo_sql_helper');
const path = require('node:path');

describe('performance_schema', function () {
  runDynamoTests(
    'performance_schema.sql',
    path.join(__dirname, 'performance_schema.sql'),
    { timeout: 15000 }
  );
});
