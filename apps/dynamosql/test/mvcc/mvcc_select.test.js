const { runDynamoTests } = require('../test_dynamo_sql_helper');
const path = require('node:path');

describe('mvcc select', function () {
  runDynamoTests('mvcc_select.sql', path.join(__dirname, 'mvcc_select.sql'), {
    timeout: 60000,
    slow: true,
  });
});
