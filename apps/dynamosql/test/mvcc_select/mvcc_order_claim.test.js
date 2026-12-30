const { runTests } = require('../test_sql_helper');
const path = require('node:path');

describe('mvcc order claim', function () {
  runTests(
    'mvcc_order_claim.sql',
    path.join(__dirname, 'mvcc_order_claim.sql'),
    { verify_field_types: true }
  );
});
