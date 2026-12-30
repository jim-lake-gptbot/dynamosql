const { runTests } = require('../test_sql_helper');
const path = require('node:path');

describe('mvcc order stream', function () {
  runTests(
    'mvcc_order_stream.sql',
    path.join(__dirname, 'mvcc_order_stream.sql'),
    { verify_field_types: true }
  );
});
