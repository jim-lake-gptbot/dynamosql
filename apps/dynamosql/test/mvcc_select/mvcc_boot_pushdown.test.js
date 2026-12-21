const { runTests } = require('../test_sql_helper');
const path = require('node:path');

describe('mvcc boot pushdown', function () {
  runTests(
    'mvcc_boot_pushdown.sql',
    path.join(__dirname, 'mvcc_boot_pushdown.sql'),
    { verify_field_types: true }
  );
});
